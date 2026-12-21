-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 3 café (D20): a KOT from the billing screen
-- ════════════════════════════════════════════════════════════════════════════
-- A counter café bills on its tablets (each with its own series, K1/K2) and the
-- dishes must reach the kitchen. Until now only the Orders board sent KOTs, so a
-- bill punched on the billing screen never reached the kitchen screen.
--
-- Now a POS bill may carry `meta.kot` (an object: {at, printed}); the till adds it
-- when the outlet is a café and the bill has menu dishes. When that bill is saved
-- (online, or later when an offline tablet syncs it), a kitchen order is made from
-- its menu dishes in the same transaction: a takeaway counter order, already paid
-- (status 'settled', linked to the bill by orders.pos_invoice_id), with one KOT
-- numbered like any other and its dishes 'sent'. So:
--   * the kitchen screen shows it once (the bill is idempotent by client_uuid, and
--     one kitchen order per bill), in the order the bills were made (sent_at = the
--     time on the tablet), also after a power cut or an outage;
--   * a reprint on the tablet makes no new KOT;
--   * the same dishes punched on two tablets within 2 minutes (token 58) are marked
--     on the second KOT (kots.duplicate_of), so the kitchen checks before cooking;
--   * cancelling the bill cancels its kitchen order (dishes not started are shown
--     to the kitchen as cancelled), and the stock goes back with the bill as before.
-- Stock is still taken by the bill only (order items take none). A KOT that cannot
-- be made never stops the bill: it is logged and skipped.
--
-- Per outlet: only where "Send dishes on bills to the kitchen screen" is on
-- (outlets.bill_kot; see below for the default). Also "Pay later" for a café
-- counter: an unpaid bill is credit to the business's "Pay at the counter" customer.
--
-- Additive: new columns (defaulted or nullable), internal functions, triggers.
-- Bills from the live till (no meta.kot) are untouched.

alter table public.orders add column if not exists pos_invoice_id uuid references public.sales_invoices (id) on delete set null;
comment on column public.orders.pos_invoice_id is 'Kitchen order made from this billing-screen bill (wave 3, meta.kot). Null for every other order.';
create unique index if not exists orders_pos_invoice_key on public.orders (pos_invoice_id) where pos_invoice_id is not null;

alter table public.kots add column if not exists bill_number text;
alter table public.kots add column if not exists duplicate_of uuid references public.kots (id) on delete set null;
comment on column public.kots.bill_number is 'The bill this KOT came from (billing screen), as printed on it.';
comment on column public.kots.duplicate_of is 'Another tablet sent the same dishes within 2 minutes: possibly the same order punched twice.';
create index if not exists kots_duplicate_of_idx on public.kots (duplicate_of) where duplicate_of is not null;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'kots_bill_number_check') then
    alter table public.kots add constraint kots_bill_number_check
      check (bill_number is null or length(bill_number) between 1 and 40);
  end if;
end;
$$;

-- ── The outlet's switch: "Send dishes on bills to the kitchen screen" ──────────
-- Off by default, so nothing changes for an outlet that does not use the kitchen.
-- On for cafés that sent KOTs from the Orders screen in the last 30 days, and for
-- every café outlet created (or a shop turned into a café) from now on.
alter table public.outlets add column if not exists bill_kot boolean not null default false;
comment on column public.outlets.bill_kot is 'Café counter: dishes on a billing-screen bill go to the kitchen screen as a KOT (wave 3, D20).';

update public.outlets o set bill_kot = true
where o.kind = 'restaurant' and not o.bill_kot
  and exists (select 1 from public.kots k
              where k.outlet_id = o.id and k.bill_number is null and k.created_at > now() - interval '30 days');

create or replace function public.default_outlet_bill_kot()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.kind = 'restaurant' and (tg_op = 'INSERT' or old.kind is distinct from 'restaurant') then
    new.bill_kot := true;
  end if;
  return new;
end;
$$;
revoke execute on function public.default_outlet_bill_kot() from public, anon, authenticated;
drop trigger if exists outlets_bill_kot_default on public.outlets;
create trigger outlets_bill_kot_default before insert or update of kind on public.outlets
  for each row execute function public.default_outlet_bill_kot();

