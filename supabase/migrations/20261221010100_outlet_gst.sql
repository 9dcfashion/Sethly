-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 (gst): GST per outlet, served shelf items, prices below a paisa
-- ════════════════════════════════════════════════════════════════════════════
-- D19 / D01. Additive; the live app keeps working before the new code is deployed.
--
-- 1. outlets.restaurant_gst_rate: GST on restaurant service (SAC 996331) at this outlet.
--      null  each dish keeps its own rate (how every outlet works today, the default)
--      5     standalone restaurant/cafe: 5 % without input tax credit
--      18    "specified premises" (inside a hotel whose rooms were above Rs 7,500 a night):
--            18 % with input tax credit
--    set_outlet_restaurant_gst() saves it (settings.manage) and re-rates the food on
--    running orders of that outlet; a trigger gives every new order line with SAC 996331
--    the outlet's rate, so the bill, the settle screen and the server agree without the
--    cashier choosing a rate. Outdoor catering (996334), rooms (996311) and packed shelf
--    goods keep their own rates.
-- 2. products.served_price_paise: the menu price of a shelf item when it is served at a
--    table (D01: Coke Rs 40 off the shelf, Rs 60 served). A bill line with
--    items[i].meta.restaurant_service = true may be billed at it; stock still leaves from
--    the same product. The app server bills that line as restaurant service (SAC 996331,
--    the outlet's rate, 5 % when the outlet has none).
-- 3. products.sale_price_exact_paise / sales_invoice_items.unit_price_exact_paise: a unit
--    price with 2 decimals of a paisa (D09: Rs 30.94 a strip of 15 = Rs 2.0627 a tablet,
--    10 tablets = Rs 20.63). Every line amount stays whole paise; sale_price_paise and
--    unit_price_paise keep the price rounded to the paisa for every existing reader.
-- 4. post_sales_invoice: the 20261219120500 body with the served price and exact prices
--    accepted (same signature, same behaviour for every existing payload).

-- ── 1. Outlet rate ──────────────────────────────────────────────────────────
alter table public.outlets add column if not exists restaurant_gst_rate numeric(5,2);
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'outlets_restaurant_gst_rate_check') then
    alter table public.outlets add constraint outlets_restaurant_gst_rate_check
      check (restaurant_gst_rate is null or restaurant_gst_rate in (5, 18));
  end if;
end $$;
comment on column public.outlets.restaurant_gst_rate is
  'GST on restaurant service (SAC 996331) here: null = each dish''s own rate; 5 = no ITC; 18 = specified premises, with ITC.';

-- New order lines of restaurant service take the outlet's rate (shelf goods keep theirs).
create or replace function public.order_items_outlet_gst()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_rate numeric;
begin
  if coalesce(new.hsn_code, '') like '996331%' and not coalesce(new.is_shelf, false) then
    select restaurant_gst_rate into v_rate from public.outlets where id = new.outlet_id;
    if v_rate is not null then
      new.gst_rate := v_rate;
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.order_items_outlet_gst() from public, anon, authenticated;
drop trigger if exists order_items_outlet_gst on public.order_items;
create trigger order_items_outlet_gst before insert on public.order_items
  for each row execute function public.order_items_outlet_gst();

