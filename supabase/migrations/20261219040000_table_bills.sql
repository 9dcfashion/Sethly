-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Table bills: split by quantity, share a dish, split equally,
-- a discount on one split bill, and tips
-- ════════════════════════════════════════════════════════════════════════════
--
--   * Splitting a table no longer moves whole lines only. One order line can be
--     cut into parts on different bills (3 coffees → 1 on each guest's bill), a
--     dish can be shared (one dal for 3 guests → 0.333 / 0.333 / 0.334 at the
--     menu price, so stock, food cost and menu reports stay right), and the
--     whole order can be split equally. The app works out the parts; one call
--     to apply_split_plan() writes them all at once.
--       - order_items.split_from: the line a part was cut from (parts of one
--         line can be joined back into one line).
--       - order_items.share_parts: "shared by N" on the bill (null = not shared).
--     Free dishes (comps, rewards) are never cut: they move as a whole.
--   * order_bills.discount: a discount on one split bill only (same shape as
--     orders.discount). It replaces the order discount on that bill.
--   * bill_tips: a voluntary tip taken with a bill (on the card machine, by UPI
--     or in cash). It is not part of the invoice (no GST, not in the taxable
--     value) and is reported per day and per waiter (report_tips).
--
-- Additive only: new nullable columns, a new table and new functions. Running
-- code keeps working before the app is updated.

-- ── Columns ─────────────────────────────────────────────────────────────────

alter table public.order_items add column if not exists split_from uuid;
alter table public.order_items add column if not exists share_parts smallint;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'order_items_share_parts_check') then
    alter table public.order_items add constraint order_items_share_parts_check
      check (share_parts is null or share_parts between 2 and 20);
  end if;
end;
$$;
create index if not exists order_items_split_from_idx on public.order_items (split_from) where split_from is not null;

alter table public.order_bills add column if not exists discount jsonb;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'order_bills_discount_shape') then
    alter table public.order_bills add constraint order_bills_discount_shape check (
      discount is null
      or case discount ->> 'kind'
           when 'amount' then case when jsonb_typeof(discount -> 'paise') = 'number'
                                   then (discount ->> 'paise')::numeric > 0 else false end
           when 'percent' then case when jsonb_typeof(discount -> 'percent') = 'number'
                                    then (discount ->> 'percent')::numeric > 0 and (discount ->> 'percent')::numeric <= 100
                                    else false end
           else false
         end
    );
  end if;
end;
$$;

-- ── Tips ────────────────────────────────────────────────────────────────────

