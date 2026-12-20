-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 stock 5/6 · Stock count: cartons + pieces, tare, recount,
-- damaged / expired bins, approval of big write-offs; staff meal; write-off ITC
-- ════════════════════════════════════════════════════════════════════════════
-- D25 (count while selling), D29 (staff meal, the missing croissant), D30.
--
-- 1. stock_settings (one row per business, defaults when missing):
--      recount_percent        a row whose difference is above this % of the
--                             stock is flagged "count again" on the screen (5 %)
--      count_approval_paise   a count line writing off more than this (at cost)
--                             needs a manager's PIN, unless the owner posts (₹100)
--      transfer_markup_percent  default transfer price = cost + this % (10 %)
-- 2. post_stock_count (same signature, same behaviour for old screens) now also
--    takes per line:
--      damaged / expired   counted but not sellable: they leave sellable stock
--                          (adjustment 'damage' / wastage 'expired') and go to
--                          the Damaged / Expired bin, so the difference left is
--                          the real shortage ("32 torn noodles" are not missing)
--      detail              how it was counted, kept for the count sheet:
--                          {"packs":5,"pack_unit":"BOX","factor":12,"pieces":3}
--                          or {"gross":"26.150","tare":"0.150","full":"150"}
--      first_counted       the first count of a row that was counted again
--    p.approval_id: a manager-PIN approval (kind 'other') for lines over the limit.
--    Each line keeps loss_paise: what it wrote off at cost (shortage + damaged + expired).
-- 3. Bins: stock_bin_moves is the ledger of the Damaged and Expired bins per
--    outlet and product. stock_bins() lists what is in them; clear_stock_bin()
--    throws it away, sends it back to the supplier (no stock change: it already
--    left sellable stock) or puts it back on the shelf (sellable stock again).
-- 4. post_staff_meal(): "Staff meal" in one step, several items (movement
--    'staff_meal', not a sale, no GST).
-- 5. stock_write_off_itc(business, from, to): FOR THE GST BUILDER (GSTR-3B
--    4(B)(1) reversal of ITC on goods lost, stolen, destroyed, written off).
--    One row per loss: shortage at counts, damaged, expired, wasted, theft,
--    staff meals and goods lost in transit on a challan; quantity, value at
--    today's cost, the GST rate of the product's latest ITC-eligible purchase
--    and the ITC to reverse (value × rate). stock_write_off_itc_total() sums a
--    month for one GSTIN.
-- Additive: new tables and columns (defaulted / nullable); post_stock_count
-- re-created with the same signature.

-- ── Settings ────────────────────────────────────────────────────────────────

create table public.stock_settings (
  business_id              uuid primary key references public.businesses (id) on delete cascade,
  recount_percent          numeric(5,2) not null default 5 check (recount_percent >= 0 and recount_percent <= 100),
  count_approval_paise     bigint default 10000 check (count_approval_paise is null or count_approval_paise >= 0),
  transfer_markup_percent  numeric(6,2) not null default 10 check (transfer_markup_percent >= 0 and transfer_markup_percent <= 500),
  updated_by               uuid references auth.users (id) on delete set null,
  updated_at               timestamptz not null default now()
);
alter table public.stock_settings enable row level security;
create policy stock_settings_select on public.stock_settings for select to authenticated
  using (public.is_member(business_id));
revoke all on public.stock_settings from public, anon, authenticated;
grant select on public.stock_settings to authenticated;
grant all on public.stock_settings to service_role;

create or replace function public.stock_settings_of(p_business_id uuid)
returns public.stock_settings
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(
    (select s from public.stock_settings s where s.business_id = p_business_id),
    row(p_business_id, 5::numeric, 10000::bigint, 10::numeric, null::uuid, now())::public.stock_settings);
$$;
revoke execute on function public.stock_settings_of(uuid) from public, anon, authenticated;