create or replace function public.set_outlet_restaurant_gst(p_outlet_id uuid, p_rate numeric)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
  v_moved integer;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id for update;
  if not found or not public.has_perm(v_outlet.business_id, 'settings.manage') then
    raise exception 'You are not allowed to change this outlet' using errcode = '42501';
  end if;
  if p_rate is not null and p_rate not in (5, 18) then
    raise exception 'GST on food is 5 %% or 18 %%';
  end if;
  if v_outlet.restaurant_gst_rate is not distinct from p_rate then
    return;
  end if;
  update public.outlets set restaurant_gst_rate = p_rate where id = p_outlet_id;
  -- Food already on running orders here is billed at the new rate (each dish's own rate when cleared).
  update public.order_items oi
  set gst_rate = coalesce(p_rate, (select p.gst_rate from public.products p where p.id = oi.product_id), oi.gst_rate)
  from public.orders o
  where o.id = oi.order_id and oi.outlet_id = p_outlet_id and o.status in ('pending', 'open')
    and coalesce(oi.hsn_code, '') like '996331%' and not coalesce(oi.is_shelf, false) and oi.status <> 'void';
  get diagnostics v_moved = row_count;
  perform public.write_audit(v_outlet.business_id, auth.uid(), 'outlet.restaurant_gst', 'outlets', p_outlet_id,
    jsonb_build_object('restaurant_gst_rate', v_outlet.restaurant_gst_rate),
    jsonb_build_object('restaurant_gst_rate', p_rate, 'running_items_rerated', v_moved));
end;
$$;
revoke execute on function public.set_outlet_restaurant_gst(uuid, numeric) from public, anon;
grant execute on function public.set_outlet_restaurant_gst(uuid, numeric) to authenticated;

-- ── 2 + 3. Product and line columns ─────────────────────────────────────────
alter table public.products add column if not exists served_price_paise bigint;
alter table public.products add column if not exists sale_price_exact_paise numeric(16,2);
alter table public.sales_invoice_items add column if not exists unit_price_exact_paise numeric(16,2);
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'products_served_price_check') then
    alter table public.products add constraint products_served_price_check check (served_price_paise is null or served_price_paise >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'products_sale_price_exact_check') then
    alter table public.products add constraint products_sale_price_exact_check
      check (sale_price_exact_paise is null or (sale_price_exact_paise >= 0 and round(sale_price_exact_paise) = sale_price_paise));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'sales_invoice_items_exact_price_check') then
    alter table public.sales_invoice_items add constraint sales_invoice_items_exact_price_check
      check (unit_price_exact_paise is null or round(unit_price_exact_paise) = unit_price_paise);
  end if;
end $$;
-- A price changed anywhere that does not know the exact price (bulk price edit, import, quick
-- purchase, style sizes) drops the old exact price instead of failing the check above or
-- billing the old fraction.
create or replace function public.products_exact_price_sync()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' and new.sale_price_paise is distinct from old.sale_price_paise
     and new.sale_price_exact_paise is not distinct from old.sale_price_exact_paise then
    new.sale_price_exact_paise := null;
  end if;
  if new.sale_price_exact_paise is not null and round(new.sale_price_exact_paise) <> new.sale_price_paise then
    new.sale_price_exact_paise := null;
  end if;
  return new;
end;
$$;
revoke execute on function public.products_exact_price_sync() from public, anon, authenticated;
drop trigger if exists products_exact_price_sync on public.products;
create trigger products_exact_price_sync before insert or update of sale_price_paise, sale_price_exact_paise on public.products
  for each row execute function public.products_exact_price_sync();

comment on column public.products.served_price_paise is 'Menu price when this shelf item is served at a table (restaurant service). Null = not sold that way.';
comment on column public.products.sale_price_exact_paise is 'Sale price with 2 decimals of a paisa (Rs 2.0627 = 206.27); sale_price_paise is it rounded.';
comment on column public.sales_invoice_items.unit_price_exact_paise is 'Unit price with 2 decimals of a paisa when it has them; unit_price_paise is it rounded.';