create table if not exists public.bill_tips (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  outlet_id     uuid not null references public.outlets (id) on delete restrict,
  -- One tip per bill; a retried settle finds the tip already there.
  invoice_id    uuid not null unique references public.sales_invoices (id) on delete restrict,
  order_id      uuid references public.orders (id) on delete set null,
  bill_no       smallint check (bill_no is null or bill_no between 1 and 20),
  -- The waiter who served the table (the order's captain, else whoever opened it).
  staff_id      uuid references auth.users (id) on delete set null,
  tip_date      date not null default public.ist_today(),
  amount_paise  bigint not null check (amount_paise > 0 and amount_paise <= 99999999999),
  mode          text not null check (mode in ('cash', 'upi', 'card', 'bank_transfer')),
  reference     text check (reference is null or length(reference) <= 100),
  created_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now()
);

create index if not exists bill_tips_business_date_idx on public.bill_tips (business_id, tip_date);
create index if not exists bill_tips_outlet_date_idx on public.bill_tips (outlet_id, tip_date);
create index if not exists bill_tips_order_idx on public.bill_tips (order_id) where order_id is not null;
create index if not exists bill_tips_staff_idx on public.bill_tips (staff_id) where staff_id is not null;

alter table public.bill_tips enable row level security;

-- Read by whoever may see the bill it came with; written only by record_bill_tip().
drop policy if exists bill_tips_select on public.bill_tips;
create policy bill_tips_select on public.bill_tips for select to authenticated
  using (
    public.is_member(business_id)
    and public.can_access_outlet(outlet_id)
    and (public.has_perm(business_id, 'sales.view_all') or public.has_perm(business_id, 'reports.view')
         or (public.has_perm(business_id, 'sales.view_own') and created_by = (select auth.uid())))
  );

revoke all on public.bill_tips from public, anon, authenticated;
grant select on public.bill_tips to authenticated;
grant all on public.bill_tips to service_role;

-- ── Split plan ──────────────────────────────────────────────────────────────

-- Apply a split worked out by the app (lib/table-bills/split-plan.ts). p_plan is
-- a list of entries, one per dish line that changes:
--   {"keep": item id, "absorb": [item ids], "share_parts": n | null,
--    "parts": [{"bill_no": 1, "quantity": "0.333"}, ...]}
-- The kept line and the absorbed lines must be parts of one line (same
-- split_from root). Absorbed lines are removed, the kept line takes the first
-- part and every other part becomes a copy of it. Quantities must add up to
-- what the lines hold now, nothing may sit on a paid bill, and a free dish
-- moves only as a whole. Everything happens in one transaction.
create or replace function public.apply_split_plan(p_order_id uuid, p_plan jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_entry jsonb;
  v_keep public.order_items;
  v_copy public.order_items;
  v_root uuid;
  v_absorb uuid[];
  v_share integer;
  v_parts jsonb;
  v_part jsonb;
  v_total numeric;
  v_sum numeric;
  v_qty numeric;
  v_bill integer;
  v_i integer;
  v_changed integer := 0;
  v_seen uuid[] := '{}';
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.status = 'pending' then
    raise exception 'Accept the order first' using hint = 'order_pending';
  end if;
  if v_order.status in ('settled', 'cancelled') then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if p_plan is null or jsonb_typeof(p_plan) <> 'array' then
    raise exception 'Nothing to change' using hint = 'invalid';
  end if;
  if jsonb_array_length(p_plan) > 300 then
    raise exception 'Too many changes at once' using hint = 'invalid';
  end if;

  for v_entry in select * from jsonb_array_elements(p_plan) loop
    if jsonb_typeof(v_entry) <> 'object' then
      raise exception 'Nothing to change' using hint = 'invalid';
    end if;

    select * into v_keep from public.order_items
    where id = (v_entry ->> 'keep')::uuid and order_id = v_order.id
    for update;
    if not found or v_keep.status in ('void', 'pending') or v_keep.id = any (v_seen) then
      raise exception 'This order has just changed. Refresh and try again.' using hint = 'stale';
    end if;
    v_root := coalesce(v_keep.split_from, v_keep.id);

    if v_entry ? 'absorb' and jsonb_typeof(v_entry -> 'absorb') not in ('array', 'null') then
      raise exception 'Nothing to change' using hint = 'invalid';
    end if;
    v_absorb := coalesce(
      array(select x::uuid from jsonb_array_elements_text(coalesce(nullif(v_entry -> 'absorb', 'null'::jsonb), '[]'::jsonb)) x),
      '{}'::uuid[]);
    if v_keep.id = any (v_absorb) or cardinality(v_absorb) <> (select count(distinct x) from unnest(v_absorb) x)
       or v_absorb && v_seen then
      raise exception 'This order has just changed. Refresh and try again.' using hint = 'stale';
    end if;
    if cardinality(v_absorb) > 0 then
      perform 1 from public.order_items where id = any (v_absorb) and order_id = v_order.id for update;
      if v_keep.is_comp or (
        select count(*) from public.order_items i
        where i.id = any (v_absorb) and i.order_id = v_order.id
          and i.status not in ('void', 'pending') and not i.is_comp
          and coalesce(i.split_from, i.id) = v_root
      ) <> cardinality(v_absorb) then
        raise exception 'This order has just changed. Refresh and try again.' using hint = 'stale';
      end if;
    end if;
    v_seen := v_seen || v_keep.id || v_absorb;

    if public.restaurant_bill_paid(v_order.id, v_keep.bill_no) or exists (
      select 1 from public.order_items i
      where i.id = any (v_absorb) and public.restaurant_bill_paid(v_order.id, i.bill_no)
    ) then
      raise exception 'That bill has already been paid' using hint = 'bill_paid';
    end if;

    v_share := nullif(v_entry ->> 'share_parts', '')::integer;
    v_parts := v_entry -> 'parts';
    if v_parts is null or jsonb_typeof(v_parts) <> 'array' or jsonb_array_length(v_parts) not between 1 and 20 then
      raise exception 'Nothing to change' using hint = 'invalid';
    end if;
    if v_share is not null and (v_share not between 2 and 20 or v_share <> jsonb_array_length(v_parts)) then
      raise exception 'A dish can be shared by 2 to 20 guests, one share each' using hint = 'invalid';
    end if;
    if v_keep.is_comp and (jsonb_array_length(v_parts) <> 1 or v_share is not null) then
      raise exception 'A free dish moves as a whole. It cannot be split or shared.' using hint = 'invalid';
    end if;

    v_total := v_keep.quantity + coalesce((select sum(quantity) from public.order_items where id = any (v_absorb)), 0);
    v_sum := 0;
    for v_part in select * from jsonb_array_elements(v_parts) loop
      v_bill := (v_part ->> 'bill_no')::integer;
      v_qty := (v_part ->> 'quantity')::numeric;
      if v_bill is null or v_bill not between 1 and 20 then
        raise exception 'Bill number must be between 1 and 20' using hint = 'invalid';
      end if;
      if v_qty is null or v_qty <= 0 or v_qty <> round(v_qty, 3) then
        raise exception 'Quantities must be more than zero, with at most 3 decimals' using hint = 'invalid';
      end if;
      if public.restaurant_bill_paid(v_order.id, v_bill) then
        raise exception 'That bill has already been paid' using hint = 'bill_paid';
      end if;
      v_sum := v_sum + v_qty;
    end loop;
    if v_sum <> v_total then
      raise exception 'This order has just changed. Refresh and try again.' using hint = 'stale';
    end if;

    -- Lines joined into the kept one go; another device still holding one is told the order changed.
    if cardinality(v_absorb) > 0 then
      insert into public.order_item_removals (item_id, order_id)
      select x, v_order.id from unnest(v_absorb) x
      on conflict (item_id) do nothing;
      delete from public.order_items where id = any (v_absorb);
    end if;

    update public.order_items
    set quantity = (v_parts -> 0 ->> 'quantity')::numeric,
        bill_no = (v_parts -> 0 ->> 'bill_no')::smallint,
        share_parts = v_share
    where id = v_keep.id;

    -- Every other part is a copy of the kept line (all columns, so details added
    -- to order lines later are copied too), with its own quantity and bill.
    for v_i in 1 .. jsonb_array_length(v_parts) - 1 loop
      v_part := v_parts -> v_i;
      v_copy := v_keep;
      v_copy.id := gen_random_uuid();
      v_copy.quantity := (v_part ->> 'quantity')::numeric;
      v_copy.bill_no := (v_part ->> 'bill_no')::smallint;
      v_copy.client_uuid := null;
      v_copy.split_from := v_root;
      v_copy.share_parts := v_share;
      v_copy.updated_at := now();
      insert into public.order_items select v_copy.*;
    end loop;

    v_changed := v_changed + 1;
  end loop;

  if v_changed = 0 then
    return jsonb_build_object('changed', 0);
  end if;

  -- A bill left without items drops its own discount (a later bill with that number starts clean).
  update public.order_bills b
  set discount = null
  where b.order_id = v_order.id and b.discount is not null and b.invoice_id is null
    and not exists (
      select 1 from public.order_items i
      where i.order_id = b.order_id and i.bill_no = b.bill_no and i.status not in ('void', 'pending')
    );

  perform public.write_audit(v_order.business_id, v_user, 'order.split', 'orders', v_order.id, null,
    jsonb_build_object(
      'lines_changed', v_changed,
      'bills', (select coalesce(jsonb_agg(distinct i.bill_no), '[]'::jsonb) from public.order_items i
                where i.order_id = v_order.id and i.status not in ('void', 'pending'))));

  return jsonb_build_object('changed', v_changed);
end;
$$;

-- ── Discount on one split bill ──────────────────────────────────────────────

-- A discount on bill n only (null removes it). Same rules as the order
-- discount (update_order): sales.discount, a % within the role's limit, not on
-- a paid bill. Not while a fixed order discount is shared between bills and
-- part of the order is paid (the paid bill took its share already).
create or replace function public.set_bill_discount(p_order_id uuid, p_bill_no smallint, p_discount jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_discount jsonb := p_discount;
  v_before jsonb;
  v_amount numeric;
  v_percent numeric;
  v_limit numeric;
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if not public.has_perm(v_order.business_id, 'sales.discount') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_order.status = 'pending' then
    raise exception 'Accept the order first' using hint = 'order_pending';
  end if;
  if v_order.status in ('settled', 'cancelled') then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if p_bill_no is null or p_bill_no not between 1 and 20 then
    raise exception 'Bill number must be between 1 and 20' using hint = 'invalid';
  end if;
  if public.restaurant_bill_paid(v_order.id, p_bill_no) then
    raise exception 'That bill has already been paid' using hint = 'bill_paid';
  end if;

  if v_discount is null or jsonb_typeof(v_discount) = 'null' then
    v_discount := null;
  elsif jsonb_typeof(v_discount) = 'object' and v_discount ->> 'kind' = 'amount'
        and jsonb_typeof(v_discount -> 'paise') = 'number' then
    v_amount := (v_discount ->> 'paise')::numeric;
    if v_amount < 0 or v_amount <> trunc(v_amount) or v_amount > 99999999999 then
      raise exception 'Enter a valid discount' using hint = 'invalid';
    end if;
    v_discount := case when v_amount = 0 then null
                       else jsonb_build_object('kind', 'amount', 'paise', v_amount::bigint) end;
  elsif jsonb_typeof(v_discount) = 'object' and v_discount ->> 'kind' = 'percent'
        and jsonb_typeof(v_discount -> 'percent') = 'number' then
    v_percent := round((v_discount ->> 'percent')::numeric, 2);
    if v_percent < 0 or v_percent > 100 then
      raise exception 'Enter a valid discount' using hint = 'invalid';
    end if;
    v_limit := public.max_discount_for(v_user, v_order.business_id);
    if v_percent > v_limit then
      raise exception '%', format('Discount of %s%% is above your limit of %s%%', v_percent, v_limit)
        using hint = 'discount_over_limit';
    end if;
    v_discount := case when v_percent = 0 then null
                       else jsonb_build_object('kind', 'percent', 'percent', v_percent) end;
  else
    raise exception 'Enter a valid discount' using hint = 'invalid';
  end if;

  if v_discount is not null and not exists (
    select 1 from public.order_items i
    where i.order_id = v_order.id and i.bill_no = p_bill_no and i.status not in ('void', 'pending')
  ) then
    raise exception 'Bill % of this order has no items', p_bill_no using hint = 'bill_empty';
  end if;
  if v_order.discount ->> 'kind' = 'amount' and public.restaurant_bill_paid(v_order.id, null) then
    raise exception 'A fixed discount is shared between the bills and part of the order is paid, so one bill cannot get its own discount now.'
      using hint = 'shared_discount';
  end if;

  select discount into v_before from public.order_bills where order_id = v_order.id and bill_no = p_bill_no;
  if v_before is not distinct from v_discount then
    return;
  end if;

  insert into public.order_bills as b (business_id, outlet_id, order_id, bill_no, discount)
  values (v_order.business_id, v_order.outlet_id, v_order.id, p_bill_no, v_discount)
  on conflict (order_id, bill_no) do update set discount = excluded.discount
  where b.invoice_id is null;

  perform public.write_audit(v_order.business_id, v_user, 'order.bill_discount', 'orders', v_order.id,
    jsonb_build_object('bill_no', p_bill_no, 'discount', v_before),
    jsonb_build_object('bill_no', p_bill_no, 'discount', v_discount));
end;
$$;

-- ── Tips ────────────────────────────────────────────────────────────────────

-- Record the tip a guest added when paying a bill (called right after the bill
-- is posted). Safe to retry: a bill keeps its first tip. The waiter comes from
-- the order the bill belongs to.
create or replace function public.record_bill_tip(p_invoice_id uuid, p_amount_paise bigint, p_mode text, p_reference text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_invoice public.sales_invoices;
  v_link public.order_bills;
  v_order public.orders;
  v_tip public.bill_tips;
  v_reference text := nullif(trim(coalesce(p_reference, '')), '');
begin
  select * into v_invoice from public.sales_invoices where id = p_invoice_id;
  if not found
     or not public.has_perm(v_invoice.business_id, 'sales.create')
     or not public.can_access_outlet(v_invoice.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_invoice.status <> 'posted' then
    raise exception 'This bill was cancelled' using hint = 'invoice_cancelled';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 or p_amount_paise > 99999999999 then
    raise exception 'Enter a tip amount more than zero' using hint = 'invalid';
  end if;
  if p_mode is null or p_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
    raise exception 'Pick how the tip was paid' using hint = 'invalid';
  end if;
  if v_reference is not null and length(v_reference) > 100 then
    raise exception 'Keep the reference under 100 letters' using hint = 'invalid';
  end if;

  select * into v_tip from public.bill_tips where invoice_id = v_invoice.id;
  if found then
    return jsonb_build_object('id', v_tip.id, 'amount_paise', v_tip.amount_paise, 'mode', v_tip.mode, 'duplicate', true);
  end if;

  select * into v_link from public.order_bills where invoice_id = v_invoice.id limit 1;
  if found then
    select * into v_order from public.orders where id = v_link.order_id;
  end if;

  insert into public.bill_tips (business_id, outlet_id, invoice_id, order_id, bill_no, staff_id, tip_date,
                                amount_paise, mode, reference, created_by)
  values (v_invoice.business_id, v_invoice.outlet_id, v_invoice.id, v_link.order_id, v_link.bill_no,
          coalesce(v_order.captain_id, v_order.created_by), v_invoice.invoice_date,
          p_amount_paise, p_mode, v_reference, v_user)
  on conflict (invoice_id) do nothing
  returning * into v_tip;
  if v_tip.id is null then
    select * into v_tip from public.bill_tips where invoice_id = v_invoice.id;
    return jsonb_build_object('id', v_tip.id, 'amount_paise', v_tip.amount_paise, 'mode', v_tip.mode, 'duplicate', true);
  end if;

  perform public.write_audit(v_invoice.business_id, v_user, 'sale.tip_recorded', 'sales_invoices', v_invoice.id, null,
    jsonb_build_object('amount_paise', p_amount_paise, 'mode', p_mode, 'invoice_number', v_invoice.invoice_number,
                       'order_id', v_link.order_id, 'bill_no', v_link.bill_no));

  return jsonb_build_object('id', v_tip.id, 'amount_paise', v_tip.amount_paise, 'mode', v_tip.mode, 'duplicate', false);
end;
$$;

-- Tips per day, waiter and payment mode (bills cancelled later are left out).
create or replace function public.report_tips(p_business_id uuid, p_outlet_id uuid, p_from date, p_to date)
returns table (
  tip_date date, staff_name text, mode text, tip_count bigint, amount_paise bigint, outlet_name text
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.assert_can_report(p_business_id);
  return query
  select t.tip_date,
         coalesce(nullif(pr.full_name, ''), pr.email, 'Not known'),
         t.mode,
         count(*)::bigint,
         sum(t.amount_paise)::bigint,
         o.name
  from public.bill_tips t
  join public.sales_invoices i on i.id = t.invoice_id and i.status = 'posted'
  join public.outlets o on o.id = t.outlet_id
  left join public.profiles pr on pr.id = t.staff_id
  where t.business_id = p_business_id
    and t.outlet_id in (select public.report_outlets(p_business_id, p_outlet_id))
    and t.tip_date between p_from and p_to
  group by t.tip_date, coalesce(nullif(pr.full_name, ''), pr.email, 'Not known'), t.mode, o.name
  order by t.tip_date, 2, t.mode;
end;
$$;

-- ── Privileges ──────────────────────────────────────────────────────────────

revoke execute on function public.apply_split_plan(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.set_bill_discount(uuid, smallint, jsonb) from public, anon, authenticated;
revoke execute on function public.record_bill_tip(uuid, bigint, text, text) from public, anon, authenticated;
revoke execute on function public.report_tips(uuid, uuid, date, date) from public, anon, authenticated;

grant execute on function public.apply_split_plan(uuid, jsonb) to authenticated;
grant execute on function public.set_bill_discount(uuid, smallint, jsonb) to authenticated;
grant execute on function public.record_bill_tip(uuid, bigint, text, text) to authenticated;
grant execute on function public.report_tips(uuid, uuid, date, date) to authenticated;