-- p: {business_id, recount_percent, count_approval_paise (null = never ask), transfer_markup_percent}
create or replace function public.save_stock_settings(p jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_business uuid := nullif(p ->> 'business_id', '')::uuid;
  v_before public.stock_settings;
begin
  if v_business is null or not public.has_perm(v_business, 'settings.manage') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_before := public.stock_settings_of(v_business);
  insert into public.stock_settings as s (business_id, recount_percent, count_approval_paise, transfer_markup_percent, updated_by, updated_at)
  values (v_business,
          coalesce(nullif(p ->> 'recount_percent', '')::numeric, 5),
          nullif(p ->> 'count_approval_paise', '')::bigint,
          coalesce(nullif(p ->> 'transfer_markup_percent', '')::numeric, 10),
          v_user, now())
  on conflict (business_id) do update
    set recount_percent = excluded.recount_percent, count_approval_paise = excluded.count_approval_paise,
        transfer_markup_percent = excluded.transfer_markup_percent, updated_by = excluded.updated_by, updated_at = now();
  perform public.write_audit(v_business, v_user, 'settings.stock_changed', 'stock_settings', v_business,
    to_jsonb(v_before) - 'updated_at' - 'updated_by', p - 'business_id');
end;
$$;
revoke execute on function public.save_stock_settings(jsonb) from public, anon, authenticated;
grant execute on function public.save_stock_settings(jsonb) to authenticated;

-- ── Bins ────────────────────────────────────────────────────────────────────

create table public.stock_bin_moves (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  outlet_id       uuid not null references public.outlets (id) on delete restrict,
  product_id      uuid not null references public.products (id) on delete restrict,
  bin             text not null check (bin in ('damaged', 'expired')),
  quantity_delta  numeric(12,3) not null check (quantity_delta <> 0),
  kind            text not null check (kind in ('in', 'thrown', 'returned', 'to_shelf')),
  source_table    text,
  source_id       uuid,
  note            text check (note is null or length(note) <= 200),
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now()
);
create index stock_bin_moves_outlet_idx on public.stock_bin_moves (outlet_id, product_id, bin);
create index stock_bin_moves_business_idx on public.stock_bin_moves (business_id, created_at desc);
create index stock_bin_moves_product_idx on public.stock_bin_moves (product_id);
create trigger stock_bin_moves_immutable before update or delete on public.stock_bin_moves
  for each row execute function public.forbid_change();
alter table public.stock_bin_moves enable row level security;
create policy stock_bin_moves_select on public.stock_bin_moves for select to authenticated
  using (public.has_perm(business_id, 'inventory.view') and public.can_access_outlet(outlet_id));
revoke all on public.stock_bin_moves from public, anon, authenticated;
grant select on public.stock_bin_moves to authenticated;
grant all on public.stock_bin_moves to service_role;

create or replace function public.stock_bins(p_outlet_id uuid)
returns table (product_id uuid, product_name text, unit_code text, bin text, quantity numeric, since timestamptz)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.outlets where id = p_outlet_id;
  if v_business is null or not public.has_perm(v_business, 'inventory.view') or not public.can_access_outlet(p_outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return query
  select m.product_id, p.name, p.unit_code, m.bin, sum(m.quantity_delta)::numeric, min(m.created_at)
  from public.stock_bin_moves m join public.products p on p.id = m.product_id
  where m.outlet_id = p_outlet_id
  group by m.product_id, p.name, p.unit_code, m.bin
  having sum(m.quantity_delta) > 0
  order by p.name, m.bin;
end;
$$;
revoke execute on function public.stock_bins(uuid) from public, anon, authenticated;
grant execute on function public.stock_bins(uuid) to authenticated;

-- p: {outlet_id, product_id, bin: damaged|expired, quantity, action: thrown|returned|to_shelf, note?}
create or replace function public.clear_stock_bin(p jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_product public.products;
  v_bin text := p ->> 'bin';
  v_action text := p ->> 'action';
  v_qty numeric;
  v_in numeric;
  v_note text := nullif(left(trim(coalesce(p ->> 'note', '')), 200), '');
begin
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'inventory.adjust') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_product from public.products where id = nullif(p ->> 'product_id', '')::uuid and business_id = v_outlet.business_id;
  if not found then
    raise exception 'Item not found' using hint = 'invalid';
  end if;
  if v_bin is null or v_bin not in ('damaged', 'expired') or v_action is null or v_action not in ('thrown', 'returned', 'to_shelf') then
    raise exception 'Pick the bin and what happened' using hint = 'invalid';
  end if;
  if trim(coalesce(p ->> 'quantity', '')) !~ '^[0-9]{1,9}(\.[0-9]{1,3})?$' then
    raise exception 'Enter the quantity' using hint = 'invalid_quantity';
  end if;
  v_qty := trim(p ->> 'quantity')::numeric;
  perform pg_advisory_xact_lock(hashtextextended('stock_bin:' || v_outlet.id::text || v_product.id::text, 0));
  select coalesce(sum(quantity_delta), 0) into v_in from public.stock_bin_moves
  where outlet_id = v_outlet.id and product_id = v_product.id and bin = v_bin;
  if v_qty <= 0 or v_qty > v_in then
    raise exception 'Only % % of "%" are in the % bin', trim_scale(v_in), v_product.unit_code, v_product.name, v_bin
      using hint = 'too_many';
  end if;
  insert into public.stock_bin_moves (business_id, outlet_id, product_id, bin, quantity_delta, kind, note, created_by)
  values (v_outlet.business_id, v_outlet.id, v_product.id, v_bin, -v_qty, v_action, v_note, v_user);
  if v_action = 'to_shelf' then
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, reason, note, created_by)
    values (v_outlet.business_id, v_outlet.id, v_product.id, v_qty, 'adjustment', 'stock_bin_moves', 'recount',
            left(format('Back on the shelf from the %s bin', v_bin) || coalesce(': ' || v_note, ''), 300), v_user);
  end if;
  perform public.write_audit(v_outlet.business_id, v_user, 'stock.bin_cleared', 'products', v_product.id, null,
    jsonb_build_object('product', v_product.name, 'outlet', v_outlet.name, 'bin', v_bin, 'action', v_action,
                       'quantity', v_qty, 'note', v_note));
end;
$$;
revoke execute on function public.clear_stock_bin(jsonb) from public, anon, authenticated;
grant execute on function public.clear_stock_bin(jsonb) to authenticated;

-- A return that came back damaged (the credit note writes it off at once: an
-- 'adjustment' / 'damage' movement from the credit note, as the refunds builder's
-- exchange and return screens do) lands in the Damaged bin, kept apart for a claim.
create or replace function public.bin_on_damaged_return()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.stock_bin_moves (business_id, outlet_id, product_id, bin, quantity_delta, kind, source_table, source_id,
                                      note, created_by)
  values (new.business_id, new.outlet_id, new.product_id, 'damaged', -new.quantity_delta, 'in', 'credit_notes', new.source_id,
          left(coalesce(new.note, 'Damaged return'), 200), new.created_by);
  return null;
end;
$$;
revoke execute on function public.bin_on_damaged_return() from public, anon, authenticated;
drop trigger if exists stock_movements_damaged_return_bin on public.stock_movements;
create trigger stock_movements_damaged_return_bin after insert on public.stock_movements
  for each row when (new.source_table = 'credit_notes' and new.movement_type = 'adjustment' and new.reason = 'damage'
                     and new.quantity_delta < 0 and new.product_id is not null)
  execute function public.bin_on_damaged_return();

-- ── Count lines: damaged, expired, how counted, first count, loss ───────────

alter table public.stock_count_items
  add column if not exists damaged_qty numeric(14,3) not null default 0,
  add column if not exists expired_qty numeric(14,3) not null default 0,
  add column if not exists count_detail jsonb,
  add column if not exists first_counted_qty numeric(14,3),
  add column if not exists loss_paise bigint;
alter table public.stock_count_items drop constraint if exists stock_count_items_bins_check;
alter table public.stock_count_items add constraint stock_count_items_bins_check check (damaged_qty >= 0 and expired_qty >= 0);
alter table public.stock_counts add column if not exists approval_id uuid references public.manager_approvals (id) on delete set null;
create index if not exists stock_counts_approval_idx on public.stock_counts (approval_id) where approval_id is not null;

create or replace function public.post_stock_count(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_client uuid;
  v_count public.stock_counts;
  v_items jsonb;
  v_item jsonb;
  v_line integer := 0;
  v_changed integer := 0;
  v_product public.products;
  v_text text;
  v_counted numeric;
  v_damaged numeric;
  v_expired numeric;
  v_first numeric;
  v_detail jsonb;
  v_reason text;
  v_system numeric;
  v_variance numeric;
  v_residual numeric;
  v_no integer;
  v_note text;
  v_movement uuid;
  v_type text;
  v_move_reason text;
  v_ids uuid[] := '{}';
  v_lines jsonb;
  v_at timestamptz;
  v_after numeric;
  v_cost bigint;
  v_loss bigint;
  v_settings public.stock_settings;
  v_over text[] := '{}';
  v_appr public.manager_approvals;
  v_appr_raw text := coalesce(p ->> 'approval_id', '');
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to save' using hint = 'invalid';
  end if;

  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'inventory.adjust')
     or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('post_stock_count:' || v_client::text, 0));
  select * into v_count from public.stock_counts where client_uuid = v_client;
  if found then
    if v_count.business_id <> v_outlet.business_id or v_count.outlet_id <> v_outlet.id then
      raise exception 'This request was already used. Refresh the page and try again.' using hint = 'invalid';
    end if;
    return jsonb_build_object('id', v_count.id, 'count_no', v_count.count_no, 'lines', v_count.line_count,
                              'changed', (select count(*) from public.stock_count_items i
                                          where i.count_id = v_count.id and (i.variance <> 0 or i.damaged_qty > 0 or i.expired_qty > 0)));
  end if;

  v_items := p -> 'items';
  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Type the counted quantity for at least one item' using hint = 'no_items';
  end if;
  if jsonb_array_length(v_items) > 1000 then
    raise exception 'A count can have at most 1000 items. Save this part first.' using hint = 'too_many_items';
  end if;
  v_note := nullif(trim(coalesce(p ->> 'note', '')), '');
  if v_note is not null and length(v_note) > 300 then
    raise exception 'Keep the note under 300 letters' using hint = 'invalid';
  end if;
  v_settings := public.stock_settings_of(v_outlet.business_id);

  -- Check every line before writing anything.
  for v_item in select value from jsonb_array_elements(v_items) loop
    v_line := v_line + 1;
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'Line % is not valid', v_line using hint = 'invalid';
    end if;
    select * into v_product from public.products
    where id = nullif(v_item ->> 'product_id', '')::uuid and business_id = v_outlet.business_id;
    if not found then
      raise exception 'Line %: product not found', v_line using hint = 'invalid';
    end if;
    if not v_product.track_inventory then
      raise exception 'Stock is not tracked for "%"', v_product.name using hint = 'not_tracked';
    end if;
    if v_product.id = any (v_ids) then
      raise exception '"%" is listed twice', v_product.name using hint = 'duplicate_item';
    end if;
    v_text := trim(coalesce(v_item ->> 'counted', ''));
    if v_text !~ '^[0-9]{1,10}(\.[0-9]{1,3})?$' then
      raise exception 'Enter the counted quantity for "%" (0 or more, up to 3 decimals)', v_product.name
        using hint = 'invalid_quantity';
    end if;
    if coalesce(nullif(trim(coalesce(v_item ->> 'damaged', '')), ''), '0') !~ '^[0-9]{1,10}(\.[0-9]{1,3})?$'
       or coalesce(nullif(trim(coalesce(v_item ->> 'expired', '')), ''), '0') !~ '^[0-9]{1,10}(\.[0-9]{1,3})?$'
       or coalesce(nullif(trim(coalesce(v_item ->> 'first_counted', '')), ''), '0') !~ '^[0-9]{1,10}(\.[0-9]{1,3})?$' then
      raise exception 'Enter the damaged and expired quantities for "%" as numbers', v_product.name using hint = 'invalid_quantity';
    end if;
    if v_item ? 'detail' and jsonb_typeof(v_item -> 'detail') <> 'object' then
      raise exception 'Line %: how it was counted is not valid', v_line using hint = 'invalid';
    end if;
    if length(coalesce((v_item -> 'detail')::text, '')) > 500 then
      raise exception 'Line %: how it was counted is too long', v_line using hint = 'invalid';
    end if;
    v_reason := coalesce(nullif(trim(coalesce(v_item ->> 'reason', '')), ''), 'recount');
    if v_reason not in ('recount', 'wasted', 'expired', 'staff_meal', 'damage', 'theft') then
      raise exception 'Pick a reason for "%"', v_product.name using hint = 'invalid_reason';
    end if;
    v_ids := v_ids || v_product.id;
  end loop;

  -- The manager's approval for big write-offs (checked once all lines are valued, below).
  if v_appr_raw <> '' then
    if v_appr_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      raise exception 'This approval is for something else. Ask the manager again.' using hint = 'approval_invalid';
    end if;
    select * into v_appr from public.manager_approvals where id = v_appr_raw::uuid for update;
    if not found or v_appr.business_id <> v_outlet.business_id or v_appr.kind <> 'other'
       or v_appr.requested_by is distinct from v_user then
      raise exception 'This approval is for something else. Ask the manager again.' using hint = 'approval_invalid';
    end if;
    if v_appr.used_at is not null then
      raise exception 'This approval has already been used. Ask the manager again.' using hint = 'approval_used';
    end if;
    if v_appr.expires_at < now() then
      raise exception 'The manager''s approval has run out (10 minutes). Ask again.' using hint = 'approval_expired';
    end if;
  end if;

  insert into public.stock_count_counters as c (business_id, last_value)
  values (v_outlet.business_id, 1)
  on conflict (business_id) do update set last_value = c.last_value + 1
  returning c.last_value into v_no;

  insert into public.stock_counts (business_id, outlet_id, count_no, outlet_name, note, line_count, client_uuid, created_by,
                                   approval_id)
  values (v_outlet.business_id, v_outlet.id, v_no, v_outlet.name, v_note, jsonb_array_length(v_items), v_client, v_user,
          v_appr.id)
  returning * into v_count;

  v_line := 0;
  for v_item in
    select value from jsonb_array_elements(v_items) order by (value ->> 'product_id')
  loop
    v_line := v_line + 1;
    select * into v_product from public.products where id = (v_item ->> 'product_id')::uuid;
    v_counted := round(trim(v_item ->> 'counted')::numeric, 3);
    v_damaged := round(coalesce(nullif(trim(coalesce(v_item ->> 'damaged', '')), ''), '0')::numeric, 3);
    v_expired := round(coalesce(nullif(trim(coalesce(v_item ->> 'expired', '')), ''), '0')::numeric, 3);
    v_first := round(nullif(trim(coalesce(v_item ->> 'first_counted', '')), '')::numeric, 3);
    v_detail := case when jsonb_typeof(v_item -> 'detail') = 'object' then v_item -> 'detail' end;
    v_reason := coalesce(nullif(trim(coalesce(v_item ->> 'reason', '')), ''), 'recount');

    select quantity into v_system from public.stock_levels
    where product_id = v_product.id and outlet_id = v_outlet.id
    for update;
    v_system := coalesce(v_system, 0);
    v_at := null;
    begin
      v_at := nullif(trim(coalesce(v_item ->> 'counted_at', '')), '')::timestamptz;
    exception when others then
      v_at := null;
    end;
    if v_at is not null and (v_at >= now() or v_at < now() - interval '18 hours') then
      v_at := null;
    end if;
    if v_at is not null then
      select coalesce(sum(m.quantity_delta), 0) into v_after from public.stock_movements m
      where m.product_id = v_product.id and m.outlet_id = v_outlet.id and m.created_at > v_at;
      v_system := v_system - v_after;
    end if;
    v_variance := v_counted - v_system;
    -- What is left after the damaged and expired ones are set aside: the real difference.
    v_residual := v_variance + v_damaged + v_expired;
    if v_residual >= 0 then
      v_reason := 'recount';
    end if;

    select pc.purchase_price_paise into v_cost from public.product_costs pc where pc.product_id = v_product.id;
    v_loss := case when v_cost is null then null
                   else round((greatest(-v_residual, 0) + v_damaged + v_expired) * v_cost)::bigint end;
    if v_loss is not null and v_settings.count_approval_paise is not null and v_loss > v_settings.count_approval_paise then
      v_over := v_over || v_product.name;
    end if;

    v_movement := null;
    if v_damaged > 0 then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      values (v_outlet.business_id, v_outlet.id, v_product.id, -v_damaged, 'adjustment',
              'stock_counts', v_count.id, 'damage', format('Stock count #%s: to the Damaged bin', v_no), v_user)
      returning id into v_movement;
      insert into public.stock_bin_moves (business_id, outlet_id, product_id, bin, quantity_delta, kind, source_table, source_id, created_by)
      values (v_outlet.business_id, v_outlet.id, v_product.id, 'damaged', v_damaged, 'in', 'stock_counts', v_count.id, v_user);
    end if;
    if v_expired > 0 then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      values (v_outlet.business_id, v_outlet.id, v_product.id, -v_expired, 'wastage',
              'stock_counts', v_count.id, 'expired', format('Stock count #%s: to the Expired bin', v_no), v_user)
      returning id into v_movement;
      insert into public.stock_bin_moves (business_id, outlet_id, product_id, bin, quantity_delta, kind, source_table, source_id, created_by)
      values (v_outlet.business_id, v_outlet.id, v_product.id, 'expired', v_expired, 'in', 'stock_counts', v_count.id, v_user);
    end if;
    if v_residual <> 0 then
      v_type := case v_reason
                  when 'wasted' then 'wastage'
                  when 'expired' then 'wastage'
                  when 'staff_meal' then 'staff_meal'
                  else 'adjustment' end;
      v_move_reason := case v_reason
                         when 'wasted' then 'over-prepared'
                         when 'expired' then 'expired'
                         when 'staff_meal' then 'staff_meal'
                         else v_reason end;
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      values (v_outlet.business_id, v_outlet.id, v_product.id, v_residual, v_type,
              'stock_counts', v_count.id, v_move_reason, format('Stock count #%s', v_no), v_user)
      returning id into v_movement;
    end if;
    if v_residual <> 0 or v_damaged > 0 or v_expired > 0 then
      v_changed := v_changed + 1;
    end if;

    insert into public.stock_count_items (count_id, business_id, line_no, product_id, product_name, unit_code,
                                          system_qty, counted_qty, variance, reason, movement_id, counted_at,
                                          damaged_qty, expired_qty, count_detail, first_counted_qty, loss_paise)
    values (v_count.id, v_count.business_id, v_line, v_product.id, v_product.name, v_product.unit_code,
            v_system, v_counted, v_variance, v_reason, v_movement, v_at,
            v_damaged, v_expired, v_detail, v_first, v_loss);
  end loop;

  -- Big write-offs: the owner posts them, or a manager approved them with a PIN.
  if cardinality(v_over) > 0 and not public.is_owner_for(v_user, v_outlet.business_id) then
    if v_appr.id is null then
      raise exception 'These write off more than % each and need the owner or a manager''s PIN: %',
        to_char(v_settings.count_approval_paise / 100.0, 'FM999999990.00'), array_to_string(v_over, ', ')
        using hint = 'count_needs_approval';
    end if;
    update public.manager_approvals set used_at = now(), used_document_id = v_count.id where id = v_appr.id;
  end if;

  select coalesce(jsonb_agg(jsonb_build_object('product', i.product_name, 'system', i.system_qty,
                                               'counted', i.counted_qty, 'reason', i.reason,
                                               'damaged', i.damaged_qty, 'expired', i.expired_qty) order by i.line_no), '[]'::jsonb)
  into v_lines
  from public.stock_count_items i where i.count_id = v_count.id and (i.variance <> 0 or i.damaged_qty > 0 or i.expired_qty > 0);

  perform public.write_audit(v_count.business_id, v_user, 'stock.counted', 'stock_counts', v_count.id, null,
    jsonb_build_object('count_no', v_no, 'outlet_id', v_outlet.id, 'outlet', v_outlet.name, 'lines', v_line,
                       'changed', v_changed, 'note', v_note, 'differences', v_lines, 'approval_id', v_appr.id));

  return jsonb_build_object('id', v_count.id, 'count_no', v_no, 'lines', v_line, 'changed', v_changed);
