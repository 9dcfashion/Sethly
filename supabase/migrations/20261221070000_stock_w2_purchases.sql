-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 stock 1/6 · Purchases: buy by the box, supplier rate-difference
-- credit notes, landed cost (courier / freight spread over the goods)
-- ════════════════════════════════════════════════════════════════════════════
-- 1. Buy by the box (D08). A purchase line in a pack unit of the product
--    ("6 BOX" of a biscuit sold in pieces, with a "Box of 12" pack set on the
--    product) now adds 6 × 12 = 72 pieces to stock and the cost per piece is the
--    line's value ÷ 72. The factor is taken when the draft is saved, from the
--    payload's unit_factor (the screen asks "1 BOX = ? PCS" when the product has
--    no such pack) or else from the product's pack sizes (product_units), and
--    kept on the line (purchase_bill_items.unit_factor), so a later change of the
--    pack size never rewrites history. Free and short quantities are in the same
--    unit as the line. Lines in the product's own unit: no factor, as before.
--    Debit notes (returns) of such a line take quantity × factor out of stock.
-- 2. Supplier rate-difference credit note (D27). A value-only credit note from
--    the supplier ("PTR cut from ₹612 to ₹580 for these 6 packs") is recorded
--    against the bill line: a debit note of the new kind 'rate', already matched
--    to the supplier's credit note number and date. No stock moves. It lowers
--    what is owed on the bill (returned_paise), reverses its GST in GSTR-3B the
--    month of the supplier's note (gst_supplier_credit_notes reads every kind),
--    and lowers the line's cost per unit. The original bill is never edited.
-- 3. Landed cost (D27). A courier or freight bill is spread over a posted goods
--    bill's lines in proportion to the value of the goods still kept on each
--    line (after short supply and returns at that moment, largest-remainder
--    rounding so the shares add up to the paisa). Later returns do not move a
--    share: the courier on returned bottles stays on the kept ones.
-- 4. Cost per unit of a line = (line value − short share − returned value −
--    rate-difference credits + landed share) ÷ units still kept, written to
--    product_costs when the bill is posted (as before) and again after a return,
--    a rate credit or a landed cost while this is the product's latest bill.
--
-- Additive: one nullable column on purchase_bill_items and stock_batches, the
-- purchase_returns.kind check widened (rebuilt from its own values, like
-- 20261219070000), two new tables. Re-created with the same signatures and the
-- same behaviour for lines without a factor: save_purchase_bill,
-- post_purchase_bill, post_purchase_return, cancel_purchase_return.

-- ── Columns ─────────────────────────────────────────────────────────────────

alter table public.purchase_bill_items add column if not exists unit_factor numeric(12,3);
alter table public.purchase_bill_items drop constraint if exists purchase_bill_items_unit_factor_check;
alter table public.purchase_bill_items
  add constraint purchase_bill_items_unit_factor_check check (unit_factor is null or (unit_factor > 0 and unit_factor <= 100000));
comment on column public.purchase_bill_items.unit_factor is
  'How many of the product''s own unit one line unit holds (12 pieces in a BOX). Null = 1.';

-- The batch's MRP is for this many of the product's own unit (a strip of 15 tablets). Null = 1.
alter table public.stock_batches add column if not exists unit_factor numeric(12,3);
alter table public.stock_batches drop constraint if exists stock_batches_unit_factor_check;
alter table public.stock_batches
  add constraint stock_batches_unit_factor_check check (unit_factor is null or (unit_factor > 0 and unit_factor <= 100000));

-- ── purchase_returns.kind: + 'rate' (value-only supplier credit note) ────────

do $$
declare
  v_def text;
  v_values text[];
begin
  select pg_get_constraintdef(c.oid) into v_def
  from pg_constraint c
  where c.conrelid = 'public.purchase_returns'::regclass and c.conname = 'purchase_returns_kind_check';
  select coalesce(array_agg(m[1]), '{}') into v_values
  from regexp_matches(coalesce(v_def, ''), '''([a-z_]+)''', 'g') as m;
  v_values := array(select distinct x from unnest(v_values || array['return', 'shortage', 'rate']) as x order by x);
  alter table public.purchase_returns drop constraint if exists purchase_returns_kind_check;
  execute format('alter table public.purchase_returns add constraint purchase_returns_kind_check check (kind in (%s))',
                 (select string_agg(quote_literal(x), ', ' order by x) from unnest(v_values) as x));
end
$$;

-- ── Landed cost tables ──────────────────────────────────────────────────────

create table public.purchase_landed_costs (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  purchase_bill_id  uuid not null references public.purchase_bills (id) on delete restrict,
  -- The courier / freight bill line it comes from (an expense line), when entered as a purchase.
  source_bill_id    uuid references public.purchase_bills (id) on delete restrict,
  source_item_id    uuid references public.purchase_bill_items (id) on delete restrict,
  description       text not null check (length(trim(description)) between 1 and 120),
  amount_paise      bigint not null check (amount_paise > 0 and amount_paise <= 99999999999),
  status            text not null default 'posted' check (status in ('posted', 'cancelled')),
  client_uuid       uuid not null unique,
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  cancelled_at      timestamptz,
  cancelled_by      uuid references auth.users (id) on delete set null,
  cancel_reason     text check (cancel_reason is null or length(cancel_reason) <= 200),
  constraint purchase_landed_costs_cancel_shape check ((status = 'cancelled') = (cancelled_at is not null))
);
create index purchase_landed_costs_bill_idx on public.purchase_landed_costs (purchase_bill_id);
create index purchase_landed_costs_business_idx on public.purchase_landed_costs (business_id, created_at desc);
create index purchase_landed_costs_source_idx on public.purchase_landed_costs (source_item_id);
create index purchase_landed_costs_source_bill_idx on public.purchase_landed_costs (source_bill_id);

create table public.purchase_landed_cost_lines (
  id                     uuid primary key default gen_random_uuid(),
  landed_cost_id         uuid not null references public.purchase_landed_costs (id) on delete cascade,
  business_id            uuid not null references public.businesses (id) on delete cascade,
  purchase_bill_item_id  uuid not null references public.purchase_bill_items (id) on delete restrict,
  share_paise            bigint not null check (share_paise >= 0),
  unique (landed_cost_id, purchase_bill_item_id)
);
create index purchase_landed_cost_lines_item_idx on public.purchase_landed_cost_lines (purchase_bill_item_id);
create index purchase_landed_cost_lines_business_idx on public.purchase_landed_cost_lines (business_id);