-- ── "Pay later": a bill saved unpaid at the café counter (D20, Aman's K2-0212) ──
-- A bill must be paid in full or put on a customer's account (credit). A guest who
-- pays at pickup has no account, so each café business gets one customer for it,
-- "Pay at the counter (walk-in)": an unpaid counter bill is credit to it, listed with
-- the money owed, and collected with the bill's "Record payment" (or cancelled).
-- Made only for businesses whose outlet sends bills to the kitchen (bill_kot on).
alter table public.customers add column if not exists pay_later boolean not null default false;
comment on column public.customers.pay_later is 'The business''s "Pay at the counter (walk-in)" customer for café bills saved unpaid (wave 3).';
create unique index if not exists customers_one_pay_later on public.customers (business_id) where pay_later;

-- Guests, segments and offers (guest_rollup feeds them all) leave it out: it is not a
-- guest. Re-created from 20261208000400_guests.sql with that one filter added.
create or replace function public.guest_rollup(p_business_id uuid, p_outlet_ids uuid[], p_today date)
returns table (
  customer_id uuid,
  name text,
  phone text,
  whatsapp_opt_in boolean,
  marketing_opt_in boolean,
  birthday date,
  visits integer,
  spend_paise bigint,
  first_visit date,
  last_visit date,
  visits_60 integer,
  spend_30_paise bigint
)
language sql
stable
set search_path = public, pg_temp
as $$
  with ob as (
    -- Bills settled from a restaurant order: the order they belong to.
    select distinct on (b.invoice_id) b.invoice_id, b.order_id
    from public.order_bills b
    where b.business_id = p_business_id and b.invoice_id is not null
    order by b.invoice_id, b.order_id
  ),
  visit as (
    -- One row per visit: a bill, or all the split bills of one order.
    select i.customer_id as cid,
           min(i.invoice_date) as d,
           sum(i.total_paise)::bigint as total
    from public.sales_invoices i
    left join ob on ob.invoice_id = i.id
    where i.business_id = p_business_id
      and i.status = 'posted'
      and i.customer_id is not null
      and i.outlet_id = any (p_outlet_ids)
    group by i.customer_id, coalesce(ob.order_id, i.id)
  ),
  v as (
    select x.cid,
           count(*)::int as visits,
           sum(x.total)::bigint as spend_paise,
           min(x.d) as first_visit,
           max(x.d) as last_visit,
           (count(*) filter (where x.d > p_today - 60))::int as visits_60,
           coalesce(sum(x.total) filter (where x.d > p_today - 30), 0)::bigint as spend_30_paise
    from visit x
    group by x.cid
  )
  select c.id, c.name, c.phone, c.whatsapp_opt_in, c.marketing_opt_in, c.birthday,
         coalesce(v.visits, 0), coalesce(v.spend_paise, 0)::bigint, v.first_visit, v.last_visit,
         coalesce(v.visits_60, 0), coalesce(v.spend_30_paise, 0)::bigint
  from public.customers c
  left join v on v.cid = c.id
  where c.business_id = p_business_id
    and not c.pay_later; -- wave 3: the "Pay at the counter" customer is not a guest
$$;

create or replace function public.ensure_pay_later_customer(p_business_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
begin
  select id into v_id from public.customers where business_id = p_business_id and pay_later;
  if v_id is null then
    insert into public.customers (business_id, name, notes, pay_later)
    values (p_business_id, 'Pay at the counter (walk-in)',
            'Café bills saved unpaid at the counter (pay at pickup). Collect with "Record payment" on the bill.', true)
    on conflict (business_id) where pay_later do nothing
    returning id into v_id;
    if v_id is null then
      select id into v_id from public.customers where business_id = p_business_id and pay_later;
    end if;
  end if;
  return v_id;
end;
$$;
revoke execute on function public.ensure_pay_later_customer(uuid) from public, anon, authenticated;

create or replace function public.outlet_bill_kot_pay_later()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.ensure_pay_later_customer(new.business_id);
  return null;
exception when others then
  raise warning 'Pay-later customer not made for business %: %', new.business_id, sqlerrm;
  return null;
end;
$$;
revoke execute on function public.outlet_bill_kot_pay_later() from public, anon, authenticated;
drop trigger if exists outlets_bill_kot_pay_later on public.outlets;
create trigger outlets_bill_kot_pay_later after insert or update of bill_kot, kind on public.outlets
  for each row when (new.bill_kot) execute function public.outlet_bill_kot_pay_later();

select public.ensure_pay_later_customer(b.id)
from (select distinct o.business_id as id from public.outlets o where o.bill_kot) b;

-- The owner turns the switch on or off (Settings → Restaurant and café).
create or replace function public.set_outlet_bill_kot(p_outlet_id uuid, p_on boolean)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id for update;
  if not found or not public.has_perm(v_outlet.business_id, 'settings.manage') then
    raise exception 'You are not allowed to change this outlet' using errcode = '42501';
  end if;
  if p_on is null then
    raise exception 'Say on or off' using hint = 'invalid';
  end if;
  if p_on and v_outlet.kind <> 'restaurant' then
    raise exception 'Turn on restaurant mode for this outlet first' using hint = 'not_restaurant';
  end if;
  if v_outlet.bill_kot = p_on then
    return;
  end if;
  update public.outlets set bill_kot = p_on where id = p_outlet_id;
  perform public.write_audit(v_outlet.business_id, auth.uid(), 'settings.bill_kot', 'outlets', p_outlet_id,
    jsonb_build_object('bill_kot', v_outlet.bill_kot), jsonb_build_object('bill_kot', p_on));
end;
$$;
revoke execute on function public.set_outlet_bill_kot(uuid, boolean) from public, anon;
grant execute on function public.set_outlet_bill_kot(uuid, boolean) to authenticated;

-- The till's "Pay later" customer, for anyone billing at a café outlet with the switch on
-- (cashiers often cannot list customers). Null when the outlet does not use it.
create or replace function public.pay_later_customer(p_outlet_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
  v_customer public.customers;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found or not public.has_perm(v_outlet.business_id, 'sales.create') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not v_outlet.bill_kot or v_outlet.kind <> 'restaurant' then
    return null;
  end if;
  select * into v_customer from public.customers where business_id = v_outlet.business_id and pay_later;
  if not found then
    return null;
  end if;
  return jsonb_build_object('id', v_customer.id, 'name', v_customer.name);
end;
$$;
revoke execute on function public.pay_later_customer(uuid) from public, anon;
grant execute on function public.pay_later_customer(uuid) to authenticated;

-- The kitchen order of one bill. Internal: called by the trigger below only.
-- Returns the order id, or null when there is nothing for the kitchen.
create or replace function public.make_bill_kot(p_invoice_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv public.sales_invoices;
  v_outlet public.outlets;
  v_k jsonb;
  v_at timestamptz;
  v_made timestamptz;
  v_order public.orders;
  v_kot public.kots;
  v_offline boolean;
  v_count integer := 0;
  v_dup uuid;
  r record;
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id;
  if not found or v_inv.status <> 'posted' or v_inv.meta is null or jsonb_typeof(v_inv.meta -> 'kot') is distinct from 'object' then
    return null;
  end if;
  v_k := v_inv.meta -> 'kot';
  select * into v_outlet from public.outlets where id = v_inv.outlet_id and business_id = v_inv.business_id;
  -- Only where the owner sends bills to the kitchen (Settings → Restaurant and café).
  if not found or v_outlet.kind <> 'restaurant' or not v_outlet.bill_kot then
    return null;
  end if;

  perform pg_advisory_xact_lock(hashtextextended('bill_kot:' || p_invoice_id::text, 0));
  if exists (select 1 from public.orders o where o.pos_invoice_id = p_invoice_id) then
    return null;
  end if;
  -- "Change buyer" reissues the same lines (corrections copy the meta): the food was
  -- ordered once, so the kitchen order moves to the new bill instead of a second KOT.
  if v_inv.meta ? 'reissue_of' then
    update public.orders o set pos_invoice_id = p_invoice_id
    where o.pos_invoice_id::text = v_inv.meta ->> 'reissue_of' and o.business_id = v_inv.business_id
    returning o.id into v_dup;
    return v_dup;
  end if;
  if not exists (
    select 1 from public.sales_invoice_items i
    join public.products p on p.id = i.product_id and p.business_id = v_inv.business_id
    left join public.products pp on pp.id = p.variant_of
    where i.invoice_id = p_invoice_id and (p.is_menu_item or coalesce(pp.is_menu_item, false))
  ) then
    return null;
  end if;

  -- When it was punched: the tablet's time (an offline bill syncs later), never in
  -- the future, at most 2 days back; else when the bill was saved.
  v_offline := v_inv.source = 'pos_offline';
  begin
    v_at := case when coalesce(v_k ->> 'at', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' then (v_k ->> 'at')::timestamptz end;
  exception when others then
    v_at := null;
  end;
  begin
    v_made := case when coalesce(v_inv.meta #>> '{offline,made_at}', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                   then (v_inv.meta #>> '{offline,made_at}')::timestamptz end;
  exception when others then
    v_made := null;
  end;
  v_at := least(coalesce(v_at, v_made, v_inv.created_at), now());
  if v_at < now() - interval '2 days' then
    v_at := least(v_inv.created_at, now());
  end if;

  insert into public.orders (business_id, outlet_id, order_date, order_no, order_type, channel, status,
                             customer_id, customer_name, note, billed_at, settled_at, client_uuid, created_by, created_at,
                             pos_invoice_id, offline_ref)
  values (v_inv.business_id, v_outlet.id, public.ist_today(), public.next_restaurant_number(v_outlet.id, 'order'),
          'takeaway', 'counter', 'settled', v_inv.customer_id,
          nullif(left(trim(coalesce(v_k ->> 'name', v_inv.customer_name, '')), 100), ''),
          nullif(left(trim(coalesce(v_k ->> 'note', '')), 300), ''),
          v_at, v_at, gen_random_uuid(), v_inv.created_by, v_at, p_invoice_id,
          case when v_offline then left(v_inv.invoice_number, 40) end)
  returning * into v_order;

  insert into public.kots (business_id, outlet_id, order_id, kot_date, kot_no, created_by, created_at, printed_at,
                           offline_label, bill_number)
  values (v_order.business_id, v_outlet.id, v_order.id, public.ist_today(), public.next_restaurant_number(v_outlet.id, 'kot'),
          v_inv.created_by, v_at, case when coalesce(v_k ->> 'printed', '') = 'true' then v_at end,
          case when v_offline then left(v_inv.invoice_number, 40) end, left(v_inv.invoice_number, 40))
  returning * into v_kot;

  for r in
    select i.product_id, i.unit_price_paise, i.price_includes_tax, i.gst_rate, i.cess_rate, i.hsn_code, i.unit_code,
           i.quantity, i.meta, p.name, p.variant_label, pp.name as parent_name, coalesce(p.station_id, pp.station_id) as station_id
    from public.sales_invoice_items i
    join public.products p on p.id = i.product_id and p.business_id = v_inv.business_id
    left join public.products pp on pp.id = p.variant_of
    where i.invoice_id = p_invoice_id and (p.is_menu_item or coalesce(pp.is_menu_item, false))
    order by i.line_no
  loop
    -- list_price_paise = the billed price: the bill is already priced, no happy-hour re-pricing here.
    insert into public.order_items (order_id, business_id, outlet_id, product_id, name, variant_label,
                                    unit_price_paise, list_price_paise, price_includes_tax, gst_rate, cess_rate, hsn_code, unit_code,
                                    quantity, modifiers, note, station_id, status, kot_id, sent_at, bill_no, created_by, created_at)
    values (v_order.id, v_order.business_id, v_order.outlet_id, r.product_id,
            left(coalesce(r.parent_name, r.name), 200), case when r.parent_name is not null then r.variant_label end,
            r.unit_price_paise, r.unit_price_paise, r.price_includes_tax, r.gst_rate, r.cess_rate, r.hsn_code, r.unit_code,
            r.quantity, '[]'::jsonb,
            nullif(left(trim(case when jsonb_typeof(r.meta -> 'note') = 'string' then r.meta ->> 'note' else '' end), 200), ''),
            r.station_id, 'sent', v_kot.id, v_at, 1, v_inv.created_by, v_at);
    v_count := v_count + 1;
  end loop;

  -- Token 58 punched on two tablets: the same dishes, within 2 minutes, from another
  -- tablet or another person, on a bill that still stands. The kitchen is told.
  select k.id into v_dup
  from public.kots k
  join public.orders o on o.id = k.order_id
  join public.sales_invoices oi on oi.id = o.pos_invoice_id
  where k.outlet_id = v_outlet.id and k.id <> v_kot.id and k.order_id <> v_order.id
    and k.kot_date >= public.ist_today() - 1
    and abs(extract(epoch from (k.created_at - v_at))) <= 120
    and o.status <> 'cancelled' and oi.status = 'posted'
    and (oi.pos_device_id is distinct from v_inv.pos_device_id or oi.created_by is distinct from v_inv.created_by)
    and (select jsonb_agg(jsonb_build_array(i.product_id, i.quantity) order by i.product_id, i.quantity)
         from public.order_items i where i.kot_id = k.id and i.status <> 'void')
      = (select jsonb_agg(jsonb_build_array(i.product_id, i.quantity) order by i.product_id, i.quantity)
         from public.order_items i where i.kot_id = v_kot.id)
  order by abs(extract(epoch from (k.created_at - v_at))), k.created_at
  limit 1;
  if v_dup is not null then
    update public.kots set duplicate_of = v_dup where id = v_kot.id;
  end if;

  perform public.write_audit(v_order.business_id, v_inv.created_by, 'order.bill_kot', 'kots', v_kot.id, null,
    jsonb_build_object('invoice_id', p_invoice_id, 'invoice_number', v_inv.invoice_number, 'order_no', v_order.order_no,
                       'kot_no', v_kot.kot_no, 'items', v_count, 'taken_at', v_at, 'duplicate_of', v_dup));
  return v_order.id;
end;
$$;

revoke execute on function public.make_bill_kot(uuid) from public, anon, authenticated;

-- Runs when the bill's transaction commits (deferred), so every line of the bill is
-- there. A failure is logged and never undoes the bill.
create or replace function public.bill_kot_on_insert()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  begin
    perform public.make_bill_kot(new.id);
  exception when others then
    raise warning 'KOT for bill % was not made: %', new.id, sqlerrm;
    begin
      perform public.write_audit(new.business_id, new.created_by, 'order.bill_kot_failed', 'sales_invoices', new.id, null,
        jsonb_build_object('invoice_number', new.invoice_number, 'error', left(sqlerrm, 300)));
    exception when others then
      null;
    end;
  end;
  return null;
end;
$$;

revoke execute on function public.bill_kot_on_insert() from public, anon, authenticated;

drop trigger if exists sales_invoices_bill_kot on public.sales_invoices;
create constraint trigger sales_invoices_bill_kot
  after insert on public.sales_invoices
  deferrable initially deferred
  for each row when (new.meta is not null and new.meta ? 'kot')
  execute function public.bill_kot_on_insert();

-- A cancelled bill (a duplicate order, a mistake): its kitchen order is cancelled too.
-- Dishes the kitchen has not started show as cancelled on the kitchen screen.
create or replace function public.bill_kot_on_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
  v_reason text := left('Bill ' || new.invoice_number || ' cancelled'
                        || coalesce(' (' || nullif(trim(new.cancel_reason), '') || ')', ''), 200);
begin
  -- "Change buyer" cancels the bill to issue it again: the food stays ordered (the order moves to the new bill).
  if coalesce(new.cancel_reason, '') like '%buyer changed, reissued as %' then
    return null;
  end if;
  select * into v_order from public.orders where pos_invoice_id = new.id and status <> 'cancelled' for update;
  if not found then
    return null;
  end if;
  update public.order_items
  set status = 'void', void_reason = left('Order cancelled: ' || v_reason, 200), voided_by = new.cancelled_by, voided_at = now()
  where order_id = v_order.id and status in ('new', 'sent');
  update public.orders
  set status = 'cancelled', cancelled_at = now(), cancelled_by = new.cancelled_by, cancel_reason = v_reason
  where id = v_order.id;
  return null;
exception when others then
  raise warning 'Kitchen order of bill % was not cancelled: %', new.id, sqlerrm;
  return null;
end;
$$;

revoke execute on function public.bill_kot_on_cancel() from public, anon, authenticated;

drop trigger if exists sales_invoices_bill_kot_cancel on public.sales_invoices;
create trigger sales_invoices_bill_kot_cancel after update of status on public.sales_invoices
  for each row when (old.status = 'posted' and new.status = 'cancelled')
  execute function public.bill_kot_on_cancel();
