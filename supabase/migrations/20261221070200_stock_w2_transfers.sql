-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 stock 3/6 · Outlet transfers: delivery challan or tax invoice
-- by GSTIN, in transit, receive / accept at the other end
-- ════════════════════════════════════════════════════════════════════════════
-- D21 (central kitchen to two states), D29 (bakery to its counters), D14.
--
-- * Same GSTIN (two outlets of one registration): a DELIVERY CHALLAN, no tax.
--   dispatch_stock_transfer(): stock leaves the sending outlet now (transfer_out)
--   and is IN TRANSIT until the other outlet receives it. The challan carries
--   the value at cost (product_costs) and an optional vehicle number. Its date
--   may be up to 7 days back (goods sent last night, entered this morning).
--   "Received already" (p.receive_now) receives it in the same call.
-- * Another GSTIN (a "distinct person", e.g. another state): a TAX INVOICE.
--   The app posts it as a normal B2B bill to the other outlet's GSTIN through
--   the usual sale pipeline (so it is numbered, taxed — IGST across states —
--   and reported in GSTR-1 like any bill), at the transfer price (cost + x % or
--   the market value), with bill meta {"stock_transfer": {"to_outlet_id": …}}.
--   Triggers on sales_invoices / sales_invoice_items then open the in-transit
--   transfer linked to that bill (stock already left through the sale).
--   Cancelling the bill cancels a transfer still in transit; once the goods are
--   received the bill can no longer be cancelled (make a credit note).
-- * receive_stock_transfer(): the other outlet types what arrived per line; the
--   rest is recorded as damaged / short in transit (it never enters their
--   stock). Stock arrives (transfer_in) for what was accepted.
-- * cancel_stock_transfer() is re-created: it reverses the movements the
--   transfer really made (so an in-transit challan just goes back), and refuses
--   a tax-invoice transfer (cancel its bill instead).
-- Old instant transfers (post_stock_transfer) are untouched and keep working:
-- they are doc_kind 'move', not in transit.
-- Additive: new columns (defaulted / nullable), one table, guard re-created with
-- the same rules plus the receive fields.

alter table public.stock_transfers
  add column if not exists doc_kind text not null default 'move',
  add column if not exists in_transit boolean not null default false,
  add column if not exists dispatched_on date,
  add column if not exists received_at timestamptz,
  add column if not exists received_by uuid references auth.users (id) on delete set null,
  add column if not exists receive_note text,
  add column if not exists sales_invoice_id uuid references public.sales_invoices (id) on delete restrict,
  add column if not exists vehicle_no text,
  add column if not exists from_gstin text,
  add column if not exists to_gstin text;
alter table public.stock_transfers drop constraint if exists stock_transfers_doc_kind_check;
alter table public.stock_transfers add constraint stock_transfers_doc_kind_check check (doc_kind in ('move', 'challan', 'tax_invoice'));
alter table public.stock_transfers drop constraint if exists stock_transfers_vehicle_check;
alter table public.stock_transfers add constraint stock_transfers_vehicle_check check (vehicle_no is null or length(vehicle_no) <= 20);
alter table public.stock_transfers drop constraint if exists stock_transfers_receive_note_check;
alter table public.stock_transfers add constraint stock_transfers_receive_note_check check (receive_note is null or length(receive_note) <= 300);
create unique index if not exists stock_transfers_invoice_uniq on public.stock_transfers (sales_invoice_id) where sales_invoice_id is not null;
create index if not exists stock_transfers_transit_idx on public.stock_transfers (to_outlet_id) where in_transit and status = 'posted';
create index if not exists stock_transfers_received_by_idx on public.stock_transfers (received_by) where received_by is not null;

-- Value per unit on the document (cost for a challan, transfer price before GST for an invoice) and its GST rate.
alter table public.stock_transfer_items
  add column if not exists rate_paise bigint,
  add column if not exists gst_rate numeric(5,2);
alter table public.stock_transfer_items drop constraint if exists stock_transfer_items_rate_check;
alter table public.stock_transfer_items add constraint stock_transfer_items_rate_check check (rate_paise is null or rate_paise >= 0);

