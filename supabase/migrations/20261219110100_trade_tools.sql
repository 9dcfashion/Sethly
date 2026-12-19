-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Tools for specialist trades (electronics, gift shops, jewellers)
-- ════════════════════════════════════════════════════════════════════════════
-- 1. Serial / IMEI numbers
--    products.track_serials: every piece has its own serial (IMEI). Pieces are
--    recorded when they come in (purchase or a quick "receive" scan), asked for
--    at the POS, printed on the bill, looked up later (who bought it, when, which
--    bill, warranty end), returned by serial, or swapped dead-on-arrival for
--    another piece of the same model WITHOUT a new sale (serial_replacements).
--    stock_levels keeps counting SELLABLE pieces only: a defective piece sent
--    back to the brand is status 'defective' and not in stock_levels.
-- 2. Old item taken in exchange (trade_ins): a payment line "exchange" with the
--    item and the agreed value. It never lowers the taxable value of the new item
--    (Rule 27: open market value). The old item goes into stock as a second-hand
--    piece (product "Second-hand goods", condition 'used', cost = agreed value),
--    on a purchase voucher EX/{FY}/{N} (no GST: bought from an unregistered person).
-- 3. Finance (EMI) and bank-funded offers (partner_dues): what the finance
--    company or the bank still owes for a bill, per partner, until it pays.
--    The shortfall when it pays (subvention, fees) is the shop's cost; the bill
--    stays at the full price. A discount the shop funds itself stays a discount.
-- 4. Gift vouchers: sold with no GST (not a supply, CBIC Circular 243/37/2024),
--    on a receipt GV/{FY}/{N} that is not a tax invoice; redeemed as payment mode
--    'voucher' on any bill (GST is on the goods bought), partly or fully, never
--    after the expiry date. A cancelled bill gives the voucher its balance back.
-- 5. Kits / hampers: a product made of other products. Selling one takes each
--    component out of stock (movement 'consumption', given back automatically
--    when the bill is cancelled, by reverse_recipe_on_cancel). Sold for one price
--    it is a MIXED supply (CGST Act s.2(74), s.8(b)): taxed at the HIGHEST rate
--    of its components, with that component's HSN. The kit's GST rate is kept
--    equal to that rate by a trigger, so the POS and the bill always agree.
-- 6. Margin scheme (CGST Rules, Rule 32(5)): a second-hand piece bought without
--    input tax credit (e.g. the old TV from an exchange) is resold with GST on the
--    margin only (sale price - purchase price, nil when negative). The bill posts
--    two lines: the purchase value at 0 % and the margin (tax-inclusive) at the
--    item's rate; margin_sales marks them. Such a bill holds only second-hand
--    pieces and prints no tax (see lib/trade/invoice.ts).
--    FOR GST RETURNS: a line in margin_sales.cost_item_id is NOT a supply value;
--    only the margin line is taxable value.
-- 7. Jewellery basics: the day's metal rate per purity (metal_rates); the POS
--    prices a piece from weight x rate + making + stones at 3 % (making charges
--    are part of the same supply); old gold is taken as an exchange by weight and
--    purity (trade_ins.kind = 'old_gold').
--
-- Bills with exchange / finance / bank-offer payments, serials or margin lines
-- are posted through post_sales_invoice_trade(), a wrapper around the existing
-- post_sales_invoice (not redefined). Everything happens in one transaction.

-- ── Settings: which tools a business uses ───────────────────────────────────

alter table public.businesses
  add column trade_tools text[] not null default '{}'
    constraint businesses_trade_tools_known check (
      trade_tools <@ array['serials', 'exchange', 'finance', 'vouchers', 'kits', 'used_goods', 'jewellery']::text[]);

-- ── Product flags ───────────────────────────────────────────────────────────

alter table public.products
  add column track_serials boolean not null default false,
  add column warranty_months smallint check (warranty_months is null or warranty_months between 0 and 120),
  add column is_kit boolean not null default false,
  add column is_second_hand boolean not null default false,
  -- Jewellery: metal and purity of a piece priced by weight.
  add column metal text check (metal is null or metal in ('gold', 'silver', 'platinum')),
  add column purity text check (purity is null or purity ~ '^[0-9]{2,3}(K|[0-9])?$'),
  add constraint products_kit_not_serial check (not (is_kit and track_serials));

-- ── Document numbers (server only) ──────────────────────────────────────────

create table public.trade_doc_counters (
  business_id     uuid not null references public.businesses (id) on delete cascade,
  kind            text not null check (kind in ('EX', 'GV', 'RP')),
  financial_year  text not null check (financial_year ~ '^[0-9]{4}$'),
  next_number     bigint not null default 1 check (next_number >= 1),
  primary key (business_id, kind, financial_year)
);

-- ── Serial numbers ──────────────────────────────────────────────────────────

create table public.product_serials (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  product_id       uuid not null references public.products (id) on delete restrict,
  -- Where the piece is (or was sold from).
  outlet_id        uuid not null references public.outlets (id) on delete restrict,
  serial           text not null check (serial ~ '^[A-Z0-9][A-Z0-9/._:-]{0,59}$'),
  -- A phone's second IMEI.
  serial2          text check (serial2 is null or serial2 ~ '^[A-Z0-9][A-Z0-9/._:-]{0,59}$'),
  status           text not null default 'in_stock' check (status in ('in_stock', 'sold', 'defective', 'gone')),
  condition        text not null default 'new' check (condition in ('new', 'used')),
  -- Second-hand pieces: what the shop paid (the margin scheme needs it), the item and its tax.
  cost_paise       bigint check (cost_paise is null or cost_paise >= 0),
  description      text check (description is null or length(description) <= 200),
  hsn_code         text check (hsn_code is null or hsn_code ~ '^([0-9]{4}|[0-9]{6}|[0-9]{8})$'),
  gst_rate         numeric(5,2) check (gst_rate is null or gst_rate between 0 and 100),
  source           text not null check (source in ('purchase', 'stock', 'trade_in', 'sale')),
  purchase_bill_id uuid references public.purchase_bills (id) on delete set null,
  sold_invoice_id  uuid references public.sales_invoices (id) on delete set null,
  sold_on          date,
  warranty_until   date,
  note             text check (note is null or length(note) <= 300),
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  constraint product_serials_used_has_cost check (condition = 'new' or cost_paise is not null)
);

create unique index product_serials_uniq on public.product_serials (business_id, product_id, serial);
create index product_serials_serial_idx on public.product_serials (business_id, serial);
create index product_serials_serial2_idx on public.product_serials (business_id, serial2) where serial2 is not null;
create index product_serials_product_idx on public.product_serials (product_id, outlet_id, status);
create index product_serials_outlet_idx on public.product_serials (outlet_id);
create index product_serials_bill_idx on public.product_serials (purchase_bill_id);
create index product_serials_invoice_idx on public.product_serials (sold_invoice_id);
create trigger product_serials_set_updated_at before update on public.product_serials
  for each row execute function public.set_updated_at();

-- Which pieces are on which bill line. 'replaced': swapped dead-on-arrival
-- (the row with replaces_id is the piece the customer has now).
create table public.sales_item_serials (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  invoice_id       uuid not null references public.sales_invoices (id) on delete cascade,
  invoice_item_id  uuid not null references public.sales_invoice_items (id) on delete cascade,
  serial_id        uuid not null references public.product_serials (id) on delete restrict,
  serial           text not null,
  state            text not null default 'sold' check (state in ('sold', 'returned', 'replaced')),
  replaces_id      uuid references public.sales_item_serials (id) on delete restrict,
  credit_note_id   uuid references public.credit_notes (id) on delete restrict,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (invoice_item_id, serial_id)
);

create index sales_item_serials_invoice_idx on public.sales_item_serials (invoice_id);
create index sales_item_serials_serial_idx on public.sales_item_serials (serial_id);
create index sales_item_serials_business_idx on public.sales_item_serials (business_id);
create index sales_item_serials_replaces_idx on public.sales_item_serials (replaces_id);
create index sales_item_serials_note_idx on public.sales_item_serials (credit_note_id);
create trigger sales_item_serials_set_updated_at before update on public.sales_item_serials
  for each row execute function public.set_updated_at();

-- Dead-on-arrival swap: one piece out to the customer, the faulty one back. No sale, no credit note, no GST.
create table public.serial_replacements (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  outlet_id        uuid not null references public.outlets (id) on delete restrict,
  number           text not null check (length(number) <= 16),
  invoice_id       uuid not null references public.sales_invoices (id) on delete restrict,
  invoice_item_id  uuid not null references public.sales_invoice_items (id) on delete restrict,
  old_serial_id    uuid not null references public.product_serials (id) on delete restrict,
  new_serial_id    uuid not null references public.product_serials (id) on delete restrict,
  -- Where the old piece went: 'defective' (cannot be sold, back to the brand) or 'in_stock'.
  old_goes_to      text not null check (old_goes_to in ('defective', 'in_stock')),
  reason           text not null check (length(trim(reason)) between 3 and 300),
  client_uuid      uuid not null unique,
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now()
);

create unique index serial_replacements_number_uniq on public.serial_replacements (business_id, number);
create index serial_replacements_invoice_idx on public.serial_replacements (invoice_id);
create index serial_replacements_item_idx on public.serial_replacements (invoice_item_id);
create index serial_replacements_old_idx on public.serial_replacements (old_serial_id);
create index serial_replacements_new_idx on public.serial_replacements (new_serial_id);
create index serial_replacements_outlet_idx on public.serial_replacements (outlet_id);

-- History of a piece, oldest first. Append-only.
create table public.serial_events (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  serial_id       uuid not null references public.product_serials (id) on delete cascade,
  event           text not null check (event in ('received', 'sold', 'returned', 'replaced_out', 'replaced_in',
                                                 'sale_cancelled', 'status')),
  outlet_id       uuid references public.outlets (id) on delete set null,
  invoice_id      uuid references public.sales_invoices (id) on delete set null,
  credit_note_id  uuid references public.credit_notes (id) on delete set null,
  replacement_id  uuid references public.serial_replacements (id) on delete set null,
  note            text check (note is null or length(note) <= 300),
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now()
);

create index serial_events_serial_idx on public.serial_events (serial_id, created_at);
create index serial_events_business_idx on public.serial_events (business_id);
create index serial_events_outlet_idx on public.serial_events (outlet_id);
create index serial_events_invoice_idx on public.serial_events (invoice_id);
create index serial_events_note_idx on public.serial_events (credit_note_id);
create index serial_events_replacement_idx on public.serial_events (replacement_id);
create trigger serial_events_immutable before update or delete on public.serial_events
  for each row execute function public.forbid_change();

-- ── Old items taken in exchange ─────────────────────────────────────────────

