-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Advances: pre-orders, table bookings, receipt and refund vouchers
-- ════════════════════════════════════════════════════════════════════════════
-- A bakery takes a custom cake order with an advance; a restaurant takes a team
-- lunch booking with an advance. Later the order is billed in full and the
-- advance is one of the bill's payments; or it is cancelled and (part of) the
-- advance goes back on a refund voucher.
--
--   advance_orders         a pre-order (kind 'preorder') or a table booking ('booking')
--   advance_order_items    what was ordered: menu items / products or a custom line
--   advance_order_tables   tables a booking reserves
--   advance_order_changes  change history shown on the order (who, when, what)
--   advance_vouchers       receipt vouchers (money in) and refund vouchers (money out),
--                          own number series RV/{FY}/{N} and RF/{FY}/{N} per GSTIN
--   advance_adjustments    an advance used on a bill ('invoice') or kept by the shop when
--                          the order was cancelled ('kept'). An adjustment whose bill is
--                          cancelled later is reversed (reversed_at) and the advance is
--                          free again.
--
-- GST (CGST Act s.31(3)(d), Rules 50 and 51, Notification 66/2017):
--   * goods (cake): no GST on the advance; the receipt voucher shows no tax.
--   * services (booking, catering, restaurant service): GST is due on the advance.
--     The advance is tax-inclusive at the order's service rate and the place of
--     supply is where the outlet is (CGST + SGST).
--   * composition and unregistered businesses never show tax on a voucher.
--   * the final invoice carries the full tax; the advance is a payment on it
--     (sales_payments.mode 'advance', reference = receipt voucher number). The tax
--     already paid on the advance is reported in GSTR-1 Table 11B for the month of
--     the invoice. View advance_gst_register lists every event by date and rate.
--
-- Money: advance_money_movements lists every voucher with its outlet, mode,
-- signed amount (+ in, − out) and time, for cash shifts and day close.
--
-- Signed-in users only READ these tables. Every write goes through the
-- functions below (security definer, permission checks, audit entries).
-- Permissions reused (no new keys):
--   take / edit a pre-order, take an advance, bill it    sales.create
--   take / edit / seat a booking                         sales.create or orders.take
--   move an order along (in production, ready)           sales.create, orders.take or kitchen.use
--   refund an advance, cancel an order with an advance   sales.credit_note
--   read                                                  sales.create, sales.view_all, orders.take,
--                                                         kitchen.use or reports.view (+ outlet access)

-- ── Tables ──────────────────────────────────────────────────────────────────

create table public.advance_orders (
  id                   uuid primary key default gen_random_uuid(),
  business_id          uuid not null references public.businesses (id) on delete cascade,
  outlet_id            uuid not null references public.outlets (id) on delete restrict,
  -- Counts from 1 per business; pre-orders and bookings share the counter.
  order_no             integer not null check (order_no > 0),
  kind                 text not null check (kind in ('preorder', 'booking')),
  -- goods: no GST on the advance. service: GST on the advance at service_gst_rate.
  supply_kind          text not null check (supply_kind in ('goods', 'service')),
  -- Bookings use pending (booked) → ready (seated) → delivered (billed).
  status               text not null default 'pending'
                       check (status in ('pending', 'in_production', 'ready', 'delivered', 'cancelled')),
  customer_id          uuid references public.customers (id) on delete set null,
  customer_name        text not null check (length(trim(customer_name)) between 1 and 100),
  customer_phone       text check (customer_phone is null or customer_phone ~ '^\+91[6-9][0-9]{9}$'),
  customer_gstin       text check (customer_gstin is null or customer_gstin ~ '^[0-9]{2}[A-Z0-9]{13}$'),
  customer_address     text check (customer_address is null or length(customer_address) <= 400),
  -- Pickup / delivery time of a pre-order; start of a booking.
  due_at               timestamptz not null,
  -- End of a booking (tables are reserved until then). Null = two hours.
  ends_at              timestamptz,
  party_size           smallint check (party_size is null or party_size between 1 and 999),
  fulfilment           text not null default 'pickup' check (fulfilment in ('pickup', 'delivery', 'dine_in')),
  delivery_address     text check (delivery_address is null or length(delivery_address) <= 400),
  note                 text check (note is null or length(note) <= 500),
  -- Design photo in the order-photos bucket: {business_id}/{order client_uuid}/{file}.
  photo_path           text check (photo_path is null or length(photo_path) <= 300),
  -- GST rate on a service advance (0 for goods).
  service_gst_rate     numeric(5,2) not null default 0 check (service_gst_rate between 0 and 100),
  -- What the order is expected to cost (worked out by the app from the items).
  estimate_paise       bigint not null default 0 check (estimate_paise between 0 and 99999999999),
  restaurant_order_id  uuid references public.orders (id) on delete set null,
  invoice_id           uuid references public.sales_invoices (id),
  delivered_at         timestamptz,
  cancelled_at         timestamptz,
  cancelled_by         uuid references auth.users (id) on delete set null,
  cancel_reason        text check (cancel_reason is null or length(cancel_reason) <= 300),
  -- Idempotency key: a retried "Save" returns the order already made.
  client_uuid          uuid not null unique,
  created_by           uuid references auth.users (id) on delete set null,
  updated_by           uuid references auth.users (id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (business_id, order_no),
  constraint advance_orders_ends_after_start check (ends_at is null or ends_at > due_at),
  constraint advance_orders_cancel_shape check ((status = 'cancelled') = (cancelled_at is not null))
);

create index advance_orders_outlet_due_idx on public.advance_orders (outlet_id, due_at);
create index advance_orders_open_idx on public.advance_orders (business_id, due_at)
  where status not in ('delivered', 'cancelled');
create index advance_orders_customer_idx on public.advance_orders (customer_id);
create index advance_orders_restaurant_order_idx on public.advance_orders (restaurant_order_id);
create index advance_orders_invoice_idx on public.advance_orders (invoice_id);
create trigger advance_orders_set_updated_at before update on public.advance_orders
  for each row execute function public.set_updated_at();

create table public.advance_order_items (
  id                  uuid primary key default gen_random_uuid(),
  order_id            uuid not null references public.advance_orders (id) on delete cascade,
  business_id         uuid not null references public.businesses (id) on delete cascade,
  line_no             smallint not null check (line_no between 1 and 50),
  -- Null for a custom line ("Custom cake 1.5 kg chocolate truffle").
  product_id          uuid references public.products (id) on delete set null,
  description         text not null check (length(trim(description)) between 1 and 200),
  hsn_code            text check (hsn_code is null or hsn_code ~ '^[0-9]{4,8}$'),
  quantity            numeric(12,3) not null check (quantity > 0 and quantity <= 99999),
  unit_code           text not null references public.units (code),
  unit_price_paise    bigint not null check (unit_price_paise between 0 and 9999999999),
  price_includes_tax  boolean not null default true,
  gst_rate            numeric(5,2) not null default 0 check (gst_rate between 0 and 100),
  -- For the kitchen: "Message: Happy 30th Riya", "eggless".
  note                text check (note is null or length(note) <= 300),
  created_at          timestamptz not null default now(),
  unique (order_id, line_no)
);

create index advance_order_items_business_idx on public.advance_order_items (business_id);
create index advance_order_items_product_idx on public.advance_order_items (product_id);

create table public.advance_order_tables (
  order_id     uuid not null references public.advance_orders (id) on delete cascade,
  table_id     uuid not null references public.dining_tables (id) on delete cascade,
  business_id  uuid not null references public.businesses (id) on delete cascade,
  primary key (order_id, table_id)
);

create index advance_order_tables_table_idx on public.advance_order_tables (table_id);
create index advance_order_tables_business_idx on public.advance_order_tables (business_id);

create table public.advance_order_changes (
  id           uuid primary key default gen_random_uuid(),
  order_id     uuid not null references public.advance_orders (id) on delete cascade,
  business_id  uuid not null references public.businesses (id) on delete cascade,
  summary      text not null check (length(trim(summary)) between 1 and 1000),
  created_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now()
);

create index advance_order_changes_order_idx on public.advance_order_changes (order_id, created_at desc);
create index advance_order_changes_business_idx on public.advance_order_changes (business_id);

-- Order numbers per business. Only save_advance_order() touches it.
create table public.advance_order_counters (
  business_id  uuid primary key references public.businesses (id) on delete cascade,
  last_value   integer not null default 0 check (last_value >= 0)
);

-- Voucher numbers per GSTIN (seller_key = the seller GSTIN, '' when unregistered),
-- kind and financial year. Rule 46(b)-style: unique, at most 16 characters.
create table public.advance_voucher_series (
  business_id     uuid not null references public.businesses (id) on delete cascade,
  seller_key      text not null,
  kind            text not null check (kind in ('receipt', 'refund')),
  financial_year  text not null check (financial_year ~ '^[0-9]{4}$'),
  prefix          text not null check (prefix ~ '^[A-Z]{2,3}$'),
  next_number     bigint not null default 1 check (next_number >= 1),
  primary key (business_id, seller_key, kind, financial_year)
);

create table public.advance_vouchers (
  id                     uuid primary key default gen_random_uuid(),
  business_id            uuid not null references public.businesses (id) on delete cascade,
  outlet_id              uuid not null references public.outlets (id) on delete restrict,
  order_id               uuid not null references public.advance_orders (id),
  kind                   text not null check (kind in ('receipt', 'refund')),
  voucher_number         text not null check (length(voucher_number) <= 16 and voucher_number ~ '^[A-Z0-9/-]+$'),
  financial_year         text not null,
  voucher_date           date not null,
  -- Seller snapshot (the GSTIN under which the number is unique).
  seller_gstin           text,
  seller_state_code      text not null,
  place_of_supply_state  text not null check (place_of_supply_state ~ '^[0-9]{2}$'),
  is_inter_state         boolean not null default false,
  supply_kind            text not null check (supply_kind in ('goods', 'service')),
  -- Customer snapshot: a voucher never changes when the order or customer does.
  customer_name          text,
  customer_phone         text,
  customer_gstin         text,
  customer_address       text,
  description            text not null check (length(trim(description)) between 1 and 300),
  mode                   text not null check (mode in ('cash', 'upi', 'card', 'bank_transfer')),
  reference              text check (reference is null or length(reference) <= 100),
  amount_paise           bigint not null check (amount_paise > 0 and amount_paise <= 99999999999),
  gst_rate               numeric(5,2) not null default 0 check (gst_rate between 0 and 100),
  taxable_paise          bigint not null check (taxable_paise >= 0),
  cgst_paise             bigint not null default 0 check (cgst_paise >= 0),
  sgst_paise             bigint not null default 0 check (sgst_paise >= 0),
  igst_paise             bigint not null default 0 check (igst_paise >= 0),
  -- A refund voucher refers to the receipt voucher it pays back (Rule 51).
  against_voucher_id     uuid references public.advance_vouchers (id),
  note                   text check (note is null or length(note) <= 300),
  client_uuid            uuid not null unique,
  created_by             uuid references auth.users (id) on delete set null,
  created_at             timestamptz not null default now(),
  constraint advance_vouchers_adds_up check (amount_paise = taxable_paise + cgst_paise + sgst_paise + igst_paise),
  constraint advance_vouchers_tax_split check (
    (is_inter_state and cgst_paise = 0 and sgst_paise = 0) or (not is_inter_state and igst_paise = 0)
  ),
  constraint advance_vouchers_refund_refers check ((kind = 'refund') = (against_voucher_id is not null))
);

create unique index advance_vouchers_number_uniq
  on public.advance_vouchers (business_id, coalesce(seller_gstin, ''), financial_year, voucher_number);
create index advance_vouchers_order_idx on public.advance_vouchers (order_id, created_at);
create index advance_vouchers_outlet_date_idx on public.advance_vouchers (outlet_id, voucher_date);
create index advance_vouchers_business_date_idx on public.advance_vouchers (business_id, voucher_date);
create index advance_vouchers_against_idx on public.advance_vouchers (against_voucher_id);

create table public.advance_adjustments (
  id             uuid primary key default gen_random_uuid(),
  business_id    uuid not null references public.businesses (id) on delete cascade,
  outlet_id      uuid not null references public.outlets (id) on delete restrict,
  order_id       uuid not null references public.advance_orders (id),
  -- The receipt voucher the money came from.
  voucher_id     uuid not null references public.advance_vouchers (id),
  kind           text not null check (kind in ('invoice', 'kept')),
  invoice_id     uuid references public.sales_invoices (id),
  payment_id     uuid references public.sales_payments (id),
  amount_paise   bigint not null check (amount_paise > 0),
  taxable_paise  bigint not null check (taxable_paise >= 0),
  cgst_paise     bigint not null default 0 check (cgst_paise >= 0),
  sgst_paise     bigint not null default 0 check (sgst_paise >= 0),
  igst_paise     bigint not null default 0 check (igst_paise >= 0),
  adjusted_on    date not null,
  -- Set when the bill is cancelled: the advance can be used again.
  reversed_at    timestamptz,
  reversed_on    date,
  created_by     uuid references auth.users (id) on delete set null,
  created_at     timestamptz not null default now(),
  constraint advance_adjustments_adds_up check (amount_paise = taxable_paise + cgst_paise + sgst_paise + igst_paise),
  constraint advance_adjustments_kind_shape check ((kind = 'invoice') = (invoice_id is not null)),
  constraint advance_adjustments_reversal_shape check ((reversed_at is null) = (reversed_on is null))
);

create index advance_adjustments_order_idx on public.advance_adjustments (order_id);
create index advance_adjustments_voucher_idx on public.advance_adjustments (voucher_id);
create index advance_adjustments_invoice_idx on public.advance_adjustments (invoice_id);
create index advance_adjustments_payment_idx on public.advance_adjustments (payment_id);
create index advance_adjustments_outlet_idx on public.advance_adjustments (outlet_id, adjusted_on);
create index advance_adjustments_business_idx on public.advance_adjustments (business_id, adjusted_on);

-- ── Guards ──────────────────────────────────────────────────────────────────

create or replace function public.guard_advance_orders()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'An order cannot be deleted. Cancel it instead.';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.outlets o where o.id = new.outlet_id and o.business_id = new.business_id) then
      raise exception 'Outlet does not belong to this business';
    end if;
    if new.customer_id is not null
       and not exists (select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id) then
      raise exception 'Customer does not belong to this business';
    end if;
    return new;
  end if;
  if new.business_id <> old.business_id or new.outlet_id <> old.outlet_id or new.order_no <> old.order_no
     or new.kind <> old.kind or new.client_uuid <> old.client_uuid or new.created_at <> old.created_at
     or new.supply_kind <> old.supply_kind then
    raise exception 'This part of an order cannot be changed';
  end if;
  if old.status = 'cancelled' and new.status <> 'cancelled' then
    raise exception 'A cancelled order cannot be opened again';
  end if;
  return new;