-- ── 4. post_sales_invoice ───────────────────────────────────────────────────
create or replace function public.post_sales_invoice(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business_id uuid := (p ->> 'business_id')::uuid;
  v_outlet_id uuid := (p ->> 'outlet_id')::uuid;
  v_client_uuid uuid := (p ->> 'client_uuid')::uuid;
  v_source text := p ->> 'source';
  v_device_id uuid := nullif(p ->> 'device_id', '')::uuid;
  v_offline boolean := (p ->> 'source') = 'pos_offline';
  v_doc_type text := p ->> 'document_type';
  v_supply_type text := coalesce(p ->> 'supply_type', 'b2c');
  v_customer_id uuid := nullif(p ->> 'customer_id', '')::uuid;
  v_cust jsonb := coalesce(p -> 'customer', '{}'::jsonb);
  v_pos_state text := p ->> 'place_of_supply_state';
  v_inter boolean := coalesce((p ->> 'is_inter_state')::boolean, false);
  v_subtotal bigint := (p ->> 'subtotal_paise')::bigint;
  v_discount bigint := coalesce((p ->> 'discount_paise')::bigint, 0);
  v_taxable bigint := (p ->> 'taxable_paise')::bigint;
  v_cgst bigint := coalesce((p ->> 'cgst_paise')::bigint, 0);
  v_sgst bigint := coalesce((p ->> 'sgst_paise')::bigint, 0);
  v_igst bigint := coalesce((p ->> 'igst_paise')::bigint, 0);
  v_cess bigint := coalesce((p ->> 'cess_paise')::bigint, 0);
  v_round_off bigint := coalesce((p ->> 'round_off_paise')::bigint, 0);
  v_total bigint := (p ->> 'total_paise')::bigint;
  v_today date := public.ist_today();
  v_date date;
  v_fy text;
  v_business public.businesses;
  v_outlet public.outlets;
  v_device public.pos_devices;
  v_customer public.customers;
  v_series public.invoice_series;
  v_existing public.sales_invoices;
  v_seller_gstin text;
  v_seller_state text;
  v_number text;
  v_seq bigint;
  v_invoice_id uuid;
  v_item jsonb;
  v_pay jsonb;
  v_line integer := 0;
  v_product public.products;
  v_sum_taxable bigint := 0;
  v_sum_cgst bigint := 0;
  v_sum_sgst bigint := 0;
  v_sum_igst bigint := 0;
  v_sum_cess bigint := 0;
  v_sum_discount bigint := 0;
  v_paid bigint := 0;
  v_due bigint := 0;
  v_max_discount numeric;
  v_discount_pct numeric;
  v_warnings jsonb := '[]'::jsonb;
  v_can_override boolean;
  v_item_count integer;
  -- retail (group M): offers, box/pack units, styles.
  v_offer_discount bigint := 0;
  -- wave 1: what the cashier's limit (or a manager's approval) applies to.
  v_limit_discount bigint;
  v_unit public.product_units;
  v_factor numeric;
  v_list_price bigint;
  -- wave 2 (gst): restaurant service on a shelf item, prices with fractions of a paisa.
  v_served boolean;
  v_exact numeric;
  v_list_exact numeric;
