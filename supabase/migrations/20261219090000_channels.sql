-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Online channels (Swiggy, Zomato, …), brands and GST section 9(5)
-- ════════════════════════════════════════════════════════════════════════════
-- No aggregator API is called (there are no partner credentials): staff type an
-- app order in, in seconds. Additive only: new tables, new nullable / defaulted
-- columns, new functions and triggers. One existing function is redefined:
-- post_sales_invoice, with ONE extra condition (marked "channels:") so a dish
-- priced for an app passes the price check. Everything else in it is a verbatim
-- copy of 20261213000200_bill_number_formats.sql.
--
-- Channels (sales_channels):
--   * One row per app the business sells through: name, the app's GSTIN (the
--     "e-commerce operator"), a price markup %, a packing charge per order and
--     the commission % (only used to estimate a payout).
--   * Prices per app: sales_channel_prices (an exact price per dish) or the
--     channel's markup (rounded to the rupee). A dish added to an app order
--     gets the app price (trigger on order_items), so the order, the KOT and
--     the bill all agree. Packed shelf goods keep their price unless the
--     price list names them.
--
-- GST, CGST Act section 9(5) (notification 17/2021-CT(Rate)):
--   * Restaurant service supplied through an e-commerce operator: the operator
--     pays the GST, the restaurant charges none. orders.tax_by_operator is
--     copied from the channel when the order is opened.
--   * On the stored bill (filled by triggers, whatever code posts it):
--       sales_invoices.sales_channel_id / channel_name / channel_order_ref
--       sales_invoices.tax_by_operator = true, operator_gstin, operator_name
--       sales_invoice_items.tax_by_operator = true on every restaurant-service
--         line (dishes, add-ons, packing / delivery charge, free dishes); those
--         lines carry gst_rate 0 and no tax. The database refuses a 9(5) bill
--         that charges GST on such a line.
--   * Packed shelf goods on the same order (order_items.is_shelf) are NOT under
--     9(5): their lines keep their own HSN, rate and tax, tax_by_operator false.
--   * For the GST reports (gst builder): GSTR-1 table 14 (supplies through an
--     ECO, by operator_gstin) and GSTR-3B 3.1.1(ii) = sum of taxable_paise of
--     sales_invoice_items where tax_by_operator, of posted invoices, grouped by
--     sales_invoices.operator_gstin. Those lines must be left out of B2C /
--     nil-rated / HSN tax figures (their gst_rate 0 is not "nil rated").
--
-- Orders get: the channel and the app's order number (KOT and kitchen screen
-- show them), a brand, a packing charge and a delivery charge (billed on bill 1
-- as charge lines), and for an app order cancelled after cooking the expected
-- compensation and the food cost written off.
--
-- Brands (cloud kitchen, one GSTIN): brands, plus brand_id on menu dishes and
-- categories (the dish's own brand wins) and on the order (the brand the app
-- order came in on). Reports by brand read the bill lines.
--
-- Payouts: channel_payouts (+ lines) record what an app paid for a period and
-- every deduction; the screen matches them to the orders.
--
-- Permissions (no new ones): menu.manage sets channels, prices and brands;
-- orders.take enters app orders; orders.void cancels one after cooking (like
-- cancel_order); reports.view records and settles payouts.

-- ── Brands ──────────────────────────────────────────────────────────────────