end;
$$;

create trigger advance_orders_guard before insert or update or delete on public.advance_orders
  for each row execute function public.guard_advance_orders();

-- Vouchers are legal documents: never edited, never deleted (a business delete cascades).
create trigger advance_vouchers_immutable before update or delete on public.advance_vouchers
  for each row execute function public.forbid_change();

-- An adjustment only ever gets reversed (its bill was cancelled); nothing else changes.
create or replace function public.guard_advance_adjustments()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'advance_adjustments rows cannot be deleted';
    end if;
    return old;
  end if;
  if old.reversed_at is not null
     or (to_jsonb(new) - array['reversed_at', 'reversed_on']) is distinct from (to_jsonb(old) - array['reversed_at', 'reversed_on']) then
    raise exception 'advance_adjustments rows can only be reversed once';
  end if;
  return new;
end;
$$;

create trigger advance_adjustments_guard before update or delete on public.advance_adjustments
  for each row execute function public.guard_advance_adjustments();

revoke execute on function public.guard_advance_orders() from public, anon, authenticated;
revoke execute on function public.guard_advance_adjustments() from public, anon, authenticated;

-- ── Row Level Security and privileges ───────────────────────────────────────

create or replace function public.can_see_advances_of(p_business_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.business_members m
    join public.role_permissions rp on rp.role_id = m.role_id
    where m.business_id = p_business_id and m.user_id = auth.uid() and m.is_active
      and rp.permission in ('sales.create', 'sales.view_all', 'orders.take', 'kitchen.use', 'reports.view')
  );
$$;