begin
  -- 1. Idempotency: a retried request returns the invoice that was already posted.
  select * into v_existing from public.sales_invoices where client_uuid = v_client_uuid;
  if found then
    if v_existing.business_id <> v_business_id then
      raise exception 'Duplicate request id';
    end if;
    return jsonb_build_object('invoice_id', v_existing.id, 'invoice_number', v_existing.invoice_number,
                              'public_token', v_existing.public_token, 'duplicate', true, 'warnings', '[]'::jsonb);
  end if;

  -- 2. Who and where.
  select * into v_business from public.businesses where id = v_business_id;
  select * into v_outlet from public.outlets where id = v_outlet_id;
  if v_business.id is null or v_outlet.id is null or v_outlet.business_id <> v_business_id then
    raise exception 'Outlet not found';
  end if;
  if not public.has_perm_for(p_actor, v_business_id, 'sales.create')
     or not public.can_access_outlet_for(p_actor, v_outlet_id) then
    raise exception 'You are not allowed to create bills for this outlet' using errcode = '42501';
  end if;
  if not v_outlet.is_active then
    raise exception 'This outlet is not active';
  end if;
  if v_source not in ('pos_online', 'pos_offline', 'back_office') then
    raise exception 'Unknown bill source';
  end if;

  v_item_count := jsonb_array_length(coalesce(p -> 'items', '[]'::jsonb));
  if v_item_count = 0 then
    raise exception 'A bill needs at least one item';
  end if;

  -- 3. Date and financial year. Online bills are always dated today (IST);
  --    offline bills keep the date they were printed with.
  v_date := case when v_offline then coalesce(nullif(p ->> 'invoice_date', '')::date, v_today) else v_today end;
  if v_date > v_today then
    raise exception 'The bill date cannot be in the future';
  end if;
  v_fy := public.financial_year(v_date);

  -- 4. Seller identity and document type.
  v_seller_gstin := case when v_business.gst_scheme = 'unregistered' then null
                         else coalesce(v_outlet.gstin, v_business.gstin) end;
  v_seller_state := coalesce(left(v_seller_gstin, 2), v_outlet.state_code);

  if (v_business.gst_scheme = 'composition' and v_doc_type <> 'bill_of_supply')
     or (v_business.gst_scheme = 'unregistered' and v_doc_type <> 'cash_memo')
     or (v_business.gst_scheme = 'regular' and v_doc_type not in ('tax_invoice', 'bill_of_supply')) then
    raise exception 'Document type % is not valid for a % business', v_doc_type, v_business.gst_scheme;
  end if;
  if v_inter is distinct from (v_seller_state <> v_pos_state) then
    raise exception 'Inter-state flag does not match the place of supply';
  end if;

  -- 5. Customer.
  if v_customer_id is not null then
    select * into v_customer from public.customers where id = v_customer_id and business_id = v_business_id;
    if not found then
      raise exception 'Customer not found';
    end if;
  end if;
  if v_supply_type = 'b2b' and nullif(v_cust ->> 'gstin', '') is null then
    raise exception 'A B2B bill needs the customer''s GSTIN';
  end if;

  -- 6. Totals must be internally consistent (the CHECK constraints repeat this).
  for v_item in select * from jsonb_array_elements(p -> 'items') loop
    v_sum_taxable := v_sum_taxable + (v_item ->> 'taxable_paise')::bigint;
    v_sum_cgst := v_sum_cgst + coalesce((v_item ->> 'cgst_paise')::bigint, 0);
    v_sum_sgst := v_sum_sgst + coalesce((v_item ->> 'sgst_paise')::bigint, 0);
    v_sum_igst := v_sum_igst + coalesce((v_item ->> 'igst_paise')::bigint, 0);
    v_sum_cess := v_sum_cess + coalesce((v_item ->> 'cess_paise')::bigint, 0);
    v_sum_discount := v_sum_discount + coalesce((v_item ->> 'discount_paise')::bigint, 0);
    -- retail: the offer part of a line discount can never be more than the discount itself.
    if coalesce((v_item ->> 'offer_discount_paise')::bigint, 0) < 0
       or coalesce((v_item ->> 'offer_discount_paise')::bigint, 0) > coalesce((v_item ->> 'discount_paise')::bigint, 0) then
      raise exception 'Offer discount on a line is not valid';
    end if;
    v_offer_discount := v_offer_discount + coalesce((v_item ->> 'offer_discount_paise')::bigint, 0);
  end loop;
  if v_sum_taxable <> v_taxable or v_sum_cgst <> v_cgst or v_sum_sgst <> v_sgst
     or v_sum_igst <> v_igst or v_sum_cess <> v_cess or v_sum_discount <> v_discount then
    raise exception 'Bill totals do not match its lines';
  end if;

  -- 7. Discount limit for the cashier's role (or the percent a manager approved, via
  --    max_discount_for). Neither offers (retail, checked by the app server) nor the owner's
  --    timed clearance prices (stock, 20261219070600) are the cashier's discount.
  v_limit_discount := greatest(v_discount - v_offer_discount
                               - public.clearance_allowance_paise(v_business_id, v_outlet_id, p -> 'items', now()), 0);
  if v_limit_discount > 0 then
    v_max_discount := public.max_discount_for(p_actor, v_business_id);
    v_discount_pct := case when v_subtotal > 0 then round(v_limit_discount * 100.0 / v_subtotal, 2) else 0 end;
    if v_discount_pct > v_max_discount then
      if v_offline then
        -- The customer already has this bill, so it is accepted and flagged.
        v_warnings := v_warnings || jsonb_build_object('code', 'discount_over_limit',
          'message', format('Discount %s%% is above the role limit of %s%%', v_discount_pct, v_max_discount));
        perform public.write_audit(v_business_id, p_actor, 'sale.offline_discount_over_limit', 'sales_invoices', null,
          null, jsonb_build_object('client_uuid', v_client_uuid, 'discount_percent', v_discount_pct, 'limit', v_max_discount));
      else
        raise exception '%', format('Discount of %s%% is above your limit of %s%%', v_discount_pct, v_max_discount)
          using hint = 'discount_over_limit';
      end if;
    end if;
  end if;

  -- 8. Payments: must add up to the bill total; "credit" needs a customer.
  for v_pay in select * from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) loop
    if (v_pay ->> 'amount_paise')::bigint <= 0 then
      raise exception 'Payment amounts must be more than zero';
    end if;
    v_paid := v_paid + (v_pay ->> 'amount_paise')::bigint;
    if v_pay ->> 'mode' = 'credit' then
      v_due := v_due + (v_pay ->> 'amount_paise')::bigint;
    end if;
  end loop;
  if v_paid <> v_total then
    raise exception 'Payments (%) do not add up to the bill total (%)',
      to_char(v_paid / 100.0, 'FM999999999990.00'), to_char(v_total / 100.0, 'FM999999999990.00');
  end if;
  if v_due > 0 and v_customer_id is null then
    raise exception 'Select a customer to give credit';
  end if;

  -- 9. Number. Device series: the device issued the number and the server checks it.
  --    Server series: allocate the next number under a row lock (no gaps, no duplicates).
  if v_device_id is not null then
    select * into v_device from public.pos_devices where id = v_device_id for update;
    if not found or v_device.business_id <> v_business_id or v_device.outlet_id <> v_outlet_id then
      raise exception 'This POS device is not registered for this outlet' using hint = 'device_invalid';
    end if;
    if not v_device.is_active then
      raise exception 'This POS device has been deactivated' using hint = 'device_inactive';
    end if;

    v_series := public.lock_series(v_business_id, v_outlet_id, v_device_id, 'invoice', v_fy);
    v_number := p ->> 'invoice_number';
    -- The device renders numbers from the series format; read the running number back out of it.
    v_seq := public.series_sequence_of(v_series.number_format, v_series.prefix, v_fy, v_number);
    if v_seq is null then
      raise exception 'Bill number % does not belong to this device''s series (%/%)',
        coalesce(v_number, '(none)'), v_series.prefix, v_fy using hint = 'number_invalid';
    end if;
    if v_seq < 1 then
      raise exception 'Bill number % is not valid', v_number using hint = 'number_invalid';
    end if;
    if exists (
      select 1 from public.sales_invoices i
      where i.business_id = v_business_id and coalesce(i.seller_gstin, '') = coalesce(v_seller_gstin, '')
        and i.financial_year = v_fy and i.invoice_number = v_number
    ) then
      raise exception 'Bill number % has already been used', v_number using hint = 'number_conflict';
    end if;

    if v_seq > v_series.next_number then
      v_warnings := v_warnings || jsonb_build_object('code', 'series_gap',
        'message', format('Numbers %s to %s of series %s are missing', v_series.next_number, v_seq - 1, v_series.prefix));
      perform public.write_audit(v_business_id, p_actor, 'series.gap', 'invoice_series', v_series.id, null,
        jsonb_build_object('expected', v_series.next_number, 'received', v_seq, 'invoice_number', v_number,
                           'device_id', v_device_id));
    end if;
    if v_seq >= v_series.next_number then
      update public.invoice_series set next_number = v_seq + 1 where id = v_series.id;
    end if;
    update public.pos_devices set last_seen_at = now() where id = v_device_id;
  else
    v_series := public.lock_series(v_business_id, v_outlet_id, null, 'invoice', v_fy);
    v_seq := v_series.next_number;
    v_number := public.format_series_number(v_series.number_format, v_series.prefix, v_fy, v_seq);
    update public.invoice_series set next_number = v_seq + 1 where id = v_series.id;
  end if;

  -- 10. Invoice header.
  insert into public.sales_invoices (
    business_id, outlet_id, series_id, pos_device_id, invoice_number, financial_year, document_type, invoice_date,
    seller_gstin, seller_state_code,
    customer_id, customer_name, customer_phone, customer_email, customer_gstin, customer_address,
    customer_pincode, customer_state_code,
    supply_type, place_of_supply_state, pos_override_reason, is_inter_state, reverse_charge,
    subtotal_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise,
    round_off_paise, total_paise, amount_due_paise, amount_in_words, notes,
    public_token, client_uuid, source, created_by
  ) values (
    v_business_id, v_outlet_id, v_series.id, v_device_id, v_number, v_fy, v_doc_type, v_date,
    v_seller_gstin, v_seller_state,
    v_customer_id,
    nullif(trim(coalesce(v_cust ->> 'name', '')), ''),
    nullif(v_cust ->> 'phone', ''),
    nullif(lower(trim(coalesce(v_cust ->> 'email', ''))), ''),
    nullif(upper(v_cust ->> 'gstin'), ''),
    nullif(trim(coalesce(v_cust ->> 'address', '')), ''),
    nullif(v_cust ->> 'pincode', ''),
    nullif(v_cust ->> 'state_code', ''),
    v_supply_type, v_pos_state, nullif(trim(coalesce(p ->> 'pos_override_reason', '')), ''), v_inter,
    coalesce((p ->> 'reverse_charge')::boolean, false),
    v_subtotal, v_discount, v_taxable, v_cgst, v_sgst, v_igst, v_cess,
    v_round_off, v_total, v_due, p ->> 'amount_in_words', nullif(trim(coalesce(p ->> 'notes', '')), ''),
    coalesce(nullif(p ->> 'public_token', ''), public.random_token()), v_client_uuid, v_source, p_actor
  ) returning id into v_invoice_id;

  -- 11. Lines + stock.
  v_can_override := public.has_perm_for(p_actor, v_business_id, 'sales.price_override');
  for v_item in select * from jsonb_array_elements(p -> 'items') loop
    v_line := v_line + 1;
    v_product := null;

    if nullif(v_item ->> 'product_id', '') is not null then
      select * into v_product from public.products
      where id = (v_item ->> 'product_id')::uuid and business_id = v_business_id;
      if not found then
        raise exception 'Line %: product not found', v_line;
      end if;
      -- retail: a style is only the size grid; one of its sizes is billed.
      if v_product.is_style then
        raise exception 'Line %: pick a size or colour of "%"', v_line, v_product.name;
      end if;
    end if;

    -- wave 2 (gst): items[i].meta.restaurant_service = true is a shelf item served at a table
    -- (restaurant service, the outlet's rate, checked by the app server); it may be billed at
    -- the product's served price. A unit price may carry 2 decimals of a paisa
    -- (unit_price_exact_paise, e.g. 206.27 for Rs 2.0627 a tablet); unit_price_paise is it rounded.
    v_served := coalesce(jsonb_typeof(v_item -> 'meta') = 'object'
                         and jsonb_typeof(v_item -> 'meta' -> 'restaurant_service') = 'boolean'
                         and (v_item -> 'meta' ->> 'restaurant_service')::boolean, false);
    v_exact := coalesce(nullif(v_item ->> 'unit_price_exact_paise', '')::numeric, (v_item ->> 'unit_price_paise')::numeric);
    if v_exact < 0 or v_exact <> round(v_exact, 2) or round(v_exact) <> (v_item ->> 'unit_price_paise')::bigint then
      raise exception 'Line %: the unit price is not valid', v_line;
    end if;

    -- retail: a box/pack line is priced and counted by its pack size (stock stays in the product's own unit).
    v_factor := 1;
    v_list_price := v_product.sale_price_paise;
    v_list_exact := coalesce(v_product.sale_price_exact_paise, v_product.sale_price_paise);
    if v_product.id is not null and coalesce(nullif(v_item ->> 'unit_code', ''), v_product.unit_code) <> v_product.unit_code then
      select * into v_unit from public.product_units
      where product_id = v_product.id and unit_code = v_item ->> 'unit_code' and is_active;
      if found then
        v_factor := v_unit.factor;
        v_list_price := v_unit.price_paise;
        v_list_exact := v_unit.price_paise;
      end if;
    end if;

    if v_product.id is not null then
      -- channels: an app order's dish is billed at the app price it was ordered at.
      if v_exact <> v_list_exact
         and not (v_served and v_product.served_price_paise is not null and v_exact = v_product.served_price_paise)
         and not public.channel_price_matches(v_business_id, v_client_uuid, v_product.id, (v_item ->> 'unit_price_paise')::bigint) then
        if v_offline then
          -- Offline prices are what the customer paid; accept and log the difference.
          perform public.write_audit(v_business_id, p_actor, 'sale.offline_price_mismatch', 'sales_invoices', v_invoice_id,
            jsonb_build_object('product_id', v_product.id, 'price_paise', v_list_price),
            jsonb_build_object('price_paise', (v_item ->> 'unit_price_paise')::bigint, 'invoice_number', v_number,
                               'product', v_product.name));
        elsif not v_can_override then
          raise exception 'Line %: you are not allowed to change the price of "%"', v_line, v_product.name
            using hint = 'price_override_denied';
        else
          perform public.write_audit(v_business_id, p_actor, 'sale.price_override', 'sales_invoices', v_invoice_id,
            jsonb_build_object('product_id', v_product.id, 'price_paise', v_list_price),
            jsonb_build_object('price_paise', (v_item ->> 'unit_price_paise')::bigint, 'invoice_number', v_number,
                               'product', v_product.name));
        end if;
      end if;
    end if;

    insert into public.sales_invoice_items (
      invoice_id, business_id, line_no, product_id, description, hsn_code, quantity, unit_code,
      unit_price_paise, price_includes_tax, discount_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise,
      offer_discount_paise, unit_factor, unit_price_exact_paise
    ) values (
      v_invoice_id, v_business_id, v_line, v_product.id,
      coalesce(nullif(trim(coalesce(v_item ->> 'description', '')), ''), v_product.name),
      nullif(v_item ->> 'hsn_code', ''),
      (v_item ->> 'quantity')::numeric,
      coalesce(nullif(v_item ->> 'unit_code', ''), 'PCS'),
      (v_item ->> 'unit_price_paise')::bigint,
      coalesce((v_item ->> 'price_includes_tax')::boolean, true),
      coalesce((v_item ->> 'discount_paise')::bigint, 0),
      (v_item ->> 'taxable_paise')::bigint,
      coalesce((v_item ->> 'gst_rate')::numeric, 0),
      coalesce((v_item ->> 'cess_rate')::numeric, 0),
      coalesce((v_item ->> 'cgst_paise')::bigint, 0),
      coalesce((v_item ->> 'sgst_paise')::bigint, 0),
      coalesce((v_item ->> 'igst_paise')::bigint, 0),
      coalesce((v_item ->> 'cess_paise')::bigint, 0),
      (v_item ->> 'total_paise')::bigint,
      coalesce((v_item ->> 'offer_discount_paise')::bigint, 0),
      v_factor,
      case when v_exact <> round(v_exact) then v_exact end
    );

    if v_product.id is not null and v_product.track_inventory then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_business_id, v_outlet_id, v_product.id, -round((v_item ->> 'quantity')::numeric * v_factor, 3), 'sale',
              'sales_invoices', v_invoice_id, 'Sale ' || v_number, p_actor);

      if v_offline then
        if (select quantity < 0 from public.stock_levels where product_id = v_product.id and outlet_id = v_outlet_id)
           and not v_business.allow_negative_stock then
          v_warnings := v_warnings || jsonb_build_object('code', 'negative_stock',
            'message', format('Stock of "%s" went below zero', v_product.name));
        end if;
      else
        perform public.assert_stock_available(v_business_id, v_outlet_id, v_product.id);
      end if;
    end if;
  end loop;

  -- retail: which offer gave how much on which line (offer report, supplier claims).
  perform public.record_sale_offers(v_invoice_id, v_business_id, p -> 'offers');

  -- 12. Payments.
  insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, received_on, created_by)
  select v_invoice_id, v_business_id, x ->> 'mode', (x ->> 'amount_paise')::bigint,
         nullif(trim(coalesce(x ->> 'reference', '')), ''), v_date, p_actor
  from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) x;

  -- 13. WhatsApp consent captured at the counter.
  if v_customer_id is not null and coalesce((p ->> 'whatsapp_opt_in')::boolean, false) and not v_customer.whatsapp_opt_in then
    update public.customers set whatsapp_opt_in = true where id = v_customer_id;
    v_customer.whatsapp_opt_in := true;
  end if;

  -- 14. Receipts (transactional outbox).
  if coalesce((p -> 'notify' ->> 'email')::boolean, false) and v_business.notify_email_enabled
     and nullif(v_cust ->> 'email', '') is not null then
    perform public.queue_invoice_notification(v_invoice_id, 'email', lower(trim(v_cust ->> 'email')), p_actor);
  end if;
  if coalesce((p -> 'notify' ->> 'whatsapp')::boolean, false) and v_business.notify_whatsapp_enabled
     and v_customer_id is not null and v_customer.whatsapp_opt_in and nullif(v_cust ->> 'phone', '') is not null then
    perform public.queue_invoice_notification(v_invoice_id, 'whatsapp', v_cust ->> 'phone', p_actor);
  end if;

  -- 15. Audit: place-of-supply override.
  if nullif(trim(coalesce(p ->> 'pos_override_reason', '')), '') is not null then
    perform public.write_audit(v_business_id, p_actor, 'sale.place_of_supply_override', 'sales_invoices', v_invoice_id,
      null, jsonb_build_object('place_of_supply_state', v_pos_state, 'reason', p ->> 'pos_override_reason',
                               'invoice_number', v_number));
  end if;

  return jsonb_build_object('invoice_id', v_invoice_id, 'invoice_number', v_number,
                            'public_token', (select public_token from public.sales_invoices where id = v_invoice_id),
                            'duplicate', false, 'warnings', v_warnings);
end;
$$;

revoke execute on function public.post_sales_invoice(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.post_sales_invoice(uuid, jsonb) to service_role;
