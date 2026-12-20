-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 stock 2/6 · Pharmacy batch till: the batch sold, its MRP,
-- expired batches blocked, prescriptions
-- ════════════════════════════════════════════════════════════════════════════
-- D09. Until now batch stock was only estimated (oldest batch sold first), the
-- till knew nothing about batches, an expired batch could be sold, and there
-- was nowhere to keep the prescription.
--
-- 1. The batch sold. A POS line of a batch-tracked medicine carries
--    items[i].meta.batch_id (the till picks the first-expiry batch that is not
--    expired; the pharmacist can pick another). An AFTER INSERT trigger on
--    sales_invoice_items checks the batch (same business, product and outlet as
--    the bill) and records the stock taken from it in stock_batch_moves (in the
--    product's own unit: quantity × unit_factor). A cancelled bill and a credit
--    note that puts goods back return them to the same batch; a debit note to
--    the supplier, a batch write-off and a count take them from their batch.
-- 2. Batch stock = received + its own moves; stock that left without naming a
--    batch (an old till, a count) is still taken oldest-first from what is left.
--    batch_stock() keeps its signature; with no moves it gives the same numbers
--    as before.
-- 3. An expired batch (expiry date before the bill date) is refused unless the
--    line carries meta.batch_approval_id: a manager-PIN approval (kind 'other',
--    asked for by the cashier who makes the bill, unused, not expired), which is
--    then used up on this bill. An offline bill is already printed: accepted
--    and written to the audit log instead.
-- 4. Batch MRP. stock_batches.mrp_paise is the printed MRP, for unit_factor of
--    the product's own unit (a strip of 15 tablets). After a GST cut the shop
--    sets a revised MRP per batch (stock_batch_prices). The till charges the
--    lower of the product's price and the batch's MRP (revised when set).
--    SEAM FOR THE GST BUILDER: post_sales_invoice refuses a price other than the
--    list price for a cashier without "override price". batch_price_ok(p_business_id,
--    p_product_id, p_item) returns true when the line's unit_price_paise is that
--    batch price; OR it into the price check next to channel_price_matches().
-- 5. Prescriptions (Schedule H). products.requires_prescription marks the
--    medicines; the bill's meta.prescription {doctor, reg_no, patient, rx_no,
--    photo_path} is kept in sale_prescriptions by an AFTER INSERT trigger on
--    sales_invoices. prescription_register() lists them with the medicines and
--    batches sold on each bill.
--
-- Additive: new tables, one nullable column on products, triggers, functions.
-- post_sales_invoice is NOT touched.

alter table public.products add column if not exists requires_prescription boolean not null default false;
comment on column public.products.requires_prescription is
  'Schedule H / H1 medicine: the till asks for the doctor, registration number and patient.';

-- ── Batch moves ─────────────────────────────────────────────────────────────

create table public.stock_batch_moves (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  outlet_id       uuid not null references public.outlets (id) on delete restrict,
  batch_id        uuid not null references public.stock_batches (id) on delete restrict,
  product_id      uuid not null references public.products (id) on delete restrict,
  -- In the product's own unit (tablets for a medicine sold by the tablet).
  quantity_delta  numeric(12,3) not null check (quantity_delta <> 0),
  kind            text not null check (kind in ('sale', 'sale_cancel', 'sale_return', 'write_off', 'purchase_return',
                                                'purchase_return_cancel', 'count', 'transfer_out', 'transfer_in')),
  source_table    text,
  source_id       uuid,
  source_item_id  uuid,
  note            text check (note is null or length(note) <= 300),
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now()
);
create index stock_batch_moves_batch_idx on public.stock_batch_moves (batch_id);
create index stock_batch_moves_source_idx on public.stock_batch_moves (source_table, source_id);
create index stock_batch_moves_item_idx on public.stock_batch_moves (source_item_id);
create index stock_batch_moves_business_idx on public.stock_batch_moves (business_id, created_at desc);
create index stock_batch_moves_outlet_idx on public.stock_batch_moves (outlet_id);
create index stock_batch_moves_product_idx on public.stock_batch_moves (product_id);
create trigger stock_batch_moves_immutable before update or delete on public.stock_batch_moves
  for each row execute function public.forbid_change();

