-- Retail extras (group M): offers with apportioning, the clothing/footwear
-- ₹2,500 slab, box-or-piece units, weighing-scale labels + tare, size/colour
-- styles. Additive only: new tables and nullable/defaulted columns; the
-- production app keeps working before its code is deployed.
--
-- For returns (credit notes / exchange), every invoice line already stores
-- what was actually charged after offers and discounts:
--   sales_invoice_items.discount_paise        line + bill + offer discount (unchanged meaning)
--   sales_invoice_items.offer_discount_paise  NEW: the part of discount_paise that came from offers
--   sales_invoice_items.taxable_paise / *_gst_paise / total_paise   the apportioned charged value
--   sales_invoice_items.unit_factor           NEW: own units per sold unit (12 for "1 box of 12"; 1 otherwise)
-- A return of q out of a line's quantity Q is worth total_paise * q / Q (create_credit_note already
-- prorates this way), and puts q * unit_factor of the product's own unit back in stock (see the
-- trigger below; do NOT multiply again in a return function).

-- ── Products: slab, tare, scale code, styles ────────────────────────────────

alter table public.products
  -- 'apparel': 5 % when one piece is worth ₹2,500 or less after discounts, else 18 %.
  add column gst_slab text check (gst_slab is null or gst_slab in ('apparel')),
  -- Weight of the usual container, taken off when weighing (grams).
  add column tare_grams integer check (tare_grams is null or (tare_grams > 0 and tare_grams <= 100000)),
  -- Item code printed by the weighing scale (no leading zeros).
  add column scale_code text check (scale_code is null or scale_code ~ '^[1-9][0-9]{0,5}$'),
  -- A style (design) whose sizes/colours are its variants (variant_of). Never billed itself.
  add column is_style boolean not null default false,
  add column variant_size text check (variant_size is null or length(trim(variant_size)) between 1 and 20),
  add column variant_colour text check (variant_colour is null or length(trim(variant_colour)) between 1 and 30),
  add constraint products_style_has_variants check (not is_style or has_variants);

create unique index products_scale_code_uniq on public.products (business_id, scale_code) where scale_code is not null;

-- ── Box / pack sizes of a product ───────────────────────────────────────────

create table public.product_units (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  product_id       uuid not null references public.products (id) on delete cascade,
  unit_code        text not null references public.units (code),
  -- How many of the product's own unit are in one of these (12 pieces in a box, 90 m in a coil).
  factor           numeric(12,3) not null check (factor > 0 and factor <> 1 and factor <= 100000),
  price_paise      bigint not null check (price_paise >= 0),
  mrp_paise        bigint check (mrp_paise is null or mrp_paise >= 0),
  barcode          text check (barcode is null or length(trim(barcode)) between 1 and 64),
  -- Pieces typed on the bill fill full packs first at the pack price.
  auto_pack        boolean not null default true,
  is_active        boolean not null default true,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (product_id, unit_code)
);

create index product_units_business_idx on public.product_units (business_id);
create unique index product_units_barcode_uniq on public.product_units (business_id, barcode) where barcode is not null;
create trigger product_units_set_updated_at before update on public.product_units
  for each row execute function public.set_updated_at();

create or replace function public.guard_product_units()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_product public.products;
begin
  select * into v_product from public.products where id = new.product_id;
  if not found or v_product.business_id <> new.business_id then
    raise exception 'The product must be in the same business';
  end if;
  if v_product.unit_code = new.unit_code then
    raise exception 'A pack size needs a unit other than the product''s own unit (%)', v_product.unit_code;
  end if;
  if new.barcode is not null and exists (
    select 1 from public.products p where p.business_id = new.business_id and p.barcode = new.barcode
  ) then
    raise exception 'Barcode % is already on a product', new.barcode;
  end if;
  return new;
end;
$$;

create trigger product_units_guard before insert or update on public.product_units
  for each row execute function public.guard_product_units();

-- ── Offers ──────────────────────────────────────────────────────────────────