end;
$$;
revoke execute on function public.post_stock_count(jsonb) from public, anon, authenticated;
grant execute on function public.post_stock_count(jsonb) to authenticated;

-- ── Staff meal in one step ──────────────────────────────────────────────────

create table public.staff_meals (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses (id) on delete cascade,
  outlet_id    uuid not null references public.outlets (id) on delete restrict,
  note         text check (note is null or length(note) <= 200),
  client_uuid  uuid not null unique,
  created_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now()
);
create index staff_meals_business_idx on public.staff_meals (business_id, created_at desc);
create index staff_meals_outlet_idx on public.staff_meals (outlet_id);
create trigger staff_meals_immutable before update or delete on public.staff_meals
  for each row execute function public.forbid_change();
alter table public.staff_meals enable row level security;
create policy staff_meals_select on public.staff_meals for select to authenticated
  using (public.has_perm(business_id, 'inventory.view') and public.can_access_outlet(outlet_id));
revoke all on public.staff_meals from public, anon, authenticated;
grant select on public.staff_meals to authenticated;
grant all on public.staff_meals to service_role;

-- p: {client_uuid, outlet_id, note?, items: [{product_id, quantity}]}
create or replace function public.post_staff_meal(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_client uuid;
  v_meal public.staff_meals;
  v_item jsonb;
  v_product public.products;
  v_qty numeric;
  v_ids uuid[] := '{}';
  v_note text := nullif(trim(coalesce(p ->> 'note', '')), '');
  v_lines jsonb;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to save' using hint = 'invalid';
  end if;
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'inventory.adjust') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('post_staff_meal:' || v_client::text, 0));
  select * into v_meal from public.staff_meals where client_uuid = v_client;
  if found then
    return jsonb_build_object('id', v_meal.id);
  end if;
  if jsonb_typeof(p -> 'items') <> 'array' or jsonb_array_length(p -> 'items') = 0 then
    raise exception 'Add what the staff ate' using hint = 'no_items';
  end if;
  if jsonb_array_length(p -> 'items') > 50 then
    raise exception 'At most 50 items at a time' using hint = 'too_many_items';
  end if;
  if v_note is not null and length(v_note) > 200 then
    raise exception 'Keep the note under 200 letters' using hint = 'invalid';
  end if;
  insert into public.staff_meals (business_id, outlet_id, note, client_uuid, created_by)
  values (v_outlet.business_id, v_outlet.id, v_note, v_client, v_user)
  returning * into v_meal;
  for v_item in select value from jsonb_array_elements(p -> 'items') loop
    select * into v_product from public.products
    where id = nullif(v_item ->> 'product_id', '')::uuid and business_id = v_outlet.business_id;
    if not found then
      raise exception 'Item not found' using hint = 'invalid';
    end if;
    if not v_product.track_inventory then
      raise exception 'Stock is not tracked for "%"', v_product.name using hint = 'not_tracked';
    end if;
    if v_product.id = any (v_ids) then
      raise exception '"%" is listed twice', v_product.name using hint = 'duplicate_item';
    end if;
    v_ids := v_ids || v_product.id;
    if trim(coalesce(v_item ->> 'quantity', '')) !~ '^[0-9]{1,9}(\.[0-9]{1,3})?$' or trim(v_item ->> 'quantity')::numeric <= 0 then
      raise exception 'Enter how many "%" (more than zero)', v_product.name using hint = 'invalid_quantity';
    end if;
    v_qty := trim(v_item ->> 'quantity')::numeric;
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, reason, note, created_by)
    values (v_outlet.business_id, v_outlet.id, v_product.id, -v_qty, 'staff_meal', 'staff_meals', v_meal.id, 'staff_meal',
            left(coalesce('Staff meal: ' || v_note, 'Staff meal'), 300), v_user);
    perform public.assert_stock_available(v_outlet.business_id, v_outlet.id, v_product.id);
  end loop;
  select coalesce(jsonb_agg(jsonb_build_object('product', pr.name, 'quantity', -m.quantity_delta)), '[]'::jsonb)
  into v_lines from public.stock_movements m join public.products pr on pr.id = m.product_id
  where m.source_table = 'staff_meals' and m.source_id = v_meal.id;
  perform public.write_audit(v_outlet.business_id, v_user, 'stock.staff_meal', 'staff_meals', v_meal.id, null,
    jsonb_build_object('outlet', v_outlet.name, 'note', v_note, 'items', v_lines));
  return jsonb_build_object('id', v_meal.id);