create table public.brands (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses (id) on delete cascade,
  name         text not null check (length(trim(name)) between 1 and 60),
  color        text not null default '#191D3D' check (color ~ '^#[0-9A-Fa-f]{6}$'),
  is_active    boolean not null default true,
  sort_order   integer not null default 0,
  created_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create unique index brands_name_uniq on public.brands (business_id, lower(name));
create trigger brands_set_updated_at before update on public.brands
  for each row execute function public.set_updated_at();

alter table public.products add column brand_id uuid references public.brands (id) on delete set null;
alter table public.product_categories add column brand_id uuid references public.brands (id) on delete set null;
create index products_brand_idx on public.products (brand_id) where brand_id is not null;
create index product_categories_brand_idx on public.product_categories (brand_id) where brand_id is not null;

create or replace function public.guard_brand_link()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.brand_id is not null and not exists (
    select 1 from public.brands b where b.id = new.brand_id and b.business_id = new.business_id
  ) then
    raise exception 'Brand does not belong to this business';
  end if;
  return new;
end;
$$;

create trigger products_guard_brand before insert or update of brand_id, business_id on public.products
  for each row execute function public.guard_brand_link();
create trigger product_categories_guard_brand before insert or update of brand_id, business_id on public.product_categories
  for each row execute function public.guard_brand_link();

-- ── Channels and their prices ───────────────────────────────────────────────

create table public.sales_channels (
  id                    uuid primary key default gen_random_uuid(),
  business_id           uuid not null references public.businesses (id) on delete cascade,
  name                  text not null check (length(trim(name)) between 1 and 40),
  -- Restaurant service through this app: the app pays the GST (section 9(5)).
  tax_by_operator       boolean not null default true,
  operator_name         text check (operator_name is null or length(operator_name) <= 120),
  operator_gstin        text check (operator_gstin is null or operator_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  -- Dishes cost this much more on the app than on the menu (0 = same price), rounded to the rupee.
  price_markup_percent  numeric(5,2) not null default 0 check (price_markup_percent between 0 and 100),
  packing_charge_paise  bigint not null default 0 check (packing_charge_paise between 0 and 1000000),
  -- Only to estimate what the app will pay; the payout screen uses the real figures.
  commission_percent    numeric(5,2) not null default 0 check (commission_percent between 0 and 60),
  is_active             boolean not null default true,
  sort_order            integer not null default 0,
  created_by            uuid references auth.users (id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now()
);

create unique index sales_channels_name_uniq on public.sales_channels (business_id, lower(name));
create trigger sales_channels_set_updated_at before update on public.sales_channels
  for each row execute function public.set_updated_at();

create table public.sales_channel_prices (
  channel_id   uuid not null references public.sales_channels (id) on delete cascade,
  product_id   uuid not null references public.products (id) on delete cascade,
  business_id  uuid not null references public.businesses (id) on delete cascade,
  price_paise  bigint not null check (price_paise between 0 and 99999999999),
  updated_by   uuid references auth.users (id) on delete set null,
  updated_at   timestamptz not null default now(),
  primary key (channel_id, product_id)
);

create index sales_channel_prices_product_idx on public.sales_channel_prices (product_id);
create index sales_channel_prices_business_idx on public.sales_channel_prices (business_id);

create or replace function public.guard_sales_channel_prices()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not exists (select 1 from public.sales_channels c where c.id = new.channel_id and c.business_id = new.business_id)
     or not exists (select 1 from public.products p where p.id = new.product_id and p.business_id = new.business_id) then
    raise exception 'Channel or dish does not belong to this business';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger sales_channel_prices_guard before insert or update on public.sales_channel_prices
  for each row execute function public.guard_sales_channel_prices();

-- ── Orders ──────────────────────────────────────────────────────────────────

alter table public.orders
  add column sales_channel_id            uuid references public.sales_channels (id) on delete restrict,
  -- The app's own order number ("Swiggy #123456789"), printed on the KOT.
  add column channel_order_ref           text check (channel_order_ref is null or channel_order_ref ~ '^[A-Za-z0-9#/_-]{1,40}$'),
  -- Section 9(5): no GST on the restaurant service of this order (copied from the channel when opened).
  add column tax_by_operator             boolean not null default false,
  add column brand_id                    uuid references public.brands (id) on delete set null,
  -- Charges billed on bill 1 (restaurant service, taxed like the food).
  add column packing_charge_paise        bigint not null default 0 check (packing_charge_paise between 0 and 10000000),
  add column delivery_charge_paise       bigint not null default 0 check (delivery_charge_paise between 0 and 10000000),
  -- App order cancelled after cooking: what the app said it would pay for it.
  add column expected_compensation_paise bigint check (expected_compensation_paise is null or expected_compensation_paise between 0 and 10000000),
  -- Cancelled or refused after cooking: purchase value of the ingredients written off.
  add column written_off_paise           bigint check (written_off_paise is null or written_off_paise >= 0);

create index orders_channel_idx on public.orders (sales_channel_id, order_date desc) where sales_channel_id is not null;
create index orders_brand_idx on public.orders (brand_id) where brand_id is not null;
-- The same app order cannot be entered twice (two tablets, a double tap).
create unique index orders_channel_ref_uniq on public.orders (sales_channel_id, channel_order_ref)
  where channel_order_ref is not null and status <> 'cancelled';

create or replace function public.guard_order_channel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.sales_channel_id is not null and not exists (
    select 1 from public.sales_channels c where c.id = new.sales_channel_id and c.business_id = new.business_id
  ) then
    raise exception 'Channel does not belong to this business';
  end if;
  if new.brand_id is not null and not exists (
    select 1 from public.brands b where b.id = new.brand_id and b.business_id = new.business_id
  ) then
    raise exception 'Brand does not belong to this business';
  end if;
  return new;
end;
$$;

create trigger orders_guard_channel before insert or update of sales_channel_id, brand_id on public.orders
  for each row execute function public.guard_order_channel();

-- ── Bills: channel, operator and the 9(5) lines ─────────────────────────────

alter table public.sales_invoices
  add column sales_channel_id   uuid references public.sales_channels (id) on delete restrict,
  add column channel_name       text,
  add column channel_order_ref  text,
  -- At least one line is restaurant service on which the operator pays GST (section 9(5)).
  add column tax_by_operator    boolean not null default false,
  add column operator_gstin     text,
  add column operator_name      text,
  add column brand_id           uuid references public.brands (id) on delete restrict;

alter table public.sales_invoice_items
  -- Restaurant service through an e-commerce operator: GST paid by the operator, none on this line.
  add column tax_by_operator boolean not null default false;

create index sales_invoices_channel_idx on public.sales_invoices (sales_channel_id, invoice_date)
  where sales_channel_id is not null;
create index sales_invoices_brand_idx on public.sales_invoices (brand_id) where brand_id is not null;
create index sales_invoices_operator_idx on public.sales_invoices (business_id, invoice_date)
  where tax_by_operator;

-- The bill of an order (order_bills.client_uuid is the invoice's idempotency
-- key) carries the order's channel, brand and operator.
create or replace function public.stamp_invoice_channel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v record;
begin
  select o.sales_channel_id, o.channel_order_ref, o.tax_by_operator, o.brand_id,
         c.name as channel_name, c.operator_gstin, c.operator_name
  into v
  from public.order_bills b
  join public.orders o on o.id = b.order_id
  left join public.sales_channels c on c.id = o.sales_channel_id
  where b.client_uuid = new.client_uuid and b.business_id = new.business_id;
  if not found then
    return new;
  end if;
  new.brand_id := v.brand_id;
  if v.sales_channel_id is null then
    return new;
  end if;
  new.sales_channel_id := v.sales_channel_id;
  new.channel_name := v.channel_name;
  new.channel_order_ref := v.channel_order_ref;
  if v.tax_by_operator then
    new.tax_by_operator := true;
    new.operator_gstin := v.operator_gstin;
    new.operator_name := coalesce(v.operator_name, v.channel_name);
  end if;
  return new;
end;
$$;

create trigger sales_invoices_stamp_channel before insert on public.sales_invoices
  for each row execute function public.stamp_invoice_channel();

-- Every restaurant-service line of a 9(5) bill is marked, and must carry no tax.
-- A product line is packed goods (normal GST) when the order holds that product as a shelf item.
create or replace function public.stamp_invoice_item_operator()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv record;
  v_order_id uuid;
begin
  select s.tax_by_operator, s.client_uuid, s.business_id, s.channel_name into v_inv
  from public.sales_invoices s where s.id = new.invoice_id;
  if not found or not v_inv.tax_by_operator then
    return new;
  end if;
  if new.product_id is not null then
    select b.order_id into v_order_id from public.order_bills b
    where b.client_uuid = v_inv.client_uuid and b.business_id = v_inv.business_id;
    if exists (
      select 1 from public.order_items i
      where i.order_id = v_order_id and i.product_id = new.product_id and i.is_shelf and i.status <> 'void'
    ) then
      return new;
    end if;
  end if;
  if new.cgst_paise <> 0 or new.sgst_paise <> 0 or new.igst_paise <> 0 or new.cess_paise <> 0 then
    raise exception 'GST on food ordered through % is paid by the app (section 9(5)). Reload the bill and try again.',
      coalesce(v_inv.channel_name, 'the app') using hint = 'operator_tax';
  end if;
  new.tax_by_operator := true;
  return new;
end;
$$;

create trigger sales_invoice_items_stamp_operator before insert on public.sales_invoice_items
  for each row execute function public.stamp_invoice_item_operator();

revoke execute on function public.guard_brand_link() from public, anon, authenticated;
revoke execute on function public.guard_sales_channel_prices() from public, anon, authenticated;
revoke execute on function public.guard_order_channel() from public, anon, authenticated;
revoke execute on function public.stamp_invoice_channel() from public, anon, authenticated;
revoke execute on function public.stamp_invoice_item_operator() from public, anon, authenticated;

-- ── Channel prices ──────────────────────────────────────────────────────────

-- ₹320 + 15% = ₹368: an app price is rounded to the rupee.
create or replace function public.channel_marked_up(p_price bigint, p_percent numeric)
returns bigint
language sql
immutable
set search_path = public, pg_temp
as $$
  select (round(p_price * (100 + coalesce(p_percent, 0)) / 10000.0) * 100)::bigint
$$;

-- What a product costs on a channel: its exact app price, or the menu price
-- with the channel's markup (not for packed shelf goods), or the menu price.
create or replace function public.channel_price_for(p_channel_id uuid, p_product_id uuid, p_is_shelf boolean)
returns bigint
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_menu bigint;
  v_price bigint;
  v_markup numeric;
begin
  select p.sale_price_paise into v_menu from public.products p where p.id = p_product_id;
  if p_channel_id is null or v_menu is null then
    return v_menu;
  end if;
  select cp.price_paise into v_price from public.sales_channel_prices cp
  where cp.channel_id = p_channel_id and cp.product_id = p_product_id;
  if v_price is not null then
    return v_price;
  end if;
  select c.price_markup_percent into v_markup from public.sales_channels c where c.id = p_channel_id;
  if coalesce(v_markup, 0) > 0 and not coalesce(p_is_shelf, false) then
    return public.channel_marked_up(v_menu, v_markup);
  end if;
  return v_menu;
end;
$$;

-- Add-ons priced again for a channel: each one's current price (or the price
-- it was saved with when it no longer exists), with the channel's markup.
create or replace function public.channel_modifiers_for(p_channel_id uuid, p_modifiers jsonb, p_is_shelf boolean)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_markup numeric := 0;
begin
  if p_modifiers is null or jsonb_typeof(p_modifiers) <> 'array' or jsonb_array_length(p_modifiers) = 0 then
    return coalesce(p_modifiers, '[]'::jsonb);
  end if;
  if p_channel_id is not null and not coalesce(p_is_shelf, false) then
    select coalesce(c.price_markup_percent, 0) into v_markup from public.sales_channels c where c.id = p_channel_id;
  end if;
  return (
    select coalesce(jsonb_agg(
             jsonb_set(t.m, '{price_paise}', to_jsonb(
               case when coalesce(v_markup, 0) > 0 and coalesce(mm.price_paise, (t.m ->> 'price_paise')::bigint, 0) > 0
                    then public.channel_marked_up(coalesce(mm.price_paise, (t.m ->> 'price_paise')::bigint), v_markup)
                    else coalesce(mm.price_paise, (t.m ->> 'price_paise')::bigint, 0) end))
             order by t.ord), '[]'::jsonb)
    from jsonb_array_elements(p_modifiers) with ordinality as t(m, ord)
    left join public.modifiers mm on mm.id = nullif(t.m ->> 'modifier_id', '')::uuid
  );
end;
$$;

-- A dish added to an app order gets the app price. Only a line priced from the
-- menu just now: a copy of a line already on the order (a split bill, a part
-- cancel, a free dish) keeps its price.
create or replace function public.apply_channel_price()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_channel public.sales_channels;
  v_menu bigint;
begin
  if new.product_id is null or new.is_comp or new.status = 'void' then
    return new;
  end if;
  select c.* into v_channel
  from public.orders o join public.sales_channels c on c.id = o.sales_channel_id
  where o.id = new.order_id;
  if not found then
    return new;
  end if;
  select p.sale_price_paise into v_menu from public.products p where p.id = new.product_id;
  if v_menu is distinct from new.unit_price_paise then
    return new;
  end if;
  new.unit_price_paise := public.channel_price_for(v_channel.id, new.product_id, new.is_shelf);
  if v_channel.price_markup_percent > 0 and not new.is_shelf and jsonb_array_length(new.modifiers) > 0 then
    new.modifiers := (
      select coalesce(jsonb_agg(
               case when coalesce((t.m ->> 'price_paise')::bigint, 0) > 0
                    then jsonb_set(t.m, '{price_paise}',
                                   to_jsonb(public.channel_marked_up((t.m ->> 'price_paise')::bigint, v_channel.price_markup_percent)))
                    else t.m end
               order by t.ord), '[]'::jsonb)
      from jsonb_array_elements(new.modifiers) with ordinality as t(m, ord)
    );
  end if;
  return new;
end;
$$;

create trigger order_items_channel_price before insert on public.order_items
  for each row execute function public.apply_channel_price();

-- post_sales_invoice: an app order's dish is billed at the price it was ordered at.
create or replace function public.channel_price_matches(p_business_id uuid, p_client_uuid uuid, p_product_id uuid, p_price bigint)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.order_bills b
    join public.orders o on o.id = b.order_id
    join public.order_items i on i.order_id = o.id
    where b.client_uuid = p_client_uuid and b.business_id = p_business_id
      and o.sales_channel_id is not null
      and i.product_id = p_product_id and i.status <> 'void' and i.unit_price_paise = p_price
  );
$$;

revoke execute on function public.channel_marked_up(bigint, numeric) from public, anon, authenticated;
revoke execute on function public.channel_price_for(uuid, uuid, boolean) from public, anon, authenticated;
revoke execute on function public.channel_modifiers_for(uuid, jsonb, boolean) from public, anon, authenticated;
revoke execute on function public.apply_channel_price() from public, anon, authenticated;
revoke execute on function public.channel_price_matches(uuid, uuid, uuid, bigint) from public, anon, authenticated;

-- ── post_sales_invoice (copy of 20261213000200 + one "channels:" condition + the clearance limit of 20261219079000) ──
-- MERGE NOTE: if another branch also redefines post_sales_invoice, keep its
-- body and add the one condition marked "channels:" in step 11.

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
  v_limit_discount bigint;
  v_warnings jsonb := '[]'::jsonb;
  v_can_override boolean;
  v_item_count integer;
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
  end loop;
  if v_sum_taxable <> v_taxable or v_sum_cgst <> v_cgst or v_sum_sgst <> v_sgst
     or v_sum_igst <> v_igst or v_sum_cess <> v_cess or v_sum_discount <> v_discount then
    raise exception 'Bill totals do not match its lines';
  end if;

  -- 7. Discount limit for the cashier's role.
  -- The owner's timed clearance prices (20261219070600) do not count against the cashier's limit
  -- (same change as 20261219079000, kept here because this copy replaces that one).
  v_limit_discount := greatest(v_discount - public.clearance_allowance_paise(v_business_id, v_outlet_id, p -> 'items', now()), 0);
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

      -- channels: an app order's dish is billed at the app price it was ordered at.
      if (v_item ->> 'unit_price_paise')::bigint <> v_product.sale_price_paise
         and not public.channel_price_matches(v_business_id, v_client_uuid, v_product.id, (v_item ->> 'unit_price_paise')::bigint) then
        if v_offline then
          -- Offline prices are what the customer paid; accept and log the difference.
          perform public.write_audit(v_business_id, p_actor, 'sale.offline_price_mismatch', 'sales_invoices', v_invoice_id,
            jsonb_build_object('product_id', v_product.id, 'price_paise', v_product.sale_price_paise),
            jsonb_build_object('price_paise', (v_item ->> 'unit_price_paise')::bigint, 'invoice_number', v_number,
                               'product', v_product.name));
        elsif not v_can_override then
          raise exception 'Line %: you are not allowed to change the price of "%"', v_line, v_product.name
            using hint = 'price_override_denied';
        else
          perform public.write_audit(v_business_id, p_actor, 'sale.price_override', 'sales_invoices', v_invoice_id,
            jsonb_build_object('product_id', v_product.id, 'price_paise', v_product.sale_price_paise),
            jsonb_build_object('price_paise', (v_item ->> 'unit_price_paise')::bigint, 'invoice_number', v_number,
                               'product', v_product.name));
        end if;
      end if;
    end if;

    insert into public.sales_invoice_items (
      invoice_id, business_id, line_no, product_id, description, hsn_code, quantity, unit_code,
      unit_price_paise, price_includes_tax, discount_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise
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
      (v_item ->> 'total_paise')::bigint
    );

    if v_product.id is not null and v_product.track_inventory then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_business_id, v_outlet_id, v_product.id, -((v_item ->> 'quantity')::numeric), 'sale',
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

-- ── Order RPCs ──────────────────────────────────────────────────────────────

-- Open an app order: the channel, its order number and (cloud kitchen) the brand
-- it came in on. Prices, packing charge and the 9(5) flag come from the channel.
-- The same app order number already open returns that order (existing = true).
-- p = {client_uuid, outlet_id, channel_id, channel_order_ref?, brand_id?, order_type?, customer_name?, note?}
create or replace function public.open_channel_order(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_channel public.sales_channels;
  v_ref text := nullif(regexp_replace(regexp_replace(coalesce(p ->> 'channel_order_ref', ''), '\s', '', 'g'), '^#+', ''), '');
  v_brand uuid := nullif(p ->> 'brand_id', '')::uuid;
  v_type text := coalesce(nullif(p ->> 'order_type', ''), 'delivery');
  v_existing public.orders;
  v_result jsonb;
  v_id uuid;
begin
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'orders.take') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_channel from public.sales_channels
  where id = nullif(p ->> 'channel_id', '')::uuid and business_id = v_outlet.business_id;
  if not found or not v_channel.is_active then
    raise exception 'This app is switched off. Turn it on in Online orders.' using hint = 'channel_invalid';
  end if;
  if v_ref is not null and v_ref !~ '^[A-Za-z0-9#/_-]{1,40}$' then
    raise exception 'Type the % order number as it shows on the app (letters and digits, up to 40)', v_channel.name
      using hint = 'invalid';
  end if;
  if v_type not in ('delivery', 'takeaway') then
    raise exception 'An app order is a delivery or a pickup' using hint = 'invalid';
  end if;
  if v_brand is not null and not exists (
    select 1 from public.brands b where b.id = v_brand and b.business_id = v_outlet.business_id and b.is_active
  ) then
    raise exception 'That brand is switched off' using hint = 'invalid';
  end if;

  -- Two tablets or a double tap entering the same app order: open the one already there.
  if v_ref is not null then
    perform pg_advisory_xact_lock(hashtextextended('channel_order:' || v_channel.id::text || ':' || v_ref, 0));
    select * into v_existing from public.orders
    where sales_channel_id = v_channel.id and channel_order_ref = v_ref and status <> 'cancelled'
    order by created_at desc limit 1;
    if found then
      if v_existing.outlet_id <> v_outlet.id then
        raise exception '% order % is already entered at another outlet', v_channel.name, v_ref using hint = 'channel_ref_taken';
      end if;
      return jsonb_build_object('id', v_existing.id, 'order_no', v_existing.order_no,
                                'public_token', v_existing.public_token, 'existing', true);
    end if;
  end if;

  v_result := public.open_order(jsonb_build_object(
    'client_uuid', p ->> 'client_uuid', 'outlet_id', v_outlet.id, 'order_type', v_type, 'channel', 'counter',
    'customer_name', p ->> 'customer_name', 'note', p ->> 'note'));
  v_id := (v_result ->> 'id')::uuid;

  -- A retried request got the order it opened before: set the channel only once.
  update public.orders
  set sales_channel_id = v_channel.id, channel_order_ref = v_ref, tax_by_operator = v_channel.tax_by_operator,
      brand_id = v_brand, packing_charge_paise = v_channel.packing_charge_paise, delivery_charge_paise = 0
  where id = v_id and sales_channel_id is null;

  if found then
    perform public.write_audit(v_outlet.business_id, v_user, 'order.channel_opened', 'orders', v_id, null,
      jsonb_build_object('order_no', v_result ->> 'order_no', 'channel', v_channel.name, 'channel_order_ref', v_ref));
  end if;
  return v_result || jsonb_build_object('existing', false);
end;
$$;

-- Put an order on an app (or back to the restaurant's own), with the app's
-- order number and brand. Moving it between channels prices every dish again.
create or replace function public.set_order_channel(p_order_id uuid, p_channel_id uuid, p_ref text, p_brand_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_channel public.sales_channels;
  v_ref text := nullif(regexp_replace(regexp_replace(coalesce(p_ref, ''), '\s', '', 'g'), '^#+', ''), '');
  v_taken public.orders;
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.status in ('settled', 'cancelled') then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if public.restaurant_bill_paid(v_order.id, null) then
    raise exception 'A bill of this order has been paid. Its channel cannot change now.' using hint = 'bill_paid';
  end if;
  if p_channel_id is not null then
    select * into v_channel from public.sales_channels where id = p_channel_id and business_id = v_order.business_id;
    if not found or not v_channel.is_active then
      raise exception 'This app is switched off. Turn it on in Online orders.' using hint = 'channel_invalid';
    end if;
  elsif v_ref is not null then
    raise exception 'Pick the app first' using hint = 'invalid';
  end if;
  if v_ref is not null and v_ref !~ '^[A-Za-z0-9#/_-]{1,40}$' then
    raise exception 'Type the app order number as it shows on the app (letters and digits, up to 40)' using hint = 'invalid';
  end if;
  if v_ref is not null then
    select * into v_taken from public.orders
    where sales_channel_id = p_channel_id and channel_order_ref = v_ref and status <> 'cancelled' and id <> v_order.id
    limit 1;
    if found then
      raise exception '% order % is already entered (order #%)', v_channel.name, v_ref, v_taken.order_no
        using hint = 'channel_ref_taken';
    end if;
  end if;
  if p_brand_id is not null and not exists (
    select 1 from public.brands b where b.id = p_brand_id and b.business_id = v_order.business_id
  ) then
    raise exception 'Brand not found' using hint = 'invalid';
  end if;

  if v_order.sales_channel_id is distinct from p_channel_id then
    update public.order_items i
    set unit_price_paise = coalesce(public.channel_price_for(p_channel_id, i.product_id, i.is_shelf), i.unit_price_paise),
        modifiers = public.channel_modifiers_for(p_channel_id, i.modifiers, i.is_shelf)
    where i.order_id = v_order.id and i.product_id is not null and i.status <> 'void' and not i.is_comp;

    update public.orders
    set sales_channel_id = p_channel_id,
        tax_by_operator = coalesce(v_channel.tax_by_operator, false),
        packing_charge_paise = coalesce(v_channel.packing_charge_paise, 0),
        delivery_charge_paise = case when p_channel_id is null then delivery_charge_paise else 0 end,
        service_charge_percent = case when p_channel_id is null then service_charge_percent else 0 end
    where id = v_order.id;
  end if;

  update public.orders
  set channel_order_ref = v_ref, brand_id = p_brand_id,
      -- A printed check no longer matches: the order opens again.
      status = case when status = 'billed' then 'open' else status end,
      billed_at = case when status = 'billed' then null else billed_at end
  where id = v_order.id;

  perform public.write_audit(v_order.business_id, v_user, 'order.channel_changed', 'orders', v_order.id,
    jsonb_build_object('sales_channel_id', v_order.sales_channel_id, 'channel_order_ref', v_order.channel_order_ref),
    jsonb_build_object('order_no', v_order.order_no, 'sales_channel_id', p_channel_id, 'channel_order_ref', v_ref));
end;
$$;

-- Packing and delivery charges of an order (null keeps the current one).
create or replace function public.set_order_charges(p_order_id uuid, p_packing_paise bigint, p_delivery_paise bigint)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.status in ('settled', 'cancelled') then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  -- Charges go on the first bill with items: no change once any bill is paid.
  if public.restaurant_bill_paid(v_order.id, null) then
    raise exception 'A bill of this order has already been paid' using hint = 'bill_paid';
  end if;
  if (p_packing_paise is not null and p_packing_paise not between 0 and 10000000)
     or (p_delivery_paise is not null and p_delivery_paise not between 0 and 10000000) then
    raise exception 'Enter a charge between ₹0 and ₹1,00,000' using hint = 'invalid';
  end if;
  update public.orders
  set packing_charge_paise = coalesce(p_packing_paise, packing_charge_paise),
      delivery_charge_paise = coalesce(p_delivery_paise, delivery_charge_paise),
      status = case when status = 'billed' then 'open' else status end,
      billed_at = case when status = 'billed' then null else billed_at end
  where id = v_order.id;
end;
$$;

-- ── Food that was cooked and not sold ───────────────────────────────────────

-- Write off the ingredients of every cooked dish of an order (its recipe, or
-- its main dish's for a size; a dish that is a stock item itself, such as a
-- bottled drink on the menu, goes out as itself). Shelf goods are not written
-- off: they go back on the shelf. Returns the purchase value written off.
create or replace function public.write_off_order_food(p_order_id uuid, p_note text)
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_value numeric;
begin
  select * into v_order from public.orders where id = p_order_id;
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, reason, note, created_by)
  select v_order.business_id, v_order.outlet_id, u.product_id, -u.qty, 'wastage', 'orders', v_order.id, 'other',
         left(p_note, 200), v_user
  from (
    select x.product_id, sum(x.qty) as qty
    from (
      select r.ingredient_id as product_id,
             round(c.quantity * r.quantity * public.recipe_unit_factor(r.unit_code, ing.unit_code), 3) as qty
      from (
        select i.quantity,
               case when exists (select 1 from public.recipe_items r0 where r0.product_id = i.product_id) then i.product_id
                    else (select p.variant_of from public.products p
                          where p.id = i.product_id and p.variant_of is not null
                            and exists (select 1 from public.recipe_items r1 where r1.product_id = p.variant_of))
               end as owner
        from public.order_items i
        where i.order_id = v_order.id and not i.is_shelf and i.product_id is not null
          and i.status in ('sent', 'preparing', 'ready', 'served')
      ) c
      join public.recipe_items r on r.product_id = c.owner
      join public.products ing on ing.id = r.ingredient_id
      where ing.business_id = v_order.business_id and ing.track_inventory
      union all
      select i.product_id, i.quantity
      from public.order_items i
      join public.products p on p.id = i.product_id
      where i.order_id = v_order.id and not i.is_shelf and p.track_inventory
        and i.status in ('sent', 'preparing', 'ready', 'served')
        and not exists (select 1 from public.recipe_items r2 where r2.product_id = i.product_id)
        and not exists (select 1 from public.recipe_items r3 where r3.product_id = p.variant_of)
    ) x
    where x.qty is not null and x.qty > 0
    group by x.product_id
  ) u
  order by u.product_id;

  select coalesce(sum(-m.quantity_delta * coalesce(pc.purchase_price_paise, 0)), 0) into v_value
  from public.stock_movements m
  left join public.product_costs pc on pc.product_id = m.product_id
  where m.source_table = 'orders' and m.source_id = v_order.id and m.movement_type = 'wastage';
  return round(v_value)::bigint;
end;
$$;

-- Close an order as cancelled after cooking (refused at the door, cancelled by
-- the app): its posted bill is cancelled (packed goods go back to stock), the
-- cooked food is written off when asked, every line comes off. p_tell_kitchen:
-- dishes still in the kitchen show as cancelled there until it taps "Seen".
create or replace function public.close_order_cancelled(
  p_order_id uuid, p_reason text, p_write_off boolean, p_note text, p_tell_kitchen boolean
)
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_invoice uuid;
  v_value bigint := 0;
begin
  for v_invoice in
    select s.id
    from public.order_bills b
    join public.sales_invoices s on s.business_id = b.business_id and (s.id = b.invoice_id or s.client_uuid = b.client_uuid)
    where b.order_id = p_order_id and s.status = 'posted'
    order by s.id
  loop
    -- Needs sales.cancel and keeps every rule of cancelling a bill (same-day window, locked month).
    perform public.cancel_sales_invoice(v_invoice, p_reason);
  end loop;

  if p_write_off then
    v_value := public.write_off_order_food(p_order_id, p_note);
  end if;

  update public.order_items
  set status = 'void', void_reason = 'Order cancelled: ' || p_reason, voided_by = v_user, voided_at = now(),
      void_seen_at = case when p_tell_kitchen and status in ('sent', 'preparing', 'ready') and not is_shelf
                          then null else now() end
  where order_id = p_order_id and status <> 'void';

  update public.orders
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_user, cancel_reason = left(p_reason, 300),
      ready_at = null, written_off_paise = nullif(v_value, 0)
  where id = p_order_id;
  return v_value;
end;
$$;

-- The app cancelled the order. p_food: 'not_made' (nothing cooked yet, the
-- kitchen is told to stop), 'wasted' or 'staff_meal' (cooked: ingredients
-- written off), 'sold' (sold at the counter on another bill: nothing written off).
create or replace function public.cancel_channel_order(p_order_id uuid, p_reason text, p_compensation_paise bigint, p_food text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_channel text;
  v_reason text;
  v_sent integer;
  v_value bigint;
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.status = 'cancelled' then
    return jsonb_build_object('written_off_paise', coalesce(v_order.written_off_paise, 0));
  end if;
  if v_order.sales_channel_id is null then
    raise exception 'This is not an app order. Cancel it from the order screen.' using hint = 'invalid';
  end if;
  if p_food is null or p_food not in ('not_made', 'wasted', 'staff_meal', 'sold') then
    raise exception 'Say what happened to the food' using hint = 'invalid';
  end if;
  if p_compensation_paise is not null and p_compensation_paise not between 0 and 10000000 then
    raise exception 'Enter the compensation in rupees' using hint = 'invalid';
  end if;
  select count(*) into v_sent from public.order_items
  where order_id = v_order.id and status in ('sent', 'preparing', 'ready', 'served') and not is_shelf;
  if v_sent > 0 and not public.has_perm(v_order.business_id, 'orders.void') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_reason := public.restaurant_reason(p_reason);
  select name into v_channel from public.sales_channels where id = v_order.sales_channel_id;

  v_value := public.close_order_cancelled(
    v_order.id,
    format('Cancelled by %s: %s', v_channel, v_reason),
    v_sent > 0 and p_food in ('wasted', 'staff_meal'),
    format('%s · %s order %s · #%s: %s', case when p_food = 'staff_meal' then 'Staff meal' else 'Thrown away' end,
           v_channel, coalesce(v_order.channel_order_ref, '-'), v_order.order_no, v_reason),
    p_food = 'not_made'
  );
  update public.orders set expected_compensation_paise = nullif(coalesce(p_compensation_paise, 0), 0) where id = v_order.id;

  perform public.write_audit(v_order.business_id, v_user, 'order.channel_cancelled', 'orders', v_order.id,
    jsonb_build_object('status', v_order.status),
    jsonb_build_object('order_no', v_order.order_no, 'channel', v_channel, 'channel_order_ref', v_order.channel_order_ref,
                       'reason', v_reason, 'food', p_food, 'compensation_paise', p_compensation_paise,
                       'written_off_paise', v_value));
  return jsonb_build_object('written_off_paise', v_value);
end;
$$;

revoke execute on function public.open_channel_order(jsonb) from public, anon, authenticated;
revoke execute on function public.set_order_channel(uuid, uuid, text, uuid) from public, anon, authenticated;
revoke execute on function public.set_order_charges(uuid, bigint, bigint) from public, anon, authenticated;
revoke execute on function public.write_off_order_food(uuid, text) from public, anon, authenticated;
revoke execute on function public.close_order_cancelled(uuid, text, boolean, text, boolean) from public, anon, authenticated;
revoke execute on function public.cancel_channel_order(uuid, text, bigint, text) from public, anon, authenticated;
grant execute on function public.open_channel_order(jsonb) to authenticated;
grant execute on function public.set_order_channel(uuid, uuid, text, uuid) to authenticated;
grant execute on function public.set_order_charges(uuid, bigint, bigint) to authenticated;
grant execute on function public.cancel_channel_order(uuid, text, bigint, text) to authenticated;

-- ── Brands on the menu ──────────────────────────────────────────────────────

-- Put dishes and whole categories under a brand (null takes them off any brand).
create or replace function public.assign_brand(p_business_id uuid, p_brand_id uuid, p_category_ids uuid[], p_product_ids uuid[])
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_business_id is null or not public.has_perm(p_business_id, 'menu.manage') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_brand_id is not null and not exists (
    select 1 from public.brands b where b.id = p_brand_id and b.business_id = p_business_id
  ) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if exists (select 1 from public.products p where p.id = any (coalesce(p_product_ids, '{}')) and p.business_id <> p_business_id)
     or exists (select 1 from public.product_categories c where c.id = any (coalesce(p_category_ids, '{}')) and c.business_id <> p_business_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  update public.products set brand_id = p_brand_id
  where id = any (coalesce(p_product_ids, '{}')) and brand_id is distinct from p_brand_id;
  update public.product_categories set brand_id = p_brand_id
  where id = any (coalesce(p_category_ids, '{}')) and brand_id is distinct from p_brand_id;
end;
$$;

revoke execute on function public.assign_brand(uuid, uuid, uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.assign_brand(uuid, uuid, uuid[], uuid[]) to authenticated;

-- ── Payouts from the apps ───────────────────────────────────────────────────

create table public.channel_payouts (
  id                      uuid primary key default gen_random_uuid(),
  business_id             uuid not null references public.businesses (id) on delete cascade,
  channel_id              uuid not null references public.sales_channels (id) on delete restrict,
  -- Null = every outlet.
  outlet_id               uuid references public.outlets (id) on delete restrict,
  period_from             date not null,
  period_to               date not null,
  paid_on                 date,
  reference               text check (reference is null or length(reference) <= 60),
  -- From the app's statement.
  orders_gross_paise      bigint not null default 0 check (orders_gross_paise >= 0),
  commission_paise        bigint not null default 0 check (commission_paise >= 0),
  commission_gst_paise    bigint not null default 0 check (commission_gst_paise >= 0),
  pg_fee_paise            bigint not null default 0 check (pg_fee_paise >= 0),
  pg_fee_gst_paise        bigint not null default 0 check (pg_fee_gst_paise >= 0),
  ads_paise               bigint not null default 0 check (ads_paise >= 0),
  ads_gst_paise           bigint not null default 0 check (ads_gst_paise >= 0),
  -- Section 194-O.
  tds_paise               bigint not null default 0 check (tds_paise >= 0),
  -- Section 52 (packed goods only; none on 9(5) food).
  tcs_paise               bigint not null default 0 check (tcs_paise >= 0),
  -- Refunds to customers and penalties the app took back.
  refunds_paise           bigint not null default 0 check (refunds_paise >= 0),
  other_deductions_paise  bigint not null default 0 check (other_deductions_paise >= 0),
  -- Paid by the app for orders cancelled after cooking.
  compensation_paise      bigint not null default 0 check (compensation_paise >= 0),
  -- What reached the bank.
  net_paid_paise          bigint not null default 0 check (net_paid_paise >= 0),
  status                  text not null default 'open' check (status in ('open', 'settled')),
  settled_at              timestamptz,
  settled_by              uuid references auth.users (id) on delete set null,
  note                    text check (note is null or length(note) <= 300),
  created_by              uuid references auth.users (id) on delete set null,
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  constraint channel_payouts_period check (period_to >= period_from and period_to - period_from <= 92)
);

create index channel_payouts_business_idx on public.channel_payouts (business_id, channel_id, period_to desc);
create index channel_payouts_channel_idx on public.channel_payouts (channel_id);
create index channel_payouts_outlet_idx on public.channel_payouts (outlet_id);
create index channel_payouts_settled_by_idx on public.channel_payouts (settled_by) where settled_by is not null;
create trigger channel_payouts_set_updated_at before update on public.channel_payouts
  for each row execute function public.set_updated_at();

-- Order lines pasted from the app's statement, matched to our orders by the app order number.
create table public.channel_payout_lines (
  id                 uuid primary key default gen_random_uuid(),
  payout_id          uuid not null references public.channel_payouts (id) on delete cascade,
  business_id        uuid not null references public.businesses (id) on delete cascade,
  line_no            integer not null check (line_no between 1 and 5000),
  channel_order_ref  text not null check (length(channel_order_ref) between 1 and 40),
  amount_paise       bigint not null check (amount_paise between -10000000000 and 10000000000),
  order_id           uuid references public.orders (id) on delete set null,
  unique (payout_id, line_no)
);

create index channel_payout_lines_order_idx on public.channel_payout_lines (order_id);
create index channel_payout_lines_business_idx on public.channel_payout_lines (business_id);

-- Our orders of a channel for a period: what the payout should cover.
create or replace function public.channel_orders_for_payout(p_channel_id uuid, p_outlet_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_channel public.sales_channels;
begin
  select * into v_channel from public.sales_channels where id = p_channel_id;
  if not found or not public.has_perm(v_channel.business_id, 'reports.view')
     or (p_outlet_id is not null and not public.can_access_outlet_of(v_channel.business_id, p_outlet_id)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_to < p_from or p_to - p_from > 92 then
    raise exception 'Pick a period of up to three months' using hint = 'invalid';
  end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
             'order_id', o.id, 'order_no', o.order_no, 'order_date', o.order_date, 'outlet_id', o.outlet_id,
             'channel_order_ref', o.channel_order_ref, 'status', o.status,
             'total_paise', coalesce((
               select sum(s.total_paise) from public.order_bills b
               join public.sales_invoices s on s.id = b.invoice_id
               where b.order_id = o.id and s.status = 'posted'), 0),
             'expected_compensation_paise', coalesce(o.expected_compensation_paise, 0),
             'cancel_reason', o.cancel_reason)
           order by o.order_date, o.order_no)
    from public.orders o
    where o.business_id = v_channel.business_id and o.sales_channel_id = v_channel.id
      and o.order_date between p_from and p_to
      and (p_outlet_id is null or o.outlet_id = p_outlet_id)
      and public.can_access_outlet_of(v_channel.business_id, o.outlet_id)
      and (o.status = 'settled' or (o.status = 'cancelled' and coalesce(o.expected_compensation_paise, 0) > 0))
  ), '[]'::jsonb);
end;
$$;

-- Save a payout (new, or a change to an open one) with its statement lines.
-- p = {id?, channel_id, outlet_id?, period_from, period_to, paid_on?, reference?, note?,
--      orders_gross_paise, commission_paise, …, net_paid_paise, lines: [{channel_order_ref, amount_paise}]}
create or replace function public.save_channel_payout(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_channel public.sales_channels;
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_existing public.channel_payouts;
  v_outlet uuid := nullif(p ->> 'outlet_id', '')::uuid;
  v_line jsonb;
  v_no integer := 0;
  v_ref text;
  v_amount numeric;
  v_keys text[] := array['orders_gross_paise', 'commission_paise', 'commission_gst_paise', 'pg_fee_paise',
                         'pg_fee_gst_paise', 'ads_paise', 'ads_gst_paise', 'tds_paise', 'tcs_paise', 'refunds_paise',
                         'other_deductions_paise', 'compensation_paise', 'net_paid_paise'];
  v_key text;
begin
  select * into v_channel from public.sales_channels where id = nullif(p ->> 'channel_id', '')::uuid;
  if not found or not public.has_perm(v_channel.business_id, 'reports.view')
     or (v_outlet is not null and not public.can_access_outlet_of(v_channel.business_id, v_outlet)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  foreach v_key in array v_keys loop
    if jsonb_typeof(p -> v_key) is distinct from 'number' or (p ->> v_key)::numeric < 0
       or (p ->> v_key)::numeric <> trunc((p ->> v_key)::numeric) or (p ->> v_key)::numeric > 100000000000 then
      raise exception 'Enter every amount in rupees (0 or more)' using hint = 'invalid';
    end if;
  end loop;
  if jsonb_typeof(coalesce(p -> 'lines', '[]'::jsonb)) <> 'array' or jsonb_array_length(coalesce(p -> 'lines', '[]'::jsonb)) > 5000 then
    raise exception 'Paste at most 5,000 order lines' using hint = 'invalid';
  end if;

  if v_id is not null then
    select * into v_existing from public.channel_payouts where id = v_id for update;
    if not found or v_existing.business_id <> v_channel.business_id then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
    if v_existing.status = 'settled' then
      raise exception 'This payout is marked settled. Open it again to change it.' using hint = 'payout_settled';
    end if;
    update public.channel_payouts set
      channel_id = v_channel.id, outlet_id = v_outlet,
      period_from = (p ->> 'period_from')::date, period_to = (p ->> 'period_to')::date,
      paid_on = nullif(p ->> 'paid_on', '')::date, reference = nullif(trim(coalesce(p ->> 'reference', '')), ''),
      note = nullif(trim(coalesce(p ->> 'note', '')), ''),
      orders_gross_paise = (p ->> 'orders_gross_paise')::bigint, commission_paise = (p ->> 'commission_paise')::bigint,
      commission_gst_paise = (p ->> 'commission_gst_paise')::bigint, pg_fee_paise = (p ->> 'pg_fee_paise')::bigint,
      pg_fee_gst_paise = (p ->> 'pg_fee_gst_paise')::bigint, ads_paise = (p ->> 'ads_paise')::bigint,
      ads_gst_paise = (p ->> 'ads_gst_paise')::bigint, tds_paise = (p ->> 'tds_paise')::bigint,
      tcs_paise = (p ->> 'tcs_paise')::bigint, refunds_paise = (p ->> 'refunds_paise')::bigint,
      other_deductions_paise = (p ->> 'other_deductions_paise')::bigint,
      compensation_paise = (p ->> 'compensation_paise')::bigint, net_paid_paise = (p ->> 'net_paid_paise')::bigint
    where id = v_id;
    delete from public.channel_payout_lines where payout_id = v_id;
  else
    insert into public.channel_payouts (
      business_id, channel_id, outlet_id, period_from, period_to, paid_on, reference, note,
      orders_gross_paise, commission_paise, commission_gst_paise, pg_fee_paise, pg_fee_gst_paise, ads_paise,
      ads_gst_paise, tds_paise, tcs_paise, refunds_paise, other_deductions_paise, compensation_paise, net_paid_paise,
      created_by
    ) values (
      v_channel.business_id, v_channel.id, v_outlet, (p ->> 'period_from')::date, (p ->> 'period_to')::date,
      nullif(p ->> 'paid_on', '')::date, nullif(trim(coalesce(p ->> 'reference', '')), ''),
      nullif(trim(coalesce(p ->> 'note', '')), ''),
      (p ->> 'orders_gross_paise')::bigint, (p ->> 'commission_paise')::bigint, (p ->> 'commission_gst_paise')::bigint,
      (p ->> 'pg_fee_paise')::bigint, (p ->> 'pg_fee_gst_paise')::bigint, (p ->> 'ads_paise')::bigint,
      (p ->> 'ads_gst_paise')::bigint, (p ->> 'tds_paise')::bigint, (p ->> 'tcs_paise')::bigint,
      (p ->> 'refunds_paise')::bigint, (p ->> 'other_deductions_paise')::bigint, (p ->> 'compensation_paise')::bigint,
      (p ->> 'net_paid_paise')::bigint, v_user
    ) returning id into v_id;
  end if;

  for v_line in select * from jsonb_array_elements(coalesce(p -> 'lines', '[]'::jsonb)) loop
    v_no := v_no + 1;
    v_ref := nullif(regexp_replace(regexp_replace(coalesce(v_line ->> 'channel_order_ref', ''), '\s', '', 'g'), '^#+', ''), '');
    v_amount := nullif(v_line ->> 'amount_paise', '')::numeric;
    if v_ref is null or length(v_ref) > 40 or v_amount is null or v_amount <> trunc(v_amount) then
      raise exception 'Line %: an order number and an amount are needed', v_no using hint = 'invalid';
    end if;
    insert into public.channel_payout_lines (payout_id, business_id, line_no, channel_order_ref, amount_paise, order_id)
    values (v_id, v_channel.business_id, v_no, v_ref, v_amount::bigint, (
      select o.id from public.orders o
      where o.business_id = v_channel.business_id and o.sales_channel_id = v_channel.id and o.channel_order_ref = v_ref
      order by (o.status = 'cancelled'), o.created_at desc limit 1));
  end loop;

  perform public.write_audit(v_channel.business_id, v_user, 'channel.payout_saved', 'channel_payouts', v_id, null,
    jsonb_build_object('channel', v_channel.name, 'period_from', p ->> 'period_from', 'period_to', p ->> 'period_to',
                       'net_paid_paise', (p ->> 'net_paid_paise')::bigint, 'lines', v_no));
  return v_id;
end;
$$;

create or replace function public.settle_channel_payout(p_payout_id uuid, p_settled boolean)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_payout public.channel_payouts;
begin
  select * into v_payout from public.channel_payouts where id = p_payout_id for update;
  if not found or not public.has_perm(v_payout.business_id, 'reports.view')
     or (v_payout.outlet_id is not null and not public.can_access_outlet_of(v_payout.business_id, v_payout.outlet_id)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  update public.channel_payouts
  set status = case when p_settled then 'settled' else 'open' end,
      settled_at = case when p_settled then now() end,
      settled_by = case when p_settled then v_user end
  where id = v_payout.id;
  perform public.write_audit(v_payout.business_id, v_user,
    case when p_settled then 'channel.payout_settled' else 'channel.payout_reopened' end, 'channel_payouts', v_payout.id,
    jsonb_build_object('status', v_payout.status), jsonb_build_object('status', case when p_settled then 'settled' else 'open' end));
end;
$$;

revoke execute on function public.channel_orders_for_payout(uuid, uuid, date, date) from public, anon, authenticated;
revoke execute on function public.save_channel_payout(jsonb) from public, anon, authenticated;
revoke execute on function public.settle_channel_payout(uuid, boolean) from public, anon, authenticated;
grant execute on function public.channel_orders_for_payout(uuid, uuid, date, date) to authenticated;
grant execute on function public.save_channel_payout(jsonb) to authenticated;
grant execute on function public.settle_channel_payout(uuid, boolean) to authenticated;

-- ── Sales by channel and by brand ───────────────────────────────────────────
-- Posted bills dated p_from..p_to at one outlet (or every outlet the caller can
-- see). Channels: bills, value, the 9(5) part (GST paid by the app) and the
-- part taxed by the restaurant. Brands: by bill line (the dish's brand, else its
-- category's, else the order's), quantity, sales before GST, and the recipe cost
-- of those dishes at today's purchase prices (only with products.view_cost).
create or replace function public.channel_brand_sales(p_business_id uuid, p_outlet_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_from date := coalesce(p_from, public.ist_today());
  v_to date := coalesce(p_to, coalesce(p_from, public.ist_today()));
  v_cost boolean;
  v_channels jsonb;
  v_brands jsonb;
begin
  if not public.has_perm(p_business_id, 'reports.view')
     or (p_outlet_id is not null and not public.can_access_outlet_of(p_business_id, p_outlet_id)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_to < v_from or v_to - v_from > 366 then
    raise exception 'Pick a period of up to a year' using hint = 'invalid';
  end if;
  v_cost := public.has_perm(p_business_id, 'products.view_cost');

  with bills as (
    select s.* from public.sales_invoices s
    where s.business_id = p_business_id and s.status = 'posted' and s.invoice_date between v_from and v_to
      and (p_outlet_id is null or s.outlet_id = p_outlet_id)
      and public.can_access_outlet_of(p_business_id, s.outlet_id)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'channel_id', c.sales_channel_id, 'name', c.name, 'bills', c.bills, 'total_paise', c.total_paise,
           'operator_paise', c.operator_paise, 'taxed_paise', c.taxed_paise)
         order by c.sales_channel_id is not null, c.name), '[]'::jsonb)
  into v_channels
  from (
    select b.sales_channel_id, coalesce(max(b.channel_name), 'Own sales') as name, count(*) as bills,
           sum(b.total_paise) as total_paise,
           coalesce(sum((select sum(i.taxable_paise) from public.sales_invoice_items i
                         where i.invoice_id = b.id and i.tax_by_operator)), 0) as operator_paise,
           coalesce(sum((select sum(i.taxable_paise) from public.sales_invoice_items i
                         where i.invoice_id = b.id and not i.tax_by_operator)), 0) as taxed_paise
    from bills b
    group by b.sales_channel_id
  ) c;

  with bills as (
    select s.id, s.brand_id from public.sales_invoices s
    where s.business_id = p_business_id and s.status = 'posted' and s.invoice_date between v_from and v_to
      and (p_outlet_id is null or s.outlet_id = p_outlet_id)
      and public.can_access_outlet_of(p_business_id, s.outlet_id)
  ), lines as (
    select coalesce(p.brand_id, pp.brand_id, cat.brand_id, pcat.brand_id, b.brand_id) as brand_id,
           i.product_id, i.quantity, i.taxable_paise
    from bills b
    join public.sales_invoice_items i on i.invoice_id = b.id
    left join public.products p on p.id = i.product_id
    left join public.products pp on pp.id = p.variant_of
    left join public.product_categories cat on cat.id = p.category_id
    left join public.product_categories pcat on pcat.id = pp.category_id
  ), costed as (
    select l.brand_id, l.quantity, l.taxable_paise, l.product_id,
           case when not v_cost or l.product_id is null then null
                else l.quantity * coalesce((
                  select sum(r.quantity * public.recipe_unit_factor(r.unit_code, ing.unit_code) * coalesce(pc.purchase_price_paise, 0))
                  from public.recipe_items r
                  join public.products ing on ing.id = r.ingredient_id
                  left join public.product_costs pc on pc.product_id = r.ingredient_id
                  where r.product_id = coalesce(
                    (select x.id from public.products x where x.id = l.product_id
                       and exists (select 1 from public.recipe_items r0 where r0.product_id = x.id)),
                    (select x.variant_of from public.products x where x.id = l.product_id))
                ), (select pc2.purchase_price_paise from public.product_costs pc2 where pc2.product_id = l.product_id), 0)
           end as cost
    from lines l
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'brand_id', g.brand_id, 'name', g.name, 'quantity', g.quantity, 'sales_paise', g.sales_paise,
           'cost_paise', g.cost_paise)
         order by g.brand_id is null, g.name), '[]'::jsonb)
  into v_brands
  from (
    select c.brand_id, coalesce(br.name, 'No brand') as name, sum(c.quantity) as quantity,
           sum(c.taxable_paise) as sales_paise,
           case when v_cost then round(sum(coalesce(c.cost, 0)))::bigint end as cost_paise
    from costed c
    left join public.brands br on br.id = c.brand_id
    group by c.brand_id, br.name
  ) g;

  return jsonb_build_object('from', v_from, 'to', v_to, 'channels', v_channels, 'brands', v_brands);
end;
$$;

revoke execute on function public.channel_brand_sales(uuid, uuid, date, date) from public, anon, authenticated;
grant execute on function public.channel_brand_sales(uuid, uuid, date, date) to authenticated;

-- ── Row Level Security and privileges ───────────────────────────────────────

alter table public.brands                enable row level security;
alter table public.sales_channels        enable row level security;
alter table public.sales_channel_prices  enable row level security;
alter table public.channel_payouts       enable row level security;
alter table public.channel_payout_lines  enable row level security;

-- Channels, prices and brands: every member reads them (order takers, the kitchen); menu.manage changes them.
create policy brands_select on public.brands for select to authenticated
  using (public.is_member(business_id));
create policy brands_insert on public.brands for insert to authenticated
  with check (public.has_perm(business_id, 'menu.manage'));
create policy brands_update on public.brands for update to authenticated
  using (public.has_perm(business_id, 'menu.manage')) with check (public.has_perm(business_id, 'menu.manage'));
create policy brands_delete on public.brands for delete to authenticated
  using (public.has_perm(business_id, 'menu.manage'));

create policy sales_channels_select on public.sales_channels for select to authenticated
  using (public.is_member(business_id));
create policy sales_channels_insert on public.sales_channels for insert to authenticated
  with check (public.has_perm(business_id, 'menu.manage'));
create policy sales_channels_update on public.sales_channels for update to authenticated
  using (public.has_perm(business_id, 'menu.manage')) with check (public.has_perm(business_id, 'menu.manage'));
create policy sales_channels_delete on public.sales_channels for delete to authenticated
  using (public.has_perm(business_id, 'menu.manage'));

create policy sales_channel_prices_select on public.sales_channel_prices for select to authenticated
  using (public.is_member(business_id));
create policy sales_channel_prices_insert on public.sales_channel_prices for insert to authenticated
  with check (public.has_perm(business_id, 'menu.manage'));
create policy sales_channel_prices_update on public.sales_channel_prices for update to authenticated
  using (public.has_perm(business_id, 'menu.manage')) with check (public.has_perm(business_id, 'menu.manage'));
create policy sales_channel_prices_delete on public.sales_channel_prices for delete to authenticated
  using (public.has_perm(business_id, 'menu.manage'));

-- Payouts: read with reports.view (outlet rows need that outlet); written only by the functions above.
create policy channel_payouts_select on public.channel_payouts for select to authenticated
  using (public.has_perm(business_id, 'reports.view')
         and (outlet_id is null or public.can_access_outlet(outlet_id)));
create policy channel_payout_lines_select on public.channel_payout_lines for select to authenticated
  using (public.has_perm(business_id, 'reports.view') and exists (
    select 1 from public.channel_payouts cp
    where cp.id = payout_id and (cp.outlet_id is null or public.can_access_outlet(cp.outlet_id))));

revoke all on public.brands, public.sales_channels, public.sales_channel_prices,
              public.channel_payouts, public.channel_payout_lines
  from public, anon, authenticated;
grant select, insert, update, delete on public.brands, public.sales_channels, public.sales_channel_prices to authenticated;
grant select on public.channel_payouts, public.channel_payout_lines to authenticated;
grant all on public.brands, public.sales_channels, public.sales_channel_prices,
             public.channel_payouts, public.channel_payout_lines
  to service_role;