create table public.offers (
  id                 uuid primary key default gen_random_uuid(),
  business_id        uuid not null references public.businesses (id) on delete cascade,
  name               text not null check (length(trim(name)) between 1 and 80),
  kind               text not null check (kind in ('buy_get', 'combo', 'percent', 'bill_item', 'bill_discount')),
  -- buy_get: buy X, get Y at get_percent off (100 = free); the same item, or the cheapest of each group.
  buy_qty            integer check (buy_qty is null or buy_qty between 1 and 100),
  get_qty            integer check (get_qty is null or get_qty between 1 and 100),
  get_percent        numeric(5,2) check (get_percent is null or (get_percent > 0 and get_percent <= 100)),
  free_item          text check (free_item is null or free_item in ('same', 'cheapest')),
  -- percent: % off the items; bill_discount: % off the bill when discount_paise is not set.
  percent            numeric(5,2) check (percent is null or (percent > 0 and percent <= 100)),
  -- combo: [{"product_id": uuid, "quantity": int}] for one set, and the set price.
  combo_items        jsonb check (combo_items is null or jsonb_typeof(combo_items) = 'array'),
  combo_price_paise  bigint check (combo_price_paise is null or combo_price_paise >= 0),
  -- bill_item / bill_discount: the rest of the bill must reach this.
  min_bill_paise     bigint check (min_bill_paise is null or min_bill_paise >= 0),
  reward_product_id  uuid references public.products (id) on delete cascade,
  reward_price_paise bigint check (reward_price_paise is null or reward_price_paise >= 0),
  discount_paise     bigint check (discount_paise is null or discount_paise > 0),
  -- buy_get / percent: items and categories it covers (both empty = everything).
  product_ids        uuid[] not null default '{}',
  category_ids       uuid[] not null default '{}',
  -- Empty = every outlet.
  outlet_ids         uuid[] not null default '{}',
  starts_on          date,
  ends_on            date,
  is_active          boolean not null default true,
  -- Who pays for it: the shop, or the supplier (a claim to raise).
  funded_by          text not null default 'shop' check (funded_by in ('shop', 'supplier')),
  vendor_id          uuid references public.vendors (id) on delete set null,
  created_by         uuid references auth.users (id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint offers_dates check (starts_on is null or ends_on is null or ends_on >= starts_on),
  constraint offers_buy_get check (kind <> 'buy_get' or (buy_qty is not null and get_qty is not null
                                    and get_percent is not null and free_item is not null)),
  constraint offers_combo check (kind <> 'combo' or (combo_items is not null and jsonb_array_length(combo_items) > 0
                                  and combo_price_paise is not null)),
  constraint offers_percent check (kind <> 'percent' or percent is not null),
  constraint offers_bill_item check (kind <> 'bill_item' or (min_bill_paise is not null and reward_product_id is not null
                                      and reward_price_paise is not null)),
  constraint offers_bill_discount check (kind <> 'bill_discount' or (min_bill_paise is not null
                                          and (discount_paise is not null or percent is not null)))
);

create index offers_business_idx on public.offers (business_id) where is_active;
create index offers_reward_product_idx on public.offers (reward_product_id) where reward_product_id is not null;
create index offers_vendor_idx on public.offers (vendor_id) where vendor_id is not null;
create trigger offers_set_updated_at before update on public.offers
  for each row execute function public.set_updated_at();

create or replace function public.guard_offers()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_item jsonb;
begin
  if new.reward_product_id is not null and not exists (
    select 1 from public.products p where p.id = new.reward_product_id and p.business_id = new.business_id
  ) then
    raise exception 'The offer item must be in the same business';
  end if;
  if new.vendor_id is not null and not exists (
    select 1 from public.vendors v where v.id = new.vendor_id and v.business_id = new.business_id
  ) then
    raise exception 'The supplier must be in the same business';
  end if;
  if new.combo_items is not null then
    for v_item in select * from jsonb_array_elements(new.combo_items) loop
      if jsonb_typeof(v_item) <> 'object' or (v_item ->> 'quantity') !~ '^[1-9][0-9]{0,2}$'
         or (v_item ->> 'product_id') !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
         or not exists (select 1 from public.products p
                        where p.id = (v_item ->> 'product_id')::uuid and p.business_id = new.business_id) then
        raise exception 'Each combo item needs a product of this business and a quantity';
      end if;
    end loop;
  end if;
  if exists (select 1 from unnest(new.outlet_ids) o
             where not exists (select 1 from public.outlets x where x.id = o and x.business_id = new.business_id)) then
    raise exception 'An outlet of the offer is not in this business';
  end if;
  return new;
end;
$$;

create trigger offers_guard before insert or update on public.offers
  for each row execute function public.guard_offers();

-- ── Invoice lines: offer share and pack size ────────────────────────────────

alter table public.sales_invoice_items
  add column offer_discount_paise bigint not null default 0 check (offer_discount_paise >= 0),
  add column unit_factor numeric(12,3) not null default 1 check (unit_factor > 0);

alter table public.sales_invoice_items
  add constraint sales_invoice_items_offer_within_discount check (offer_discount_paise <= discount_paise);

-- Which offer gave how much on which line: the offer report and supplier claims. Never changes.
create table public.sales_invoice_offers (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  invoice_id       uuid not null references public.sales_invoices (id) on delete cascade,
  invoice_item_id  uuid not null references public.sales_invoice_items (id) on delete cascade,
  offer_id         uuid references public.offers (id) on delete set null,
  offer_name       text not null,
  offer_kind       text not null,
  discount_paise   bigint not null check (discount_paise > 0),
  funded_by        text not null default 'shop' check (funded_by in ('shop', 'supplier')),
  vendor_id        uuid references public.vendors (id) on delete set null,
  created_at       timestamptz not null default now()
);

create index sales_invoice_offers_invoice_idx on public.sales_invoice_offers (invoice_id);
create index sales_invoice_offers_offer_idx on public.sales_invoice_offers (offer_id);
create index sales_invoice_offers_business_idx on public.sales_invoice_offers (business_id, created_at desc);
create index sales_invoice_offers_item_idx on public.sales_invoice_offers (invoice_item_id);
create index sales_invoice_offers_vendor_idx on public.sales_invoice_offers (vendor_id) where vendor_id is not null;
create trigger sales_invoice_offers_immutable before update or delete on public.sales_invoice_offers
  for each row execute function public.forbid_change();

-- Called by post_sales_invoice after the lines are in. `p_offers`: [{line_no, offer_id, name, kind,
-- discount_paise, funded_by, vendor_id}]. Unknown offers / lines are dropped, never fatal.
create or replace function public.record_sale_offers(p_invoice_id uuid, p_business_id uuid, p_offers jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if p_offers is null or jsonb_typeof(p_offers) <> 'array' or jsonb_array_length(p_offers) = 0 then
    return;
  end if;
  insert into public.sales_invoice_offers (business_id, invoice_id, invoice_item_id, offer_id, offer_name, offer_kind,
                                           discount_paise, funded_by, vendor_id)
  select p_business_id, p_invoice_id, i.id, o.id,
         left(coalesce(nullif(trim(x ->> 'name'), ''), o.name, 'Offer'), 80),
         coalesce(o.kind, x ->> 'kind', 'percent'),
         (x ->> 'discount_paise')::bigint,
         case when coalesce(o.funded_by, x ->> 'funded_by') = 'supplier' then 'supplier' else 'shop' end,
         coalesce(o.vendor_id, v.id)
  from jsonb_array_elements(p_offers) x
  join public.sales_invoice_items i on i.invoice_id = p_invoice_id and i.line_no = (x ->> 'line_no')::integer
  left join public.offers o on o.id = nullif(x ->> 'offer_id', '')::uuid and o.business_id = p_business_id
  left join public.vendors v on v.id = nullif(x ->> 'vendor_id', '')::uuid and v.business_id = p_business_id
  where (x ->> 'discount_paise') ~ '^[1-9][0-9]{0,13}$';
end;
$$;

-- ── Returns put back packs in the product's own unit ────────────────────────
-- create_credit_note inserts each credit-note line and then its stock movement with the returned
-- quantity in the unit it was sold in. One box returned = 12 pieces back in stock.

create or replace function public.retail_return_unit_factor()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_factor numeric;
  v_qty numeric;
begin
  select ii.unit_factor, c.quantity into v_factor, v_qty
  from public.credit_note_items c
  join public.sales_invoice_items ii on ii.id = c.invoice_item_id
  where c.credit_note_id = new.source_id and c.product_id = new.product_id
  order by c.line_no desc
  limit 1;
  if v_factor is not null and v_factor <> 1 and v_qty = new.quantity_delta then
    new.quantity_delta := round(new.quantity_delta * v_factor, 3);
  end if;
  return new;
end;
$$;

create trigger stock_movements_return_unit_factor before insert on public.stock_movements
  for each row when (new.movement_type = 'sale_return' and new.source_table = 'credit_notes')
  execute function public.retail_return_unit_factor();

-- ── Shop settings for these extras ──────────────────────────────────────────

create table public.retail_settings (
  business_id            uuid primary key references public.businesses (id) on delete cascade,
  scale_enabled          boolean not null default false,
  scale_prefixes         text[] not null default '{20,21,22,23,24,25,26,27,28,29}'
                           check (cardinality(scale_prefixes) between 1 and 10
                                  and array_to_string(scale_prefixes, ',') ~ '^2[0-9](,2[0-9])*$'),
  scale_code_digits      smallint not null default 5 check (scale_code_digits between 4 and 6),
  scale_value            text not null default 'weight' check (scale_value in ('weight', 'price')),
  scale_weight_decimals  smallint not null default 3 check (scale_weight_decimals between 0 and 3),
  scale_label_is_net     boolean not null default true,
  updated_by             uuid references auth.users (id) on delete set null,
  updated_at             timestamptz not null default now()
);

create trigger retail_settings_set_updated_at before update on public.retail_settings
  for each row execute function public.set_updated_at();

-- ── Audit: offers, pack sizes, settings ─────────────────────────────────────

create or replace function public.audit_retail_extras()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid := case when tg_op = 'DELETE' then old.business_id else new.business_id end;
  v_id uuid;
  v_old jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) - 'updated_at' - 'created_at' end;
  v_new jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) - 'updated_at' - 'created_at' end;