-- Revised MRP of a batch after a GST cut (old MRP × 105/112), in the same unit as stock_batches.mrp_paise.
create table public.stock_batch_prices (
  batch_id        uuid primary key references public.stock_batches (id) on delete cascade,
  business_id     uuid not null references public.businesses (id) on delete cascade,
  sale_mrp_paise  bigint not null check (sale_mrp_paise >= 0 and sale_mrp_paise <= 99999999999),
  updated_by      uuid references auth.users (id) on delete set null,
  updated_at      timestamptz not null default now()
);
create index stock_batch_prices_business_idx on public.stock_batch_prices (business_id);

create table public.sale_prescriptions (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  outlet_id       uuid not null references public.outlets (id) on delete restrict,
  invoice_id      uuid not null unique references public.sales_invoices (id) on delete cascade,
  doctor_name     text check (doctor_name is null or length(doctor_name) <= 120),
  doctor_reg_no   text check (doctor_reg_no is null or length(doctor_reg_no) <= 40),
  patient_name    text check (patient_name is null or length(patient_name) <= 120),
  rx_no           text check (rx_no is null or length(rx_no) <= 40),
  photo_path      text check (photo_path is null or length(photo_path) <= 300),
  created_at      timestamptz not null default now()
);
create index sale_prescriptions_business_idx on public.sale_prescriptions (business_id, created_at desc);
create index sale_prescriptions_outlet_idx on public.sale_prescriptions (outlet_id);
create trigger sale_prescriptions_immutable before update or delete on public.sale_prescriptions
  for each row execute function public.forbid_change();

alter table public.stock_batch_moves   enable row level security;
alter table public.stock_batch_prices  enable row level security;
alter table public.sale_prescriptions  enable row level security;
create policy stock_batch_moves_select on public.stock_batch_moves for select to authenticated
  using (public.has_perm(business_id, 'inventory.view') and public.can_access_outlet(outlet_id));
create policy stock_batch_prices_select on public.stock_batch_prices for select to authenticated
  using (exists (select 1 from public.stock_batches b where b.id = batch_id));
-- A prescription is on a bill: the people who see the bill's outlet sales.
create policy sale_prescriptions_select on public.sale_prescriptions for select to authenticated
  using (exists (select 1 from public.sales_invoices s where s.id = invoice_id));
revoke all on public.stock_batch_moves, public.stock_batch_prices, public.sale_prescriptions from public, anon, authenticated;
grant select on public.stock_batch_moves, public.stock_batch_prices, public.sale_prescriptions to authenticated;
grant all on public.stock_batch_moves, public.stock_batch_prices, public.sale_prescriptions to service_role;