-- Lines never change; a landed cost changes only to cancelled (once).
create or replace function public.guard_purchase_landed_costs()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_mutable text[] := array['status', 'cancelled_at', 'cancelled_by', 'cancel_reason'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'A landed cost cannot be deleted. Cancel it instead.';
    end if;
    return old;
  end if;
  if old.status = 'cancelled' then
    raise exception 'A cancelled landed cost cannot be changed';
  end if;
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception 'A landed cost cannot be edited. Cancel it and add it again.';
  end if;
  return new;
end;
$$;
create trigger purchase_landed_costs_guard before update or delete on public.purchase_landed_costs
  for each row execute function public.guard_purchase_landed_costs();
create trigger purchase_landed_cost_lines_immutable before update or delete on public.purchase_landed_cost_lines
  for each row execute function public.forbid_change();
revoke execute on function public.guard_purchase_landed_costs() from public, anon, authenticated;

alter table public.purchase_landed_costs       enable row level security;
alter table public.purchase_landed_cost_lines  enable row level security;
-- Money on purchases: the same people who see purchase bills.
create policy purchase_landed_costs_select on public.purchase_landed_costs for select to authenticated
  using (exists (select 1 from public.purchase_bills b where b.id = purchase_bill_id));
create policy purchase_landed_cost_lines_select on public.purchase_landed_cost_lines for select to authenticated
  using (exists (select 1 from public.purchase_landed_costs l where l.id = landed_cost_id));
revoke all on public.purchase_landed_costs, public.purchase_landed_cost_lines from public, anon, authenticated;
grant select on public.purchase_landed_costs, public.purchase_landed_cost_lines to authenticated;
grant all on public.purchase_landed_costs, public.purchase_landed_cost_lines to service_role;

-- ── Internal: cost per unit of a bill's lines ───────────────────────────────
-- p_force: write every line's cost (posting). Otherwise only lines of products
-- whose latest posted purchase is this bill (a newer bill already set their cost).
create or replace function public.refresh_purchase_costs(p_bill_id uuid, p_actor uuid, p_force boolean)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_bill public.purchase_bills;
  v_line record;
begin
  select * into v_bill from public.purchase_bills where id = p_bill_id;
  if not found or v_bill.status <> 'posted' then
    return;
  end if;
  for v_line in
    select i.id, i.product_id, x.net, x.units
    from public.purchase_bill_items i
    cross join lateral (
      select
        i.taxable_paise * (i.quantity - i.short_quantity) / i.quantity
          - coalesce((select sum(ri.taxable_paise) from public.purchase_return_items ri
                      join public.purchase_returns r on r.id = ri.return_id
                      where ri.purchase_bill_item_id = i.id and r.status = 'posted' and r.kind in ('return', 'rate')), 0)
          + coalesce((select sum(ll.share_paise) from public.purchase_landed_cost_lines ll
                      join public.purchase_landed_costs lc on lc.id = ll.landed_cost_id
                      where ll.purchase_bill_item_id = i.id and lc.status = 'posted'), 0) as net,
        (i.quantity - i.short_quantity + i.free_quantity
          - coalesce((select sum(ri.quantity) from public.purchase_return_items ri
                      join public.purchase_returns r on r.id = ri.return_id
                      where ri.purchase_bill_item_id = i.id and r.status = 'posted' and r.kind = 'return'), 0))
          * coalesce(i.unit_factor, 1) as units
    ) x
    where i.purchase_bill_id = p_bill_id and i.product_id is not null
    order by i.line_no
  loop
    if v_line.units <= 0 or v_line.net < 0 then
      continue;
    end if;
    if not p_force and exists (
      select 1 from public.purchase_bill_items i2
      join public.purchase_bills b2 on b2.id = i2.purchase_bill_id
      where i2.product_id = v_line.product_id and b2.status = 'posted' and b2.id <> v_bill.id
        and b2.posted_at > v_bill.posted_at
    ) then
      continue;
    end if;
    insert into public.product_costs as pc (product_id, business_id, purchase_price_paise, updated_by)
    values (v_line.product_id, v_bill.business_id, round(v_line.net / v_line.units)::bigint, p_actor)
    on conflict (product_id) do update
      set purchase_price_paise = excluded.purchase_price_paise, updated_by = excluded.updated_by;
  end loop;
end;
$$;
revoke execute on function public.refresh_purchase_costs(uuid, uuid, boolean) from public, anon, authenticated;

-- The batch a purchase line created (when a return names none).
create or replace function public.purchase_line_batch(p_item_id uuid)
returns uuid
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select sb.id from public.stock_batches sb where sb.purchase_bill_item_id = p_item_id order by sb.created_at limit 1;
$$;
revoke execute on function public.purchase_line_batch(uuid) from public, anon, authenticated;

-- ── Replaced: save a draft purchase bill (+ unit_factor per line) ───────────

create or replace function public.save_purchase_bill(p_actor uuid, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid := (p ->> 'business_id')::uuid;
  v_outlet uuid := (p ->> 'outlet_id')::uuid;
  v_bill_id uuid := nullif(p ->> 'id', '')::uuid;
  v_vendor uuid := nullif(p ->> 'vendor_id', '')::uuid;
  v_date date := nullif(p ->> 'vendor_invoice_date', '')::date;
  v_due date := nullif(p ->> 'due_date', '')::date;
  v_credit_days integer;
  v_existing public.purchase_bills;
  v_item jsonb;
  v_line integer := 0;
  v_sum record;
  v_qty numeric;
  v_free numeric;
  v_short numeric;
  v_unit text;
  v_product_unit text;
  v_factor numeric;
  v_factor_text text;
begin
  if not public.has_perm_for(p_actor, v_business, 'purchases.create')
     or not public.can_access_outlet_for(p_actor, v_outlet) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not exists (select 1 from public.outlets where id = v_outlet and business_id = v_business) then
    raise exception 'Outlet does not belong to this business';
  end if;
  if v_vendor is not null and not exists (select 1 from public.vendors where id = v_vendor and business_id = v_business) then
    raise exception 'Vendor does not belong to this business';
  end if;
  if v_date is not null and v_date > public.ist_today() then
    raise exception 'The bill date cannot be in the future';
  end if;
  if v_due is null and v_date is not null and v_vendor is not null then
    select credit_days into v_credit_days from public.vendors where id = v_vendor;
    if v_credit_days is not null then
      v_due := v_date + v_credit_days;
    end if;
  end if;
  if v_due is not null and v_date is not null and v_due < v_date then
    raise exception 'The due date cannot be before the bill date';
  end if;

  if v_bill_id is not null then
    select * into v_existing from public.purchase_bills where id = v_bill_id for update;
    if not found or v_existing.business_id <> v_business then
      raise exception 'Purchase bill not found';
    end if;
    if v_existing.status <> 'draft' then
      raise exception 'Only draft purchase bills can be edited';
    end if;

    update public.purchase_bills set
      outlet_id = v_outlet,
      vendor_id = v_vendor,
      vendor_invoice_number = nullif(trim(coalesce(p ->> 'vendor_invoice_number', '')), ''),
      vendor_invoice_date = v_date,
      financial_year = case when v_date is null then null else public.financial_year(v_date) end,
      place_of_supply_state = nullif(p ->> 'place_of_supply_state', ''),
      is_inter_state = coalesce((p ->> 'is_inter_state')::boolean, false),
      subtotal_paise = coalesce((p ->> 'subtotal_paise')::bigint, 0),
      discount_paise = coalesce((p ->> 'discount_paise')::bigint, 0),
      taxable_paise = coalesce((p ->> 'taxable_paise')::bigint, 0),
      cgst_paise = coalesce((p ->> 'cgst_paise')::bigint, 0),
      sgst_paise = coalesce((p ->> 'sgst_paise')::bigint, 0),
      igst_paise = coalesce((p ->> 'igst_paise')::bigint, 0),
      cess_paise = coalesce((p ->> 'cess_paise')::bigint, 0),
      round_off_paise = coalesce((p ->> 'round_off_paise')::bigint, 0),
      total_paise = coalesce((p ->> 'total_paise')::bigint, 0),
      attachment_paths = coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p -> 'attachment_paths', '[]'::jsonb)) x), '{}'),
      notes = nullif(trim(coalesce(p ->> 'notes', '')), ''),
      due_date = v_due
    where id = v_bill_id;

    delete from public.purchase_bill_items where purchase_bill_id = v_bill_id;
  else
    insert into public.purchase_bills (
      business_id, outlet_id, vendor_id, vendor_invoice_number, vendor_invoice_date, financial_year,
      place_of_supply_state, is_inter_state, status,
      subtotal_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise,
      round_off_paise, total_paise, attachment_paths, notes, created_by, due_date
    ) values (
      v_business, v_outlet, v_vendor,
      nullif(trim(coalesce(p ->> 'vendor_invoice_number', '')), ''),
      v_date,
      case when v_date is null then null else public.financial_year(v_date) end,
      nullif(p ->> 'place_of_supply_state', ''),
      coalesce((p ->> 'is_inter_state')::boolean, false),
      'draft',
      coalesce((p ->> 'subtotal_paise')::bigint, 0),
      coalesce((p ->> 'discount_paise')::bigint, 0),
      coalesce((p ->> 'taxable_paise')::bigint, 0),
      coalesce((p ->> 'cgst_paise')::bigint, 0),
      coalesce((p ->> 'sgst_paise')::bigint, 0),
      coalesce((p ->> 'igst_paise')::bigint, 0),
      coalesce((p ->> 'cess_paise')::bigint, 0),
      coalesce((p ->> 'round_off_paise')::bigint, 0),
      coalesce((p ->> 'total_paise')::bigint, 0),
      coalesce((select array_agg(x) from jsonb_array_elements_text(coalesce(p -> 'attachment_paths', '[]'::jsonb)) x), '{}'),
      nullif(trim(coalesce(p ->> 'notes', '')), ''),
      p_actor,
      v_due
    ) returning id into v_bill_id;
  end if;

  for v_item in select * from jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) loop
    v_line := v_line + 1;
    v_product_unit := null;
    if nullif(v_item ->> 'product_id', '') is not null then
      select unit_code into v_product_unit from public.products
      where id = (v_item ->> 'product_id')::uuid and business_id = v_business;
      if not found then
        raise exception 'Line %: product does not belong to this business', v_line;
      end if;
    end if;
    v_qty := (v_item ->> 'quantity')::numeric;
    v_free := coalesce(nullif(v_item ->> 'free_quantity', '')::numeric, 0);
    v_short := coalesce(nullif(v_item ->> 'short_quantity', '')::numeric, 0);
    if v_free < 0 or v_short < 0 then
      raise exception 'Line %: free and short quantities cannot be negative', v_line;
    end if;
    if v_short > v_qty then
      raise exception 'Line %: the short quantity cannot be more than the billed quantity', v_line;
    end if;

    -- Buy by the box: how many of the product's own unit one line unit holds.
    v_unit := coalesce(nullif(v_item ->> 'unit_code', ''), 'PCS');
    v_factor := null;
    if v_product_unit is not null and v_unit <> v_product_unit then
      v_factor_text := trim(coalesce(v_item ->> 'unit_factor', ''));
      if v_factor_text ~ '^[0-9]{1,6}(\.[0-9]{1,3})?$' and v_factor_text::numeric > 0 then
        v_factor := v_factor_text::numeric;
      else
        select u.factor into v_factor from public.product_units u
        where u.product_id = (v_item ->> 'product_id')::uuid and u.unit_code = v_unit and u.is_active;
      end if;
      if v_factor = 1 then
        v_factor := null;
      end if;
    end if;

    insert into public.purchase_bill_items (
      purchase_bill_id, business_id, line_no, product_id, description, hsn_code, quantity, unit_code,
      rate_paise, price_includes_tax, discount_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise,
      free_quantity, short_quantity, itc_eligible, batch_no, expiry_date, mrp_paise, unit_factor
    ) values (
      v_bill_id, v_business, v_line,
      nullif(v_item ->> 'product_id', '')::uuid,
      v_item ->> 'description',
      nullif(v_item ->> 'hsn_code', ''),
      v_qty,
      v_unit,
      (v_item ->> 'rate_paise')::bigint,
      coalesce((v_item ->> 'price_includes_tax')::boolean, false),
      coalesce((v_item ->> 'discount_paise')::bigint, 0),
      (v_item ->> 'taxable_paise')::bigint,
      coalesce((v_item ->> 'gst_rate')::numeric, 0),
      coalesce((v_item ->> 'cess_rate')::numeric, 0),
      coalesce((v_item ->> 'cgst_paise')::bigint, 0),
      coalesce((v_item ->> 'sgst_paise')::bigint, 0),
      coalesce((v_item ->> 'igst_paise')::bigint, 0),
      coalesce((v_item ->> 'cess_paise')::bigint, 0),
      (v_item ->> 'total_paise')::bigint,
      round(v_free, 3),
      round(v_short, 3),
      coalesce((v_item ->> 'itc_eligible')::boolean, true),
      nullif(trim(coalesce(v_item ->> 'batch_no', '')), ''),
      nullif(v_item ->> 'expiry_date', '')::date,
      nullif(v_item ->> 'mrp_paise', '')::bigint,
      v_factor
    );
  end loop;

  select coalesce(sum(taxable_paise), 0) as taxable, coalesce(sum(cgst_paise), 0) as cgst,
         coalesce(sum(sgst_paise), 0) as sgst, coalesce(sum(igst_paise), 0) as igst,
         coalesce(sum(cess_paise), 0) as cess
  into v_sum from public.purchase_bill_items where purchase_bill_id = v_bill_id;

  if not exists (
    select 1 from public.purchase_bills b
    where b.id = v_bill_id and b.taxable_paise = v_sum.taxable and b.cgst_paise = v_sum.cgst
      and b.sgst_paise = v_sum.sgst and b.igst_paise = v_sum.igst and b.cess_paise = v_sum.cess
  ) then
    raise exception 'Purchase bill totals do not match its lines';
  end if;

  return v_bill_id;