begin
  -- A business being deleted takes its audit log with it.
  if not exists (select 1 from public.businesses b where b.id = v_business) then
    return null;
  end if;
  if tg_op = 'UPDATE' and v_old = v_new then
    return null;
  end if;
  -- retail_settings has no id of its own: the business is the entity.
  v_id := coalesce(coalesce(v_new, v_old) ->> 'id', v_business::text)::uuid;
  perform public.write_audit(v_business, auth.uid(),
    case tg_table_name || ':' || tg_op
      when 'offers:INSERT' then 'offer.added'
      when 'offers:UPDATE' then 'offer.changed'
      when 'offers:DELETE' then 'offer.removed'
      when 'product_units:INSERT' then 'product.pack_size_added'
      when 'product_units:UPDATE' then 'product.pack_size_changed'
      when 'product_units:DELETE' then 'product.pack_size_removed'
      else 'business.shop_extras_saved' end,
    tg_table_name, v_id, v_old, v_new);
  return null;
end;
$$;

create trigger offers_audit after insert or update or delete on public.offers
  for each row execute function public.audit_retail_extras();
create trigger product_units_audit after insert or update or delete on public.product_units
  for each row execute function public.audit_retail_extras();
create trigger retail_settings_audit after insert or update on public.retail_settings
  for each row execute function public.audit_retail_extras();