create or replace function public.can_see_advances(p_business_id uuid, p_outlet_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.can_see_advances_of(p_business_id) and public.can_access_outlet(p_outlet_id);
$$;

revoke execute on function public.can_see_advances_of(uuid) from public, anon;
revoke execute on function public.can_see_advances(uuid, uuid) from public, anon;
grant execute on function public.can_see_advances_of(uuid) to authenticated;
grant execute on function public.can_see_advances(uuid, uuid) to authenticated;

alter table public.advance_orders          enable row level security;
alter table public.advance_order_items     enable row level security;
alter table public.advance_order_tables    enable row level security;
alter table public.advance_order_changes   enable row level security;
alter table public.advance_order_counters  enable row level security; -- no policies: server only
alter table public.advance_voucher_series  enable row level security; -- no policies: server only
alter table public.advance_vouchers        enable row level security;
alter table public.advance_adjustments     enable row level security;

create policy advance_orders_select on public.advance_orders for select to authenticated
  using (public.can_see_advances(business_id, outlet_id));
create policy advance_order_items_select on public.advance_order_items for select to authenticated
  using (exists (select 1 from public.advance_orders o where o.id = order_id));
create policy advance_order_tables_select on public.advance_order_tables for select to authenticated
  using (exists (select 1 from public.advance_orders o where o.id = order_id));
create policy advance_order_changes_select on public.advance_order_changes for select to authenticated
  using (exists (select 1 from public.advance_orders o where o.id = order_id));
create policy advance_vouchers_select on public.advance_vouchers for select to authenticated
  using (public.can_see_advances(business_id, outlet_id));
create policy advance_adjustments_select on public.advance_adjustments for select to authenticated
  using (public.can_see_advances(business_id, outlet_id));

-- Supabase grants ALL on new tables by default (and TRUNCATE ignores RLS): start from nothing.
revoke all on public.advance_orders, public.advance_order_items, public.advance_order_tables,
              public.advance_order_changes, public.advance_order_counters, public.advance_voucher_series,
              public.advance_vouchers, public.advance_adjustments
  from public, anon, authenticated;
grant select on public.advance_orders, public.advance_order_items, public.advance_order_tables,
                public.advance_order_changes, public.advance_vouchers, public.advance_adjustments
  to authenticated;
grant all on public.advance_orders, public.advance_order_items, public.advance_order_tables,
             public.advance_order_changes, public.advance_order_counters, public.advance_voucher_series,
             public.advance_vouchers, public.advance_adjustments
  to service_role;

-- ── Money and tax helpers (internal) ────────────────────────────────────────

-- Tax inside a tax-inclusive amount, the way the app's GST engine backs it out
-- (lib/gst/engine.ts: tax rounded half-up, CGST takes the floor of the halves).
create or replace function public.advance_tax_split(
  p_amount bigint, p_rate numeric, p_inter boolean,
  out taxable_paise bigint, out cgst_paise bigint, out sgst_paise bigint, out igst_paise bigint
)
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_tax bigint;
begin
  cgst_paise := 0;
  sgst_paise := 0;
  igst_paise := 0;
  if coalesce(p_rate, 0) = 0 then
    taxable_paise := p_amount;
    return;
  end if;
  v_tax := round(p_amount::numeric - p_amount::numeric / (1 + p_rate / 100));
  taxable_paise := p_amount - v_tax;
  if p_inter then
    igst_paise := v_tax;
  else
    cgst_paise := floor(v_tax / 2.0);
    sgst_paise := v_tax - cgst_paise;
  end if;
end;
$$;

-- The share of what is left on a receipt voucher that `p_part` takes. Taking
-- everything that is left takes all of its tax, so the pieces always add up to
-- the voucher exactly (lib/advances/money.ts mirrors this).
create or replace function public.advance_tax_portion(
  p_left bigint, p_taxable bigint, p_cgst bigint, p_sgst bigint, p_igst bigint, p_part bigint,
  out taxable_paise bigint, out cgst_paise bigint, out sgst_paise bigint, out igst_paise bigint
)
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_tax bigint;
begin
  if p_left <= 0 or p_part >= p_left then
    taxable_paise := p_taxable;
    cgst_paise := p_cgst;
    sgst_paise := p_sgst;
    igst_paise := p_igst;
    return;
  end if;
  -- The tax share as a whole (rounded half-up), split like the engine splits a
  -- bill's tax: IGST takes it all; else CGST the floor of the half, SGST the rest.
  v_tax := round((p_cgst + p_sgst + p_igst)::numeric * p_part / p_left);
  if p_igst > 0 then
    igst_paise := least(p_igst, v_tax);
    cgst_paise := 0;
    sgst_paise := 0;
  else
    igst_paise := 0;
    cgst_paise := least(p_cgst, floor(v_tax / 2.0));
    sgst_paise := least(p_sgst, v_tax - cgst_paise);
  end if;
  taxable_paise := p_part - cgst_paise - sgst_paise - igst_paise;
end;
$$;

-- What is still unused on each receipt voucher of an order: the receipt minus its
-- refunds minus live adjustments (bills, or kept on cancellation). Oldest first.
create or replace function public.advance_receipts_left(p_order_id uuid)
returns table (
  voucher_id uuid, voucher_number text, issued_at timestamptz,
  left_paise bigint, taxable_paise bigint, cgst_paise bigint, sgst_paise bigint, igst_paise bigint
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select r.id, r.voucher_number, r.created_at,
         (r.amount_paise - coalesce(f.amount, 0) - coalesce(a.amount, 0))::bigint,
         (r.taxable_paise - coalesce(f.taxable, 0) - coalesce(a.taxable, 0))::bigint,
         (r.cgst_paise - coalesce(f.cgst, 0) - coalesce(a.cgst, 0))::bigint,
         (r.sgst_paise - coalesce(f.sgst, 0) - coalesce(a.sgst, 0))::bigint,
         (r.igst_paise - coalesce(f.igst, 0) - coalesce(a.igst, 0))::bigint
  from public.advance_vouchers r
  left join lateral (
    select sum(x.amount_paise) as amount, sum(x.taxable_paise) as taxable, sum(x.cgst_paise) as cgst,
           sum(x.sgst_paise) as sgst, sum(x.igst_paise) as igst
    from public.advance_vouchers x
    where x.against_voucher_id = r.id and x.kind = 'refund'
  ) f on true
  left join lateral (
    select sum(y.amount_paise) as amount, sum(y.taxable_paise) as taxable, sum(y.cgst_paise) as cgst,
           sum(y.sgst_paise) as sgst, sum(y.igst_paise) as igst
    from public.advance_adjustments y
    where y.voucher_id = r.id and y.reversed_at is null
  ) a on true
  where r.order_id = p_order_id and r.kind = 'receipt'
  order by r.created_at, r.voucher_number;
$$;

-- Advance still available on an order (received − refunded − used − kept).
create or replace function public.advance_available(p_order_id uuid)
returns bigint
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(sum(left_paise), 0)::bigint from public.advance_receipts_left(p_order_id);
$$;

-- Next voucher number: RV/2627/00001 (receipts), RF/2627/00001 (refunds).
create or replace function public.advance_next_voucher_number(
  p_business_id uuid, p_seller_key text, p_kind text, p_fy text
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_prefix text := case when p_kind = 'receipt' then 'RV' else 'RF' end;
  v_seq bigint;
begin
  insert into public.advance_voucher_series as s (business_id, seller_key, kind, financial_year, prefix, next_number)
  values (p_business_id, coalesce(p_seller_key, ''), p_kind, p_fy, v_prefix, 2)
  on conflict (business_id, seller_key, kind, financial_year) do update set next_number = s.next_number + 1
  returning s.next_number - 1, s.prefix into v_seq, v_prefix;
  return public.format_document_number(v_prefix, p_fy, v_seq);
end;
$$;

-- "₹1,234.50" for messages.
create or replace function public.advance_rupees(p_paise bigint)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select '₹' || to_char(coalesce(p_paise, 0) / 100.0, 'FM99,99,99,99,990.00');
$$;

create or replace function public.advance_log(p_order public.advance_orders, p_actor uuid, p_summary text)
returns void
language sql
security definer
set search_path = public, pg_temp
as $$
  insert into public.advance_order_changes (order_id, business_id, summary, created_by)
  values (p_order.id, p_order.business_id, left(p_summary, 1000), p_actor);
$$;

-- Inserts one voucher with the seller snapshot and the next number. Amounts and
-- tax are decided by the caller. Idempotent on p_client_uuid.
create or replace function public.advance_insert_voucher(
  p_order_id uuid, p_kind text, p_amount bigint,
  p_taxable bigint, p_cgst bigint, p_sgst bigint, p_igst bigint, p_rate numeric,
  p_pos_state text, p_inter boolean,
  p_mode text, p_reference text, p_client_uuid uuid, p_actor uuid, p_against uuid, p_note text
)
returns public.advance_vouchers
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.advance_orders;
  v_business public.businesses;
  v_outlet public.outlets;
  v_existing public.advance_vouchers;
  v_voucher public.advance_vouchers;
  v_seller_gstin text;
  v_seller_state text;
  v_fy text := public.financial_year(public.ist_today());
  v_what text;
  v_description text;
begin
  select * into v_existing from public.advance_vouchers where client_uuid = p_client_uuid;
  if found then
    if v_existing.order_id <> p_order_id or v_existing.kind <> p_kind then
      raise exception 'This request was already used for another voucher. Refresh the page and try again.'
        using hint = 'invalid';
    end if;
    return v_existing;
  end if;

  select * into v_order from public.advance_orders where id = p_order_id;
  select * into v_business from public.businesses where id = v_order.business_id;
  select * into v_outlet from public.outlets where id = v_order.outlet_id;

  v_seller_gstin := case when v_business.gst_scheme = 'unregistered' then null
                         else coalesce(v_outlet.gstin, v_business.gstin) end;
  v_seller_state := coalesce(left(v_seller_gstin, 2), v_outlet.state_code);

  if p_mode is null or p_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
    raise exception 'Pick how the money was paid' using hint = 'invalid';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'Enter an amount more than zero' using hint = 'invalid';
  end if;

  if v_order.kind = 'booking' then
    v_what := format('table booking #%s on %s', v_order.order_no,
                     to_char(v_order.due_at at time zone 'Asia/Kolkata', 'DD Mon YYYY HH12:MI AM'))
              || coalesce(format(', %s guests', v_order.party_size), '');
  else
    v_what := format('order #%s', v_order.order_no)
              || coalesce(': ' || (select string_agg(i.description, ', ' order by i.line_no)
                                   from public.advance_order_items i where i.order_id = v_order.id), '');
  end if;
  v_description := left(case when p_kind = 'receipt' then 'Advance for ' else 'Refund of advance for ' end || v_what, 300);

  insert into public.advance_vouchers (
    business_id, outlet_id, order_id, kind, voucher_number, financial_year, voucher_date,
    seller_gstin, seller_state_code, place_of_supply_state, is_inter_state, supply_kind,
    customer_name, customer_phone, customer_gstin, customer_address, description,
    mode, reference, amount_paise, gst_rate, taxable_paise, cgst_paise, sgst_paise, igst_paise,
    against_voucher_id, note, client_uuid, created_by
  ) values (
    v_order.business_id, v_order.outlet_id, v_order.id, p_kind,
    public.advance_next_voucher_number(v_order.business_id, coalesce(v_seller_gstin, ''), p_kind, v_fy),
    v_fy, public.ist_today(),
    v_seller_gstin, v_seller_state, coalesce(p_pos_state, v_seller_state), coalesce(p_inter, false), v_order.supply_kind,
    v_order.customer_name, v_order.customer_phone, v_order.customer_gstin,
    coalesce(v_order.customer_address, v_order.delivery_address), v_description,
    p_mode, nullif(trim(coalesce(p_reference, '')), ''), p_amount, coalesce(p_rate, 0),
    p_taxable, p_cgst, p_sgst, p_igst,
    p_against, nullif(trim(coalesce(p_note, '')), ''), p_client_uuid, p_actor
  ) returning * into v_voucher;
  return v_voucher;
end;
$$;

-- A receipt voucher for money taken now. Goods: no tax. Services of a regular
-- business: tax-inclusive at the order's service rate, CGST + SGST (the place of
-- supply of a booking, catering or restaurant service is the outlet's state).
create or replace function public.advance_issue_receipt(
  p_order_id uuid, p_amount bigint, p_mode text, p_reference text, p_client_uuid uuid, p_actor uuid
)
returns public.advance_vouchers
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.advance_orders;
  v_scheme text;
  v_outlet public.outlets;
  v_business public.businesses;
  v_seller_state text;
  v_pos text;
  v_rate numeric := 0;
  v_tax record;
  v_voucher public.advance_vouchers;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  select * into v_business from public.businesses where id = v_order.business_id;
  select * into v_outlet from public.outlets where id = v_order.outlet_id;
  v_scheme := v_business.gst_scheme;
  v_seller_state := coalesce(left(case when v_scheme = 'unregistered' then null
                                       else coalesce(v_outlet.gstin, v_business.gstin) end, 2), v_outlet.state_code);
  if v_order.supply_kind = 'service' and v_scheme = 'regular' then
    v_rate := v_order.service_gst_rate;
    v_pos := v_seller_state;
  else
    v_pos := coalesce(left(v_order.customer_gstin, 2), v_seller_state);
  end if;

  select * into v_tax from public.advance_tax_split(p_amount, v_rate, false);
  v_voucher := public.advance_insert_voucher(
    v_order.id, 'receipt', p_amount, v_tax.taxable_paise, v_tax.cgst_paise, v_tax.sgst_paise, 0, v_rate,
    v_pos, v_pos <> v_seller_state and v_rate = 0,
    p_mode, p_reference, p_client_uuid, p_actor, null, null
  );
  return v_voucher;
end;
$$;

-- Refund `p_amount` of an order's advance, newest receipt first: one refund
-- voucher per receipt it touches, each carrying that receipt's share of tax.
-- Returns the refund vouchers (as JSON). Idempotent on p_client_uuid.
create or replace function public.advance_refund_internal(
  p_order_id uuid, p_amount bigint, p_mode text, p_reference text, p_client_uuid uuid, p_actor uuid, p_note text
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_left bigint := p_amount;
  v_r record;
  v_receipt public.advance_vouchers;
  v_part bigint;
  v_tax record;
  v_voucher public.advance_vouchers;
  v_n integer := 0;
  v_out jsonb := '[]'::jsonb;
begin
  -- A retry: the vouchers made the first time.
  if exists (select 1 from public.advance_vouchers where client_uuid = p_client_uuid) then
    select coalesce(jsonb_agg(jsonb_build_object('id', v.id, 'voucher_number', v.voucher_number,
                                                 'amount_paise', v.amount_paise) order by v.created_at), '[]'::jsonb)
    into v_out
    from public.advance_vouchers v
    where v.order_id = p_order_id and v.kind = 'refund'
      and (v.client_uuid = p_client_uuid
           or v.client_uuid in (select md5(p_client_uuid::text || ':' || g)::uuid from generate_series(1, 50) g));
    return v_out;
  end if;

  if p_amount is null or p_amount <= 0 then
    raise exception 'Enter an amount more than zero' using hint = 'invalid';
  end if;
  if p_amount > public.advance_available(p_order_id) then
    raise exception 'Only % of the advance is left to refund', public.advance_rupees(public.advance_available(p_order_id))
      using hint = 'advance_short';
  end if;

  for v_r in
    select * from public.advance_receipts_left(p_order_id) l where l.left_paise > 0
    order by l.issued_at desc, l.voucher_number desc
  loop
    exit when v_left <= 0;
    v_part := least(v_left, v_r.left_paise);
    select * into v_tax from public.advance_tax_portion(v_r.left_paise, v_r.taxable_paise, v_r.cgst_paise,
                                                        v_r.sgst_paise, v_r.igst_paise, v_part);
    select * into v_receipt from public.advance_vouchers where id = v_r.voucher_id;
    v_voucher := public.advance_insert_voucher(
      p_order_id, 'refund', v_part, v_tax.taxable_paise, v_tax.cgst_paise, v_tax.sgst_paise, v_tax.igst_paise,
      v_receipt.gst_rate, v_receipt.place_of_supply_state, v_receipt.is_inter_state,
      p_mode, p_reference,
      case when v_n = 0 then p_client_uuid else md5(p_client_uuid::text || ':' || v_n)::uuid end,
      p_actor, v_receipt.id, p_note
    );
    v_n := v_n + 1;
    v_left := v_left - v_part;
    v_out := v_out || jsonb_build_object('id', v_voucher.id, 'voucher_number', v_voucher.voucher_number,
                                         'amount_paise', v_voucher.amount_paise);
  end loop;
  return v_out;
end;
$$;

revoke execute on function public.advance_tax_split(bigint, numeric, boolean) from public, anon, authenticated;
revoke execute on function public.advance_tax_portion(bigint, bigint, bigint, bigint, bigint, bigint) from public, anon, authenticated;
revoke execute on function public.advance_receipts_left(uuid) from public, anon, authenticated;
revoke execute on function public.advance_available(uuid) from public, anon, authenticated;
revoke execute on function public.advance_next_voucher_number(uuid, text, text, text) from public, anon, authenticated;
revoke execute on function public.advance_rupees(bigint) from public, anon, authenticated;
revoke execute on function public.advance_log(public.advance_orders, uuid, text) from public, anon, authenticated;
revoke execute on function public.advance_insert_voucher(uuid, text, bigint, bigint, bigint, bigint, bigint, numeric, text, boolean, text, text, uuid, uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.advance_issue_receipt(uuid, bigint, text, text, uuid, uuid) from public, anon, authenticated;
revoke execute on function public.advance_refund_internal(uuid, bigint, text, text, uuid, uuid, text) from public, anon, authenticated;

-- ── Save a pre-order or booking ─────────────────────────────────────────────
-- p: {client_uuid, id?, outlet_id, kind, supply_kind, customer_id?,
--     customer: {name, phone?, gstin?, address?}, due_at, ends_at?, party_size?,
--     fulfilment?, delivery_address?, note?, photo_path?, service_gst_rate?, estimate_paise?,
--     items: [{product_id?, description, hsn_code?, quantity, unit_code, unit_price_paise,
--              price_includes_tax?, gst_rate, note?}],
--     table_ids?: [uuid], change_summary?,
--     advance?: {amount_paise, mode, reference?, client_uuid}}
-- Without id: a new order (safe to retry with the same client_uuid). With id: the
-- order is changed (items and tables replaced) and the change is logged.
-- Returns {id, order_no, voucher_id?, voucher_number?}.
create or replace function public.save_advance_order(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_client_uuid uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_outlet public.outlets;
  v_business public.businesses;
  v_order public.advance_orders;
  v_kind text := p ->> 'kind';
  v_supply text := p ->> 'supply_kind';
  v_cust jsonb := coalesce(p -> 'customer', '{}'::jsonb);
  v_name text := nullif(trim(coalesce(p -> 'customer' ->> 'name', '')), '');
  v_phone text := nullif(trim(coalesce(p -> 'customer' ->> 'phone', '')), '');
  v_gstin text := nullif(upper(trim(coalesce(p -> 'customer' ->> 'gstin', ''))), '');
  v_customer_id uuid := nullif(p ->> 'customer_id', '')::uuid;
  v_due timestamptz;
  v_ends timestamptz;
  v_party integer := nullif(p ->> 'party_size', '')::integer;
  v_fulfilment text := coalesce(nullif(p ->> 'fulfilment', ''), 'pickup');
  v_rate numeric := coalesce(nullif(p ->> 'service_gst_rate', '')::numeric, 0);
  v_estimate bigint := coalesce(nullif(p ->> 'estimate_paise', '')::bigint, 0);
  v_photo text := nullif(trim(coalesce(p ->> 'photo_path', '')), '');
  v_items jsonb := coalesce(p -> 'items', '[]'::jsonb);
  v_tables jsonb := coalesce(p -> 'table_ids', '[]'::jsonb);
  v_item jsonb;
  v_line integer := 0;
  v_product public.products;
  v_qty numeric;
  v_price bigint;
  v_item_rate numeric;
  v_unit text;
  v_table record;
  v_clash record;
  v_no integer;
  v_new boolean := v_id is null;
  v_advance jsonb := p -> 'advance';
  v_voucher public.advance_vouchers;
  v_summary text;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to save' using hint = 'invalid';
  end if;

  -- 1. Who and where. Unknown and forbidden look the same.
  if v_new then
    select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  else
    select * into v_order from public.advance_orders where id = v_id;
    if found then
      select * into v_outlet from public.outlets where id = v_order.outlet_id;
      v_kind := v_order.kind;
      v_supply := v_order.supply_kind;
    end if;
  end if;
  if v_outlet.id is null or not public.can_access_outlet(v_outlet.id)
     or not (public.has_perm(v_outlet.business_id, 'sales.create')
             or (coalesce(v_kind, '') = 'booking' and public.has_perm(v_outlet.business_id, 'orders.take'))) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = v_outlet.business_id;

  -- 2. Idempotency (new orders) or lock (changes).
  if v_new then
    if v_client_uuid is null then
      raise exception 'A request id is required' using hint = 'invalid';
    end if;
    perform pg_advisory_xact_lock(hashtextextended('save_advance_order:' || v_client_uuid::text, 0));
    select * into v_order from public.advance_orders where client_uuid = v_client_uuid;
    if found then
      if v_order.business_id <> v_outlet.business_id then
        raise exception 'This request was already used. Refresh the page and try again.' using hint = 'invalid';
      end if;
      select * into v_voucher from public.advance_vouchers
      where order_id = v_order.id and kind = 'receipt' order by created_at limit 1;
      return jsonb_build_object('id', v_order.id, 'order_no', v_order.order_no,
                                'voucher_id', v_voucher.id, 'voucher_number', v_voucher.voucher_number);
    end if;
    if not v_outlet.is_active then
      raise exception 'This outlet is not active' using hint = 'invalid';
    end if;
  else
    select * into v_order from public.advance_orders where id = v_id for update;
    if v_order.status in ('delivered', 'cancelled') then
      raise exception 'This order is % and cannot be changed', case v_order.status when 'delivered' then 'billed' else 'cancelled' end
        using hint = 'order_closed';
    end if;
  end if;

  -- 3. What.
  if v_kind is null or v_kind not in ('preorder', 'booking') then
    raise exception 'Choose a pre-order or a table booking' using hint = 'invalid';
  end if;
  if v_supply is null or v_supply not in ('goods', 'service') then
    raise exception 'Choose whether this is goods or a service' using hint = 'invalid';
  end if;
  if v_name is null or length(v_name) > 100 then
    raise exception 'Enter the customer''s name' using hint = 'invalid';
  end if;
  if v_phone is not null and v_phone !~ '^\+91[6-9][0-9]{9}$' then
    raise exception 'Enter a valid 10-digit mobile number' using hint = 'invalid';
  end if;
  if v_gstin is not null and v_gstin !~ '^[0-9]{2}[A-Z0-9]{13}$' then
    raise exception 'Enter a valid GSTIN' using hint = 'invalid';
  end if;
  if v_customer_id is not null and not exists (
    select 1 from public.customers c where c.id = v_customer_id and c.business_id = v_outlet.business_id
  ) then
    raise exception 'Customer not found' using hint = 'invalid';
  end if;
  begin
    v_due := (p ->> 'due_at')::timestamptz;
    v_ends := nullif(p ->> 'ends_at', '')::timestamptz;
  exception when others then
    raise exception 'Pick the date and time' using hint = 'invalid';
  end;
  if v_due is null then
    raise exception 'Pick the date and time' using hint = 'invalid';
  end if;
  if v_new and v_due < now() - interval '1 day' then
    raise exception 'The date is in the past. Pick when the customer wants it.' using hint = 'invalid';
  end if;
  if v_due > now() + interval '400 days' then
    raise exception 'Pick a date within the next year' using hint = 'invalid';
  end if;
  if v_ends is not null and v_ends <= v_due then
    raise exception 'The booking must end after it starts' using hint = 'invalid';
  end if;
  if v_party is not null and v_party not between 1 and 999 then
    raise exception 'Guests must be between 1 and 999' using hint = 'invalid';
  end if;
  if v_fulfilment not in ('pickup', 'delivery', 'dine_in') then
    raise exception 'Choose pickup, delivery or dine-in' using hint = 'invalid';
  end if;
  if v_photo is not null and (left(v_photo, 37) <> v_outlet.business_id::text || '/' or position('..' in v_photo) > 0
                              or length(v_photo) > 300) then
    raise exception 'That photo does not belong to this business' using hint = 'invalid';
  end if;
  if v_estimate < 0 or v_estimate > 99999999999 then
    raise exception 'The order total is not valid' using hint = 'invalid';
  end if;
  -- Tax on a service advance: a rate in use (regular businesses only).
  if v_supply = 'service' and v_business.gst_scheme = 'regular' then
    if not exists (select 1 from public.gst_rates g where g.rate = v_rate and g.is_active) then
      raise exception '% is not a GST rate in use. Pick one from the list.', v_rate || '%' using hint = 'invalid';
    end if;
  else
    v_rate := 0;
  end if;
  if jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) > 50 then
    raise exception 'An order can have at most 50 items' using hint = 'invalid';
  end if;
  if v_kind = 'preorder' and jsonb_array_length(v_items) = 0 then
    raise exception 'Add what the customer ordered' using hint = 'invalid';
  end if;
  if jsonb_typeof(v_tables) <> 'array' or jsonb_array_length(v_tables) > 20 then
    raise exception 'A booking can reserve at most 20 tables' using hint = 'invalid';
  end if;
  if v_kind <> 'booking' and jsonb_array_length(v_tables) > 0 then
    raise exception 'Only bookings reserve tables' using hint = 'invalid';
  end if;

  -- 4. The order.
  if v_new then
    insert into public.advance_order_counters as c (business_id, last_value)
    values (v_outlet.business_id, 1)
    on conflict (business_id) do update set last_value = c.last_value + 1
    returning c.last_value into v_no;

    insert into public.advance_orders (
      business_id, outlet_id, order_no, kind, supply_kind, status, customer_id, customer_name, customer_phone,
      customer_gstin, customer_address, due_at, ends_at, party_size, fulfilment, delivery_address, note,
      photo_path, service_gst_rate, estimate_paise, client_uuid, created_by, updated_by
    ) values (
      v_outlet.business_id, v_outlet.id, v_no, v_kind, v_supply, 'pending', v_customer_id, v_name, v_phone,
      v_gstin, nullif(trim(coalesce(v_cust ->> 'address', '')), ''), v_due, v_ends, v_party, v_fulfilment,
      nullif(trim(coalesce(p ->> 'delivery_address', '')), ''), nullif(trim(coalesce(p ->> 'note', '')), ''),
      v_photo, v_rate, v_estimate, v_client_uuid, v_user, v_user
    ) returning * into v_order;
  else
    update public.advance_orders set
      customer_id = v_customer_id, customer_name = v_name, customer_phone = v_phone, customer_gstin = v_gstin,
      customer_address = nullif(trim(coalesce(v_cust ->> 'address', '')), ''),
      due_at = v_due, ends_at = v_ends, party_size = v_party, fulfilment = v_fulfilment,
      delivery_address = nullif(trim(coalesce(p ->> 'delivery_address', '')), ''),
      note = nullif(trim(coalesce(p ->> 'note', '')), ''),
      photo_path = v_photo, service_gst_rate = v_rate, estimate_paise = v_estimate, updated_by = v_user
    where id = v_order.id
    returning * into v_order;
    delete from public.advance_order_items where order_id = v_order.id;
    delete from public.advance_order_tables where order_id = v_order.id;
  end if;

  -- 5. Items: products of this business, or custom lines with a GST rate in use.
  for v_item in select value from jsonb_array_elements(v_items) loop
    v_line := v_line + 1;
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'Item % is not valid', v_line using hint = 'invalid';
    end if;
    v_product := null;
    if nullif(v_item ->> 'product_id', '') is not null then
      select * into v_product from public.products
      where id = (v_item ->> 'product_id')::uuid and business_id = v_outlet.business_id;
      if not found then
        raise exception 'Item %: product not found', v_line using hint = 'invalid';
      end if;
    end if;
    begin
      v_qty := (v_item ->> 'quantity')::numeric;
      v_price := (v_item ->> 'unit_price_paise')::bigint;
      v_item_rate := coalesce(nullif(v_item ->> 'gst_rate', '')::numeric, coalesce(v_product.gst_rate, 0));
    exception when others then
      raise exception 'Item %: check the quantity and price', v_line using hint = 'invalid';
    end;
    if v_qty is null or v_qty <= 0 or v_qty > 99999 or v_qty <> round(v_qty, 3) then
      raise exception 'Item %: enter a quantity (up to 3 decimals)', v_line using hint = 'invalid';
    end if;
    if v_price is null or v_price < 0 or v_price > 9999999999 then
      raise exception 'Item %: enter a price', v_line using hint = 'invalid';
    end if;
    if not exists (select 1 from public.gst_rates g where g.rate = v_item_rate) then
      raise exception 'Item %: % is not a GST rate', v_line, v_item_rate || '%' using hint = 'invalid';
    end if;
    v_unit := coalesce(nullif(v_item ->> 'unit_code', ''), v_product.unit_code, 'PCS');
    if not exists (select 1 from public.units u where u.code = v_unit) then
      raise exception 'Item %: unknown unit %', v_line, v_unit using hint = 'invalid';
    end if;
    insert into public.advance_order_items (
      order_id, business_id, line_no, product_id, description, hsn_code, quantity, unit_code,
      unit_price_paise, price_includes_tax, gst_rate, note
    ) values (
      v_order.id, v_order.business_id, v_line, v_product.id,
      left(coalesce(nullif(trim(coalesce(v_item ->> 'description', '')), ''), v_product.name), 200),
      coalesce(nullif(v_item ->> 'hsn_code', ''), v_product.hsn_code),
      v_qty, v_unit, v_price,
      coalesce((v_item ->> 'price_includes_tax')::boolean, v_product.price_includes_tax, true),
      v_item_rate,
      nullif(left(trim(coalesce(v_item ->> 'note', '')), 300), '')
    );
  end loop;

  -- 6. Tables of a booking: same outlet, active, not booked by another live booking at that time.
  for v_table in
    select distinct t.id, t.name
    from jsonb_array_elements_text(v_tables) as x (value)
    left join public.dining_tables t on t.id = x.value::uuid and t.outlet_id = v_order.outlet_id and t.is_active
  loop
    if v_table.id is null then
      raise exception 'A table of this booking is not available' using hint = 'invalid';
    end if;
    select o.order_no, o.customer_name, o.due_at, coalesce(o.ends_at, o.due_at + interval '2 hours') as ends
    into v_clash
    from public.advance_order_tables bt
    join public.advance_orders o on o.id = bt.order_id
    where bt.table_id = v_table.id and o.id <> v_order.id and o.status not in ('delivered', 'cancelled')
      and o.due_at < coalesce(v_order.ends_at, v_order.due_at + interval '2 hours')
      and coalesce(o.ends_at, o.due_at + interval '2 hours') > v_order.due_at
    order by o.due_at
    limit 1;
    if found then
      raise exception 'Table % is already booked for % from % to %', v_table.name, v_clash.customer_name,
        to_char(v_clash.due_at at time zone 'Asia/Kolkata', 'HH12:MI AM'),
        to_char(v_clash.ends at time zone 'Asia/Kolkata', 'HH12:MI AM')
        using hint = 'table_booked';
    end if;
    insert into public.advance_order_tables (order_id, table_id, business_id)
    values (v_order.id, v_table.id, v_order.business_id);
  end loop;

  -- 7. History and audit.
  if v_new then
    perform public.advance_log(v_order, v_user, case when v_kind = 'booking' then 'Booking taken' else 'Order taken' end);
    perform public.write_audit(v_order.business_id, v_user, 'advance.order_created', 'advance_orders', v_order.id, null,
      jsonb_build_object('order_no', v_order.order_no, 'kind', v_kind, 'customer', v_name,
                         'due_at', v_order.due_at, 'estimate_paise', v_estimate));
  else
    v_summary := coalesce(nullif(trim(coalesce(p ->> 'change_summary', '')), ''), 'Order changed');
    perform public.advance_log(v_order, v_user, v_summary);
    perform public.write_audit(v_order.business_id, v_user, 'advance.order_changed', 'advance_orders', v_order.id, null,
      jsonb_build_object('order_no', v_order.order_no, 'summary', v_summary, 'estimate_paise', v_estimate));
  end if;

  -- 8. An advance taken with the order.
  if v_advance is not null and jsonb_typeof(v_advance) = 'object'
     and coalesce(nullif(v_advance ->> 'amount_paise', '')::bigint, 0) > 0 then
    if not public.has_perm(v_order.business_id, 'sales.create') then
      raise exception 'Your role cannot take money. Save the booking without an advance.' using errcode = '42501';
    end if;
    if nullif(v_advance ->> 'client_uuid', '') is null then
      raise exception 'A request id is required for the advance' using hint = 'invalid';
    end if;
    v_voucher := public.advance_issue_receipt(v_order.id, (v_advance ->> 'amount_paise')::bigint, v_advance ->> 'mode',
                                              v_advance ->> 'reference', (v_advance ->> 'client_uuid')::uuid, v_user);
    perform public.advance_log(v_order, v_user,
      format('Advance %s by %s (%s)', public.advance_rupees(v_voucher.amount_paise), v_voucher.mode, v_voucher.voucher_number));
    perform public.write_audit(v_order.business_id, v_user, 'advance.received', 'advance_vouchers', v_voucher.id, null,
      jsonb_build_object('order_no', v_order.order_no, 'voucher_number', v_voucher.voucher_number,
                         'amount_paise', v_voucher.amount_paise, 'mode', v_voucher.mode));
  end if;

  return jsonb_build_object('id', v_order.id, 'order_no', v_order.order_no,
                            'voucher_id', v_voucher.id, 'voucher_number', v_voucher.voucher_number);
end;
$$;

-- ── Take (more) advance ─────────────────────────────────────────────────────
-- p: {amount_paise, mode, reference?, client_uuid}. Returns {voucher_id, voucher_number}.
create or replace function public.take_advance_payment(p_order_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.advance_orders;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_voucher public.advance_vouchers;
  v_amount bigint;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or not public.has_perm(v_order.business_id, 'sales.create') or not public.can_access_outlet(v_order.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('take_advance_payment:' || v_client::text, 0));
  select * into v_voucher from public.advance_vouchers where client_uuid = v_client;
  if found then
    if v_voucher.order_id <> v_order.id then
      raise exception 'This request was already used. Refresh the page and try again.' using hint = 'invalid';
    end if;
    return jsonb_build_object('voucher_id', v_voucher.id, 'voucher_number', v_voucher.voucher_number);
  end if;

  select * into v_order from public.advance_orders where id = p_order_id for update;
  if v_order.status in ('delivered', 'cancelled') then
    raise exception 'This order is % and cannot take an advance', case v_order.status when 'delivered' then 'billed' else 'cancelled' end
      using hint = 'order_closed';
  end if;
  begin
    v_amount := (p ->> 'amount_paise')::bigint;
  exception when others then
    raise exception 'Enter the amount' using hint = 'invalid';
  end;

  v_voucher := public.advance_issue_receipt(v_order.id, v_amount, p ->> 'mode', p ->> 'reference', v_client, v_user);
  perform public.advance_log(v_order, v_user,
    format('Advance %s by %s (%s)', public.advance_rupees(v_voucher.amount_paise), v_voucher.mode, v_voucher.voucher_number));
  perform public.write_audit(v_order.business_id, v_user, 'advance.received', 'advance_vouchers', v_voucher.id, null,
    jsonb_build_object('order_no', v_order.order_no, 'voucher_number', v_voucher.voucher_number,
                       'amount_paise', v_voucher.amount_paise, 'mode', v_voucher.mode));
  return jsonb_build_object('voucher_id', v_voucher.id, 'voucher_number', v_voucher.voucher_number);
end;
$$;

-- ── Production status ───────────────────────────────────────────────────────
-- pending → in_production → ready (any order between them). Billing marks it delivered.
create or replace function public.set_advance_order_status(p_order_id uuid, p_status text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.advance_orders;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or not public.can_access_outlet(v_order.outlet_id)
     or not (public.has_perm(v_order.business_id, 'sales.create') or public.has_perm(v_order.business_id, 'orders.take')
             or public.has_perm(v_order.business_id, 'kitchen.use')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_status is null or p_status not in ('pending', 'in_production', 'ready') then
    raise exception 'Unknown status' using hint = 'invalid';
  end if;
  select * into v_order from public.advance_orders where id = p_order_id for update;
  if v_order.status in ('delivered', 'cancelled') then
    raise exception 'This order is already %', case v_order.status when 'delivered' then 'billed' else 'cancelled' end
      using hint = 'order_closed';
  end if;
  if v_order.status = p_status then
    return;
  end if;
  update public.advance_orders set status = p_status, updated_by = v_user where id = v_order.id;
  perform public.advance_log(v_order, v_user,
    case p_status when 'in_production' then 'Started making it' when 'ready' then 'Marked ready' else 'Moved back to pending' end);
end;
$$;

-- ── Refund part of an advance (order stays) ─────────────────────────────────
-- For an advance bigger than the final bill, or a partial refund on request.
-- p: {amount_paise, mode, reference?, reason?, client_uuid}. Returns {vouchers: [...]}.
create or replace function public.refund_advance(p_order_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.advance_orders;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_amount bigint;
  v_out jsonb;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or not public.has_perm(v_order.business_id, 'sales.credit_note') or not public.can_access_outlet(v_order.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('refund_advance:' || v_client::text, 0));
  select * into v_order from public.advance_orders where id = p_order_id for update;
  begin
    v_amount := (p ->> 'amount_paise')::bigint;
  exception when others then
    raise exception 'Enter the amount' using hint = 'invalid';
  end;
  if not exists (select 1 from public.advance_vouchers where client_uuid = v_client) then
    if v_order.status = 'cancelled' then
      raise exception 'This order is cancelled' using hint = 'order_closed';
    end if;
  end if;
  v_out := public.advance_refund_internal(v_order.id, v_amount, p ->> 'mode', p ->> 'reference', v_client, v_user,
                                          p ->> 'reason');
  if jsonb_array_length(v_out) > 0 and not exists (
    select 1 from public.advance_order_changes c
    where c.order_id = v_order.id and c.summary like '%' || (v_out -> 0 ->> 'voucher_number') || '%'
  ) then
    perform public.advance_log(v_order, v_user,
      format('Refunded %s by %s (%s)', public.advance_rupees(v_amount), p ->> 'mode',
             (select string_agg(x ->> 'voucher_number', ', ') from jsonb_array_elements(v_out) x)));
    perform public.write_audit(v_order.business_id, v_user, 'advance.refunded', 'advance_orders', v_order.id, null,
      jsonb_build_object('order_no', v_order.order_no, 'amount_paise', v_amount, 'mode', p ->> 'mode', 'vouchers', v_out));
  end if;
  return jsonb_build_object('vouchers', v_out);
end;
$$;

-- ── Cancel an order ─────────────────────────────────────────────────────────
-- p: {refund_paise, mode?, reference?, reason, client_uuid}. Refunds refund_paise on
-- refund voucher(s); the rest of the advance is kept by the shop (recorded as
-- 'kept' so it is never counted as available again). GST: a refund voucher
-- reverses the tax on what goes back; tax on a kept service advance stays paid.
-- Returns {refunded_paise, kept_paise, vouchers}.
create or replace function public.cancel_advance_order(p_order_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.advance_orders;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_refund bigint;
  v_available bigint;
  v_kept bigint;
  v_out jsonb := '[]'::jsonb;
  v_r record;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or not public.can_access_outlet(v_order.outlet_id)
     or not (public.has_perm(v_order.business_id, 'sales.create')
             or (v_order.kind = 'booking' and public.has_perm(v_order.business_id, 'orders.take'))) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('cancel_advance_order:' || v_order.id::text, 0));
  select * into v_order from public.advance_orders where id = p_order_id for update;
  if v_order.status = 'cancelled' then
    raise exception 'This order is already cancelled' using hint = 'already_cancelled';
  end if;
  if v_order.status = 'delivered' then
    raise exception 'This order is billed. Cancel the bill in Sales first.' using hint = 'order_closed';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Give a reason (at least 3 letters)' using hint = 'reason_required';
  end if;
  begin
    v_refund := coalesce(nullif(p ->> 'refund_paise', '')::bigint, 0);
  exception when others then
    raise exception 'Enter the amount to give back' using hint = 'invalid';
  end;

  v_available := public.advance_available(v_order.id);
  if v_available > 0 and not public.has_perm(v_order.business_id, 'sales.credit_note') then
    raise exception 'Only someone who can give refunds can cancel an order with an advance. Ask a manager.'
      using errcode = '42501';
  end if;
  if v_refund < 0 or v_refund > v_available then
    raise exception 'You can give back at most %', public.advance_rupees(v_available) using hint = 'advance_short';
  end if;

  if v_refund > 0 then
    v_out := public.advance_refund_internal(v_order.id, v_refund, p ->> 'mode', p ->> 'reference', v_client, v_user, v_reason);
  end if;

  -- Whatever is left is kept, oldest receipt first.
  v_kept := 0;
  for v_r in select * from public.advance_receipts_left(v_order.id) l where l.left_paise > 0 loop
    insert into public.advance_adjustments (business_id, outlet_id, order_id, voucher_id, kind, amount_paise,
                                            taxable_paise, cgst_paise, sgst_paise, igst_paise, adjusted_on, created_by)
    values (v_order.business_id, v_order.outlet_id, v_order.id, v_r.voucher_id, 'kept', v_r.left_paise,
            v_r.taxable_paise, v_r.cgst_paise, v_r.sgst_paise, v_r.igst_paise, public.ist_today(), v_user);
    v_kept := v_kept + v_r.left_paise;
  end loop;

  update public.advance_orders
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_user, cancel_reason = v_reason, updated_by = v_user
  where id = v_order.id;

  perform public.advance_log(v_order, v_user,
    'Cancelled: ' || v_reason
    || case when v_refund > 0 then format('. Refunded %s by %s', public.advance_rupees(v_refund), p ->> 'mode') else '' end
    || case when v_kept > 0 then format('. Kept %s', public.advance_rupees(v_kept)) else '' end);
  perform public.write_audit(v_order.business_id, v_user, 'advance.order_cancelled', 'advance_orders', v_order.id,
    jsonb_build_object('status', v_order.status),
    jsonb_build_object('status', 'cancelled', 'order_no', v_order.order_no, 'reason', v_reason,
                       'refund_paise', v_refund, 'kept_paise', v_kept, 'vouchers', v_out));
  return jsonb_build_object('refunded_paise', v_refund, 'kept_paise', v_kept, 'vouchers', v_out);
end;
$$;

-- ── Seat a booking: open its table order with the advance attached ──────────
-- Opens a dine-in order on the first free table of the booking (or without a
-- table), adds the booking's menu items (not sent to the kitchen yet) and links
-- the order, so its bill can use the advance. Returns {order_id, order_no, items_added}.
create or replace function public.seat_booking(p_order_id uuid, p_client_uuid uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_booking public.advance_orders;
  v_running public.orders;
  v_table uuid;
  v_has_tables boolean;
  v_opened jsonb;
  v_items jsonb;
  v_added boolean := false;
begin
  select * into v_booking from public.advance_orders where id = p_order_id;
  if not found or not public.has_perm(v_booking.business_id, 'orders.take') or not public.can_access_outlet(v_booking.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_booking.kind <> 'booking' then
    raise exception 'Only a booking can be seated' using hint = 'invalid';
  end if;
  select * into v_booking from public.advance_orders where id = p_order_id for update;
  if v_booking.status in ('delivered', 'cancelled') then
    raise exception 'This booking is already %', case v_booking.status when 'delivered' then 'billed' else 'cancelled' end
      using hint = 'order_closed';
  end if;

  -- Already seated: hand back the running order.
  if v_booking.restaurant_order_id is not null then
    select * into v_running from public.orders where id = v_booking.restaurant_order_id;
    if found and v_running.status in ('pending', 'open', 'billed') then
      return jsonb_build_object('order_id', v_running.id, 'order_no', v_running.order_no, 'items_added', false);
    end if;
  end if;

  v_has_tables := exists (select 1 from public.advance_order_tables where order_id = v_booking.id);
  select t.id into v_table
  from public.advance_order_tables bt
  join public.dining_tables t on t.id = bt.table_id
  where bt.order_id = v_booking.id and t.is_active
    and not exists (select 1 from public.orders o where o.table_id = t.id and o.status in ('pending', 'open', 'billed'))
  order by t.sort_order, t.name
  limit 1;
  if v_has_tables and v_table is null then
    raise exception 'The booked tables still have running orders. Free one of them first.' using hint = 'table_busy';
  end if;

  v_opened := public.open_order(jsonb_build_object(
    'client_uuid', p_client_uuid, 'outlet_id', v_booking.outlet_id, 'order_type', 'dine_in', 'channel', 'captain',
    'table_id', v_table, 'guests', case when v_booking.party_size is null then null else least(v_booking.party_size, 99) end, 'customer_id', v_booking.customer_id,
    'customer_name', v_booking.customer_name, 'customer_phone', v_booking.customer_phone,
    'note', left(format('Booking #%s', v_booking.order_no) || coalesce('. ' || v_booking.note, ''), 300)));

  -- The booked menu (a lunch package × guests). Anything that is not on the menu any more is skipped.
  select jsonb_agg(jsonb_build_object('product_id', i.product_id, 'quantity', i.quantity, 'note', left(i.note, 200))
                   order by i.line_no)
  into v_items
  from public.advance_order_items i
  where i.order_id = v_booking.id and i.product_id is not null;
  if v_items is not null and not exists (
    select 1 from public.order_items oi where oi.order_id = (v_opened ->> 'id')::uuid
  ) then
    begin
      perform public.add_order_items((v_opened ->> 'id')::uuid, v_items);
      v_added := true;
    exception when others then
      v_added := false;
    end;
  end if;

  update public.advance_orders
  set restaurant_order_id = (v_opened ->> 'id')::uuid, status = 'ready', updated_by = v_user
  where id = v_booking.id;
  perform public.advance_log(v_booking, v_user, format('Guests seated (order #%s)', v_opened ->> 'order_no'));
  perform public.write_audit(v_booking.business_id, v_user, 'advance.booking_seated', 'advance_orders', v_booking.id, null,
    jsonb_build_object('order_no', v_booking.order_no, 'restaurant_order_id', v_opened ->> 'id', 'table_id', v_table));
  return jsonb_build_object('order_id', (v_opened ->> 'id')::uuid, 'order_no', (v_opened ->> 'order_no')::integer,
                            'items_added', v_added);
end;
$$;

revoke execute on function public.save_advance_order(jsonb) from public, anon, authenticated;
revoke execute on function public.take_advance_payment(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.set_advance_order_status(uuid, text) from public, anon, authenticated;
revoke execute on function public.refund_advance(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.cancel_advance_order(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.seat_booking(uuid, uuid) from public, anon, authenticated;
grant execute on function public.save_advance_order(jsonb) to authenticated;
grant execute on function public.take_advance_payment(uuid, jsonb) to authenticated;
grant execute on function public.set_advance_order_status(uuid, text) to authenticated;
grant execute on function public.refund_advance(uuid, jsonb) to authenticated;
grant execute on function public.cancel_advance_order(uuid, jsonb) to authenticated;
grant execute on function public.seat_booking(uuid, uuid) to authenticated;

-- ── The advance as a payment on a bill ──────────────────────────────────────
-- Whatever path posts the bill (POS, table settle, the pre-order "Bill now"),
-- a sales_payments row with mode 'advance' must name a receipt voucher of this
-- business (same GSTIN) in `reference`. Its order's advance is used oldest
-- receipt first; using more than is left fails the whole bill.
create or replace function public.apply_advance_payment()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv public.sales_invoices;
  v_voucher public.advance_vouchers;
  v_order public.advance_orders;
  v_left bigint := new.amount_paise;
  v_r record;
  v_part bigint;
  v_tax record;
begin
  if new.mode <> 'advance' then
    return new;
  end if;
  if new.is_collection then
    raise exception 'An advance cannot be collected against an old bill' using hint = 'advance_invalid';
  end if;
  select * into v_inv from public.sales_invoices where id = new.invoice_id;
  select * into v_voucher from public.advance_vouchers v
  where v.business_id = new.business_id and v.kind = 'receipt'
    and v.voucher_number = upper(trim(coalesce(new.reference, '')))
    and coalesce(v.seller_gstin, '') = coalesce(v_inv.seller_gstin, '')
  order by v.created_at desc
  limit 1;
  if not found then
    raise exception 'Advance % was not found. Check the receipt number.', coalesce(new.reference, '(none)')
      using hint = 'advance_invalid';
  end if;

  select * into v_order from public.advance_orders where id = v_voucher.order_id for update;
  if v_order.status = 'cancelled' then
    raise exception 'The order of advance % is cancelled', v_voucher.voucher_number using hint = 'advance_invalid';
  end if;

  for v_r in select * from public.advance_receipts_left(v_order.id) l where l.left_paise > 0 loop
    exit when v_left <= 0;
    v_part := least(v_left, v_r.left_paise);
    select * into v_tax from public.advance_tax_portion(v_r.left_paise, v_r.taxable_paise, v_r.cgst_paise,
                                                        v_r.sgst_paise, v_r.igst_paise, v_part);
    insert into public.advance_adjustments (business_id, outlet_id, order_id, voucher_id, kind, invoice_id, payment_id,
                                            amount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise,
                                            adjusted_on, created_by)
    values (v_order.business_id, v_inv.outlet_id, v_order.id, v_r.voucher_id, 'invoice', new.invoice_id, new.id,
            v_part, v_tax.taxable_paise, v_tax.cgst_paise, v_tax.sgst_paise, v_tax.igst_paise,
            coalesce(v_inv.invoice_date, new.received_on), new.created_by);
    v_left := v_left - v_part;
  end loop;
  if v_left > 0 then
    raise exception 'Only % of advance % is left to use', public.advance_rupees(new.amount_paise - v_left),
      v_voucher.voucher_number using hint = 'advance_short';
  end if;

  update public.advance_orders
  set status = 'delivered', invoice_id = new.invoice_id, delivered_at = now(), updated_by = new.created_by
  where id = v_order.id;
  perform public.advance_log(v_order, new.created_by,
    format('Billed on %s; advance %s used', v_inv.invoice_number, public.advance_rupees(new.amount_paise)));
  return new;
end;
$$;

create trigger sales_payments_apply_advance after insert on public.sales_payments
  for each row when (new.mode = 'advance') execute function public.apply_advance_payment();

-- A cancelled bill gives its advance back to the order (the order is ready to bill again).
create or replace function public.reverse_advance_on_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.advance_orders;
begin
  if new.status <> 'cancelled' or old.status = 'cancelled' then
    return new;
  end if;
  update public.advance_adjustments
  set reversed_at = now(), reversed_on = public.ist_today()
  where invoice_id = new.id and reversed_at is null;
  if not found then
    return new;
  end if;
  for v_order in select * from public.advance_orders where invoice_id = new.id and status = 'delivered' loop
    update public.advance_orders set status = 'ready', invoice_id = null, delivered_at = null, updated_by = new.cancelled_by
    where id = v_order.id;
    perform public.advance_log(v_order, new.cancelled_by,
      format('Bill %s cancelled; the advance can be used again', new.invoice_number));
  end loop;
  return new;
end;
$$;

create trigger sales_invoices_reverse_advance after update of status on public.sales_invoices
  for each row execute function public.reverse_advance_on_cancel();

revoke execute on function public.apply_advance_payment() from public, anon, authenticated;
revoke execute on function public.reverse_advance_on_cancel() from public, anon, authenticated;

-- ── Reporting views (RLS of the tables applies: security_invoker) ───────────

-- Every advance event with its tax, for GSTR-1 Tables 11A / 11B and the books.
--   received              receipt voucher (+)           → 11A, month of voucher_date
--   refunded              refund voucher (−)            → reduces 11A (an earlier month's: amendment)
--   adjusted              advance used on a bill (+)     → 11B, month of the bill
--   adjustment_reversed   that bill was cancelled (−)    → reduces 11B
--   kept                  kept on cancellation (+)       → not in 11B (no invoice); see the advances report
create view public.advance_gst_register with (security_invoker = true) as
select v.business_id, v.outlet_id, v.seller_gstin, v.order_id, v.id as voucher_id, null::uuid as invoice_id,
       case v.kind when 'receipt' then 'received' else 'refunded' end as event,
       v.voucher_date as event_date, to_char(v.voucher_date, 'YYYY-MM') as month,
       public.financial_year(v.voucher_date) as financial_year,
       v.voucher_number as document_number, null::text as invoice_number,
       v.place_of_supply_state, v.is_inter_state, v.supply_kind, v.gst_rate,
       case v.kind when 'receipt' then 1 else -1 end * v.amount_paise as amount_paise,
       case v.kind when 'receipt' then 1 else -1 end * v.taxable_paise as taxable_paise,
       case v.kind when 'receipt' then 1 else -1 end * v.cgst_paise as cgst_paise,
       case v.kind when 'receipt' then 1 else -1 end * v.sgst_paise as sgst_paise,
       case v.kind when 'receipt' then 1 else -1 end * v.igst_paise as igst_paise
from public.advance_vouchers v
union all
select a.business_id, a.outlet_id, r.seller_gstin, a.order_id, a.voucher_id, a.invoice_id,
       case a.kind when 'invoice' then 'adjusted' else 'kept' end,
       a.adjusted_on, to_char(a.adjusted_on, 'YYYY-MM'), public.financial_year(a.adjusted_on),
       r.voucher_number, i.invoice_number,
       r.place_of_supply_state, r.is_inter_state, r.supply_kind, r.gst_rate,
       a.amount_paise, a.taxable_paise, a.cgst_paise, a.sgst_paise, a.igst_paise
from public.advance_adjustments a
join public.advance_vouchers r on r.id = a.voucher_id
left join public.sales_invoices i on i.id = a.invoice_id
union all
select a.business_id, a.outlet_id, r.seller_gstin, a.order_id, a.voucher_id, a.invoice_id,
       'adjustment_reversed',
       a.reversed_on, to_char(a.reversed_on, 'YYYY-MM'), public.financial_year(a.reversed_on),
       r.voucher_number, i.invoice_number,
       r.place_of_supply_state, r.is_inter_state, r.supply_kind, r.gst_rate,
       -a.amount_paise, -a.taxable_paise, -a.cgst_paise, -a.sgst_paise, -a.igst_paise
from public.advance_adjustments a
join public.advance_vouchers r on r.id = a.voucher_id
left join public.sales_invoices i on i.id = a.invoice_id
where a.reversed_at is not null;

-- Money in and out on vouchers, for cash shifts and day close: + received, − refunded.
create view public.advance_money_movements with (security_invoker = true) as
select v.id as voucher_id, v.business_id, v.outlet_id, v.order_id, v.kind, v.voucher_number, v.voucher_date,
       v.created_at, v.created_by, v.mode, v.reference,
       case v.kind when 'receipt' then v.amount_paise else -v.amount_paise end as amount_paise
from public.advance_vouchers v;

revoke all on public.advance_gst_register, public.advance_money_movements from public, anon, authenticated;
grant select on public.advance_gst_register, public.advance_money_movements to authenticated, service_role;

-- ── Design photos ───────────────────────────────────────────────────────────
-- Path: order-photos/{business_id}/{order client_uuid}/{file}. The photo is
-- uploaded before the order is saved, so the path uses the order's request id.

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values
  ('order-photos', 'order-photos', false, 5242880, array['image/png', 'image/jpeg', 'image/webp'])
on conflict (id) do update
  set public = excluded.public,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

create policy sethly_order_photos_select on storage.objects for select to authenticated
  using (bucket_id = 'order-photos' and public.can_see_advances_of(public.storage_business_id(name)));
create policy sethly_order_photos_insert on storage.objects for insert to authenticated
  with check (
    bucket_id = 'order-photos'
    and (public.has_perm(public.storage_business_id(name), 'sales.create')
         or public.has_perm(public.storage_business_id(name), 'orders.take'))
  );
create policy sethly_order_photos_delete on storage.objects for delete to authenticated
  using (bucket_id = 'order-photos' and public.has_perm(public.storage_business_id(name), 'sales.create'));