-- ── Batch stock (same signature as 20261219070300) ──────────────────────────
-- avail = received + the batch's own moves. Stock that left without a batch is
-- taken from the oldest of what is left: the stock level is assumed to be the
-- NEWEST available batches.
create or replace function public.batch_stock(p_business_id uuid, p_outlet_id uuid)
returns table (
  batch_id uuid, product_id uuid, batch_no text, expiry_date date, mrp_paise bigint,
  received_qty numeric, received_on date, remaining_qty numeric,
  purchase_bill_id uuid, purchase_bill_item_id uuid
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with allowed as (
    select public.has_perm(p_business_id, 'inventory.view') and public.can_access_outlet(p_outlet_id) as ok
  ),
  moves as (
    select m.batch_id, sum(m.quantity_delta) as delta
    from public.stock_batch_moves m
    where m.business_id = p_business_id and m.outlet_id = p_outlet_id
    group by m.batch_id
  ),
  a as (
    select sb.*, greatest(sb.received_qty + coalesce(mv.delta, 0), 0) as avail
    from public.stock_batches sb
    left join public.purchase_bills pb on pb.id = sb.purchase_bill_id
    left join moves mv on mv.batch_id = sb.id
    where sb.business_id = p_business_id and sb.outlet_id = p_outlet_id
      and (pb.id is null or pb.status = 'posted')
  ),
  b as (
    select a.*,
           sum(a.avail) over (partition by a.product_id
                              order by a.received_on desc, a.created_at desc, a.id desc
                              rows between unbounded preceding and current row) as newer_incl
    from a
  )
  select b.id, b.product_id, b.batch_no, b.expiry_date, b.mrp_paise, b.received_qty, b.received_on,
         greatest(0, least(b.avail, coalesce(sl.quantity, 0) - (b.newer_incl - b.avail)))::numeric(12,3),
         b.purchase_bill_id, b.purchase_bill_item_id
  from b
  cross join allowed
  left join public.stock_levels sl on sl.product_id = b.product_id and sl.outlet_id = p_outlet_id
  where allowed.ok;
$$;

-- The price a batch line is sold at, for p_factor of the product's own unit
-- (1 for a tablet, 15 for a "Pack of 15" line): the batch's MRP (revised when
-- set) scaled from the batch's own unit. Null when the batch has no MRP.
create or replace function public.batch_unit_price(p_batch_id uuid, p_factor numeric)
returns bigint
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select round(coalesce(bp.sale_mrp_paise, sb.mrp_paise) * coalesce(p_factor, 1) / coalesce(sb.unit_factor, 1))::bigint
  from public.stock_batches sb
  left join public.stock_batch_prices bp on bp.batch_id = sb.id
  where sb.id = p_batch_id and coalesce(bp.sale_mrp_paise, sb.mrp_paise) is not null;
$$;
revoke execute on function public.batch_unit_price(uuid, numeric) from public, anon, authenticated;

-- SEAM (gst builder, post_sales_invoice): true when this payload line names a
-- batch of the product in this business and is priced at that batch's price.
create or replace function public.batch_price_ok(p_business_id uuid, p_product_id uuid, p_item jsonb)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch uuid;
  v_factor numeric := 1;
  v_unit text := nullif(p_item ->> 'unit_code', '');
  v_price bigint;