-- ── Row Level Security and privileges ───────────────────────────────────────

alter table public.product_units        enable row level security;
alter table public.offers               enable row level security;
alter table public.sales_invoice_offers enable row level security;
alter table public.retail_settings      enable row level security;

-- Pack sizes are part of the product list: same rules as products.
create policy product_units_select on public.product_units for select to authenticated
  using (public.has_perm(business_id, 'products.view'));
create policy product_units_insert on public.product_units for insert to authenticated
  with check (public.has_perm(business_id, 'products.manage'));
create policy product_units_update on public.product_units for update to authenticated
  using (public.has_perm(business_id, 'products.manage'))
  with check (public.has_perm(business_id, 'products.manage'));
create policy product_units_delete on public.product_units for delete to authenticated
  using (public.has_perm(business_id, 'products.manage'));

-- Everyone who bills (products.view) must see offers; prices are set by products.manage.
create policy offers_select on public.offers for select to authenticated
  using (public.has_perm(business_id, 'products.view'));
create policy offers_insert on public.offers for insert to authenticated
  with check (public.has_perm(business_id, 'products.manage'));
create policy offers_update on public.offers for update to authenticated
  using (public.has_perm(business_id, 'products.manage'))
  with check (public.has_perm(business_id, 'products.manage'));
create policy offers_delete on public.offers for delete to authenticated
  using (public.has_perm(business_id, 'products.manage'));

-- Visible with the bill it belongs to (the bill's own policy applies inside the subquery).
create policy sales_invoice_offers_select on public.sales_invoice_offers for select to authenticated
  using (exists (select 1 from public.sales_invoices i where i.id = invoice_id));

create policy retail_settings_select on public.retail_settings for select to authenticated
  using (public.is_member(business_id));
create policy retail_settings_insert on public.retail_settings for insert to authenticated
  with check (public.has_perm(business_id, 'settings.manage'));
create policy retail_settings_update on public.retail_settings for update to authenticated
  using (public.has_perm(business_id, 'settings.manage'))
  with check (public.has_perm(business_id, 'settings.manage'));

-- Supabase grants ALL on new tables by default (and TRUNCATE ignores RLS): start from nothing.
revoke all on public.product_units, public.offers, public.sales_invoice_offers, public.retail_settings
  from public, anon, authenticated;
grant select, insert, update, delete on public.product_units, public.offers to authenticated;
grant select on public.sales_invoice_offers to authenticated;
grant select, insert, update on public.retail_settings to authenticated;
grant all on public.product_units, public.offers, public.sales_invoice_offers, public.retail_settings to service_role;

revoke execute on function public.guard_product_units() from public, anon, authenticated;
revoke execute on function public.guard_offers() from public, anon, authenticated;
revoke execute on function public.record_sale_offers(uuid, uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.retail_return_unit_factor() from public, anon, authenticated;
revoke execute on function public.audit_retail_extras() from public, anon, authenticated;
grant execute on function public.record_sale_offers(uuid, uuid, jsonb) to service_role;