end;
$$;
revoke execute on function public.post_staff_meal(jsonb) from public, anon, authenticated;
grant execute on function public.post_staff_meal(jsonb) to authenticated;

-- ── Write-offs and the ITC to reverse (for GSTR-3B) ─────────────────────────
create or replace function public.stock_write_off_itc(p_business_id uuid, p_from date, p_to date)
returns table (
  day date, outlet_id uuid, gstin text, product_id uuid, product_name text, hsn_code text, category text,
  quantity numeric, unit_code text, cost_paise bigint, gst_rate numeric, itc_paise bigint,
  source_table text, source_id uuid
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.has_perm(p_business_id, 'reports.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 400 then
    raise exception 'Choose a period of up to 13 months' using hint = 'invalid';
  end if;
  return query
  with losses as (
    select (m.created_at at time zone 'Asia/Kolkata')::date as day, m.outlet_id, m.product_id,
           case
             when m.movement_type = 'wastage' and m.reason = 'expired' then 'expired'
             when m.movement_type = 'wastage' then 'wasted'
             when m.movement_type = 'staff_meal' then 'staff_meal'
             when m.movement_type = 'adjustment' and m.reason = 'damage' then 'damaged'
             when m.movement_type = 'adjustment' and m.reason = 'theft' then 'theft'
             when m.movement_type = 'adjustment' and m.reason = 'recount' then 'shortage'
             else 'other_loss'
           end as category,
           -m.quantity_delta as qty, m.source_table, m.source_id
    from public.stock_movements m
    where m.business_id = p_business_id and m.quantity_delta < 0
      and m.movement_type in ('wastage', 'staff_meal', 'adjustment')
      and (m.created_at at time zone 'Asia/Kolkata')::date between p_from and p_to
    union all
    -- Goods lost on the way on a challan (same GSTIN): the sending outlet's loss.
    select (r.created_at at time zone 'Asia/Kolkata')::date, t.from_outlet_id, r.product_id, 'transit_loss',
           r.damaged_qty, 'stock_transfers', t.id
    from public.stock_transfer_receipts r
    join public.stock_transfers t on t.id = r.transfer_id
    where r.business_id = p_business_id and r.damaged_qty > 0 and t.doc_kind in ('challan', 'move')
      and (r.created_at at time zone 'Asia/Kolkata')::date between p_from and p_to
  )
  select l.day, l.outlet_id, public.outlet_gstin(l.outlet_id), l.product_id, pr.name, pr.hsn_code, l.category,
         l.qty::numeric, pr.unit_code,
         round(l.qty * coalesce(pc.purchase_price_paise, 0))::bigint,
         coalesce(itc.gst_rate, 0)::numeric,
         round(round(l.qty * coalesce(pc.purchase_price_paise, 0)) * coalesce(itc.gst_rate, 0) / 100)::bigint,
         l.source_table, l.source_id
  from losses l
  join public.products pr on pr.id = l.product_id
  left join public.product_costs pc on pc.product_id = l.product_id
  left join lateral (
    select bi.gst_rate from public.purchase_bill_items bi
    join public.purchase_bills b on b.id = bi.purchase_bill_id
    where bi.product_id = l.product_id and b.status = 'posted' and bi.itc_eligible
    order by b.posted_at desc limit 1
  ) itc on true
  where public.can_access_outlet(l.outlet_id)
  order by l.day, pr.name;
end;
$$;
revoke execute on function public.stock_write_off_itc(uuid, date, date) from public, anon, authenticated;
grant execute on function public.stock_write_off_itc(uuid, date, date) to authenticated;

-- One month, one GSTIN (null = the business GSTIN): {itc_paise, cost_paise, by_category: {..}}.
create or replace function public.stock_write_off_itc_total(p_business_id uuid, p_period date, p_gstin text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_from date := date_trunc('month', p_period)::date;
  v_to date := (date_trunc('month', p_period) + interval '1 month - 1 day')::date;
  v_gstin text;
  v_result jsonb;
begin
  select coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), gstin) into v_gstin from public.businesses where id = p_business_id;
  select jsonb_build_object(
           'itc_paise', coalesce(sum(w.itc_paise), 0),
           'cost_paise', coalesce(sum(w.cost_paise), 0),
           'by_category', coalesce((select jsonb_object_agg(c.category, c.itc) from (
               select w2.category, sum(w2.itc_paise) as itc from public.stock_write_off_itc(p_business_id, v_from, v_to) w2
               where coalesce(w2.gstin, '') = coalesce(v_gstin, '') group by w2.category) c), '{}'::jsonb))
  into v_result
  from public.stock_write_off_itc(p_business_id, v_from, v_to) w
  where coalesce(w.gstin, '') = coalesce(v_gstin, '');
  return v_result;
end;
$$;
revoke execute on function public.stock_write_off_itc_total(uuid, date, text) from public, anon, authenticated;
grant execute on function public.stock_write_off_itc_total(uuid, date, text) to authenticated;