create table public.stock_transfer_receipts (
  id             uuid primary key default gen_random_uuid(),
  transfer_id    uuid not null references public.stock_transfers (id) on delete cascade,
  business_id    uuid not null references public.businesses (id) on delete cascade,
  item_id        uuid not null unique references public.stock_transfer_items (id) on delete cascade,
  product_id     uuid not null references public.products (id) on delete restrict,
  received_qty   numeric(12,3) not null check (received_qty >= 0),
  -- Broken, spoilt, refused or missing on the way: never entered the receiving outlet's stock.
  damaged_qty    numeric(12,3) not null default 0 check (damaged_qty >= 0),
  reason         text check (reason is null or reason in ('damaged', 'spoilt', 'short', 'rejected')),
  note           text check (note is null or length(note) <= 200),
  created_by     uuid references auth.users (id) on delete set null,
  created_at     timestamptz not null default now()
);
create index stock_transfer_receipts_transfer_idx on public.stock_transfer_receipts (transfer_id);
create index stock_transfer_receipts_business_idx on public.stock_transfer_receipts (business_id, created_at desc);
create index stock_transfer_receipts_product_idx on public.stock_transfer_receipts (product_id);
create trigger stock_transfer_receipts_immutable before update or delete on public.stock_transfer_receipts
  for each row execute function public.forbid_change();
alter table public.stock_transfer_receipts enable row level security;
create policy stock_transfer_receipts_select on public.stock_transfer_receipts for select to authenticated
  using (exists (select 1 from public.stock_transfers t where t.id = transfer_id));
revoke all on public.stock_transfer_receipts from public, anon, authenticated;
grant select on public.stock_transfer_receipts to authenticated;
grant all on public.stock_transfer_receipts to service_role;