end;
$$;

-- ── Replaced: post a purchase bill (stock and cost by the line's factor) ────

create or replace function public.post_purchase_bill(p_bill_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_bill public.purchase_bills;
  v_item record;
  v_received numeric;
  v_factor numeric;
  v_credit_days integer;
  v_claim uuid;
begin
  select * into v_bill from public.purchase_bills where id = p_bill_id for update;
  if not found
     or not public.has_perm(v_bill.business_id, 'purchases.post')
     or not public.can_access_outlet(v_bill.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_bill.status <> 'draft' then
    raise exception 'This purchase bill is already %', v_bill.status;
  end if;
  if v_bill.vendor_id is null then
    raise exception 'Select a vendor before posting';
  end if;
  if v_bill.vendor_invoice_number is null or v_bill.vendor_invoice_date is null then
    raise exception 'Enter the vendor''s invoice number and date before posting';
  end if;
  if not exists (select 1 from public.purchase_bill_items where purchase_bill_id = p_bill_id) then
    raise exception 'Add at least one item before posting';
  end if;

  for v_item in
    select i.*, p.track_inventory, p.unit_code as product_unit
    from public.purchase_bill_items i
    join public.products p on p.id = i.product_id
    where i.purchase_bill_id = p_bill_id
    order by i.line_no
  loop
    -- What arrived, in the product's own unit: (billed − short + free) × pieces per line unit.
    v_factor := coalesce(v_item.unit_factor, 1);
    v_received := round((v_item.quantity - v_item.short_quantity + v_item.free_quantity) * v_factor, 3);

    if v_item.track_inventory and v_received > 0 then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_bill.business_id, v_bill.outlet_id, v_item.product_id, v_received, 'purchase',
              'purchase_bills', p_bill_id,
              'Purchase ' || v_bill.vendor_invoice_number
                || case when v_factor <> 1 then format(' (%s %s × %s)', trim_scale(v_item.quantity - v_item.short_quantity + v_item.free_quantity),
                                                         v_item.unit_code, trim_scale(v_factor)) else '' end
                || case when v_item.free_quantity > 0 then format(' (incl. %s free)', trim_scale(v_item.free_quantity)) else '' end
                || case when v_item.short_quantity > 0 then format(' (%s short)', trim_scale(v_item.short_quantity)) else '' end,
              v_actor);

      if v_item.batch_no is not null or v_item.expiry_date is not null or v_item.mrp_paise is not null then
        insert into public.stock_batches (business_id, outlet_id, product_id, purchase_bill_id, purchase_bill_item_id,
                                          batch_no, expiry_date, mrp_paise, received_qty, received_on, unit_factor)
        values (v_bill.business_id, v_bill.outlet_id, v_item.product_id, p_bill_id, v_item.id,
                v_item.batch_no, v_item.expiry_date, v_item.mrp_paise, v_received,
                coalesce(v_bill.vendor_invoice_date, public.ist_today()),
                case when v_factor <> 1 then v_factor end);
        if v_item.batch_no is not null or v_item.expiry_date is not null then
          update public.products set track_batches = true where id = v_item.product_id and not track_batches;
        end if;
      end if;
    end if;
  end loop;

  -- Cost per unit after the scheme, per piece for box lines (every line: a posting sets the cost, as before).
  update public.purchase_bills
  set status = 'posted', posted_at = now(), posted_by = v_actor
  where id = p_bill_id;
  perform public.refresh_purchase_costs(p_bill_id, v_actor, true);

  select credit_days into v_credit_days from public.vendors where id = v_bill.vendor_id;
  update public.purchase_bills
  set due_date = coalesce(due_date, case when v_credit_days is not null then vendor_invoice_date + v_credit_days end)
  where id = p_bill_id;

  v_claim := public.raise_shortage_claim(p_bill_id, v_actor);

  perform public.write_audit(v_bill.business_id, v_actor, 'purchase.posted', 'purchase_bills', p_bill_id, null,
    jsonb_build_object('vendor_invoice_number', v_bill.vendor_invoice_number, 'total_paise', v_bill.total_paise,
                       'shortage_claim_id', v_claim));
end;
$$;

-- ── Replaced: post a debit note (purchase return), stock × the line's factor ─
-- p: {client_uuid, purchase_bill_id, reason?, items: [{purchase_bill_item_id, quantity, batch_id?}]}
create or replace function public.post_purchase_return(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_bill public.purchase_bills;
  v_client uuid;
  v_return public.purchase_returns;
  v_items jsonb;
  v_item jsonb;
  v_line integer := 0;
  v_bi public.purchase_bill_items;
  v_track boolean;
  v_text text;
  v_qty numeric;
  v_received numeric;
  v_done_qty numeric;
  v_done record;
  v_net record;
  v_amt record;
  v_batch uuid;
  v_num record;
  v_reason text;
  v_ids uuid[] := '{}';
  v_total bigint;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to return' using hint = 'invalid';
  end if;
  select * into v_bill from public.purchase_bills where id = nullif(p ->> 'purchase_bill_id', '')::uuid;
  if not found or not public.has_perm(v_bill.business_id, 'purchases.post')
     or not public.can_access_outlet(v_bill.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('post_purchase_return:' || v_client::text, 0));
  select * into v_return from public.purchase_returns where client_uuid = v_client;
  if found then
    if v_return.purchase_bill_id <> v_bill.id then
      raise exception 'This request was already used. Refresh the page and try again.' using hint = 'invalid';
    end if;
    return jsonb_build_object('id', v_return.id, 'document_number', v_return.document_number, 'total_paise', v_return.total_paise);
  end if;

  select * into v_bill from public.purchase_bills where id = v_bill.id for update;
  if v_bill.status <> 'posted' then
    raise exception 'Goods can only be returned against a posted purchase bill' using hint = 'not_posted';
  end if;
  v_items := p -> 'items';
  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Pick at least one item to return' using hint = 'no_items';
  end if;
  if jsonb_array_length(v_items) > 200 then
    raise exception 'A debit note can have at most 200 items' using hint = 'too_many_items';
  end if;
  v_reason := nullif(trim(coalesce(p ->> 'reason', '')), '');
  if v_reason is not null and length(v_reason) > 300 then
    raise exception 'Keep the reason under 300 letters' using hint = 'invalid';
  end if;

  select * into v_num from public.next_debit_note_number(v_bill.business_id, public.ist_today());
  insert into public.purchase_returns (business_id, outlet_id, vendor_id, purchase_bill_id, kind, financial_year, seq,
                                       document_number, return_date, is_inter_state, reason, client_uuid, created_by)
  values (v_bill.business_id, v_bill.outlet_id, v_bill.vendor_id, v_bill.id, 'return', v_num.financial_year, v_num.seq,
          v_num.document_number, public.ist_today(), v_bill.is_inter_state, v_reason, v_client, v_user)
  returning * into v_return;

  for v_item in select value from jsonb_array_elements(v_items) loop
    v_line := v_line + 1;
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'Line % is not valid', v_line using hint = 'invalid';
    end if;
    select * into v_bi from public.purchase_bill_items
    where id = nullif(v_item ->> 'purchase_bill_item_id', '')::uuid and purchase_bill_id = v_bill.id;
    if not found then
      raise exception 'Line %: that item is not on this bill', v_line using hint = 'invalid';
    end if;
    if v_bi.product_id is null then
      raise exception '"%" is an expense line, not goods. It cannot be returned.', v_bi.description using hint = 'not_goods';
    end if;
    if v_bi.id = any (v_ids) then
      raise exception '"%" is listed twice. Put the full quantity on one line.', v_bi.description using hint = 'duplicate_item';
    end if;
    v_ids := v_ids || v_bi.id;
    v_text := trim(coalesce(v_item ->> 'quantity', ''));
    v_qty := null;
    if v_text ~ '^[0-9]{1,9}(\.[0-9]{1,3})?$' then
      v_qty := v_text::numeric;
    end if;
    if v_qty is null or v_qty <= 0 then
      raise exception 'Enter how many "%" go back (more than zero, up to 3 decimals)', v_bi.description
        using hint = 'invalid_quantity';
    end if;

    v_received := v_bi.quantity - v_bi.short_quantity + v_bi.free_quantity;
    select coalesce(sum(ri.quantity), 0) as qty, coalesce(sum(ri.taxable_paise), 0)::bigint as t,
           coalesce(sum(ri.cgst_paise), 0)::bigint as c, coalesce(sum(ri.sgst_paise), 0)::bigint as s,
           coalesce(sum(ri.igst_paise), 0)::bigint as ig, coalesce(sum(ri.cess_paise), 0)::bigint as ce
    into v_done
    from public.purchase_return_items ri
    join public.purchase_returns r on r.id = ri.return_id
    where ri.purchase_bill_item_id = v_bi.id and r.kind = 'return' and r.status = 'posted' and r.id <> v_return.id;
    v_done_qty := v_done.qty;
    if v_qty > v_received - v_done_qty then
      raise exception 'Only % % of "%" can still go back (% received, % already returned)',
        trim_scale(greatest(v_received - v_done_qty, 0)), v_bi.unit_code, v_bi.description,
        trim_scale(v_received), trim_scale(v_done_qty)
        using hint = 'too_many';
    end if;

    select v_bi.taxable_paise - round(v_bi.taxable_paise * v_bi.short_quantity / v_bi.quantity)::bigint as t,
           v_bi.cgst_paise - round(v_bi.cgst_paise * v_bi.short_quantity / v_bi.quantity)::bigint as c,
           v_bi.sgst_paise - round(v_bi.sgst_paise * v_bi.short_quantity / v_bi.quantity)::bigint as s,
           v_bi.igst_paise - round(v_bi.igst_paise * v_bi.short_quantity / v_bi.quantity)::bigint as ig,
           v_bi.cess_paise - round(v_bi.cess_paise * v_bi.short_quantity / v_bi.quantity)::bigint as ce
    into v_net;
    if v_qty = v_received - v_done_qty then
      select (v_net.t - v_done.t)::bigint as t, (v_net.c - v_done.c)::bigint as c, (v_net.s - v_done.s)::bigint as s,
             (v_net.ig - v_done.ig)::bigint as ig, (v_net.ce - v_done.ce)::bigint as ce
      into v_amt;
    else
      select round(v_net.t * v_qty / v_received)::bigint as t, round(v_net.c * v_qty / v_received)::bigint as c,
             round(v_net.s * v_qty / v_received)::bigint as s, round(v_net.ig * v_qty / v_received)::bigint as ig,
             round(v_net.ce * v_qty / v_received)::bigint as ce
      into v_amt;
    end if;

    v_batch := nullif(v_item ->> 'batch_id', '')::uuid;
    if v_batch is not null and not exists (
      select 1 from public.stock_batches b
      where b.id = v_batch and b.product_id = v_bi.product_id and b.outlet_id = v_bill.outlet_id
        and b.business_id = v_bill.business_id
    ) then
      raise exception 'Line %: that batch is not of "%" at this outlet', v_line, v_bi.description using hint = 'invalid';
    end if;
    v_batch := coalesce(v_batch, public.purchase_line_batch(v_bi.id));

    insert into public.purchase_return_items (return_id, business_id, line_no, purchase_bill_item_id, product_id, batch_id,
                                              description, hsn_code, quantity, unit_code, gst_rate, cess_rate,
                                              taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise)
    values (v_return.id, v_bill.business_id, v_line, v_bi.id, v_bi.product_id, v_batch, v_bi.description, v_bi.hsn_code,
            v_qty, v_bi.unit_code, v_bi.gst_rate, v_bi.cess_rate, greatest(v_amt.t, 0), greatest(v_amt.c, 0),
            greatest(v_amt.s, 0), greatest(v_amt.ig, 0), greatest(v_amt.ce, 0),
            greatest(v_amt.t, 0) + greatest(v_amt.c, 0) + greatest(v_amt.s, 0) + greatest(v_amt.ig, 0) + greatest(v_amt.ce, 0));
  end loop;

  -- Stock out at the bill's outlet in the product's own unit (× pieces per line unit).
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, reason, note, created_by)
  select v_bill.business_id, v_bill.outlet_id, ri.product_id, -round(sum(ri.quantity * coalesce(bi.unit_factor, 1)), 3),
         'purchase_return', 'purchase_returns', v_return.id, 'returned',
         format('Debit note %s · bill %s', v_num.document_number, v_bill.vendor_invoice_number), v_user
  from public.purchase_return_items ri
  join public.purchase_bill_items bi on bi.id = ri.purchase_bill_item_id
  join public.products pr on pr.id = ri.product_id
  where ri.return_id = v_return.id and pr.track_inventory
  group by ri.product_id
  order by ri.product_id;

  for v_bi in
    select bi.* from public.purchase_return_items ri
    join public.purchase_bill_items bi on bi.id = ri.purchase_bill_item_id
    where ri.return_id = v_return.id order by ri.line_no
  loop
    select track_inventory into v_track from public.products where id = v_bi.product_id;
    if v_track then
      perform public.assert_stock_available(v_bill.business_id, v_bill.outlet_id, v_bi.product_id);
    end if;
  end loop;

  update public.purchase_returns r
  set taxable_paise = s.t, cgst_paise = s.c, sgst_paise = s.s, igst_paise = s.ig, cess_paise = s.ce, total_paise = s.tot
  from (select coalesce(sum(taxable_paise), 0) t, coalesce(sum(cgst_paise), 0) c, coalesce(sum(sgst_paise), 0) s,
               coalesce(sum(igst_paise), 0) ig, coalesce(sum(cess_paise), 0) ce, coalesce(sum(total_paise), 0) tot
        from public.purchase_return_items where return_id = v_return.id) s
  where r.id = v_return.id
  returning r.total_paise into v_total;

  perform public.refresh_purchase_bill_balance(v_bill.id);
  perform public.refresh_purchase_costs(v_bill.id, v_user, false);

  perform public.write_audit(v_bill.business_id, v_user, 'purchase.returned', 'purchase_returns', v_return.id, null,
    jsonb_build_object('document_number', v_num.document_number, 'purchase_bill_id', v_bill.id,
                       'vendor_invoice_number', v_bill.vendor_invoice_number, 'total_paise', v_total,
                       'reason', v_reason,
                       'items', (select jsonb_agg(jsonb_build_object('item', ri.description, 'quantity', ri.quantity,
                                                                     'total_paise', ri.total_paise) order by ri.line_no)
                                 from public.purchase_return_items ri where ri.return_id = v_return.id)));

  return jsonb_build_object('id', v_return.id, 'document_number', v_num.document_number, 'total_paise', v_total);
end;
$$;

-- ── Replaced: cancel a debit note (stock × factor; a rate note moves none) ──
create or replace function public.cancel_purchase_return(p_return_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_return public.purchase_returns;
  v_reason text := trim(coalesce(p_reason, ''));
begin
  select * into v_return from public.purchase_returns where id = p_return_id;
  if not found or not public.has_perm(v_return.business_id, 'purchases.post')
     or not public.can_access_outlet(v_return.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  perform 1 from public.purchase_bills where id = v_return.purchase_bill_id for update;
  select * into v_return from public.purchase_returns where id = p_return_id for update;
  if v_return.status = 'cancelled' then
    raise exception 'This debit note is already cancelled' using hint = 'already_cancelled';
  end if;
  -- A rate-difference note is the supplier's own credit note typed in: a wrong one can be taken back.
  if v_return.matched_at is not null and v_return.kind <> 'rate' then
    raise exception 'The supplier has already given a credit note for this. It cannot be cancelled.' using hint = 'matched';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Give a reason (at least 3 letters)' using hint = 'reason_required';
  end if;
  if length(v_reason) > 200 then
    raise exception 'Keep the reason under 200 letters' using hint = 'invalid';
  end if;

  if v_return.kind in ('return', 'shortage') then
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, reason, note, created_by)
    select v_return.business_id, v_return.outlet_id, ri.product_id, round(sum(ri.quantity * coalesce(bi.unit_factor, 1)), 3),
           case when v_return.kind = 'return' then 'purchase_return' else 'purchase' end,
           'purchase_returns', v_return.id, null,
           case when v_return.kind = 'return'
                then format('Cancelled debit note %s: %s', v_return.document_number, v_reason)
                else format('Short goods arrived (%s): %s', v_return.document_number, v_reason) end,
           v_user
    from public.purchase_return_items ri
    join public.purchase_bill_items bi on bi.id = ri.purchase_bill_item_id
    join public.products pr on pr.id = ri.product_id
    where ri.return_id = v_return.id and pr.track_inventory
    group by ri.product_id
    order by ri.product_id;
  end if;

  update public.purchase_returns
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_user, cancel_reason = v_reason
  where id = v_return.id;

  perform public.refresh_purchase_bill_balance(v_return.purchase_bill_id);
  perform public.refresh_purchase_costs(v_return.purchase_bill_id, v_user, false);

  perform public.write_audit(v_return.business_id, v_user, 'purchase.return_cancelled', 'purchase_returns', v_return.id,
    jsonb_build_object('status', 'posted', 'document_number', v_return.document_number, 'kind', v_return.kind),
    jsonb_build_object('status', 'cancelled', 'reason', v_reason));
end;
$$;

-- ── Supplier rate-difference credit note (value only) ───────────────────────
-- p: {client_uuid, purchase_bill_id, vendor_credit_note_no, vendor_credit_note_date, reason?,
--     items: [{purchase_bill_item_id, quantity, rate_cut_paise}]}   rate_cut_paise = less per line unit, before GST
-- GST per line at the line's rate: CGST = SGST = taxable × half the rate, each rounded (IGST on an inter-state bill).
-- Returns {id, document_number, total_paise}. Safe to retry with the same client_uuid.
create or replace function public.post_supplier_rate_credit(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_bill public.purchase_bills;
  v_client uuid;
  v_return public.purchase_returns;
  v_items jsonb;
  v_item jsonb;
  v_line integer := 0;
  v_bi public.purchase_bill_items;
  v_qty numeric;
  v_cut bigint;
  v_taxable bigint;
  v_c bigint;
  v_s bigint;
  v_ig bigint;
  v_ce bigint;
  v_num record;
  v_no text := nullif(trim(coalesce(p ->> 'vendor_credit_note_no', '')), '');
  v_date date;
  v_reason text := nullif(trim(coalesce(p ->> 'reason', '')), '');
  v_ids uuid[] := '{}';
  v_total bigint;
  v_kept numeric;
  v_line_value bigint;
  v_done bigint;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to record' using hint = 'invalid';
  end if;
  select * into v_bill from public.purchase_bills where id = nullif(p ->> 'purchase_bill_id', '')::uuid;
  if not found or not public.has_perm(v_bill.business_id, 'purchases.post')
     or not public.can_access_outlet(v_bill.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('post_supplier_rate_credit:' || v_client::text, 0));
  select * into v_return from public.purchase_returns where client_uuid = v_client;
  if found then
    if v_return.purchase_bill_id <> v_bill.id then
      raise exception 'This request was already used. Refresh the page and try again.' using hint = 'invalid';
    end if;
    return jsonb_build_object('id', v_return.id, 'document_number', v_return.document_number, 'total_paise', v_return.total_paise);
  end if;

  select * into v_bill from public.purchase_bills where id = v_bill.id for update;
  if v_bill.status <> 'posted' then
    raise exception 'A credit note can only be recorded against a posted purchase bill' using hint = 'not_posted';
  end if;
  if v_no is null or length(v_no) > 50 then
    raise exception 'Enter the supplier''s credit note number' using hint = 'invalid';
  end if;
  begin
    v_date := nullif(p ->> 'vendor_credit_note_date', '')::date;
  exception when others then
    v_date := null;
  end;
  if v_date is null or v_date > public.ist_today() then
    raise exception 'Enter the credit note date (not in the future)' using hint = 'invalid';
  end if;
  if v_date < v_bill.vendor_invoice_date then
    raise exception 'The credit note cannot be dated before the bill' using hint = 'invalid';
  end if;
  if v_reason is not null and length(v_reason) > 300 then
    raise exception 'Keep the reason under 300 letters' using hint = 'invalid';
  end if;
  v_items := p -> 'items';
  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Pick at least one item the rate was cut on' using hint = 'no_items';
  end if;
  if jsonb_array_length(v_items) > 200 then
    raise exception 'A credit note can have at most 200 items' using hint = 'too_many_items';
  end if;

  select * into v_num from public.next_debit_note_number(v_bill.business_id, public.ist_today());
  insert into public.purchase_returns (business_id, outlet_id, vendor_id, purchase_bill_id, kind, financial_year, seq,
                                       document_number, return_date, is_inter_state, reason, client_uuid, created_by,
                                       vendor_credit_note_no, vendor_credit_note_date, matched_at)
  values (v_bill.business_id, v_bill.outlet_id, v_bill.vendor_id, v_bill.id, 'rate', v_num.financial_year, v_num.seq,
          v_num.document_number, public.ist_today(), v_bill.is_inter_state,
          coalesce(v_reason, 'Rate difference on bill ' || coalesce(v_bill.vendor_invoice_number, '')),
          v_client, v_user, v_no, v_date, now())
  returning * into v_return;

  for v_item in select value from jsonb_array_elements(v_items) loop
    v_line := v_line + 1;
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'Line % is not valid', v_line using hint = 'invalid';
    end if;
    select * into v_bi from public.purchase_bill_items
    where id = nullif(v_item ->> 'purchase_bill_item_id', '')::uuid and purchase_bill_id = v_bill.id;
    if not found then
      raise exception 'Line %: that item is not on this bill', v_line using hint = 'invalid';
    end if;
    if v_bi.id = any (v_ids) then
      raise exception '"%" is listed twice', v_bi.description using hint = 'duplicate_item';
    end if;
    v_ids := v_ids || v_bi.id;
    v_qty := null;
    if trim(coalesce(v_item ->> 'quantity', '')) ~ '^[0-9]{1,9}(\.[0-9]{1,3})?$' then
      v_qty := trim(v_item ->> 'quantity')::numeric;
    end if;
    v_kept := v_bi.quantity - v_bi.short_quantity;
    if v_qty is null or v_qty <= 0 or v_qty > v_kept then
      raise exception 'Enter how many "%" the new rate is for (up to %)', v_bi.description, trim_scale(v_kept)
        using hint = 'invalid_quantity';
    end if;
    v_cut := nullif(v_item ->> 'rate_cut_paise', '')::bigint;
    if v_cut is null or v_cut <= 0 then
      raise exception 'Enter how much the rate of "%" was cut by', v_bi.description using hint = 'invalid_amount';
    end if;
    v_taxable := round(v_qty * v_cut)::bigint;
    -- Never more than what the line is still worth after short supply and earlier notes.
    v_line_value := v_bi.taxable_paise - round(v_bi.taxable_paise * v_bi.short_quantity / v_bi.quantity)::bigint;
    select coalesce(sum(ri.taxable_paise), 0) into v_done
    from public.purchase_return_items ri join public.purchase_returns r on r.id = ri.return_id
    where ri.purchase_bill_item_id = v_bi.id and r.status = 'posted' and r.kind in ('return', 'rate') and r.id <> v_return.id;
    if v_taxable > v_line_value - v_done then
      raise exception 'The credit for "%" is more than the line is still worth', v_bi.description using hint = 'too_much';
    end if;
    if v_bill.is_inter_state then
      v_ig := round(v_taxable * v_bi.gst_rate / 100)::bigint;
      v_c := 0;
      v_s := 0;
    else
      v_ig := 0;
      v_c := round(v_taxable * v_bi.gst_rate / 200)::bigint;
      v_s := v_c;
    end if;
    v_ce := round(v_taxable * v_bi.cess_rate / 100)::bigint;

    insert into public.purchase_return_items (return_id, business_id, line_no, purchase_bill_item_id, product_id, batch_id,
                                              description, hsn_code, quantity, unit_code, gst_rate, cess_rate,
                                              taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise)
    values (v_return.id, v_bill.business_id, v_line, v_bi.id, v_bi.product_id, null,
            left(v_bi.description || ' (rate difference)', 300), v_bi.hsn_code, v_qty, v_bi.unit_code, v_bi.gst_rate,
            v_bi.cess_rate, v_taxable, v_c, v_s, v_ig, v_ce, v_taxable + v_c + v_s + v_ig + v_ce);
  end loop;

  update public.purchase_returns r
  set taxable_paise = s.t, cgst_paise = s.c, sgst_paise = s.s, igst_paise = s.ig, cess_paise = s.ce, total_paise = s.tot
  from (select coalesce(sum(taxable_paise), 0) t, coalesce(sum(cgst_paise), 0) c, coalesce(sum(sgst_paise), 0) s,
               coalesce(sum(igst_paise), 0) ig, coalesce(sum(cess_paise), 0) ce, coalesce(sum(total_paise), 0) tot
        from public.purchase_return_items where return_id = v_return.id) s
  where r.id = v_return.id
  returning r.total_paise into v_total;

  perform public.refresh_purchase_bill_balance(v_bill.id);
  perform public.refresh_purchase_costs(v_bill.id, v_user, false);

  perform public.write_audit(v_bill.business_id, v_user, 'purchase.rate_credit', 'purchase_returns', v_return.id, null,
    jsonb_build_object('document_number', v_num.document_number, 'purchase_bill_id', v_bill.id,
                       'vendor_invoice_number', v_bill.vendor_invoice_number, 'vendor_credit_note_no', v_no,
                       'vendor_credit_note_date', v_date, 'total_paise', v_total));
  return jsonb_build_object('id', v_return.id, 'document_number', v_num.document_number, 'total_paise', v_total);
end;
$$;

-- ── Landed cost: spread a courier / freight amount over a bill's goods ──────
-- p: {client_uuid, purchase_bill_id, amount_paise, description?, source_item_id?}
-- Returns {id, lines: [{purchase_bill_item_id, share_paise}]}. Safe to retry with the same client_uuid.
create or replace function public.add_landed_cost(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_bill public.purchase_bills;
  v_client uuid;
  v_cost public.purchase_landed_costs;
  v_amount bigint;
  v_desc text;
  v_source public.purchase_bill_items;
  v_source_bill uuid;
  v_used bigint;
  v_base bigint;
  v_lines jsonb;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to add' using hint = 'invalid';
  end if;
  select * into v_bill from public.purchase_bills where id = nullif(p ->> 'purchase_bill_id', '')::uuid;
  if not found or not public.has_perm(v_bill.business_id, 'purchases.post')
     or not public.can_access_outlet(v_bill.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('add_landed_cost:' || v_client::text, 0));
  select * into v_cost from public.purchase_landed_costs where client_uuid = v_client;
  if found then
    return jsonb_build_object('id', v_cost.id, 'lines', (
      select coalesce(jsonb_agg(jsonb_build_object('purchase_bill_item_id', l.purchase_bill_item_id, 'share_paise', l.share_paise)), '[]'::jsonb)
      from public.purchase_landed_cost_lines l where l.landed_cost_id = v_cost.id));
  end if;
  select * into v_bill from public.purchase_bills where id = v_bill.id for update;
  if v_bill.status <> 'posted' then
    raise exception 'Courier or freight can only be added to a posted bill' using hint = 'not_posted';
  end if;
  v_amount := nullif(p ->> 'amount_paise', '')::bigint;
  if v_amount is null or v_amount <= 0 or v_amount > 99999999999 then
    raise exception 'Enter the courier or freight amount (before GST)' using hint = 'invalid_amount';
  end if;
  v_desc := coalesce(nullif(trim(coalesce(p ->> 'description', '')), ''), 'Courier / freight');
  if length(v_desc) > 120 then
    raise exception 'Keep the description under 120 letters' using hint = 'invalid';
  end if;

  if nullif(p ->> 'source_item_id', '') is not null then
    select i.* into v_source from public.purchase_bill_items i
    join public.purchase_bills b on b.id = i.purchase_bill_id
    where i.id = (p ->> 'source_item_id')::uuid and i.business_id = v_bill.business_id and b.status = 'posted';
    if not found then
      raise exception 'That courier bill line was not found' using hint = 'invalid';
    end if;
    if v_source.product_id is not null then
      raise exception '"%" is goods, not a courier or freight charge', v_source.description using hint = 'invalid';
    end if;
    if v_source.purchase_bill_id = v_bill.id then
      v_source_bill := v_bill.id;
    else
      v_source_bill := v_source.purchase_bill_id;
    end if;
    select coalesce(sum(lc.amount_paise), 0) into v_used from public.purchase_landed_costs lc
    where lc.source_item_id = v_source.id and lc.status = 'posted';
    if v_used + v_amount > v_source.taxable_paise then
      raise exception 'Only % of that charge is left to spread', to_char((v_source.taxable_paise - v_used) / 100.0, 'FM999999999990.00')
        using hint = 'too_much';
    end if;
  end if;

  -- The goods still kept on each line, valued (after short supply and returns so far).
  create temporary table if not exists pg_temp.landed_split (item_id uuid, line_no int, base bigint, share bigint, frac numeric) on commit drop;
  delete from pg_temp.landed_split;
  insert into pg_temp.landed_split (item_id, line_no, base)
  select i.id, i.line_no,
         greatest(i.taxable_paise - round(i.taxable_paise * i.short_quantity / i.quantity)::bigint
                  - coalesce((select sum(ri.taxable_paise) from public.purchase_return_items ri
                              join public.purchase_returns r on r.id = ri.return_id
                              where ri.purchase_bill_item_id = i.id and r.status = 'posted' and r.kind = 'return'), 0), 0)
  from public.purchase_bill_items i
  where i.purchase_bill_id = v_bill.id and i.product_id is not null;
  delete from pg_temp.landed_split where base <= 0;
  select coalesce(sum(base), 0) into v_base from pg_temp.landed_split;
  if v_base <= 0 then
    raise exception 'This bill has no goods left to spread the charge over' using hint = 'no_goods';
  end if;
  update pg_temp.landed_split set share = floor(v_amount::numeric * base / v_base)::bigint,
                                  frac = (v_amount::numeric * base / v_base) - floor(v_amount::numeric * base / v_base);
  -- Largest remainder: the paise left go to the lines with the biggest fractions.
  select v_amount - coalesce(sum(share), 0) into v_used from pg_temp.landed_split;
  update pg_temp.landed_split s set share = s.share + 1
  from (select item_id from pg_temp.landed_split order by frac desc, base desc, line_no limit v_used) x
  where s.item_id = x.item_id;

  insert into public.purchase_landed_costs (business_id, purchase_bill_id, source_bill_id, source_item_id, description,
                                            amount_paise, client_uuid, created_by)
  values (v_bill.business_id, v_bill.id, v_source_bill, v_source.id, v_desc, v_amount, v_client, v_user)
  returning * into v_cost;
  insert into public.purchase_landed_cost_lines (landed_cost_id, business_id, purchase_bill_item_id, share_paise)
  select v_cost.id, v_bill.business_id, s.item_id, s.share from pg_temp.landed_split s;

  perform public.refresh_purchase_costs(v_bill.id, v_user, false);

  select coalesce(jsonb_agg(jsonb_build_object('purchase_bill_item_id', s.item_id, 'share_paise', s.share) order by s.line_no), '[]'::jsonb)
  into v_lines from pg_temp.landed_split s;
  perform public.write_audit(v_bill.business_id, v_user, 'purchase.landed_cost_added', 'purchase_landed_costs', v_cost.id, null,
    jsonb_build_object('purchase_bill_id', v_bill.id, 'vendor_invoice_number', v_bill.vendor_invoice_number,
                       'description', v_desc, 'amount_paise', v_amount, 'lines', v_lines));
  return jsonb_build_object('id', v_cost.id, 'lines', v_lines);
end;
$$;

create or replace function public.cancel_landed_cost(p_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_cost public.purchase_landed_costs;
  v_bill public.purchase_bills;
  v_reason text := trim(coalesce(p_reason, ''));
begin
  select * into v_cost from public.purchase_landed_costs where id = p_id;
  if not found then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_bill from public.purchase_bills where id = v_cost.purchase_bill_id;
  if not public.has_perm(v_cost.business_id, 'purchases.post') or not public.can_access_outlet(v_bill.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_cost from public.purchase_landed_costs where id = p_id for update;
  if v_cost.status = 'cancelled' then
    raise exception 'This charge is already removed' using hint = 'already_cancelled';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 200 then
    raise exception 'Give a reason (3 to 200 letters)' using hint = 'reason_required';
  end if;
  update public.purchase_landed_costs
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_user, cancel_reason = v_reason
  where id = v_cost.id;
  perform public.refresh_purchase_costs(v_cost.purchase_bill_id, v_user, false);
  perform public.write_audit(v_cost.business_id, v_user, 'purchase.landed_cost_removed', 'purchase_landed_costs', v_cost.id,
    jsonb_build_object('status', 'posted', 'amount_paise', v_cost.amount_paise),
    jsonb_build_object('status', 'cancelled', 'reason', v_reason));
end;
$$;

revoke execute on function public.post_supplier_rate_credit(jsonb) from public, anon, authenticated;
revoke execute on function public.add_landed_cost(jsonb) from public, anon, authenticated;
revoke execute on function public.cancel_landed_cost(uuid, text) from public, anon, authenticated;
grant execute on function public.post_supplier_rate_credit(jsonb) to authenticated;
grant execute on function public.add_landed_cost(jsonb) to authenticated;
grant execute on function public.cancel_landed_cost(uuid, text) to authenticated;