begin
  if p_item is null or jsonb_typeof(p_item -> 'meta') <> 'object'
     or coalesce(p_item -> 'meta' ->> 'batch_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  v_batch := (p_item -> 'meta' ->> 'batch_id')::uuid;
  if not exists (select 1 from public.stock_batches b
                 where b.id = v_batch and b.business_id = p_business_id and b.product_id = p_product_id) then
    return false;
  end if;
  if v_unit is not null and v_unit <> (select unit_code from public.products where id = p_product_id) then
    select factor into v_factor from public.product_units
    where product_id = p_product_id and unit_code = v_unit and is_active;
    v_factor := coalesce(v_factor, 1);
  end if;
  v_price := public.batch_unit_price(v_batch, v_factor);
  return v_price is not null and nullif(p_item ->> 'unit_price_paise', '')::bigint = v_price;
exception when others then
  return false;
end;
$$;
revoke execute on function public.batch_price_ok(uuid, uuid, jsonb) from public, anon, authenticated;

-- Batches with stock (or expired with stock) of an outlet, for the till.
create or replace function public.pos_batches(p_outlet_id uuid)
returns table (
  batch_id uuid, product_id uuid, batch_no text, expiry_date date, mrp_paise bigint, sale_mrp_paise bigint,
  unit_factor numeric, received_on date, remaining_qty numeric
)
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
    return;
  end if;
  return query
  select s.batch_id, s.product_id, s.batch_no, s.expiry_date, s.mrp_paise, bp.sale_mrp_paise,
         coalesce(sb.unit_factor, 1)::numeric, s.received_on, s.remaining_qty
  from public.batch_stock(v_business, p_outlet_id) s
  join public.stock_batches sb on sb.id = s.batch_id
  left join public.stock_batch_prices bp on bp.batch_id = s.batch_id
  where s.remaining_qty > 0
  order by s.product_id, s.expiry_date nulls last, s.received_on, s.batch_id;
end;
$$;
revoke execute on function public.pos_batches(uuid) from public, anon, authenticated;
grant execute on function public.pos_batches(uuid) to authenticated;

-- Set (or clear, with null) a batch's revised MRP.
create or replace function public.set_batch_price(p_batch_id uuid, p_sale_mrp_paise bigint)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_batch public.stock_batches;
  v_before bigint;
begin
  select * into v_batch from public.stock_batches where id = p_batch_id;
  if not found or not public.has_perm(v_batch.business_id, 'products.manage') or not public.can_access_outlet(v_batch.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_sale_mrp_paise is not null and (p_sale_mrp_paise <= 0 or p_sale_mrp_paise > 99999999999) then
    raise exception 'Enter the revised MRP' using hint = 'invalid_amount';
  end if;
  if p_sale_mrp_paise is not null and v_batch.mrp_paise is not null and p_sale_mrp_paise > v_batch.mrp_paise then
    raise exception 'The revised MRP cannot be more than the printed MRP' using hint = 'invalid_amount';
  end if;
  select sale_mrp_paise into v_before from public.stock_batch_prices where batch_id = p_batch_id;
  if p_sale_mrp_paise is null then
    delete from public.stock_batch_prices where batch_id = p_batch_id;
  else
    insert into public.stock_batch_prices as bp (batch_id, business_id, sale_mrp_paise, updated_by, updated_at)
    values (p_batch_id, v_batch.business_id, p_sale_mrp_paise, v_user, now())
    on conflict (batch_id) do update set sale_mrp_paise = excluded.sale_mrp_paise, updated_by = excluded.updated_by, updated_at = now();
  end if;
  perform public.write_audit(v_batch.business_id, v_user, 'stock.batch_price_set', 'stock_batches', p_batch_id,
    jsonb_build_object('sale_mrp_paise', v_before),
    jsonb_build_object('sale_mrp_paise', p_sale_mrp_paise, 'batch_no', v_batch.batch_no, 'product_id', v_batch.product_id,
                       'mrp_paise', v_batch.mrp_paise));
end;
$$;
revoke execute on function public.set_batch_price(uuid, bigint) from public, anon, authenticated;
grant execute on function public.set_batch_price(uuid, bigint) to authenticated;

-- ── The batch sold (AFTER INSERT on sales_invoice_items) ────────────────────

create or replace function public.batch_on_sale()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv record;
  v_batch public.stock_batches;
  v_raw text := coalesce(new.meta ->> 'batch_id', '');
  v_appr_raw text := coalesce(new.meta ->> 'batch_approval_id', '');
  v_appr public.manager_approvals;
  v_qty numeric;
begin
  if new.meta is null or jsonb_typeof(new.meta) <> 'object' or v_raw = '' then
    return new;
  end if;
  select s.id, s.business_id, s.outlet_id, s.invoice_number, s.invoice_date, s.status, s.source, s.created_by
  into v_inv from public.sales_invoices s where s.id = new.invoice_id;
  if not found or v_inv.status <> 'posted' then
    return new;
  end if;
  if v_raw ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    select * into v_batch from public.stock_batches where id = v_raw::uuid;
  end if;
  if v_batch.id is null or v_batch.business_id <> new.business_id or v_batch.product_id is distinct from new.product_id
     or v_batch.outlet_id <> v_inv.outlet_id then
    -- Not a batch of this item at this outlet (a stale screen, an offline bill, another product):
    -- the sale is never refused for it. The line is billed without a batch (its stock comes off
    -- the oldest batch, as before) and the audit log notes it.
    perform public.write_audit(new.business_id, v_inv.created_by, 'sale.batch_ignored', 'sales_invoices', v_inv.id, null,
      jsonb_build_object('invoice_number', v_inv.invoice_number, 'line_no', new.line_no, 'item', new.description,
                         'batch_id', left(v_raw, 40)));
    return new;
  end if;

  if v_batch.expiry_date is not null and v_batch.expiry_date < v_inv.invoice_date then
    if v_inv.source = 'pos_offline' then
      perform public.write_audit(new.business_id, v_inv.created_by, 'sale.expired_batch_offline', 'sales_invoices', v_inv.id, null,
        jsonb_build_object('invoice_number', v_inv.invoice_number, 'item', new.description, 'batch_no', v_batch.batch_no,
                           'expiry_date', v_batch.expiry_date));
    else
      if v_appr_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
        raise exception 'Batch % of "%" expired on %. It cannot be sold without a pharmacist''s or manager''s PIN.',
          coalesce(v_batch.batch_no, ''), new.description, to_char(v_batch.expiry_date, 'DD-MM-YYYY')
          using hint = 'batch_expired';
      end if;
      select * into v_appr from public.manager_approvals where id = v_appr_raw::uuid for update;
      if not found or v_appr.business_id <> new.business_id or v_appr.kind <> 'other'
         or v_appr.requested_by is distinct from v_inv.created_by then
        raise exception 'This approval is for something else. Ask the manager again.' using hint = 'approval_invalid';
      end if;
      if v_appr.used_at is not null and v_appr.used_document_id is distinct from v_inv.id then
        raise exception 'This approval has already been used. Ask the manager again.' using hint = 'approval_used';
      end if;
      if v_appr.used_at is null then
        if v_appr.expires_at < now() then
          raise exception 'The manager''s approval has run out (10 minutes). Ask again.' using hint = 'approval_expired';
        end if;
        update public.manager_approvals set used_at = now(), used_document_id = v_inv.id where id = v_appr.id;
      end if;
      perform public.write_audit(new.business_id, v_inv.created_by, 'sale.expired_batch_approved', 'sales_invoices', v_inv.id, null,
        jsonb_build_object('invoice_number', v_inv.invoice_number, 'item', new.description, 'batch_no', v_batch.batch_no,
                           'expiry_date', v_batch.expiry_date, 'approval_id', v_appr.id, 'approved_by', v_appr.approved_by));
    end if;
  end if;

  v_qty := round(new.quantity * coalesce(new.unit_factor, 1), 3);
  insert into public.stock_batch_moves (business_id, outlet_id, batch_id, product_id, quantity_delta, kind,
                                        source_table, source_id, source_item_id, note, created_by)
  values (new.business_id, v_inv.outlet_id, v_batch.id, v_batch.product_id, -v_qty, 'sale',
          'sales_invoices', v_inv.id, new.id, left('Bill ' || coalesce(v_inv.invoice_number, ''), 300), v_inv.created_by);
  return new;
end;
$$;
revoke execute on function public.batch_on_sale() from public, anon, authenticated;
create trigger sales_invoice_items_batch after insert on public.sales_invoice_items
  for each row when (new.meta is not null) execute function public.batch_on_sale();

-- A cancelled bill gives its batches back.
create or replace function public.batch_on_sale_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.stock_batch_moves (business_id, outlet_id, batch_id, product_id, quantity_delta, kind,
                                        source_table, source_id, source_item_id, note, created_by)
  select m.business_id, m.outlet_id, m.batch_id, m.product_id, -sum(m.quantity_delta), 'sale_cancel',
         'sales_invoices', new.id, null, left('Cancelled ' || coalesce(new.invoice_number, ''), 300), new.cancelled_by
  from public.stock_batch_moves m
  where m.source_table = 'sales_invoices' and m.source_id = new.id and m.kind in ('sale', 'sale_cancel')
  group by m.business_id, m.outlet_id, m.batch_id, m.product_id
  having sum(m.quantity_delta) <> 0;
  return new;
end;
$$;
revoke execute on function public.batch_on_sale_cancel() from public, anon, authenticated;
create trigger sales_invoices_batch_cancel after update of status on public.sales_invoices
  for each row when (old.status = 'posted' and new.status = 'cancelled')
  execute function public.batch_on_sale_cancel();

-- A return goes back into the batch it was sold from, counted from the stock it
-- puts back (stock_movements.batch_id), the same columns and fill rules as the
-- refunds builder (20261221030000_refunds.sql: "add column if not exists", so
-- either order of merging works): the credit note line takes the batch the bill
-- line sold (meta.batch_id), the returned stock takes the line's batch, and that
-- stock movement is what moves the batch (a damaged return's write-off takes it
-- out again). Fill triggers only set a batch that is still empty, so they agree
-- with the refunds builder's own.
alter table public.credit_note_items
  add column if not exists batch_id uuid references public.stock_batches (id) on delete restrict;
create index if not exists credit_note_items_batch_idx on public.credit_note_items (batch_id) where batch_id is not null;
alter table public.stock_movements
  add column if not exists batch_id uuid references public.stock_batches (id) on delete restrict;
create index if not exists stock_movements_batch_idx on public.stock_movements (batch_id) where batch_id is not null;

create or replace function public.credit_note_item_batch_fill()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_meta jsonb;
begin
  if new.batch_id is null and new.invoice_item_id is not null and new.product_id is not null then
    select si.meta into v_meta from public.sales_invoice_items si where si.id = new.invoice_item_id;
    if jsonb_typeof(v_meta) = 'object'
       and coalesce(v_meta ->> 'batch_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      select b.id into new.batch_id from public.stock_batches b
      where b.id = (v_meta ->> 'batch_id')::uuid and b.business_id = new.business_id and b.product_id = new.product_id;
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.credit_note_item_batch_fill() from public, anon, authenticated;
drop trigger if exists credit_note_items_batch_fill on public.credit_note_items;
create trigger credit_note_items_batch_fill before insert on public.credit_note_items
  for each row execute function public.credit_note_item_batch_fill();

create or replace function public.stock_movement_batch_fill()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.batch_id is null then
    select c.batch_id into new.batch_id
    from public.credit_note_items c
    where c.credit_note_id = new.source_id and c.product_id = new.product_id and c.batch_id is not null
    order by c.line_no desc
    limit 1;
  end if;
  return new;
end;
$$;
revoke execute on function public.stock_movement_batch_fill() from public, anon, authenticated;
drop trigger if exists stock_movements_batch_fill on public.stock_movements;
create trigger stock_movements_batch_fill before insert on public.stock_movements
  for each row when (new.source_table = 'credit_notes' and new.movement_type in ('sale_return', 'adjustment') and new.batch_id is null)
  execute function public.stock_movement_batch_fill();

-- The returned stock moves its batch (once per movement).
create or replace function public.batch_on_return_movement()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_batch public.stock_batches;
begin
  select * into v_batch from public.stock_batches where id = new.batch_id;
  if not found or v_batch.business_id <> new.business_id or v_batch.outlet_id <> new.outlet_id
     or v_batch.product_id is distinct from new.product_id then
    return null;
  end if;
  insert into public.stock_batch_moves (business_id, outlet_id, batch_id, product_id, quantity_delta, kind,
                                        source_table, source_id, source_item_id, note, created_by)
  values (new.business_id, new.outlet_id, v_batch.id, v_batch.product_id, new.quantity_delta,
          case when new.quantity_delta > 0 then 'sale_return' else 'write_off' end,
          'credit_notes', new.source_id, new.id, left(coalesce(new.note, 'Return'), 300), new.created_by);
  return null;
end;
$$;
revoke execute on function public.batch_on_return_movement() from public, anon, authenticated;
drop trigger if exists stock_movements_batch_move on public.stock_movements;
create trigger stock_movements_batch_move after insert on public.stock_movements
  for each row when (new.batch_id is not null and new.source_table = 'credit_notes' and new.quantity_delta <> 0)
  execute function public.batch_on_return_movement();

-- A debit note to the supplier takes the goods from their batch; cancelling it puts them back.
create or replace function public.batch_on_purchase_return()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ret public.purchase_returns;
  v_factor numeric;
begin
  if new.batch_id is null then
    return new;
  end if;
  select * into v_ret from public.purchase_returns where id = new.return_id;
  if not found or v_ret.kind <> 'return' then
    return new;
  end if;
  select coalesce(unit_factor, 1) into v_factor from public.purchase_bill_items where id = new.purchase_bill_item_id;
  insert into public.stock_batch_moves (business_id, outlet_id, batch_id, product_id, quantity_delta, kind,
                                        source_table, source_id, source_item_id, note, created_by)
  values (v_ret.business_id, v_ret.outlet_id, new.batch_id, new.product_id, -round(new.quantity * coalesce(v_factor, 1), 3),
          'purchase_return', 'purchase_returns', v_ret.id, new.id, left('Debit note ' || v_ret.document_number, 300), v_ret.created_by);
  return new;
end;
$$;
revoke execute on function public.batch_on_purchase_return() from public, anon, authenticated;
create trigger purchase_return_items_batch after insert on public.purchase_return_items
  for each row when (new.batch_id is not null) execute function public.batch_on_purchase_return();

create or replace function public.batch_on_purchase_return_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.stock_batch_moves (business_id, outlet_id, batch_id, product_id, quantity_delta, kind,
                                        source_table, source_id, note, created_by)
  select m.business_id, m.outlet_id, m.batch_id, m.product_id, -sum(m.quantity_delta), 'purchase_return_cancel',
         'purchase_returns', new.id, left('Cancelled debit note ' || new.document_number, 300), new.cancelled_by
  from public.stock_batch_moves m
  where m.source_table = 'purchase_returns' and m.source_id = new.id
  group by m.business_id, m.outlet_id, m.batch_id, m.product_id
  having sum(m.quantity_delta) <> 0;
  return new;
end;
$$;
revoke execute on function public.batch_on_purchase_return_cancel() from public, anon, authenticated;
create trigger purchase_returns_batch_cancel after update of status on public.purchase_returns
  for each row when (old.status = 'posted' and new.status = 'cancelled')
  execute function public.batch_on_purchase_return_cancel();

-- ── Write off (part of) a batch: expired or damaged ─────────────────────────
-- Stock leaves as wastage (reason expired / other), and from that batch.
create or replace function public.write_off_batch(p_batch_id uuid, p_quantity numeric, p_reason text default 'expired', p_note text default null)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_batch public.stock_batches;
  v_qty numeric := round(p_quantity, 3);
  v_reason text := lower(trim(coalesce(p_reason, 'expired')));
  v_note text := nullif(trim(coalesce(p_note, '')), '');
  v_move uuid;
begin
  select * into v_batch from public.stock_batches where id = p_batch_id;
  if not found or not public.has_perm(v_batch.business_id, 'inventory.adjust') or not public.can_access_outlet(v_batch.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_reason not in ('expired', 'damaged') then
    raise exception 'Pick a reason: expired or damaged' using hint = 'invalid';
  end if;
  if v_qty is null or v_qty <= 0 or v_qty >= 1000000000 then
    raise exception 'Enter a quantity greater than zero (up to 3 decimals)' using hint = 'invalid_quantity';
  end if;
  if v_note is not null and length(v_note) > 200 then
    raise exception 'Keep the note under 200 letters' using hint = 'invalid';
  end if;
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, reason, note, created_by)
  values (v_batch.business_id, v_batch.outlet_id, v_batch.product_id, -v_qty,
          case when v_reason = 'expired' then 'wastage' else 'adjustment' end,
          'stock_batches', v_batch.id, case when v_reason = 'expired' then 'expired' else 'damage' end,
          left(coalesce(v_note, case when v_reason = 'expired' then 'Batch ' || coalesce(v_batch.batch_no, '') || ' expired'
                                     else 'Batch ' || coalesce(v_batch.batch_no, '') || ' damaged' end), 200), v_user)
  returning id into v_move;
  insert into public.stock_batch_moves (business_id, outlet_id, batch_id, product_id, quantity_delta, kind,
                                        source_table, source_id, note, created_by)
  values (v_batch.business_id, v_batch.outlet_id, v_batch.id, v_batch.product_id, -v_qty, 'write_off',
          'stock_movements', v_move, v_note, v_user);
  perform public.assert_stock_available(v_batch.business_id, v_batch.outlet_id, v_batch.product_id);
  perform public.write_audit(v_batch.business_id, v_user, 'stock.batch_written_off', 'stock_batches', v_batch.id, null,
    jsonb_build_object('batch_no', v_batch.batch_no, 'expiry_date', v_batch.expiry_date, 'quantity', v_qty,
                       'reason', v_reason, 'product_id', v_batch.product_id, 'note', v_note));
  return v_move;
end;
$$;
revoke execute on function public.write_off_batch(uuid, numeric, text, text) from public, anon, authenticated;
grant execute on function public.write_off_batch(uuid, numeric, text, text) to authenticated;

-- ── Prescriptions ───────────────────────────────────────────────────────────

create or replace function public.prescription_on_sale()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rx jsonb := new.meta -> 'prescription';
  v_doctor text;
  v_reg text;
  v_patient text;
  v_no text;
  v_photo text;
begin
  if v_rx is null or jsonb_typeof(v_rx) <> 'object' then
    return new;
  end if;
  v_doctor := nullif(left(trim(coalesce(v_rx ->> 'doctor', '')), 120), '');
  v_reg := nullif(left(trim(coalesce(v_rx ->> 'reg_no', '')), 40), '');
  v_patient := nullif(left(trim(coalesce(v_rx ->> 'patient', '')), 120), '');
  v_no := nullif(left(trim(coalesce(v_rx ->> 'rx_no', '')), 40), '');
  v_photo := nullif(trim(coalesce(v_rx ->> 'photo_path', '')), '');
  -- A photo must be one of this business's uploads.
  if v_photo is not null and (length(v_photo) > 300 or split_part(v_photo, '/', 1) <> new.business_id::text) then
    v_photo := null;
  end if;
  if v_doctor is null and v_reg is null and v_patient is null and v_no is null and v_photo is null then
    return new;
  end if;
  insert into public.sale_prescriptions (business_id, outlet_id, invoice_id, doctor_name, doctor_reg_no, patient_name, rx_no, photo_path)
  values (new.business_id, new.outlet_id, new.id, v_doctor, v_reg, v_patient, v_no, v_photo)
  on conflict (invoice_id) do nothing;
  return new;
end;
$$;
revoke execute on function public.prescription_on_sale() from public, anon, authenticated;
create trigger sales_invoices_prescription after insert on public.sales_invoices
  for each row when (new.meta is not null) execute function public.prescription_on_sale();

-- The prescription register (Schedule H): one row per prescription medicine sold.
create or replace function public.prescription_register(p_business_id uuid, p_from date, p_to date)
returns table (
  invoice_id uuid, invoice_number text, invoice_date date, outlet_id uuid, patient_name text, doctor_name text,
  doctor_reg_no text, rx_no text, photo_path text, product_id uuid, item text, quantity numeric, unit_code text,
  batch_no text, expiry_date date, status text
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.has_perm(p_business_id, 'sales.view_all') and not public.has_perm(p_business_id, 'reports.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return query
  select s.id, s.invoice_number, s.invoice_date, s.outlet_id, rx.patient_name, rx.doctor_name, rx.doctor_reg_no, rx.rx_no,
         rx.photo_path, i.product_id, i.description, i.quantity, i.unit_code, sb.batch_no, sb.expiry_date, s.status
  from public.sales_invoices s
  join public.sales_invoice_items i on i.invoice_id = s.id
  join public.products pr on pr.id = i.product_id
  left join public.sale_prescriptions rx on rx.invoice_id = s.id
  left join public.stock_batches sb on sb.id = case
    when coalesce(i.meta ->> 'batch_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    then (i.meta ->> 'batch_id')::uuid end
  where s.business_id = p_business_id and s.invoice_date between p_from and p_to
    -- The prescription medicines; on a bill with a prescription but no marked medicine, every line.
    and (pr.requires_prescription
         or (rx.id is not null and not exists (select 1 from public.sales_invoice_items i2
                                               join public.products p2 on p2.id = i2.product_id
                                               where i2.invoice_id = s.id and p2.requires_prescription)))
    and public.can_access_outlet(s.outlet_id)
  order by s.invoice_date desc, s.invoice_number desc, i.line_no;
end;
$$;
revoke execute on function public.prescription_register(uuid, date, date) from public, anon, authenticated;
grant execute on function public.prescription_register(uuid, date, date) to authenticated;