create table public.trade_ins (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  outlet_id        uuid not null references public.outlets (id) on delete restrict,
  -- Purchase voucher for the old item (no GST charged by the customer).
  voucher_number   text not null check (length(voucher_number) <= 16),
  financial_year   text not null,
  voucher_date     date not null,
  kind             text not null default 'item' check (kind in ('item', 'old_gold')),
  description      text not null check (length(trim(description)) between 1 and 200),
  value_paise      bigint not null check (value_paise > 0),
  seller_name      text check (seller_name is null or length(seller_name) <= 150),
  seller_phone     text check (seller_phone is null or length(seller_phone) <= 20),
  -- ID shown by the seller (police verification of used phones), e.g. "Aadhaar xxxx 1234".
  seller_id_proof  text check (seller_id_proof is null or length(seller_id_proof) <= 100),
  -- Old gold: gross weight, purity and the fine (pure) weight it holds, and the rate used.
  weight_g         numeric(10,3) check (weight_g is null or weight_g > 0),
  purity_percent   numeric(5,2) check (purity_percent is null or purity_percent between 1 and 100),
  fine_weight_g    numeric(10,3) check (fine_weight_g is null or fine_weight_g > 0),
  rate_per_g_paise bigint check (rate_per_g_paise is null or rate_per_g_paise > 0),
  invoice_id       uuid not null references public.sales_invoices (id) on delete restrict,
  product_id       uuid not null references public.products (id) on delete restrict,
  serial_id        uuid references public.product_serials (id) on delete restrict,
  status           text not null default 'taken' check (status in ('taken', 'cancelled')),
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create unique index trade_ins_number_uniq on public.trade_ins (business_id, financial_year, voucher_number);
create index trade_ins_invoice_idx on public.trade_ins (invoice_id);
create index trade_ins_outlet_idx on public.trade_ins (outlet_id, voucher_date);
create index trade_ins_product_idx on public.trade_ins (product_id);
create index trade_ins_serial_idx on public.trade_ins (serial_id);
create trigger trade_ins_set_updated_at before update on public.trade_ins
  for each row execute function public.set_updated_at();

-- ── Finance companies and banks, and what they owe ──────────────────────────

create table public.finance_partners (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses (id) on delete cascade,
  name         text not null check (length(trim(name)) between 2 and 80),
  kind         text not null check (kind in ('finance', 'bank')),
  is_active    boolean not null default true,
  created_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now()
);

create unique index finance_partners_name_uniq on public.finance_partners (business_id, kind, lower(name));

create table public.partner_dues (
  id                  uuid primary key default gen_random_uuid(),
  business_id         uuid not null references public.businesses (id) on delete cascade,
  outlet_id           uuid not null references public.outlets (id) on delete restrict,
  invoice_id          uuid not null references public.sales_invoices (id) on delete restrict,
  partner_id          uuid not null references public.finance_partners (id) on delete restrict,
  kind                text not null check (kind in ('finance', 'bank_offer')),
  amount_paise        bigint not null check (amount_paise > 0),
  -- Loan / approval number, or the bank offer reference.
  reference           text check (reference is null or length(reference) <= 100),
  -- What the customer paid the shop on the same bill (the down payment).
  customer_paid_paise bigint not null default 0 check (customer_paid_paise >= 0),
  status              text not null default 'open' check (status in ('open', 'received', 'cancelled')),
  received_paise      bigint check (received_paise is null or received_paise >= 0),
  -- Kept back by the partner (subvention, processing fee): the shop's finance cost.
  charges_paise       bigint check (charges_paise is null or charges_paise >= 0),
  received_on         date,
  received_mode       text check (received_mode is null or received_mode in ('bank_transfer', 'upi', 'cheque', 'cash', 'card')),
  received_reference  text check (received_reference is null or length(received_reference) <= 100),
  note                text check (note is null or length(note) <= 300),
  settled_by          uuid references auth.users (id) on delete set null,
  settled_at          timestamptz,
  created_by          uuid references auth.users (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint partner_dues_received_adds_up check (
    status <> 'received' or (received_paise is not null and charges_paise is not null
                             and received_paise + charges_paise = amount_paise))
);

create index partner_dues_invoice_idx on public.partner_dues (invoice_id);
create index partner_dues_partner_idx on public.partner_dues (partner_id, status);
create index partner_dues_outlet_idx on public.partner_dues (outlet_id);
create index partner_dues_open_idx on public.partner_dues (business_id, created_at) where status = 'open';
create index partner_dues_settled_by_idx on public.partner_dues (settled_by);
create trigger partner_dues_set_updated_at before update on public.partner_dues
  for each row execute function public.set_updated_at();

-- ── Gift vouchers ───────────────────────────────────────────────────────────

create table public.gift_voucher_sales (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  outlet_id        uuid not null references public.outlets (id) on delete restrict,
  receipt_number   text not null check (length(receipt_number) <= 16),
  financial_year   text not null,
  sale_date        date not null,
  customer_id      uuid references public.customers (id) on delete set null,
  customer_name    text check (customer_name is null or length(customer_name) <= 150),
  customer_phone   text check (customer_phone is null or length(customer_phone) <= 20),
  customer_gstin   text check (customer_gstin is null or length(customer_gstin) = 15),
  quantity         integer not null check (quantity between 1 and 500),
  value_paise      bigint not null check (value_paise between 100 and 10000000),
  total_paise      bigint not null check (total_paise > 0),
  mode             text not null check (mode in ('cash', 'upi', 'card', 'bank_transfer')),
  reference        text check (reference is null or length(reference) <= 100),
  expires_on       date,
  note             text check (note is null or length(note) <= 300),
  client_uuid      uuid not null unique,
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now(),
  constraint gift_voucher_sales_total check (total_paise = quantity * value_paise)
);

create unique index gift_voucher_sales_number_uniq on public.gift_voucher_sales (business_id, financial_year, receipt_number);
create index gift_voucher_sales_outlet_idx on public.gift_voucher_sales (outlet_id, sale_date);
create index gift_voucher_sales_customer_idx on public.gift_voucher_sales (customer_id);
create trigger gift_voucher_sales_immutable before update or delete on public.gift_voucher_sales
  for each row execute function public.forbid_change();

create table public.gift_vouchers (
  id             uuid primary key default gen_random_uuid(),
  business_id    uuid not null references public.businesses (id) on delete cascade,
  sale_id        uuid not null references public.gift_voucher_sales (id) on delete restrict,
  -- 12 characters 0-9 A-F (no letters that look like digits), printed as XXXX-XXXX-XXXX.
  code           text not null check (code ~ '^[0-9A-F]{12}$'),
  value_paise    bigint not null check (value_paise > 0),
  balance_paise  bigint not null check (balance_paise >= 0),
  expires_on     date,
  status         text not null default 'active' check (status in ('active', 'cancelled')),
  cancel_reason  text check (cancel_reason is null or length(cancel_reason) <= 300),
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  constraint gift_vouchers_balance_le_value check (balance_paise <= value_paise)
);

create unique index gift_vouchers_code_uniq on public.gift_vouchers (business_id, code);
create index gift_vouchers_sale_idx on public.gift_vouchers (sale_id);
create trigger gift_vouchers_set_updated_at before update on public.gift_vouchers
  for each row execute function public.set_updated_at();

create table public.gift_voucher_redemptions (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  voucher_id    uuid not null references public.gift_vouchers (id) on delete restrict,
  invoice_id    uuid not null references public.sales_invoices (id) on delete restrict,
  payment_id    uuid not null references public.sales_payments (id) on delete restrict,
  amount_paise  bigint not null check (amount_paise > 0),
  redeemed_on   date not null,
  reversed_at   timestamptz,
  created_at    timestamptz not null default now()
);

create index gift_voucher_redemptions_voucher_idx on public.gift_voucher_redemptions (voucher_id);
create index gift_voucher_redemptions_invoice_idx on public.gift_voucher_redemptions (invoice_id);
create index gift_voucher_redemptions_payment_idx on public.gift_voucher_redemptions (payment_id);
create index gift_voucher_redemptions_business_idx on public.gift_voucher_redemptions (business_id, redeemed_on);

-- ── Kits / hampers ──────────────────────────────────────────────────────────

create table public.kit_components (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  kit_id        uuid not null references public.products (id) on delete cascade,
  component_id  uuid not null references public.products (id) on delete restrict,
  quantity      numeric(12,3) not null check (quantity > 0 and quantity <= 100000),
  sort_order    integer not null default 0,
  created_at    timestamptz not null default now(),
  unique (kit_id, component_id),
  constraint kit_components_not_self check (kit_id <> component_id)
);

create index kit_components_component_idx on public.kit_components (component_id);
create index kit_components_business_idx on public.kit_components (business_id);

-- What a sold kit held, as sold (the kit can change later).
create table public.kit_sale_lines (
  invoice_item_id  uuid primary key references public.sales_invoice_items (id) on delete cascade,
  business_id      uuid not null references public.businesses (id) on delete cascade,
  invoice_id       uuid not null references public.sales_invoices (id) on delete cascade,
  kit_id           uuid not null references public.products (id) on delete restrict,
  -- [{product_id, name, quantity, gst_rate}]
  components       jsonb not null,
  highest_rate     numeric(5,2) not null,
  highest_name     text not null,
  created_at       timestamptz not null default now()
);

create index kit_sale_lines_invoice_idx on public.kit_sale_lines (invoice_id);
create index kit_sale_lines_kit_idx on public.kit_sale_lines (kit_id);
create index kit_sale_lines_business_idx on public.kit_sale_lines (business_id);

-- ── Margin scheme sales ─────────────────────────────────────────────────────

create table public.margin_sales (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  invoice_id       uuid not null references public.sales_invoices (id) on delete cascade,
  serial_id        uuid not null references public.product_serials (id) on delete restrict,
  -- The 0 % line holding the purchase value: NOT a supply value in GST returns.
  cost_item_id     uuid not null references public.sales_invoice_items (id) on delete cascade,
  -- The margin line (tax-inclusive at the item's rate). Null when sold at or below cost.
  margin_item_id   uuid references public.sales_invoice_items (id) on delete cascade,
  purchase_paise   bigint not null check (purchase_paise >= 0),
  sale_paise       bigint not null check (sale_paise >= 0),
  margin_paise     bigint not null check (margin_paise >= 0),
  taxable_paise    bigint not null default 0 check (taxable_paise >= 0),
  tax_paise        bigint not null default 0 check (tax_paise >= 0),
  created_at       timestamptz not null default now()
);

create index margin_sales_invoice_idx on public.margin_sales (invoice_id);
create index margin_sales_serial_idx on public.margin_sales (serial_id);
create index margin_sales_cost_item_idx on public.margin_sales (cost_item_id);
create index margin_sales_margin_item_idx on public.margin_sales (margin_item_id);
create index margin_sales_business_idx on public.margin_sales (business_id);

-- ── Jewellery: the day's metal rate ─────────────────────────────────────────

create table public.metal_rates (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  rate_date         date not null,
  metal             text not null check (metal in ('gold', 'silver', 'platinum')),
  purity            text not null check (purity ~ '^[0-9]{2,3}(K|[0-9])?$'),
  rate_per_g_paise  bigint not null check (rate_per_g_paise > 0 and rate_per_g_paise <= 100000000),
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  unique (business_id, rate_date, metal, purity)
);

create trigger metal_rates_set_updated_at before update on public.metal_rates
  for each row execute function public.set_updated_at();

-- ── Row Level Security and privileges ───────────────────────────────────────
-- Reads follow membership (and outlet access where rows belong to an outlet).
-- Every write goes through the security definer functions below.

alter table public.trade_doc_counters        enable row level security; -- no policies: server only
alter table public.product_serials           enable row level security;
alter table public.sales_item_serials        enable row level security;
alter table public.serial_replacements       enable row level security;
alter table public.serial_events             enable row level security;
alter table public.trade_ins                 enable row level security;
alter table public.finance_partners          enable row level security;
alter table public.partner_dues              enable row level security;
alter table public.gift_voucher_sales        enable row level security;
alter table public.gift_vouchers             enable row level security;
alter table public.gift_voucher_redemptions  enable row level security;
alter table public.kit_components            enable row level security;
alter table public.kit_sale_lines            enable row level security;
alter table public.margin_sales              enable row level security;
alter table public.metal_rates               enable row level security;

create policy product_serials_select on public.product_serials for select to authenticated
  using (public.is_member(business_id));
create policy sales_item_serials_select on public.sales_item_serials for select to authenticated
  using (public.is_member(business_id));
create policy serial_replacements_select on public.serial_replacements for select to authenticated
  using (public.is_member(business_id));
create policy serial_events_select on public.serial_events for select to authenticated
  using (public.is_member(business_id));
create policy trade_ins_select on public.trade_ins for select to authenticated
  using ((public.has_perm(business_id, 'sales.create') or public.has_perm(business_id, 'sales.view_all')
          or public.has_perm(business_id, 'inventory.view'))
         and public.can_access_outlet(outlet_id));
create policy finance_partners_select on public.finance_partners for select to authenticated
  using (public.is_member(business_id));
create policy partner_dues_select on public.partner_dues for select to authenticated
  using ((public.has_perm(business_id, 'sales.create') or public.has_perm(business_id, 'sales.view_all'))
         and public.can_access_outlet(outlet_id));
create policy gift_voucher_sales_select on public.gift_voucher_sales for select to authenticated
  using ((public.has_perm(business_id, 'sales.create') or public.has_perm(business_id, 'sales.view_all')
          or public.has_perm(business_id, 'reports.view'))
         and public.can_access_outlet(outlet_id));
-- A voucher is good at every outlet of the business.
create policy gift_vouchers_select on public.gift_vouchers for select to authenticated
  using (public.has_perm(business_id, 'sales.create') or public.has_perm(business_id, 'sales.view_all')
         or public.has_perm(business_id, 'reports.view'));
create policy gift_voucher_redemptions_select on public.gift_voucher_redemptions for select to authenticated
  using (public.has_perm(business_id, 'sales.create') or public.has_perm(business_id, 'sales.view_all')
         or public.has_perm(business_id, 'reports.view'));
create policy kit_components_select on public.kit_components for select to authenticated
  using (public.is_member(business_id));
create policy kit_sale_lines_select on public.kit_sale_lines for select to authenticated
  using (public.is_member(business_id));
create policy margin_sales_select on public.margin_sales for select to authenticated
  using (public.is_member(business_id));
create policy metal_rates_select on public.metal_rates for select to authenticated
  using (public.is_member(business_id));

-- Supabase grants ALL on new tables by default (and TRUNCATE ignores RLS): start from nothing.
revoke all on public.trade_doc_counters, public.product_serials, public.sales_item_serials,
              public.serial_replacements, public.serial_events, public.trade_ins, public.finance_partners,
              public.partner_dues, public.gift_voucher_sales, public.gift_vouchers,
              public.gift_voucher_redemptions, public.kit_components, public.kit_sale_lines,
              public.margin_sales, public.metal_rates
  from public, anon, authenticated;
grant select on public.product_serials, public.sales_item_serials, public.serial_replacements,
                public.serial_events, public.trade_ins, public.finance_partners, public.partner_dues,
                public.gift_voucher_sales, public.gift_vouchers, public.gift_voucher_redemptions,
                public.kit_components, public.kit_sale_lines, public.margin_sales, public.metal_rates
  to authenticated;
grant all on public.trade_doc_counters, public.product_serials, public.sales_item_serials,
             public.serial_replacements, public.serial_events, public.trade_ins, public.finance_partners,
             public.partner_dues, public.gift_voucher_sales, public.gift_vouchers,
             public.gift_voucher_redemptions, public.kit_components, public.kit_sale_lines,
             public.margin_sales, public.metal_rates
  to service_role;

-- ── Small helpers (internal) ────────────────────────────────────────────────

-- "tv55-a 1001" -> "TV55-A1001": spaces out, upper case.
create or replace function public.trade_norm_serial(p text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select nullif(upper(regexp_replace(coalesce(p, ''), '\s+', '', 'g')), '')
$$;

-- A voucher code as typed ("k7mx 9qpa-3trw") -> stored form ("K7MX9QPA3TRW").
create or replace function public.trade_norm_code(p text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select upper(regexp_replace(coalesce(p, ''), '[^A-Za-z0-9]', '', 'g'))
$$;

-- Next document number: EX/2627/00001 (exchange purchase voucher), GV/... (voucher sale receipt), RP/... (swap).
create or replace function public.trade_next_number(p_business_id uuid, p_kind text, p_fy text)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_seq bigint;
begin
  insert into public.trade_doc_counters as c (business_id, kind, financial_year, next_number)
  values (p_business_id, p_kind, p_fy, 2)
  on conflict (business_id, kind, financial_year) do update set next_number = c.next_number + 1
  returning c.next_number - 1 into v_seq;
  return public.format_document_number(p_kind, p_fy, v_seq);
end;
$$;

create or replace function public.trade_serial_event(
  p_serial public.product_serials, p_event text, p_actor uuid, p_note text,
  p_invoice_id uuid default null, p_credit_note_id uuid default null, p_replacement_id uuid default null
)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.serial_events (business_id, serial_id, event, outlet_id, invoice_id, credit_note_id,
                                    replacement_id, note, created_by)
  values (p_serial.business_id, p_serial.id, p_event, p_serial.outlet_id, p_invoice_id, p_credit_note_id,
          p_replacement_id, left(p_note, 300), p_actor);
$$;

-- Plain words for where a piece is.
create or replace function public.trade_serial_state_text(p_serial public.product_serials)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_number text;
begin
  if p_serial.status = 'sold' then
    select invoice_number into v_number from public.sales_invoices where id = p_serial.sold_invoice_id;
    return format('already sold%s', case when v_number is null then '' else ' on bill ' || v_number end);
  elsif p_serial.status = 'defective' then
    return 'marked defective';
  elsif p_serial.status = 'gone' then
    return 'no longer in stock';
  end if;
  return 'in stock';
end;
$$;

revoke execute on function public.trade_norm_serial(text) from public, anon, authenticated;
revoke execute on function public.trade_norm_code(text) from public, anon, authenticated;
revoke execute on function public.trade_next_number(uuid, text, text) from public, anon, authenticated;
revoke execute on function public.trade_serial_event(public.product_serials, text, uuid, text, uuid, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.trade_serial_state_text(public.product_serials) from public, anon, authenticated;

-- ── Settings ────────────────────────────────────────────────────────────────

create or replace function public.set_trade_tools(p_business_id uuid, p_tools text[])
returns text[]
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_before text[];
  v_after text[];
begin
  if not public.has_perm(p_business_id, 'settings.manage') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select coalesce(array_agg(distinct t order by t), '{}') into v_after from unnest(coalesce(p_tools, '{}')) t;
  select trade_tools into v_before from public.businesses where id = p_business_id for update;
  update public.businesses set trade_tools = v_after where id = p_business_id;
  if v_before is distinct from v_after then
    perform public.write_audit(p_business_id, auth.uid(), 'settings.trade_tools', 'businesses', p_business_id,
      jsonb_build_object('trade_tools', v_before), jsonb_build_object('trade_tools', v_after));
  end if;
  return v_after;
end;
$$;

-- ── Serial numbers: receive, sell, swap, return ─────────────────────────────

-- Record pieces that came in. p: {product_id, outlet_id, serials: [..], purchase_bill_id?, add_stock?, note?}
-- add_stock: also add them to the stock count (pieces received without a purchase bill).
-- With a purchase bill the bill already added the stock; at most its quantity can be recorded.
create or replace function public.register_serials(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_product public.products;
  v_outlet uuid := nullif(p ->> 'outlet_id', '')::uuid;
  v_bill uuid := nullif(p ->> 'purchase_bill_id', '')::uuid;
  v_add_stock boolean := coalesce((p ->> 'add_stock')::boolean, false);
  v_serials text[];
  v_dupes text[];
  v_existing text[];
  v_bill_qty numeric;
  v_recorded integer;
  v_new text[];
  v_row public.product_serials;
  v_s text;
begin
  select * into v_product from public.products where id = nullif(p ->> 'product_id', '')::uuid;
  if not found or not (public.has_perm(v_product.business_id, 'products.manage')
                       or public.has_perm(v_product.business_id, 'purchases.create')
                       or public.has_perm(v_product.business_id, 'inventory.adjust'))
     or v_outlet is null or not public.can_access_outlet_of(v_product.business_id, v_outlet) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not v_product.track_serials then
    raise exception 'Turn on serial numbers for "%" first', v_product.name using hint = 'not_serial';
  end if;
  if jsonb_typeof(p -> 'serials') <> 'array' then
    raise exception 'Scan at least one serial number' using hint = 'invalid';
  end if;

  select array_agg(public.trade_norm_serial(x) order by ord) into v_serials
  from jsonb_array_elements_text(p -> 'serials') with ordinality as t(x, ord)
  where public.trade_norm_serial(x) is not null;
  if v_serials is null or cardinality(v_serials) = 0 then
    raise exception 'Scan at least one serial number' using hint = 'invalid';
  end if;
  if cardinality(v_serials) > 500 then
    raise exception 'At most 500 serial numbers at a time' using hint = 'invalid';
  end if;
  foreach v_s in array v_serials loop
    if v_s !~ '^[A-Z0-9][A-Z0-9/._:-]{0,59}$' then
      raise exception '"%" is not a serial number (letters, digits and - / . _ : only)', v_s using hint = 'invalid';
    end if;
  end loop;
  select array_agg(s) into v_dupes from (select s from unnest(v_serials) s group by s having count(*) > 1) d;
  if v_dupes is not null then
    raise exception 'Scanned twice: %', array_to_string(v_dupes, ', ') using hint = 'duplicate';
  end if;

  select array_agg(serial order by serial) into v_existing from public.product_serials
  where business_id = v_product.business_id and product_id = v_product.id and serial = any (v_serials);
  select array_agg(s) into v_new from unnest(v_serials) s where not (s = any (coalesce(v_existing, '{}')));

  if v_bill is not null then
    if not exists (select 1 from public.purchase_bills b where b.id = v_bill and b.business_id = v_product.business_id) then
      raise exception 'Purchase bill not found' using hint = 'invalid';
    end if;
    select coalesce(sum(quantity), 0) into v_bill_qty from public.purchase_bill_items
    where purchase_bill_id = v_bill and product_id = v_product.id;
    select count(*) into v_recorded from public.product_serials
    where purchase_bill_id = v_bill and product_id = v_product.id;
    if v_recorded + coalesce(cardinality(v_new), 0) > v_bill_qty then
      raise exception 'This bill has % of "%"; % serial numbers are already recorded', v_bill_qty, v_product.name, v_recorded
        using hint = 'too_many';
    end if;
    v_add_stock := false;
  end if;

  if v_new is not null then
    insert into public.product_serials (business_id, product_id, outlet_id, serial, status, condition, source,
                                        purchase_bill_id, note, created_by)
    select v_product.business_id, v_product.id, v_outlet, s, 'in_stock', 'new',
           case when v_bill is null then 'stock' else 'purchase' end, v_bill,
           nullif(trim(coalesce(p ->> 'note', '')), ''), v_actor
    from unnest(v_new) s;

    for v_row in select * from public.product_serials
                 where business_id = v_product.business_id and product_id = v_product.id and serial = any (v_new) loop
      perform public.trade_serial_event(v_row, 'received', v_actor,
        case when v_bill is null then 'Received' else 'Received on a purchase bill' end);
    end loop;

    if v_add_stock and v_product.track_inventory then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      values (v_product.business_id, v_outlet, v_product.id, cardinality(v_new),
              case when exists (select 1 from public.stock_movements where product_id = v_product.id and outlet_id = v_outlet)
                   then 'adjustment' else 'opening' end,
              'products', v_product.id, 'received', format('%s received with serial numbers', cardinality(v_new)), v_actor);
    end if;

    perform public.write_audit(v_product.business_id, v_actor, 'serial.received', 'products', v_product.id, null,
      jsonb_build_object('product', v_product.name, 'count', cardinality(v_new), 'purchase_bill_id', v_bill,
                         'added_to_stock', v_add_stock));
  end if;

  return jsonb_build_object('added', coalesce(cardinality(v_new), 0), 'already_recorded', coalesce(to_jsonb(v_existing), '[]'::jsonb));
end;
$$;

-- Marks one piece sold on a bill line. Unknown serial (stock that came in before
-- serials were recorded): recorded now. Internal: called by post_sales_invoice_trade and add_sale_serial.
create or replace function public.trade_sell_serial(
  p_invoice public.sales_invoices, p_item public.sales_invoice_items, p_product public.products,
  p_serial text, p_actor uuid
)
returns public.product_serials
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.product_serials;
begin
  if p_serial is null or p_serial !~ '^[A-Z0-9][A-Z0-9/._:-]{0,59}$' then
    raise exception '"%" is not a serial number', coalesce(p_serial, '') using hint = 'serial_invalid';
  end if;
  select * into v_row from public.product_serials
  where business_id = p_invoice.business_id and product_id = p_product.id and serial = p_serial
  for update;
  if not found then
    insert into public.product_serials (business_id, product_id, outlet_id, serial, status, condition, source, created_by)
    values (p_invoice.business_id, p_product.id, p_invoice.outlet_id, p_serial, 'in_stock', 'new', 'sale', p_actor)
    returning * into v_row;
    perform public.trade_serial_event(v_row, 'received', p_actor, 'Recorded when sold');
  elsif v_row.status <> 'in_stock' then
    raise exception 'Serial % of "%" is %', p_serial, p_product.name, public.trade_serial_state_text(v_row)
      using hint = 'serial_unavailable';
  elsif v_row.outlet_id <> p_invoice.outlet_id then
    raise exception 'Serial % of "%" is in stock at another outlet. Transfer it first.', p_serial, p_product.name
      using hint = 'serial_unavailable';
  elsif v_row.condition = 'used' then
    raise exception 'Serial % is a second-hand piece: sell it as a used item (margin scheme)', p_serial
      using hint = 'serial_unavailable';
  end if;

  update public.product_serials
  set status = 'sold', sold_invoice_id = p_invoice.id, sold_on = p_invoice.invoice_date,
      warranty_until = case when coalesce(p_product.warranty_months, 0) > 0
                            then (p_invoice.invoice_date + make_interval(months => p_product.warranty_months))::date end
  where id = v_row.id
  returning * into v_row;

  insert into public.sales_item_serials (business_id, invoice_id, invoice_item_id, serial_id, serial)
  values (p_invoice.business_id, p_invoice.id, p_item.id, v_row.id, v_row.serial);
  perform public.trade_serial_event(v_row, 'sold', p_actor, 'Sold on ' || p_invoice.invoice_number, p_invoice.id);
  return v_row;
end;
$$;

-- A serial for a bill line that went out without one (made where serials could not be scanned).
create or replace function public.add_sale_serial(p_invoice_item_id uuid, p_serial text)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_item public.sales_invoice_items;
  v_inv public.sales_invoices;
  v_product public.products;
  v_count integer;
  v_row public.product_serials;
begin
  select * into v_item from public.sales_invoice_items where id = p_invoice_item_id;
  select * into v_inv from public.sales_invoices where id = v_item.invoice_id for update;
  if v_inv.id is null or not public.has_perm(v_inv.business_id, 'sales.create')
     or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_inv.status <> 'posted' then
    raise exception 'This bill is cancelled';
  end if;
  select * into v_product from public.products where id = v_item.product_id;
  if v_product.id is null or not v_product.track_serials then
    raise exception 'This item does not take serial numbers' using hint = 'not_serial';
  end if;
  select count(*) into v_count from public.sales_item_serials where invoice_item_id = v_item.id and state <> 'replaced';
  if v_count >= v_item.quantity then
    raise exception 'Every piece on this line already has a serial number' using hint = 'too_many';
  end if;
  -- The stock of this piece already left with the sale.
  v_row := public.trade_sell_serial(v_inv, v_item, v_product, public.trade_norm_serial(p_serial), v_actor);
  perform public.write_audit(v_inv.business_id, v_actor, 'serial.added_to_bill', 'sales_invoices', v_inv.id, null,
    jsonb_build_object('serial', v_row.serial, 'invoice_number', v_inv.invoice_number, 'product', v_product.name));
  return v_row.id;
end;
$$;

-- Dead-on-arrival swap. p: {client_uuid, invoice_item_id, old_serial, new_serial, reason, old_goes_to?}
-- One piece of the same model goes out to the customer, the faulty one comes back
-- ('defective' by default: kept apart, cannot be sold). No new sale, no credit note,
-- no GST: the bill now shows the new serial ("replaced X") and its warranty moves over.
create or replace function public.replace_sale_serial(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_existing public.serial_replacements;
  v_item public.sales_invoice_items;
  v_inv public.sales_invoices;
  v_product public.products;
  v_old_line public.sales_item_serials;
  v_old public.product_serials;
  v_new public.product_serials;
  v_new_serial text := public.trade_norm_serial(p ->> 'new_serial');
  v_goes text := coalesce(nullif(p ->> 'old_goes_to', ''), 'defective');
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_number text;
  v_id uuid := gen_random_uuid();
begin
  if v_client is null then
    raise exception 'Missing request id' using hint = 'invalid';
  end if;
  select * into v_existing from public.serial_replacements where client_uuid = v_client;
  if found then
    return jsonb_build_object('replacement_id', v_existing.id, 'number', v_existing.number, 'duplicate', true);
  end if;

  select * into v_item from public.sales_invoice_items where id = nullif(p ->> 'invoice_item_id', '')::uuid;
  select * into v_inv from public.sales_invoices where id = v_item.invoice_id for update;
  if v_inv.id is null or not public.has_perm(v_inv.business_id, 'sales.credit_note')
     or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'You are not allowed to swap pieces on a bill' using errcode = '42501';
  end if;
  if v_inv.status <> 'posted' then
    raise exception 'This bill is cancelled' using hint = 'invalid';
  end if;
  if v_goes not in ('defective', 'in_stock') then
    raise exception 'Say where the old piece goes' using hint = 'invalid';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Give a reason for the swap' using hint = 'invalid';
  end if;
  select * into v_product from public.products where id = v_item.product_id;

  select l.* into v_old_line from public.sales_item_serials l
  join public.product_serials s on s.id = l.serial_id
  where l.invoice_item_id = v_item.id and l.state = 'sold' and s.serial = public.trade_norm_serial(p ->> 'old_serial')
  for update of l;
  if not found then
    raise exception 'Serial % is not on this bill line', coalesce(p ->> 'old_serial', '') using hint = 'serial_invalid';
  end if;
  select * into v_old from public.product_serials where id = v_old_line.serial_id for update;

  -- The new piece: same product, in stock here (or not recorded yet).
  select * into v_new from public.product_serials
  where business_id = v_inv.business_id and product_id = v_product.id and serial = v_new_serial
  for update;
  if not found then
    if v_new_serial is null or v_new_serial !~ '^[A-Z0-9][A-Z0-9/._:-]{0,59}$' then
      raise exception 'Scan the serial number of the new piece' using hint = 'serial_invalid';
    end if;
    insert into public.product_serials (business_id, product_id, outlet_id, serial, status, condition, source, created_by)
    values (v_inv.business_id, v_product.id, v_inv.outlet_id, v_new_serial, 'in_stock', 'new', 'stock', v_actor)
    returning * into v_new;
    perform public.trade_serial_event(v_new, 'received', v_actor, 'Recorded at a swap');
  elsif v_new.id = v_old.id then
    raise exception 'The new piece must be a different one' using hint = 'serial_invalid';
  elsif v_new.status <> 'in_stock' or v_new.outlet_id <> v_inv.outlet_id or v_new.condition <> 'new' then
    raise exception 'Serial % of "%" is %', v_new.serial, v_product.name,
      case when v_new.status = 'in_stock' and v_new.outlet_id <> v_inv.outlet_id then 'at another outlet'
           when v_new.condition <> 'new' then 'a second-hand piece'
           else public.trade_serial_state_text(v_new) end
      using hint = 'serial_unavailable';
  end if;

  v_number := public.trade_next_number(v_inv.business_id, 'RP', public.financial_year(public.ist_today()));
  insert into public.serial_replacements (id, business_id, outlet_id, number, invoice_id, invoice_item_id,
                                          old_serial_id, new_serial_id, old_goes_to, reason, client_uuid, created_by)
  values (v_id, v_inv.business_id, v_inv.outlet_id, v_number, v_inv.id, v_item.id, v_old.id, v_new.id, v_goes,
          v_reason, v_client, v_actor);

  update public.sales_item_serials set state = 'replaced' where id = v_old_line.id;
  insert into public.sales_item_serials (business_id, invoice_id, invoice_item_id, serial_id, serial, replaces_id)
  values (v_inv.business_id, v_inv.id, v_item.id, v_new.id, v_new.serial, v_old_line.id);

  update public.product_serials
  set status = 'sold', sold_invoice_id = v_inv.id, sold_on = v_old.sold_on, warranty_until = v_old.warranty_until
  where id = v_new.id
  returning * into v_new;
  update public.product_serials
  set status = case when v_goes = 'defective' then 'defective' else 'in_stock' end,
      sold_invoice_id = null, sold_on = null, warranty_until = null,
      note = left('Swapped out on ' || v_inv.invoice_number || ': ' || v_reason, 300)
  where id = v_old.id
  returning * into v_old;

  -- Sellable stock: the new piece leaves; the old one comes back only if it can be sold again.
  if v_product.track_inventory then
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, reason, note, created_by)
    values (v_inv.business_id, v_inv.outlet_id, v_product.id, -1, 'adjustment', 'serial_replacements', v_id,
            'replacement', format('%s: %s given for %s (bill %s)', v_number, v_new.serial, v_old.serial, v_inv.invoice_number),
            v_actor);
    if v_goes = 'in_stock' then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      values (v_inv.business_id, v_inv.outlet_id, v_product.id, 1, 'adjustment', 'serial_replacements', v_id,
              'replacement', format('%s: %s back in stock', v_number, v_old.serial), v_actor);
    end if;
  end if;

  perform public.trade_serial_event(v_new, 'replaced_in', v_actor,
    format('Given to the customer for %s (%s)', v_old.serial, v_number), v_inv.id, null, v_id);
  perform public.trade_serial_event(v_old, 'replaced_out', v_actor,
    format('Swapped for %s: %s (%s)', v_new.serial, v_reason, case when v_goes = 'defective' then 'defective, return to brand' else 'back in stock' end),
    v_inv.id, null, v_id);
  perform public.write_audit(v_inv.business_id, v_actor, 'serial.replaced', 'serial_replacements', v_id, null,
    jsonb_build_object('number', v_number, 'invoice_number', v_inv.invoice_number, 'product', v_product.name,
                       'old_serial', v_old.serial, 'new_serial', v_new.serial, 'old_goes_to', v_goes, 'reason', v_reason));
  return jsonb_build_object('replacement_id', v_id, 'number', v_number, 'duplicate', false);
end;
$$;

-- Take one piece back by its serial: a credit note for that piece (existing
-- create_credit_note), the serial back in stock (or kept apart when faulty).
-- p: {serial_id, reason, refund_mode, defective?}
create or replace function public.return_sale_serial(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_serial public.product_serials;
  v_line public.sales_item_serials;
  v_inv public.sales_invoices;
  v_defective boolean := coalesce((p ->> 'defective')::boolean, false);
  v_note uuid;
begin
  select * into v_serial from public.product_serials where id = nullif(p ->> 'serial_id', '')::uuid for update;
  if not found or not public.has_perm(v_serial.business_id, 'sales.credit_note') then
    raise exception 'You are not allowed to issue credit notes' using errcode = '42501';
  end if;
  select * into v_line from public.sales_item_serials
  where serial_id = v_serial.id and state = 'sold' order by created_at desc limit 1 for update;
  if not found or v_serial.status <> 'sold' then
    raise exception 'Serial % is not on a bill', v_serial.serial using hint = 'serial_invalid';
  end if;
  select * into v_inv from public.sales_invoices where id = v_line.invoice_id;

  -- Mark it first, so the credit note trigger knows which piece came back.
  update public.sales_item_serials set state = 'returned' where id = v_line.id;
  v_note := public.create_credit_note(v_inv.id, jsonb_build_array(jsonb_build_object('invoice_item_id', v_line.invoice_item_id, 'quantity', 1)),
                                      p ->> 'reason', not v_defective, coalesce(nullif(p ->> 'refund_mode', ''), 'cash'));
  update public.sales_item_serials set credit_note_id = v_note where id = v_line.id;
  update public.product_serials
  set status = case when v_defective then 'defective' else 'in_stock' end, sold_invoice_id = null, sold_on = null,
      warranty_until = null
  where id = v_serial.id
  returning * into v_serial;
  perform public.trade_serial_event(v_serial, 'returned', v_actor,
    format('Returned against %s%s', v_inv.invoice_number, case when v_defective then ' (faulty, kept apart)' else '' end),
    v_inv.id, v_note);
  return v_note;
end;
$$;

-- A piece kept apart (faulty) goes back to the brand, comes back repaired, or a
-- piece in stock turns out faulty / is lost. p: {serial_id, status, note?}
create or replace function public.set_serial_status(p jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_serial public.product_serials;
  v_product public.products;
  v_to text := p ->> 'status';
  v_delta integer := 0;
  v_note text := nullif(trim(coalesce(p ->> 'note', '')), '');
begin
  select * into v_serial from public.product_serials where id = nullif(p ->> 'serial_id', '')::uuid for update;
  if not found or not public.has_perm(v_serial.business_id, 'inventory.adjust')
     or not public.can_access_outlet(v_serial.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not ((v_serial.status = 'defective' and v_to in ('gone', 'in_stock'))
          or (v_serial.status = 'in_stock' and v_to in ('defective', 'gone'))) then
    raise exception 'A piece that is % cannot be marked %', public.trade_serial_state_text(v_serial),
      case v_to when 'gone' then 'gone' when 'defective' then 'defective' else 'in stock' end using hint = 'invalid';
  end if;
  v_delta := case when v_to = 'in_stock' then 1 when v_serial.status = 'in_stock' then -1 else 0 end;
  select * into v_product from public.products where id = v_serial.product_id;
  if v_delta <> 0 and v_product.track_inventory then
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, reason, note, created_by)
    values (v_serial.business_id, v_serial.outlet_id, v_serial.product_id, v_delta, 'adjustment', 'product_serials',
            v_serial.id, case v_to when 'in_stock' then 'repaired' when 'defective' then 'defective' else 'removed' end,
            left(format('%s: %s', v_serial.serial, coalesce(v_note, v_to)), 300), v_actor);
  end if;
  update public.product_serials set status = v_to, note = coalesce(v_note, note) where id = v_serial.id
  returning * into v_serial;
  perform public.trade_serial_event(v_serial, 'status', v_actor,
    case v_to when 'gone' then 'Gone (returned to the brand or removed)' when 'defective' then 'Marked defective'
              else 'Back in stock' end || coalesce(': ' || v_note, ''));
end;
$$;

revoke execute on function public.trade_sell_serial(public.sales_invoices, public.sales_invoice_items, public.products, text, uuid) from public, anon, authenticated;
revoke execute on function public.set_trade_tools(uuid, text[]) from public, anon, authenticated;
revoke execute on function public.register_serials(jsonb) from public, anon, authenticated;
revoke execute on function public.add_sale_serial(uuid, text) from public, anon, authenticated;
revoke execute on function public.replace_sale_serial(jsonb) from public, anon, authenticated;
revoke execute on function public.return_sale_serial(jsonb) from public, anon, authenticated;
revoke execute on function public.set_serial_status(jsonb) from public, anon, authenticated;
grant execute on function public.set_trade_tools(uuid, text[]) to authenticated;
grant execute on function public.register_serials(jsonb) to authenticated;
grant execute on function public.add_sale_serial(uuid, text) to authenticated;
grant execute on function public.replace_sale_serial(jsonb) to authenticated;
grant execute on function public.return_sale_serial(jsonb) to authenticated;
grant execute on function public.set_serial_status(jsonb) to authenticated;

-- ── Exchange, finance and bank offer on a bill ──────────────────────────────

-- The business's catch-all product for second-hand pieces (and "Old gold" for jewellers).
create or replace function public.trade_used_product(p_business_id uuid, p_kind text, p_actor uuid)
returns public.products
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_name text := case when p_kind = 'old_gold' then 'Old gold (to refine)' else 'Second-hand goods' end;
  v_product public.products;
begin
  perform pg_advisory_xact_lock(hashtextextended('trade_used_product:' || p_business_id::text || p_kind, 0));
  select * into v_product from public.products
  where business_id = p_business_id and is_second_hand and name = v_name
  order by created_at limit 1;
  if found then
    return v_product;
  end if;
  insert into public.products (business_id, name, hsn_code, unit_code, gst_rate, sale_price_paise, price_includes_tax,
                               track_inventory, track_serials, is_second_hand, metal, purity, created_by)
  values (p_business_id, v_name, case when p_kind = 'old_gold' then '7113' end,
          case when p_kind = 'old_gold' then 'GMS' else 'PCS' end,
          case when p_kind = 'old_gold' then 3 else 18 end, 0, true, true, p_kind <> 'old_gold', true,
          case when p_kind = 'old_gold' then 'gold' end, null, p_actor)
  returning * into v_product;
  return v_product;
end;
$$;

-- One old item taken in exchange on a bill. p_details: {description, serial?, seller_name?,
-- seller_phone?, seller_id_proof?, hsn_code?, gst_rate?, kind? ('item'|'old_gold'),
-- weight_g?, purity_percent?, rate_per_g_paise?}
create or replace function public.trade_take_in(
  p_inv public.sales_invoices, p_amount bigint, p_details jsonb, p_actor uuid
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_kind text := coalesce(nullif(p_details ->> 'kind', ''), 'item');
  v_desc text := trim(coalesce(p_details ->> 'description', ''));
  v_serial_text text := public.trade_norm_serial(p_details ->> 'serial');
  v_hsn text := nullif(regexp_replace(coalesce(p_details ->> 'hsn_code', ''), '[^0-9]', '', 'g'), '');
  v_rate numeric := nullif(p_details ->> 'gst_rate', '')::numeric;
  v_weight numeric := nullif(p_details ->> 'weight_g', '')::numeric;
  v_purity numeric := nullif(p_details ->> 'purity_percent', '')::numeric;
  v_number text;
  v_product public.products;
  v_serial public.product_serials;
  v_id uuid := gen_random_uuid();
begin
  if v_kind not in ('item', 'old_gold') then
    raise exception 'Unknown exchange type' using hint = 'exchange_invalid';
  end if;
  if length(v_desc) = 0 then
    raise exception 'Describe the old item taken in exchange' using hint = 'exchange_invalid';
  end if;
  if length(v_desc) > 200 then
    raise exception 'The old item''s description is too long (200 characters at most)' using hint = 'exchange_invalid';
  end if;
  if v_hsn is not null and v_hsn !~ '^([0-9]{4}|[0-9]{6}|[0-9]{8})$' then
    v_hsn := null;
  end if;
  if v_rate is not null and not exists (select 1 from public.gst_rates where rate = v_rate) then
    raise exception '% %% is not a GST rate', v_rate using hint = 'exchange_invalid';
  end if;
  if v_kind = 'old_gold' and (v_weight is null or v_weight <= 0 or v_purity is null or v_purity <= 0 or v_purity > 100) then
    raise exception 'Enter the weight and purity of the old gold' using hint = 'exchange_invalid';
  end if;

  v_number := public.trade_next_number(p_inv.business_id, 'EX', p_inv.financial_year);
  v_product := public.trade_used_product(p_inv.business_id, v_kind, p_actor);

  if v_kind = 'item' then
    v_serial_text := coalesce(v_serial_text, replace(v_number, '/', '-'));
    if v_serial_text !~ '^[A-Z0-9][A-Z0-9/._:-]{0,59}$' then
      raise exception '"%" is not a serial number', v_serial_text using hint = 'exchange_invalid';
    end if;
    select * into v_serial from public.product_serials
    where business_id = p_inv.business_id and product_id = v_product.id and serial = v_serial_text for update;
    if found and v_serial.status = 'in_stock' then
      raise exception 'Old item % is already in stock', v_serial_text using hint = 'exchange_invalid';
    elsif found then
      -- Bought back again: the same piece starts a new life in stock.
      update public.product_serials
      set status = 'in_stock', condition = 'used', outlet_id = p_inv.outlet_id, cost_paise = p_amount,
          description = v_desc, hsn_code = v_hsn, gst_rate = coalesce(v_rate, v_product.gst_rate), source = 'trade_in',
          sold_invoice_id = null, sold_on = null, warranty_until = null, note = null
      where id = v_serial.id
      returning * into v_serial;
    else
      insert into public.product_serials (business_id, product_id, outlet_id, serial, status, condition, cost_paise,
                                          description, hsn_code, gst_rate, source, created_by)
      values (p_inv.business_id, v_product.id, p_inv.outlet_id, v_serial_text, 'in_stock', 'used', p_amount,
              v_desc, v_hsn, coalesce(v_rate, v_product.gst_rate), 'trade_in', p_actor)
      returning * into v_serial;
    end if;
    perform public.trade_serial_event(v_serial, 'received', p_actor,
      format('Taken in exchange on %s for %s (%s)', p_inv.invoice_number, to_char(p_amount / 100.0, 'FM99999999990.00'), v_number),
      p_inv.id);
  end if;

  insert into public.trade_ins (id, business_id, outlet_id, voucher_number, financial_year, voucher_date, kind,
                                description, value_paise, seller_name, seller_phone, seller_id_proof,
                                weight_g, purity_percent, fine_weight_g, rate_per_g_paise,
                                invoice_id, product_id, serial_id, created_by)
  values (v_id, p_inv.business_id, p_inv.outlet_id, v_number, p_inv.financial_year, p_inv.invoice_date, v_kind,
          v_desc, p_amount,
          coalesce(nullif(trim(coalesce(p_details ->> 'seller_name', '')), ''), p_inv.customer_name),
          coalesce(nullif(trim(coalesce(p_details ->> 'seller_phone', '')), ''), p_inv.customer_phone),
          nullif(trim(coalesce(p_details ->> 'seller_id_proof', '')), ''),
          v_weight, v_purity, case when v_weight is not null and v_purity is not null then round(v_weight * v_purity / 100, 3) end,
          nullif(p_details ->> 'rate_per_g_paise', '')::bigint,
          p_inv.id, v_product.id, v_serial.id, p_actor);

  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, reason, note, created_by)
  values (p_inv.business_id, p_inv.outlet_id, v_product.id,
          case when v_kind = 'old_gold' then v_weight else 1 end, 'purchase', 'trade_ins', v_id, 'exchange',
          left(format('%s: %s taken in exchange on %s', v_number, v_desc, p_inv.invoice_number), 300), p_actor);

  return jsonb_build_object('trade_in_id', v_id, 'voucher_number', v_number, 'serial', v_serial.serial);
end;
$$;

-- What a finance company or a bank owes for a bill. p_details: {partner_id? | partner_name, reference?}
create or replace function public.trade_add_due(
  p_inv public.sales_invoices, p_mode text, p_amount bigint, p_details jsonb, p_customer_paid bigint, p_actor uuid
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_kind text := case when p_mode = 'finance' then 'finance' else 'bank' end;
  v_partner public.finance_partners;
  v_name text := trim(coalesce(p_details ->> 'partner_name', ''));
  v_id uuid;
begin
  if nullif(p_details ->> 'partner_id', '') is not null then
    select * into v_partner from public.finance_partners
    where id = (p_details ->> 'partner_id')::uuid and business_id = p_inv.business_id and kind = v_kind;
  end if;
  if v_partner.id is null then
    if length(v_name) < 2 then
      raise exception '%', case when v_kind = 'finance' then 'Pick the finance company' else 'Pick the bank that funds the offer' end
        using hint = 'partner_invalid';
    end if;
    if length(v_name) > 80 then
      raise exception 'The name is too long' using hint = 'partner_invalid';
    end if;
    insert into public.finance_partners (business_id, name, kind, created_by)
    values (p_inv.business_id, v_name, v_kind, p_actor)
    on conflict (business_id, kind, lower(name)) do nothing;
    select * into v_partner from public.finance_partners
    where business_id = p_inv.business_id and kind = v_kind and lower(name) = lower(v_name);
  end if;

  insert into public.partner_dues (business_id, outlet_id, invoice_id, partner_id, kind, amount_paise, reference,
                                   customer_paid_paise, created_by)
  values (p_inv.business_id, p_inv.outlet_id, p_inv.id, v_partner.id, p_mode, p_amount,
          left(nullif(trim(coalesce(p_details ->> 'reference', '')), ''), 100), greatest(p_customer_paid, 0), p_actor)
  returning id into v_id;
  return v_id;
end;
$$;

-- Exchange / finance / bank offer payments are only written by post_sales_invoice_trade
-- (which records their details in the same transaction).
create or replace function public.trade_guard_payment()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if coalesce(current_setting('sethly.trade_post', true), '') <> 'on' then
    raise exception 'An % payment must be taken on the billing screen', replace(new.mode, '_', ' ')
      using hint = 'trade_payment_path';
  end if;
  return new;
end;
$$;

create trigger sales_payments_trade_guard before insert on public.sales_payments
  for each row when (new.mode in ('exchange', 'finance', 'bank_offer')) execute function public.trade_guard_payment();

-- ── Gift voucher as a payment ───────────────────────────────────────────────

create or replace function public.trade_apply_voucher()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv public.sales_invoices;
  v_voucher public.gift_vouchers;
  v_code text := public.trade_norm_code(new.reference);
  v_date date;
begin
  if new.is_collection then
    raise exception 'A gift voucher cannot be used against an old bill' using hint = 'voucher_invalid';
  end if;
  select * into v_inv from public.sales_invoices where id = new.invoice_id;
  v_date := coalesce(v_inv.invoice_date, new.received_on);
  select * into v_voucher from public.gift_vouchers
  where business_id = new.business_id and code = v_code
  for update;
  if not found then
    raise exception 'Gift voucher % was not found. Check the code.', coalesce(new.reference, '(none)')
      using hint = 'voucher_invalid';
  end if;
  if v_voucher.status = 'cancelled' then
    raise exception 'Gift voucher % was cancelled', new.reference using hint = 'voucher_invalid';
  end if;
  if v_voucher.expires_on is not null and v_voucher.expires_on < v_date then
    raise exception 'Gift voucher % expired on %', new.reference, to_char(v_voucher.expires_on, 'DD Mon YYYY')
      using hint = 'voucher_expired';
  end if;
  if v_voucher.balance_paise < new.amount_paise then
    raise exception 'Gift voucher % has only % left', new.reference,
      to_char(v_voucher.balance_paise / 100.0, 'FM99999999990.00') using hint = 'voucher_short';
  end if;
  update public.gift_vouchers set balance_paise = balance_paise - new.amount_paise where id = v_voucher.id;
  insert into public.gift_voucher_redemptions (business_id, voucher_id, invoice_id, payment_id, amount_paise, redeemed_on)
  values (new.business_id, v_voucher.id, new.invoice_id, new.id, new.amount_paise, v_date);
  return new;
end;
$$;

create trigger sales_payments_trade_voucher after insert on public.sales_payments
  for each row when (new.mode = 'voucher') execute function public.trade_apply_voucher();

-- ── The wrapper that posts a bill with serials, margin lines and trade payments ──
-- Same payload as post_sales_invoice, plus:
--   items[i].serials : ["IMEI…", …]  one per piece of a serial-tracked product
--   items[i].margin  : {serial_id, role: 'cost'|'margin'}  second-hand piece (margin scheme)
--   payments[j].details : exchange {description, serial?, …} / finance & bank_offer {partner_id|partner_name, reference?}
-- Server only (service role), like post_sales_invoice.
create or replace function public.post_sales_invoice_trade(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_result jsonb;
  v_inv public.sales_invoices;
  v_item jsonb;
  v_idx integer := 0;
  v_line public.sales_invoice_items;
  v_product public.products;
  v_serial text;
  v_count integer;
  v_warnings jsonb := '[]'::jsonb;
  v_margin_count integer := 0;
  v_item_count integer;
  v_serial_id uuid;
  v_cost public.sales_invoice_items;
  v_margin public.sales_invoice_items;
  v_used public.product_serials;
  v_sale bigint;
  v_pay jsonb;
  v_customer_paid bigint := 0;
  v_trade_ins jsonb := '[]'::jsonb;
  v_dues integer := 0;
begin
  perform set_config('sethly.trade_post', 'on', true);
  v_result := public.post_sales_invoice(p_actor, p);
  perform set_config('sethly.trade_post', '', true);
  if coalesce((v_result ->> 'duplicate')::boolean, false) then
    return v_result;
  end if;
  select * into v_inv from public.sales_invoices where id = (v_result ->> 'invoice_id')::uuid;
  v_item_count := jsonb_array_length(p -> 'items');

  -- 1. Serials of new pieces.
  for v_item in select value from jsonb_array_elements(p -> 'items') loop
    v_idx := v_idx + 1;
    if jsonb_typeof(v_item -> 'margin') = 'object' then
      v_margin_count := v_margin_count + 1;
      continue;
    end if;
    select * into v_line from public.sales_invoice_items where invoice_id = v_inv.id and line_no = v_idx;
    v_product := null;
    if v_line.product_id is not null then
      select * into v_product from public.products where id = v_line.product_id;
    end if;

    if jsonb_typeof(v_item -> 'serials') = 'array' and jsonb_array_length(v_item -> 'serials') > 0 then
      if v_product.id is null or not v_product.track_serials then
        raise exception 'Line %: "%" does not take serial numbers', v_idx, v_line.description using hint = 'serial_invalid';
      end if;
      v_count := jsonb_array_length(v_item -> 'serials');
      if v_line.quantity <> v_count then
        raise exception 'Line %: scan one serial number for each piece of "%" (% scanned for %)',
          v_idx, v_product.name, v_count, trim(trailing '.' from trim(trailing '0' from v_line.quantity::text))
          using hint = 'serial_count';
      end if;
      for v_serial in select public.trade_norm_serial(x) from jsonb_array_elements_text(v_item -> 'serials') x loop
        perform public.trade_sell_serial(v_inv, v_line, v_product, v_serial, p_actor);
      end loop;
    elsif v_product.id is not null and v_product.track_serials then
      v_warnings := v_warnings || jsonb_build_object('code', 'serial_missing',
        'message', format('No serial number was recorded for "%s". Add it from the bill.', v_product.name));
    end if;
  end loop;

  -- 2. Second-hand pieces under the margin scheme (Rule 32(5)).
  if v_margin_count > 0 then
    if v_margin_count <> v_item_count then
      raise exception 'Second-hand items under the margin scheme go on a bill of their own' using hint = 'margin_invalid';
    end if;
    for v_serial_id in
      select distinct (x -> 'margin' ->> 'serial_id')::uuid from jsonb_array_elements(p -> 'items') x
    loop
      v_cost := null;
      v_margin := null;
      if v_serial_id is null then
        raise exception 'A second-hand line does not say which piece it is' using hint = 'margin_invalid';
      end if;
      if (select count(*) from jsonb_array_elements(p -> 'items') x
          where (x -> 'margin' ->> 'serial_id')::uuid = v_serial_id and x -> 'margin' ->> 'role' = 'cost') <> 1
         or (select count(*) from jsonb_array_elements(p -> 'items') x
             where (x -> 'margin' ->> 'serial_id')::uuid = v_serial_id and x -> 'margin' ->> 'role' = 'margin') > 1
         or (select count(*) from jsonb_array_elements(p -> 'items') x
             where (x -> 'margin' ->> 'serial_id')::uuid = v_serial_id
               and coalesce(x -> 'margin' ->> 'role', '') not in ('cost', 'margin')) > 0 then
        raise exception 'A second-hand item needs one purchase-value line and at most one margin line'
          using hint = 'margin_invalid';
      end if;
      select i.* into v_cost from public.sales_invoice_items i
      join jsonb_array_elements(p -> 'items') with ordinality as x(v, n) on i.line_no = x.n
      where i.invoice_id = v_inv.id and (x.v -> 'margin' ->> 'serial_id')::uuid = v_serial_id and x.v -> 'margin' ->> 'role' = 'cost';
      select i.* into v_margin from public.sales_invoice_items i
      join jsonb_array_elements(p -> 'items') with ordinality as x(v, n) on i.line_no = x.n
      where i.invoice_id = v_inv.id and (x.v -> 'margin' ->> 'serial_id')::uuid = v_serial_id and x.v -> 'margin' ->> 'role' = 'margin';

      select * into v_used from public.product_serials where id = v_serial_id and business_id = v_inv.business_id for update;
      if not found or v_used.condition <> 'used' then
        raise exception 'That is not a second-hand piece' using hint = 'margin_invalid';
      end if;
      if v_used.status <> 'in_stock' or v_used.outlet_id <> v_inv.outlet_id then
        raise exception 'Second-hand piece % is %', v_used.serial,
          case when v_used.status = 'in_stock' then 'at another outlet' else public.trade_serial_state_text(v_used) end
          using hint = 'serial_unavailable';
      end if;
      if v_cost.product_id is not null or v_cost.quantity <> 1 or v_cost.gst_rate <> 0 or v_cost.discount_paise <> 0
         or (v_margin.id is not null and (v_margin.product_id is not null or v_margin.quantity <> 1
                                          or v_margin.discount_paise <> 0 or not v_margin.price_includes_tax
                                          or v_margin.gst_rate <> coalesce(v_used.gst_rate, 0)
                                          or v_margin.unit_price_paise <= 0)) then
        raise exception 'The margin scheme lines of % are not valid', v_used.serial using hint = 'margin_invalid';
      end if;
      v_sale := v_cost.unit_price_paise + coalesce(v_margin.unit_price_paise, 0);
      if (v_margin.id is not null and v_cost.unit_price_paise <> v_used.cost_paise)
         or (v_margin.id is null and v_cost.unit_price_paise > v_used.cost_paise) then
        raise exception 'The purchase value of % is %', v_used.serial,
          to_char(v_used.cost_paise / 100.0, 'FM99999999990.00') using hint = 'margin_invalid';
      end if;

      update public.product_serials set status = 'sold', sold_invoice_id = v_inv.id, sold_on = v_inv.invoice_date
      where id = v_used.id returning * into v_used;
      insert into public.sales_item_serials (business_id, invoice_id, invoice_item_id, serial_id, serial)
      values (v_inv.business_id, v_inv.id, v_cost.id, v_used.id, v_used.serial);
      insert into public.margin_sales (business_id, invoice_id, serial_id, cost_item_id, margin_item_id, purchase_paise,
                                       sale_paise, margin_paise, taxable_paise, tax_paise)
      values (v_inv.business_id, v_inv.id, v_used.id, v_cost.id, v_margin.id, v_used.cost_paise, v_sale,
              greatest(v_sale - v_used.cost_paise, 0), coalesce(v_margin.taxable_paise, 0),
              coalesce(v_margin.cgst_paise + v_margin.sgst_paise + v_margin.igst_paise + v_margin.cess_paise, 0));
      -- Lines without a product move no stock in post_sales_invoice: the piece leaves here
      -- (as a 'sale', so cancelling the bill puts it back like any other line).
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_inv.business_id, v_inv.outlet_id, v_used.product_id, -1, 'sale', 'sales_invoices', v_inv.id,
              'Sale ' || v_inv.invoice_number || ' (second-hand ' || v_used.serial || ')', p_actor);
      perform public.trade_serial_event(v_used, 'sold', p_actor,
        format('Sold on %s under the margin scheme (margin %s)', v_inv.invoice_number,
               to_char(greatest(v_sale - v_used.cost_paise, 0) / 100.0, 'FM99999999990.00')), v_inv.id);
    end loop;
  end if;

  -- 3. Exchange, finance and bank offer payments.
  select coalesce(sum((x ->> 'amount_paise')::bigint), 0) into v_customer_paid
  from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) x
  where x ->> 'mode' in ('cash', 'upi', 'card', 'bank_transfer');
  for v_pay in select value from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) loop
    if v_pay ->> 'mode' = 'exchange' then
      v_trade_ins := v_trade_ins || public.trade_take_in(v_inv, (v_pay ->> 'amount_paise')::bigint,
                                                         coalesce(v_pay -> 'details', '{}'::jsonb), p_actor);
    elsif v_pay ->> 'mode' in ('finance', 'bank_offer') then
      perform public.trade_add_due(v_inv, v_pay ->> 'mode', (v_pay ->> 'amount_paise')::bigint,
                                   coalesce(v_pay -> 'details', '{}'::jsonb), v_customer_paid, p_actor);
      v_dues := v_dues + 1;
    end if;
  end loop;

  if jsonb_array_length(v_trade_ins) > 0 or v_dues > 0 then
    perform public.write_audit(v_inv.business_id, p_actor, 'sale.trade_payments', 'sales_invoices', v_inv.id, null,
      jsonb_build_object('invoice_number', v_inv.invoice_number, 'exchange', v_trade_ins, 'partner_dues', v_dues));
  end if;

  return v_result || jsonb_build_object('warnings', coalesce(v_result -> 'warnings', '[]'::jsonb) || v_warnings,
                                        'trade_ins', v_trade_ins);
end;
$$;

revoke execute on function public.trade_used_product(uuid, text, uuid) from public, anon, authenticated;
revoke execute on function public.trade_take_in(public.sales_invoices, bigint, jsonb, uuid) from public, anon, authenticated;
revoke execute on function public.trade_add_due(public.sales_invoices, text, bigint, jsonb, bigint, uuid) from public, anon, authenticated;
revoke execute on function public.trade_guard_payment() from public, anon, authenticated;
revoke execute on function public.trade_apply_voucher() from public, anon, authenticated;
revoke execute on function public.post_sales_invoice_trade(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.post_sales_invoice_trade(uuid, jsonb) to service_role;

-- ── Finance and bank dues: mark received ────────────────────────────────────
-- p: {due_id, received_paise, received_on?, mode?, reference?, note?}
-- received < amount: the rest is the partner's charge (subvention / fee), the shop's cost.
create or replace function public.settle_partner_due(p jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_due public.partner_dues;
  v_received bigint := nullif(p ->> 'received_paise', '')::bigint;
  v_on date := coalesce(nullif(p ->> 'received_on', '')::date, public.ist_today());
begin
  select * into v_due from public.partner_dues where id = nullif(p ->> 'due_id', '')::uuid for update;
  if not found or not public.has_perm(v_due.business_id, 'sales.view_all')
     or not public.can_access_outlet(v_due.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_due.status <> 'open' then
    raise exception 'This is already %', case v_due.status when 'received' then 'marked received' else 'cancelled' end
      using hint = 'invalid';
  end if;
  if v_received is null or v_received < 0 or v_received > v_due.amount_paise then
    raise exception 'Enter what was received (up to the amount due)' using hint = 'invalid';
  end if;
  if v_on > public.ist_today() then
    raise exception 'The date cannot be in the future' using hint = 'invalid';
  end if;
  update public.partner_dues
  set status = 'received', received_paise = v_received, charges_paise = amount_paise - v_received, received_on = v_on,
      received_mode = coalesce(nullif(p ->> 'mode', ''), 'bank_transfer'),
      received_reference = left(nullif(trim(coalesce(p ->> 'reference', '')), ''), 100),
      note = left(nullif(trim(coalesce(p ->> 'note', '')), ''), 300), settled_by = v_actor, settled_at = now()
  where id = v_due.id;
  perform public.write_audit(v_due.business_id, v_actor, 'partner_due.received', 'partner_dues', v_due.id,
    jsonb_build_object('amount_paise', v_due.amount_paise),
    jsonb_build_object('received_paise', v_received, 'charges_paise', v_due.amount_paise - v_received, 'received_on', v_on));
end;
$$;

revoke execute on function public.settle_partner_due(jsonb) from public, anon, authenticated;
grant execute on function public.settle_partner_due(jsonb) to authenticated;

-- ── Gift vouchers: sell, cancel ─────────────────────────────────────────────
-- p: {client_uuid, outlet_id, quantity, value_paise, expires_on?, customer_id?, customer: {name, phone, gstin}, mode, reference?, note?}
create or replace function public.sell_gift_vouchers(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_outlet public.outlets;
  v_existing public.gift_voucher_sales;
  v_qty integer := nullif(p ->> 'quantity', '')::integer;
  v_value bigint := nullif(p ->> 'value_paise', '')::bigint;
  v_expires date := nullif(p ->> 'expires_on', '')::date;
  v_mode text := p ->> 'mode';
  v_customer uuid := nullif(p ->> 'customer_id', '')::uuid;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_number text;
  v_id uuid := gen_random_uuid();
  v_code text;
  v_made integer := 0;
  v_tries integer := 0;
begin
  if v_client is null then
    raise exception 'Missing request id' using hint = 'invalid';
  end if;
  select * into v_existing from public.gift_voucher_sales where client_uuid = v_client;
  if found then
    return jsonb_build_object('sale_id', v_existing.id, 'receipt_number', v_existing.receipt_number, 'duplicate', true);
  end if;
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'sales.create') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'You are not allowed to sell gift vouchers here' using errcode = '42501';
  end if;
  if v_qty is null or v_qty < 1 or v_qty > 500 then
    raise exception 'Sell between 1 and 500 vouchers at a time' using hint = 'invalid';
  end if;
  if v_value is null or v_value < 100 or v_value > 10000000 then
    raise exception 'A voucher is worth between ₹1 and ₹1,00,000' using hint = 'invalid';
  end if;
  if v_expires is not null and v_expires <= v_today then
    raise exception 'The expiry date must be after today' using hint = 'invalid';
  end if;
  if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
    raise exception 'Say how the vouchers were paid for' using hint = 'invalid';
  end if;
  if v_customer is not null and not exists (select 1 from public.customers where id = v_customer and business_id = v_outlet.business_id) then
    raise exception 'Customer not found' using hint = 'invalid';
  end if;

  v_number := public.trade_next_number(v_outlet.business_id, 'GV', v_fy);
  insert into public.gift_voucher_sales (id, business_id, outlet_id, receipt_number, financial_year, sale_date, customer_id,
                                         customer_name, customer_phone, customer_gstin, quantity, value_paise, total_paise,
                                         mode, reference, expires_on, note, client_uuid, created_by)
  values (v_id, v_outlet.business_id, v_outlet.id, v_number, v_fy, v_today, v_customer,
          left(nullif(trim(coalesce(p -> 'customer' ->> 'name', '')), ''), 150),
          left(nullif(trim(coalesce(p -> 'customer' ->> 'phone', '')), ''), 20),
          nullif(upper(trim(coalesce(p -> 'customer' ->> 'gstin', ''))), ''),
          v_qty, v_value, v_qty * v_value, v_mode, left(nullif(trim(coalesce(p ->> 'reference', '')), ''), 100),
          v_expires, left(nullif(trim(coalesce(p ->> 'note', '')), ''), 300), v_client, v_actor);

  while v_made < v_qty loop
    v_tries := v_tries + 1;
    if v_tries > v_qty * 5 + 20 then
      raise exception 'Could not make voucher codes. Please try again.';
    end if;
    v_code := upper(substr(replace(gen_random_uuid()::text, '-', ''), 1, 12));
    insert into public.gift_vouchers (business_id, sale_id, code, value_paise, balance_paise, expires_on)
    values (v_outlet.business_id, v_id, v_code, v_value, v_value, v_expires)
    on conflict (business_id, code) do nothing;
    if found then
      v_made := v_made + 1;
    end if;
  end loop;

  perform public.write_audit(v_outlet.business_id, v_actor, 'voucher.sold', 'gift_voucher_sales', v_id, null,
    jsonb_build_object('receipt_number', v_number, 'quantity', v_qty, 'value_paise', v_value,
                       'total_paise', v_qty * v_value, 'mode', v_mode, 'expires_on', v_expires));
  return jsonb_build_object('sale_id', v_id, 'receipt_number', v_number, 'duplicate', false);
end;
$$;

-- An unused voucher can be cancelled (the money given back outside the app).
create or replace function public.cancel_gift_voucher(p_voucher_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_voucher public.gift_vouchers;
begin
  select * into v_voucher from public.gift_vouchers where id = p_voucher_id for update;
  if not found or not public.has_perm(v_voucher.business_id, 'sales.cancel') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_voucher.status = 'cancelled' then
    raise exception 'This voucher is already cancelled' using hint = 'invalid';
  end if;
  if v_voucher.balance_paise < v_voucher.value_paise then
    raise exception 'This voucher has been used: it cannot be cancelled' using hint = 'invalid';
  end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then
    raise exception 'Give a reason' using hint = 'invalid';
  end if;
  update public.gift_vouchers set status = 'cancelled', cancel_reason = left(trim(p_reason), 300) where id = v_voucher.id;
  perform public.write_audit(v_voucher.business_id, v_actor, 'voucher.cancelled', 'gift_vouchers', v_voucher.id, null,
    jsonb_build_object('code', v_voucher.code, 'value_paise', v_voucher.value_paise, 'reason', trim(p_reason)));
end;
$$;

revoke execute on function public.sell_gift_vouchers(jsonb) from public, anon, authenticated;
revoke execute on function public.cancel_gift_voucher(uuid, text) from public, anon, authenticated;
grant execute on function public.sell_gift_vouchers(jsonb) to authenticated;
grant execute on function public.cancel_gift_voucher(uuid, text) to authenticated;

-- ── Kits / hampers ──────────────────────────────────────────────────────────

-- The kit's tax follows its highest-rate component (mixed supply, CGST Act s.8(b)).
create or replace function public.trade_kit_rate()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_top record;
begin
  if not new.is_kit then
    return new;
  end if;
  new.track_serials := false;
  new.track_inventory := false;
  select c.gst_rate, c.hsn_code into v_top
  from public.kit_components k join public.products c on c.id = k.component_id
  where k.kit_id = new.id
  order by c.gst_rate desc, c.hsn_code nulls last, c.name
  limit 1;
  if found then
    new.gst_rate := v_top.gst_rate;
    new.hsn_code := coalesce(v_top.hsn_code, new.hsn_code);
  end if;
  return new;
end;
$$;

create trigger products_trade_kit_rate before insert or update on public.products
  for each row when (new.is_kit) execute function public.trade_kit_rate();

-- A component's rate or HSN changed: its kits follow.
create or replace function public.trade_kit_follow_component()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  update public.products k set updated_at = now()
  where k.is_kit and k.id in (select kit_id from public.kit_components where component_id = new.id);
  return new;
end;
$$;

create trigger products_trade_kit_follow after update of gst_rate, hsn_code on public.products
  for each row when (not new.is_kit and (old.gst_rate is distinct from new.gst_rate or old.hsn_code is distinct from new.hsn_code))
  execute function public.trade_kit_follow_component();

-- Save a kit's components (replaces them). p_items: [{component_id, quantity}]. Empty: no longer a kit.
create or replace function public.save_kit(p_kit_id uuid, p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_kit public.products;
  v_item jsonb;
  v_comp public.products;
  v_qty numeric;
  v_ids uuid[] := '{}';
  v_qtys numeric[] := '{}';
  v_line integer := 0;
  v_before jsonb;
  v_after jsonb;
begin
  select * into v_kit from public.products where id = p_kit_id for update;
  if not found or not public.has_perm(v_kit.business_id, 'products.manage') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' then
    raise exception 'The kit is not valid' using hint = 'invalid';
  end if;
  if jsonb_array_length(p_items) > 30 then
    raise exception 'A kit can have at most 30 items' using hint = 'invalid';
  end if;
  if v_kit.track_serials or v_kit.is_second_hand or v_kit.has_variants or v_kit.is_menu_item then
    raise exception '"%" cannot be a kit', v_kit.name using hint = 'invalid';
  end if;
  if exists (select 1 from public.kit_components where component_id = v_kit.id) then
    raise exception '"%" is part of another kit, so it cannot be a kit itself', v_kit.name using hint = 'invalid';
  end if;

  for v_item in select value from jsonb_array_elements(p_items) loop
    v_line := v_line + 1;
    select * into v_comp from public.products
    where id = nullif(v_item ->> 'component_id', '')::uuid and business_id = v_kit.business_id;
    if not found then
      raise exception 'Item %: product not found', v_line using hint = 'invalid';
    end if;
    if v_comp.id = v_kit.id or v_comp.is_kit or v_comp.has_variants or v_comp.track_serials or v_comp.is_second_hand then
      raise exception '"%" cannot go in a kit', v_comp.name using hint = 'invalid';
    end if;
    if v_comp.id = any (v_ids) then
      raise exception '"%" is listed twice', v_comp.name using hint = 'invalid';
    end if;
    v_qty := nullif(v_item ->> 'quantity', '')::numeric;
    if v_qty is null or v_qty <= 0 or v_qty > 100000 or v_qty <> round(v_qty, 3) then
      raise exception 'Enter how many of "%" go in one kit', v_comp.name using hint = 'invalid';
    end if;
    v_ids := v_ids || v_comp.id;
    v_qtys := v_qtys || v_qty;
  end loop;

  select coalesce(jsonb_agg(jsonb_build_object('item', p.name, 'quantity', k.quantity) order by k.sort_order), '[]'::jsonb)
  into v_before from public.kit_components k join public.products p on p.id = k.component_id where k.kit_id = v_kit.id;

  delete from public.kit_components where kit_id = v_kit.id;
  insert into public.kit_components (business_id, kit_id, component_id, quantity, sort_order)
  select v_kit.business_id, v_kit.id, x.id, x.qty, x.n
  from unnest(v_ids, v_qtys) with ordinality as x(id, qty, n);

  -- The trigger sets the rate, the HSN and switches off its own stock.
  update public.products set is_kit = cardinality(v_ids) > 0 where id = v_kit.id returning * into v_kit;

  select coalesce(jsonb_agg(jsonb_build_object('item', p.name, 'quantity', k.quantity) order by k.sort_order), '[]'::jsonb)
  into v_after from public.kit_components k join public.products p on p.id = k.component_id where k.kit_id = v_kit.id;
  if v_before is distinct from v_after then
    perform public.write_audit(v_kit.business_id, v_actor, 'product.kit_saved', 'products', v_kit.id,
      jsonb_build_object('kit', v_kit.name, 'items', v_before), jsonb_build_object('kit', v_kit.name, 'items', v_after,
                                                                                   'gst_rate', v_kit.gst_rate));
  end if;
  return jsonb_build_object('is_kit', v_kit.is_kit, 'gst_rate', v_kit.gst_rate, 'hsn_code', v_kit.hsn_code);
end;
$$;

-- How many kits the stock at an outlet makes (components without stock tracking do not limit it).
create or replace function public.kit_availability(p_kit_id uuid, p_outlet_id uuid)
returns numeric
language sql
stable
set search_path = public, pg_temp
as $$
  select min(floor(coalesce(sl.quantity, 0) / k.quantity))
  from public.kit_components k
  join public.products c on c.id = k.component_id and c.track_inventory
  left join public.stock_levels sl on sl.product_id = c.id and sl.outlet_id = p_outlet_id
  where k.kit_id = p_kit_id
$$;

-- Selling a kit takes its components out of stock (given back on cancel by reverse_recipe_on_cancel).
create or replace function public.trade_kit_on_sale()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_kit public.products;
  v_inv public.sales_invoices;
  v_parts jsonb;
  v_top record;
  v_c record;
begin
  select * into v_kit from public.products where id = new.product_id;
  if not found or not v_kit.is_kit then
    return new;
  end if;
  select * into v_inv from public.sales_invoices where id = new.invoice_id;

  select coalesce(jsonb_agg(jsonb_build_object('product_id', c.id, 'name', c.name, 'quantity', k.quantity,
                                               'gst_rate', c.gst_rate) order by k.sort_order), '[]'::jsonb)
  into v_parts
  from public.kit_components k join public.products c on c.id = k.component_id where k.kit_id = v_kit.id;
  select c.name, c.gst_rate into v_top
  from public.kit_components k join public.products c on c.id = k.component_id
  where k.kit_id = v_kit.id order by c.gst_rate desc, c.hsn_code nulls last, c.name limit 1;
  insert into public.kit_sale_lines (invoice_item_id, business_id, invoice_id, kit_id, components, highest_rate, highest_name)
  values (new.id, new.business_id, new.invoice_id, v_kit.id, v_parts, coalesce(v_top.gst_rate, new.gst_rate),
          coalesce(v_top.name, v_kit.name));

  for v_c in
    select c.id, c.name, round(new.quantity * k.quantity, 3) as qty
    from public.kit_components k join public.products c on c.id = k.component_id
    where k.kit_id = v_kit.id and c.track_inventory
    order by c.id
  loop
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    values (v_inv.business_id, v_inv.outlet_id, v_c.id, -v_c.qty, 'consumption', 'sales_invoices', v_inv.id,
            left(format('In %s · %s', v_kit.name, v_inv.invoice_number), 300), v_inv.created_by);
    if v_inv.source <> 'pos_offline' then
      begin
        perform public.assert_stock_available(v_inv.business_id, v_inv.outlet_id, v_c.id);
      exception when others then
        raise exception 'Not enough "%" in stock to make % x "%"', v_c.name, trim(trailing '.' from trim(trailing '0' from new.quantity::text)), v_kit.name
          using hint = 'insufficient_stock';
      end;
    end if;
  end loop;
  return new;
end;
$$;

create trigger sales_invoice_items_trade_kit after insert on public.sales_invoice_items
  for each row when (new.product_id is not null) execute function public.trade_kit_on_sale();

revoke execute on function public.trade_kit_rate() from public, anon, authenticated;
revoke execute on function public.trade_kit_follow_component() from public, anon, authenticated;
revoke execute on function public.trade_kit_on_sale() from public, anon, authenticated;
revoke execute on function public.save_kit(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.kit_availability(uuid, uuid) from public, anon, authenticated;
grant execute on function public.save_kit(uuid, jsonb) to authenticated;
grant execute on function public.kit_availability(uuid, uuid) to authenticated;

-- ── Returns (credit notes) and cancelled bills ──────────────────────────────

create or replace function public.trade_on_credit_note_item()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_note public.credit_notes;
  v_item public.sales_invoice_items;
  v_remaining numeric;
  v_sold integer;
  v_row record;
  v_serial public.product_serials;
  v_margin public.margin_sales;
  v_kit public.kit_sale_lines;
  v_c jsonb;
begin
  select * into v_note from public.credit_notes where id = new.credit_note_id;
  select * into v_item from public.sales_invoice_items where id = new.invoice_item_id;

  -- Serial pieces: when the whole rest of the line comes back, every piece on it does.
  -- (One piece of several: return it by its serial, see return_sale_serial.)
  select v_item.quantity - coalesce(sum(quantity), 0) into v_remaining
  from public.credit_note_items where invoice_item_id = v_item.id;
  select count(*) into v_sold from public.sales_item_serials where invoice_item_id = v_item.id and state = 'sold';
  -- (A second-hand piece's line is handled below, with its stock.)
  if v_sold > 0 and v_remaining = 0 and not exists (select 1 from public.margin_sales where cost_item_id = v_item.id) then
    for v_row in select * from public.sales_item_serials where invoice_item_id = v_item.id and state = 'sold' for update loop
      update public.sales_item_serials set state = 'returned', credit_note_id = v_note.id where id = v_row.id;
      update public.product_serials
      set status = case when v_note.restock then 'in_stock' else 'defective' end,
          sold_invoice_id = null, sold_on = null, warranty_until = null
      where id = v_row.serial_id and status = 'sold'
      returning * into v_serial;
      if v_serial.id is not null then
        perform public.trade_serial_event(v_serial, 'returned', v_note.created_by,
          'Returned on credit note ' || v_note.credit_note_number, v_item.invoice_id, v_note.id);
      end if;
    end loop;
  end if;

  -- A second-hand piece returned: its purchase-value line carries it.
  select * into v_margin from public.margin_sales where cost_item_id = v_item.id;
  if found then
    select * into v_serial from public.product_serials where id = v_margin.serial_id for update;
    if v_serial.status = 'sold' and v_serial.sold_invoice_id = v_item.invoice_id then
      update public.sales_item_serials set state = 'returned', credit_note_id = v_note.id
      where invoice_item_id = v_item.id and serial_id = v_serial.id and state = 'sold';
      update public.product_serials
      set status = case when v_note.restock then 'in_stock' else 'defective' end, sold_invoice_id = null, sold_on = null
      where id = v_serial.id
      returning * into v_serial;
      if v_note.restock then
        insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                            source_table, source_id, note, created_by)
        values (v_note.business_id, v_note.outlet_id, v_serial.product_id, 1, 'sale_return', 'credit_notes', v_note.id,
                'Return ' || v_note.credit_note_number || ' (second-hand ' || v_serial.serial || ')', v_note.created_by);
      end if;
      perform public.trade_serial_event(v_serial, 'returned', v_note.created_by,
        'Returned on credit note ' || v_note.credit_note_number, v_item.invoice_id, v_note.id);
    end if;
  end if;

  -- A kit returned into stock: its components come back.
  select * into v_kit from public.kit_sale_lines where invoice_item_id = v_item.id;
  if found and v_note.restock then
    for v_c in select value from jsonb_array_elements(v_kit.components) loop
      if exists (select 1 from public.products where id = (v_c ->> 'product_id')::uuid and track_inventory) then
        insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                            source_table, source_id, note, created_by)
        values (v_note.business_id, v_note.outlet_id, (v_c ->> 'product_id')::uuid,
                round(new.quantity * (v_c ->> 'quantity')::numeric, 3), 'sale_return', 'credit_notes', v_note.id,
                left('Return ' || v_note.credit_note_number || ' (from a kit)', 300), v_note.created_by);
      end if;
    end loop;
  end if;
  return new;
end;
$$;

create trigger credit_note_items_trade after insert on public.credit_note_items
  for each row execute function public.trade_on_credit_note_item();

create or replace function public.trade_on_invoice_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row record;
  v_serial public.product_serials;
  v_t public.trade_ins;
begin
  if new.status <> 'cancelled' or old.status = 'cancelled' then
    return new;
  end if;

  -- Pieces on the bill go back in stock (cancel_sales_invoice already put the stock count back).
  for v_row in select * from public.sales_item_serials where invoice_id = new.id and state = 'sold' for update loop
    update public.product_serials
    set status = 'in_stock', sold_invoice_id = null, sold_on = null, warranty_until = null
    where id = v_row.serial_id and status = 'sold' and sold_invoice_id = new.id
    returning * into v_serial;
    if v_serial.id is not null then
      perform public.trade_serial_event(v_serial, 'sale_cancelled', new.cancelled_by,
        'Bill ' || new.invoice_number || ' cancelled', new.id);
    end if;
  end loop;

  -- Old items taken in exchange go back to the customer (unless already sold on).
  for v_t in select * from public.trade_ins where invoice_id = new.id and status = 'taken' for update loop
    update public.trade_ins set status = 'cancelled' where id = v_t.id;
    v_serial := null;
    if v_t.serial_id is not null then
      update public.product_serials set status = 'gone', note = 'Bill ' || new.invoice_number || ' cancelled: given back'
      where id = v_t.serial_id and status = 'in_stock'
      returning * into v_serial;
    end if;
    if v_serial.id is not null or v_t.kind = 'old_gold' then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      values (new.business_id, v_t.outlet_id, v_t.product_id,
              -(case when v_t.kind = 'old_gold' then v_t.weight_g else 1 end), 'adjustment', 'trade_ins', v_t.id,
              'exchange_cancelled', left(v_t.voucher_number || ': bill ' || new.invoice_number || ' cancelled, given back', 300),
              new.cancelled_by);
    end if;
    if v_serial.id is not null then
      perform public.trade_serial_event(v_serial, 'status', new.cancelled_by,
        'Given back: bill ' || new.invoice_number || ' cancelled', new.id);
    end if;
  end loop;

  update public.partner_dues set status = 'cancelled', note = left(coalesce(note || ' · ', '') || 'Bill cancelled', 300)
  where invoice_id = new.id and status = 'open';

  update public.gift_vouchers g set balance_paise = g.balance_paise + r.amount_paise
  from public.gift_voucher_redemptions r
  where r.invoice_id = new.id and r.reversed_at is null and g.id = r.voucher_id;
  update public.gift_voucher_redemptions set reversed_at = now() where invoice_id = new.id and reversed_at is null;
  return new;
end;
$$;

create trigger sales_invoices_trade_cancel after update of status on public.sales_invoices
  for each row execute function public.trade_on_invoice_cancel();

revoke execute on function public.trade_on_credit_note_item() from public, anon, authenticated;
revoke execute on function public.trade_on_invoice_cancel() from public, anon, authenticated;

-- ── Jewellery: the day's rate ───────────────────────────────────────────────
-- p: {metal, purity, rate_per_g_paise, rate_date?}
create or replace function public.set_metal_rate(p_business_id uuid, p jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_date date := coalesce(nullif(p ->> 'rate_date', '')::date, public.ist_today());
  v_metal text := p ->> 'metal';
  v_purity text := upper(trim(coalesce(p ->> 'purity', '')));
  v_rate bigint := nullif(p ->> 'rate_per_g_paise', '')::bigint;
begin
  if not (public.has_perm(p_business_id, 'products.manage') or public.has_perm(p_business_id, 'settings.manage')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_metal is null or v_metal not in ('gold', 'silver', 'platinum') or v_purity !~ '^[0-9]{2,3}(K|[0-9])?$' then
    raise exception 'Pick the metal and purity' using hint = 'invalid';
  end if;
  if v_rate is null or v_rate <= 0 or v_rate > 100000000 then
    raise exception 'Enter the rate per gram' using hint = 'invalid';
  end if;
  if v_date > public.ist_today() then
    raise exception 'The date cannot be in the future' using hint = 'invalid';
  end if;
  insert into public.metal_rates as m (business_id, rate_date, metal, purity, rate_per_g_paise, created_by)
  values (p_business_id, v_date, v_metal, v_purity, v_rate, v_actor)
  on conflict (business_id, rate_date, metal, purity) do update set rate_per_g_paise = excluded.rate_per_g_paise;
  perform public.write_audit(p_business_id, v_actor, 'metal_rate.set', 'metal_rates', null, null,
    jsonb_build_object('metal', v_metal, 'purity', v_purity, 'rate_per_g_paise', v_rate, 'rate_date', v_date));
end;
$$;

revoke execute on function public.set_metal_rate(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.set_metal_rate(uuid, jsonb) to authenticated;

-- ── Views (RLS of the tables applies: security_invoker) ─────────────────────

-- Money received for gift vouchers, for cash shifts and day close (not sales: no GST).
create view public.gift_voucher_money_movements with (security_invoker = true) as
select s.id as sale_id, s.business_id, s.outlet_id, s.receipt_number, s.sale_date, s.created_at, s.created_by,
       s.mode, s.reference, s.total_paise as amount_paise
from public.gift_voucher_sales s;

-- Second-hand sales under the margin scheme, for GST returns: taxable value = the margin line only.
create view public.margin_scheme_register with (security_invoker = true) as
select m.business_id, i.outlet_id, i.id as invoice_id, i.invoice_number, i.invoice_date, i.status,
       to_char(i.invoice_date, 'YYYY-MM') as month, s.serial, s.description, m.purchase_paise, m.sale_paise,
       m.margin_paise, m.taxable_paise, m.tax_paise, m.cost_item_id, m.margin_item_id
from public.margin_sales m
join public.sales_invoices i on i.id = m.invoice_id
join public.product_serials s on s.id = m.serial_id;

revoke all on public.gift_voucher_money_movements, public.margin_scheme_register from public, anon, authenticated;
grant select on public.gift_voucher_money_movements, public.margin_scheme_register to authenticated, service_role;

-- ── What a bill prints beyond its own lines (one round trip for the invoice loader) ──
-- Serials per line (the piece the customer has now, with the one it replaced), the
-- margin-scheme line pairs and the kits' contents. Runs with the caller's rights (RLS).
create or replace function public.invoice_trade_extras(p_invoice_id uuid)
returns jsonb
language sql
stable
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'serials', coalesce((
      select jsonb_agg(jsonb_build_object(
               'item_id', l.invoice_item_id, 'serial', l.serial, 'state', l.state, 'serial_id', l.serial_id,
               'replaced', (select r.serial from public.sales_item_serials r where r.id = l.replaces_id))
             order by l.created_at)
      from public.sales_item_serials l
      where l.invoice_id = p_invoice_id and l.state <> 'replaced'), '[]'::jsonb),
    'margin', coalesce((
      select jsonb_agg(jsonb_build_object('cost_item_id', m.cost_item_id, 'margin_item_id', m.margin_item_id))
      from public.margin_sales m where m.invoice_id = p_invoice_id), '[]'::jsonb),
    'kits', coalesce((
      select jsonb_agg(jsonb_build_object(
               'item_id', k.invoice_item_id, 'highest_rate', k.highest_rate, 'highest_name', k.highest_name,
               'parts', (select coalesce(jsonb_agg(c ->> 'name'), '[]'::jsonb) from jsonb_array_elements(k.components) c)))
      from public.kit_sale_lines k where k.invoice_id = p_invoice_id), '[]'::jsonb)
  )
$$;

revoke execute on function public.invoice_trade_extras(uuid) from public, anon, authenticated;
grant execute on function public.invoice_trade_extras(uuid) to authenticated, service_role;
