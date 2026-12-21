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
-- Additive: two nullable columns, one internal function, two triggers. Bills from
-- the live till (no meta.kot) are untouched.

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
  if not found or v_outlet.kind <> 'restaurant' then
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