-- ── Guard: same rules, plus receiving (once) ────────────────────────────────
create or replace function public.guard_stock_transfers()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_mutable text[] := array['status', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'updated_at',
                            'in_transit', 'received_at', 'received_by', 'receive_note'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'A stock transfer cannot be deleted. Cancel it instead.';
    end if;
    return old;
  end if;

  if tg_op = 'INSERT' then
    if new.status <> 'posted' then
      raise exception 'A new stock transfer must be posted';
    end if;
    if not exists (select 1 from public.outlets o where o.id = new.from_outlet_id and o.business_id = new.business_id)
       or not exists (select 1 from public.outlets o where o.id = new.to_outlet_id and o.business_id = new.business_id) then
      raise exception 'Outlet does not belong to this business';
    end if;
    return new;
  end if;

  if old.status = 'cancelled' then
    raise exception 'A cancelled stock transfer cannot be changed';
  end if;
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception 'A posted stock transfer cannot be edited. Cancel it and make a new one.';
  end if;
  if new.in_transit and not old.in_transit then
    raise exception 'A received transfer cannot go back in transit';
  end if;
  if old.received_at is not null and (new.received_at is distinct from old.received_at
                                      or new.received_by is distinct from old.received_by
                                      or new.receive_note is distinct from old.receive_note) then
    raise exception 'This transfer was already received';
  end if;
  return new;
end;
$$;

-- The GSTIN an outlet bills under (its own, else the business's).
create or replace function public.outlet_gstin(p_outlet_id uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(o.gstin, b.gstin) from public.outlets o join public.businesses b on b.id = o.business_id where o.id = p_outlet_id;
$$;
revoke execute on function public.outlet_gstin(uuid) from public, anon, authenticated;

-- ── Dispatch a delivery challan (same GSTIN) ────────────────────────────────
-- p: {client_uuid, from_outlet_id, to_outlet_id, note?, vehicle_no?, dispatched_on?, receive_now?,
--     items: [{product_id, quantity}]}
-- Returns {id, transfer_no, in_transit, value_paise}. Safe to retry with the same client_uuid.
create or replace function public.dispatch_stock_transfer(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_client uuid;
  v_from public.outlets;
  v_to public.outlets;
  v_transfer public.stock_transfers;
  v_items jsonb;
  v_item jsonb;
  v_line integer := 0;
  v_product public.products;
  v_qty_text text;
  v_qty numeric;
  v_no integer;
  v_note text;
  v_vehicle text;
  v_date date;
  v_receive boolean := coalesce((p ->> 'receive_now')::boolean, false);
  v_row record;
  v_lines jsonb;
  v_value bigint;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to send' using hint = 'invalid';
  end if;
  select * into v_from from public.outlets where id = nullif(p ->> 'from_outlet_id', '')::uuid;
  if not found or not public.has_perm(v_from.business_id, 'inventory.adjust') or not public.can_access_outlet(v_from.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_to from public.outlets where id = nullif(p ->> 'to_outlet_id', '')::uuid;
  -- The sender need not work at the receiving outlet (the kitchen sends to the counters).
  if not found or v_to.business_id <> v_from.business_id then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_receive and not public.can_access_outlet(v_to.id) then
    raise exception 'Only someone at % can say it was received', v_to.name using hint = 'receive_elsewhere';
  end if;

  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('post_stock_transfer:' || v_client::text, 0));
  select * into v_transfer from public.stock_transfers where client_uuid = v_client;
  if found then
    if v_transfer.business_id <> v_from.business_id or v_transfer.from_outlet_id <> v_from.id or v_transfer.to_outlet_id <> v_to.id then
      raise exception 'This request was already used for another transfer. Refresh the page and try again.' using hint = 'invalid';
    end if;
    return jsonb_build_object('id', v_transfer.id, 'transfer_no', v_transfer.transfer_no, 'in_transit', v_transfer.in_transit,
                              'value_paise', (select coalesce(sum(round(i.quantity * coalesce(i.rate_paise, 0))), 0)::bigint
                                              from public.stock_transfer_items i where i.transfer_id = v_transfer.id));
  end if;

  if v_from.id = v_to.id then
    raise exception 'Pick two different outlets' using hint = 'same_outlet';
  end if;
  if not v_from.is_active or not v_to.is_active then
    raise exception 'Both outlets must be active' using hint = 'outlet_inactive';
  end if;
  if coalesce(public.outlet_gstin(v_from.id), '') <> coalesce(public.outlet_gstin(v_to.id), '') then
    raise exception '% bills under another GSTIN. Send it on a tax invoice (Transfer → Tax invoice).', v_to.name
      using hint = 'needs_tax_invoice';
  end if;
  v_items := p -> 'items';
  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Add at least one item to send' using hint = 'no_items';
  end if;
  if jsonb_array_length(v_items) > 200 then
    raise exception 'A transfer can have at most 200 items. Split it into two.' using hint = 'too_many_items';
  end if;
  v_note := nullif(trim(coalesce(p ->> 'note', '')), '');
  if v_note is not null and length(v_note) > 300 then
    raise exception 'Keep the note under 300 letters' using hint = 'invalid';
  end if;
  v_vehicle := nullif(upper(trim(coalesce(p ->> 'vehicle_no', ''))), '');
  if v_vehicle is not null and length(v_vehicle) > 20 then
    raise exception 'The vehicle number is too long' using hint = 'invalid';
  end if;
  begin
    v_date := coalesce(nullif(p ->> 'dispatched_on', '')::date, public.ist_today());
  exception when others then
    raise exception 'The date is not valid' using hint = 'invalid';
  end;
  if v_date > public.ist_today() then
    raise exception 'The date cannot be in the future' using hint = 'invalid';
  end if;
  if v_date < public.ist_today() - 7 then
    raise exception 'A challan can be dated at most 7 days back' using hint = 'invalid';
  end if;

  insert into public.stock_transfer_counters as c (business_id, last_value)
  values (v_from.business_id, 1)
  on conflict (business_id) do update set last_value = c.last_value + 1
  returning c.last_value into v_no;

  insert into public.stock_transfers (business_id, transfer_no, from_outlet_id, to_outlet_id, from_outlet_name,
                                      to_outlet_name, status, note, client_uuid, created_by, doc_kind, in_transit,
                                      dispatched_on, vehicle_no, from_gstin, to_gstin)
  values (v_from.business_id, v_no, v_from.id, v_to.id, v_from.name, v_to.name, 'posted', v_note, v_client, v_user,
          'challan', true, v_date, v_vehicle, public.outlet_gstin(v_from.id), public.outlet_gstin(v_to.id))
  returning * into v_transfer;

  for v_item in select value from jsonb_array_elements(v_items) loop
    v_line := v_line + 1;
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'Line % is not valid', v_line using hint = 'invalid';
    end if;
    select * into v_product from public.products
    where id = nullif(v_item ->> 'product_id', '')::uuid and business_id = v_from.business_id;
    if not found then
      raise exception 'Line %: product not found', v_line using hint = 'invalid';
    end if;
    if not v_product.track_inventory then
      raise exception 'Stock is not tracked for "%". Turn on stock tracking for it first.', v_product.name using hint = 'not_tracked';
    end if;
    v_qty_text := trim(coalesce(v_item ->> 'quantity', ''));
    v_qty := null;
    if v_qty_text ~ '^[0-9]{1,9}(\.[0-9]{1,3})?$' then
      v_qty := v_qty_text::numeric;
    end if;
    if v_qty is null or v_qty <= 0 then
      raise exception 'Enter a quantity greater than zero for "%" (up to 3 decimals)', v_product.name using hint = 'invalid_quantity';
    end if;
    if exists (select 1 from public.stock_transfer_items i where i.transfer_id = v_transfer.id and i.product_id = v_product.id) then
      raise exception '"%" is listed twice. Put the full quantity on one line.', v_product.name using hint = 'duplicate_item';
    end if;
    insert into public.stock_transfer_items (transfer_id, business_id, line_no, product_id, product_name, quantity, unit_code,
                                             rate_paise, gst_rate)
    values (v_transfer.id, v_transfer.business_id, v_line, v_product.id, v_product.name, v_qty, v_product.unit_code,
            (select pc.purchase_price_paise from public.product_costs pc where pc.product_id = v_product.id), v_product.gst_rate);
  end loop;

  -- Out of the sending outlet now (in product order, as every stock writer).
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  select v_transfer.business_id, v_from.id, i.product_id, -i.quantity, 'transfer_out', 'stock_transfers', v_transfer.id,
         format('Challan #%s to %s', v_no, v_to.name), v_user
  from public.stock_transfer_items i where i.transfer_id = v_transfer.id
  order by i.product_id;
  for v_row in select i.product_id, i.quantity from public.stock_transfer_items i where i.transfer_id = v_transfer.id order by i.line_no loop
    perform public.transfer_stock_check(v_transfer.business_id, v_from.id, v_row.product_id, v_row.quantity);
  end loop;

  select coalesce(jsonb_agg(jsonb_build_object('product_id', i.product_id, 'product', i.product_name, 'quantity', i.quantity,
                                               'unit', i.unit_code) order by i.line_no), '[]'::jsonb),
         coalesce(sum(round(i.quantity * coalesce(i.rate_paise, 0))), 0)::bigint
  into v_lines, v_value
  from public.stock_transfer_items i where i.transfer_id = v_transfer.id;

  perform public.write_audit(v_transfer.business_id, v_user, 'stock.transfer_dispatched', 'stock_transfers', v_transfer.id, null,
    jsonb_build_object('transfer_no', v_no, 'doc_kind', 'challan', 'from_outlet_id', v_from.id, 'from', v_from.name,
                       'to_outlet_id', v_to.id, 'to', v_to.name, 'note', v_note, 'vehicle_no', v_vehicle,
                       'dispatched_on', v_date, 'value_paise', v_value, 'items', v_lines));

  if v_receive then
    perform public.receive_stock_transfer(jsonb_build_object('transfer_id', v_transfer.id, 'note', 'Received when sent'));
  end if;

  return jsonb_build_object('id', v_transfer.id, 'transfer_no', v_no, 'in_transit', not v_receive, 'value_paise', v_value);
end;
$$;

-- ── Receive at the other outlet ─────────────────────────────────────────────
-- p: {transfer_id, note?, items?: [{item_id, received, reason?, note?}]}   no items = everything arrived
create or replace function public.receive_stock_transfer(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_transfer public.stock_transfers;
  v_item public.stock_transfer_items;
  v_req jsonb;
  v_text text;
  v_got numeric;
  v_reason text;
  v_note text;
  v_line_note text;
  v_short numeric := 0;
  v_lines jsonb;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to receive' using hint = 'invalid';
  end if;
  select * into v_transfer from public.stock_transfers where id = nullif(p ->> 'transfer_id', '')::uuid;
  if not found or not public.can_access_outlet(v_transfer.to_outlet_id)
     or not (public.has_perm(v_transfer.business_id, 'inventory.adjust') or public.has_perm(v_transfer.business_id, 'sales.create')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_transfer from public.stock_transfers where id = v_transfer.id for update;
  if v_transfer.status <> 'posted' then
    raise exception 'This transfer was cancelled' using hint = 'cancelled';
  end if;
  if not v_transfer.in_transit then
    raise exception 'This transfer was already received' using hint = 'already_received';
  end if;
  v_note := nullif(trim(coalesce(p ->> 'note', '')), '');
  if v_note is not null and length(v_note) > 300 then
    raise exception 'Keep the note under 300 letters' using hint = 'invalid';
  end if;
  if p ? 'items' and jsonb_typeof(p -> 'items') <> 'array' then
    raise exception 'The items are not valid' using hint = 'invalid';
  end if;

  for v_item in select * from public.stock_transfer_items i where i.transfer_id = v_transfer.id order by i.line_no loop
    select value into v_req from jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) as x(value)
    where x.value ->> 'item_id' = v_item.id::text limit 1;
    v_got := v_item.quantity;
    v_reason := null;
    v_line_note := null;
    if v_req is not null then
      v_text := trim(coalesce(v_req ->> 'received', ''));
      if v_text !~ '^[0-9]{1,9}(\.[0-9]{1,3})?$' then
        raise exception 'Enter how many "%" arrived (0 or more, up to 3 decimals)', v_item.product_name using hint = 'invalid_quantity';
      end if;
      v_got := v_text::numeric;
      if v_got > v_item.quantity then
        raise exception 'Only % % of "%" were sent', trim_scale(v_item.quantity), v_item.unit_code, v_item.product_name
          using hint = 'too_many';
      end if;
      v_reason := nullif(trim(coalesce(v_req ->> 'reason', '')), '');
      if v_reason is not null and v_reason not in ('damaged', 'spoilt', 'short', 'rejected') then
        raise exception 'Pick what happened to the rest of "%"', v_item.product_name using hint = 'invalid';
      end if;
      v_line_note := nullif(left(trim(coalesce(v_req ->> 'note', '')), 200), '');
    end if;
    if v_got < v_item.quantity then
      v_reason := coalesce(v_reason, 'damaged');
      v_short := v_short + (v_item.quantity - v_got);
    else
      v_reason := null;
    end if;
    insert into public.stock_transfer_receipts (transfer_id, business_id, item_id, product_id, received_qty, damaged_qty,
                                                reason, note, created_by)
    values (v_transfer.id, v_transfer.business_id, v_item.id, v_item.product_id, v_got, v_item.quantity - v_got,
            v_reason, v_line_note, v_user);
  end loop;

  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  select v_transfer.business_id, v_transfer.to_outlet_id, r.product_id, r.received_qty, 'transfer_in', 'stock_transfers',
         v_transfer.id,
         format('%s #%s from %s', case v_transfer.doc_kind when 'tax_invoice' then 'Tax invoice transfer' else 'Challan' end,
                v_transfer.transfer_no, v_transfer.from_outlet_name), v_user
  from public.stock_transfer_receipts r
  where r.transfer_id = v_transfer.id and r.received_qty > 0
  order by r.product_id;

  update public.stock_transfers
  set in_transit = false, received_at = now(), received_by = v_user, receive_note = v_note
  where id = v_transfer.id;

  select coalesce(jsonb_agg(jsonb_build_object('product', i.product_name, 'sent', i.quantity, 'received', r.received_qty,
                                               'damaged', r.damaged_qty, 'reason', r.reason) order by i.line_no), '[]'::jsonb)
  into v_lines
  from public.stock_transfer_receipts r join public.stock_transfer_items i on i.id = r.item_id
  where r.transfer_id = v_transfer.id;
  perform public.write_audit(v_transfer.business_id, v_user, 'stock.transfer_received', 'stock_transfers', v_transfer.id,
    jsonb_build_object('in_transit', true),
    jsonb_build_object('transfer_no', v_transfer.transfer_no, 'to', v_transfer.to_outlet_name, 'note', v_note, 'items', v_lines));

  return jsonb_build_object('id', v_transfer.id, 'transfer_no', v_transfer.transfer_no, 'not_received', v_short);
end;
$$;

-- ── Cancel: reverse what the transfer really moved ──────────────────────────
create or replace function public.cancel_stock_transfer(p_transfer_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_transfer public.stock_transfers;
  v_reason text := trim(coalesce(p_reason, ''));
  v_row record;
begin
  select * into v_transfer from public.stock_transfers where id = p_transfer_id;
  if not found or not public.has_perm(v_transfer.business_id, 'inventory.adjust')
     or not public.can_access_outlet(v_transfer.from_outlet_id)
     or (not public.can_access_outlet(v_transfer.to_outlet_id) and not v_transfer.in_transit) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_transfer from public.stock_transfers where id = p_transfer_id for update;
  if v_transfer.status = 'cancelled' then
    raise exception 'This transfer is already cancelled' using hint = 'already_cancelled';
  end if;
  if v_transfer.doc_kind = 'tax_invoice' then
    raise exception 'This transfer is a tax invoice. Cancel the bill instead; the transfer is cancelled with it.'
      using hint = 'cancel_the_bill';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Give a reason (at least 3 letters)' using hint = 'reason_required';
  end if;
  if length(v_reason) > 200 then
    raise exception 'Keep the reason under 200 letters' using hint = 'invalid';
  end if;

  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  select v_transfer.business_id, m.outlet_id, m.product_id, -sum(m.quantity_delta),
         case when sum(m.quantity_delta) > 0 then 'transfer_out' else 'transfer_in' end,
         'stock_transfers', v_transfer.id,
         case when m.outlet_id = v_transfer.from_outlet_id
              then format('Cancelled transfer #%s: back from %s', v_transfer.transfer_no, v_transfer.to_outlet_name)
              else format('Cancelled transfer #%s: sent back to %s', v_transfer.transfer_no, v_transfer.from_outlet_name) end,
         v_user
  from public.stock_movements m
  where m.source_table = 'stock_transfers' and m.source_id = v_transfer.id
  group by m.outlet_id, m.product_id
  having sum(m.quantity_delta) <> 0
  order by m.product_id, m.outlet_id;

  -- The receiving outlet gives back what it received: the negative-stock rule there.
  for v_row in
    select r.product_id, r.received_qty from public.stock_transfer_receipts r
    where r.transfer_id = v_transfer.id and r.received_qty > 0
    union all
    select i.product_id, i.quantity from public.stock_transfer_items i
    where i.transfer_id = v_transfer.id and v_transfer.doc_kind = 'move'
  loop
    perform public.transfer_stock_check(v_transfer.business_id, v_transfer.to_outlet_id, v_row.product_id, v_row.received_qty);
  end loop;

  update public.stock_transfers
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_user, cancel_reason = v_reason
  where id = v_transfer.id;

  perform public.write_audit(v_transfer.business_id, v_user, 'stock.transfer_cancelled', 'stock_transfers', v_transfer.id,
    jsonb_build_object('status', 'posted', 'transfer_no', v_transfer.transfer_no, 'in_transit', v_transfer.in_transit),
    jsonb_build_object('status', 'cancelled', 'transfer_no', v_transfer.transfer_no, 'reason', v_reason,
                       'from', v_transfer.from_outlet_name, 'to', v_transfer.to_outlet_name));
end;
$$;

-- ── Tax-invoice transfers: opened by the bill (meta.stock_transfer) ─────────

create or replace function public.transfer_from_invoice()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_spec jsonb := new.meta -> 'stock_transfer';
  v_to public.outlets;
  v_from public.outlets;
  v_no integer;
  v_vehicle text;
  v_note text;
begin
  if v_spec is null or jsonb_typeof(v_spec) <> 'object' then
    return new;
  end if;
  if coalesce(v_spec ->> 'to_outlet_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'The outlet the goods go to is not valid' using hint = 'invalid';
  end if;
  select * into v_to from public.outlets where id = (v_spec ->> 'to_outlet_id')::uuid;
  select * into v_from from public.outlets where id = new.outlet_id;
  if v_to.id is null or v_to.business_id <> new.business_id or v_to.id = new.outlet_id or not v_to.is_active then
    raise exception 'Pick another active outlet of this business to send the goods to' using hint = 'invalid';
  end if;
  if coalesce(public.outlet_gstin(v_to.id), '') = coalesce(public.outlet_gstin(v_from.id), '') then
    raise exception '% bills under the same GSTIN: send it on a delivery challan, not a tax invoice', v_to.name
      using hint = 'needs_challan';
  end if;
  if new.supply_type <> 'b2b' or coalesce(new.customer_gstin, '') <> coalesce(public.outlet_gstin(v_to.id), '') then
    raise exception 'The bill must be made out to %''s GSTIN', v_to.name using hint = 'invalid';
  end if;
  v_vehicle := nullif(upper(left(trim(coalesce(v_spec ->> 'vehicle_no', '')), 20)), '');
  v_note := nullif(left(trim(coalesce(v_spec ->> 'note', '')), 300), '');

  insert into public.stock_transfer_counters as c (business_id, last_value)
  values (new.business_id, 1)
  on conflict (business_id) do update set last_value = c.last_value + 1
  returning c.last_value into v_no;

  insert into public.stock_transfers (business_id, transfer_no, from_outlet_id, to_outlet_id, from_outlet_name,
                                      to_outlet_name, status, note, client_uuid, created_by, doc_kind, in_transit,
                                      dispatched_on, vehicle_no, from_gstin, to_gstin, sales_invoice_id)
  values (new.business_id, v_no, v_from.id, v_to.id, v_from.name, v_to.name, 'posted', v_note, gen_random_uuid(),
          new.created_by, 'tax_invoice', true, new.invoice_date, v_vehicle, public.outlet_gstin(v_from.id),
          public.outlet_gstin(v_to.id), new.id);
  return new;
end;
$$;
revoke execute on function public.transfer_from_invoice() from public, anon, authenticated;
create trigger sales_invoices_stock_transfer after insert on public.sales_invoices
  for each row when (new.meta is not null) execute function public.transfer_from_invoice();

create or replace function public.transfer_item_from_invoice()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_transfer public.stock_transfers;
  v_product public.products;
  v_qty numeric;
begin
  select * into v_transfer from public.stock_transfers where sales_invoice_id = new.invoice_id;
  if not found then
    return new;
  end if;
  select * into v_product from public.products where id = new.product_id;
  if not found or not v_product.track_inventory then
    raise exception 'Only stock items can go on a transfer ("%")', new.description using hint = 'not_tracked';
  end if;
  if exists (select 1 from public.stock_transfer_items i where i.transfer_id = v_transfer.id and i.product_id = v_product.id) then
    raise exception '"%" is listed twice. Put the full quantity on one line.', v_product.name using hint = 'duplicate_item';
  end if;
  v_qty := round(new.quantity * coalesce(new.unit_factor, 1), 3);
  insert into public.stock_transfer_items (transfer_id, business_id, line_no, product_id, product_name, quantity, unit_code,
                                           rate_paise, gst_rate)
  values (v_transfer.id, v_transfer.business_id, new.line_no, v_product.id, v_product.name, v_qty, v_product.unit_code,
          round(new.taxable_paise / v_qty)::bigint, new.gst_rate);
  return new;
end;
$$;
revoke execute on function public.transfer_item_from_invoice() from public, anon, authenticated;
create trigger sales_invoice_items_stock_transfer after insert on public.sales_invoice_items
  for each row when (new.product_id is not null) execute function public.transfer_item_from_invoice();

-- Cancelling the bill of a transfer still on the way cancels the transfer (the bill puts the stock back).
create or replace function public.transfer_on_invoice_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_transfer public.stock_transfers;
begin
  select * into v_transfer from public.stock_transfers where sales_invoice_id = new.id for update;
  if not found or v_transfer.status = 'cancelled' then
    return new;
  end if;
  if not v_transfer.in_transit then
    raise exception '% already received these goods. Make a credit note instead of cancelling the bill.', v_transfer.to_outlet_name
      using hint = 'transfer_received';
  end if;
  update public.stock_transfers
  set status = 'cancelled', cancelled_at = now(), cancelled_by = new.cancelled_by,
      cancel_reason = left('Bill cancelled: ' || coalesce(new.cancel_reason, ''), 200)
  where id = v_transfer.id;
  return new;
end;
$$;
revoke execute on function public.transfer_on_invoice_cancel() from public, anon, authenticated;
create trigger sales_invoices_transfer_cancel after update of status on public.sales_invoices
  for each row when (old.status = 'posted' and new.status = 'cancelled')
  execute function public.transfer_on_invoice_cancel();

revoke execute on function public.dispatch_stock_transfer(jsonb) from public, anon, authenticated;
revoke execute on function public.receive_stock_transfer(jsonb) from public, anon, authenticated;
grant execute on function public.dispatch_stock_transfer(jsonb) to authenticated;
grant execute on function public.receive_stock_transfer(jsonb) to authenticated;
