-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Online channels, wave 2: marketplaces for shops, "refunded by the
-- app", payouts that book the app's fees / GST / TDS / TCS, and a payout check
-- that nets credit notes and cancelled bills
-- ════════════════════════════════════════════════════════════════════════════
-- Additive only: new columns (defaulted / nullable), new tables, new functions
-- and triggers. Three functions of 20261219090000_channels.sql (channels
-- builder) are re-created with the same signatures and the same output keys,
-- plus new keys: channel_orders_for_payout, save_channel_payout and
-- channel_brand_sales. post_sales_invoice, create_credit_note and the purchase
-- functions are NOT touched: they are called as they are.
--
-- 1. Channel kinds. sales_channels.kind:
--      food_app     Swiggy / Zomato / ONDC food: restaurant service, the app pays
--                   the GST u/s 9(5) (unchanged behaviour, the default).
--      marketplace  Amazon / Flipkart / ONDC for a shop: the shop charges GST
--                   (IGST when the goods go to another state) and the operator
--                   collects TCS u/s 52 (tcs_percent, 0.5 %).
--    tds_percent: income-tax TDS u/s 194-O the app keeps (0.1 %, 1 % or more
--    without PAN). fees_itc: the GST on the app's fees can be claimed (a shop:
--    yes; a restaurant charging 5 % without ITC: no, it is a cost).
--
-- 2. A marketplace order billed on the billing screen. The sale payload's meta
--    names it ({"channel_id", "channel_order_ref"}); the bill is stamped with the
--    channel, its order number and the operator (trigger below, after the meta
--    seam of 20261221000000). The same order number cannot be billed twice. The
--    bill is paid with mode 'channel' ("Paid on Amazon": owed by the app, not
--    money received that day); that mode is refused on any other bill.
--
-- 3. A marketplace order cancelled before it was billed ("out of stock"):
--    channel_cancelled_orders keeps the order number and the reason. No bill,
--    no GST.
--
-- 4. "Refunded by the app": refund_channel_bill issues the credit note through
--    create_credit_note with refund mode 'channel' (the app refunded the buyer
--    and takes it back from its payout: no money leaves the shop). Food is not
--    put back (its cost stays); goods go back to stock only when they came back
--    in good condition; damaged goods stay out of sellable stock and a claim
--    against the app / courier can be kept open (channel_refunds).
--
-- 5. Payouts. New deduction fields (shipping and penalties, each with its GST).
--    save_channel_payout can book the fees: one posted purchase bill from the
--    app (vendor = the app, its GSTIN), one line per fee with its GST, the GST
--    claimable or not as the channel says (purchase_bill_items.itc_eligible), and
--    marked paid "taken from the payout". GSTR-3B then shows that GST in 4(A)(5)
--    (and reverses it in 4(B)(1) when it cannot be claimed). TDS and TCS stay on
--    the payout as amounts to claim (income-tax return / GST cash ledger).
--
-- 6. The payout check (channel_orders_for_payout) nets credit notes, shows
--    cancelled bills and cancelled orders as "cancelled", app refunds as
--    "refunded", and lists marketplace bills made on the billing screen.
--    Sales by app (channel_brand_sales) nets credit notes and adds what the
--    payouts paid and kept.
--
-- 7. GSTR-1 table 14: gst_eco_details returns (a) supplies through an operator
--    who collects TCS u/s 52 (our taxed lines on channel bills, by the
--    operator's GSTIN, net of credit notes) and (b) the 9(5) part of each bill,
--    so the B2CL threshold and the invoice value use only what the shop itself
--    supplies (lib/gst-return/eco.ts).
--
-- Permissions: no new ones. sales.create enters a marketplace order or its
-- cancellation; sales.credit_note records an app refund; reports.view checks
-- payouts and claims; booking the fees also needs purchases.create and
-- purchases.post (checked by save_purchase_bill / post_purchase_bill).

-- ── 1. Channel kinds and rates ──────────────────────────────────────────────

alter table public.sales_channels
  add column if not exists kind text not null default 'food_app',
  add column if not exists tcs_percent numeric(4,2) not null default 0,
  add column if not exists tds_percent numeric(4,2) not null default 0.1,
  add column if not exists fees_itc boolean not null default false,
  -- The supplier record its fee bills are booked against (filled by the first booking).
  add column if not exists vendor_id uuid references public.vendors (id) on delete set null;

alter table public.sales_channels
  add constraint sales_channels_kind_check check (kind in ('food_app', 'marketplace')),
  add constraint sales_channels_tcs_check check (tcs_percent between 0 and 5),
  add constraint sales_channels_tds_check check (tds_percent between 0 and 5);

create index if not exists sales_channels_vendor_idx on public.sales_channels (vendor_id) where vendor_id is not null;

create or replace function public.guard_sales_channel_vendor()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.vendor_id is not null and not exists (
    select 1 from public.vendors v where v.id = new.vendor_id and v.business_id = new.business_id
  ) then
    raise exception 'Supplier does not belong to this business';
  end if;
  return new;
end;
$$;

create trigger sales_channels_guard_vendor before insert or update of vendor_id, business_id on public.sales_channels
  for each row execute function public.guard_sales_channel_vendor();

-- ── 2. Payout fields ────────────────────────────────────────────────────────

alter table public.channel_payouts
  add column if not exists shipping_paise      bigint not null default 0,
  add column if not exists shipping_gst_paise  bigint not null default 0,
  add column if not exists penalty_paise       bigint not null default 0,
  add column if not exists penalty_gst_paise   bigint not null default 0,
  -- The app's own invoice number for its fees (on its statement), if it gives one.
  add column if not exists fee_invoice_number  text,
  -- The purchase bill the fees were booked as (null: not booked).
  add column if not exists fee_bill_id         uuid references public.purchase_bills (id) on delete set null;

alter table public.channel_payouts
  add constraint channel_payouts_shipping_check check (shipping_paise >= 0 and shipping_gst_paise >= 0),
  add constraint channel_payouts_penalty_check check (penalty_paise >= 0 and penalty_gst_paise >= 0),
  add constraint channel_payouts_fee_invoice_check check (fee_invoice_number is null or length(fee_invoice_number) between 1 and 16);

create index if not exists channel_payouts_fee_bill_idx on public.channel_payouts (fee_bill_id) where fee_bill_id is not null;

-- ── 3. Orders cancelled before billing ──────────────────────────────────────

create table public.channel_cancelled_orders (
  id                 uuid primary key default gen_random_uuid(),
  business_id        uuid not null references public.businesses (id) on delete cascade,
  outlet_id          uuid not null references public.outlets (id) on delete restrict,
  channel_id         uuid not null references public.sales_channels (id) on delete restrict,
  channel_order_ref  text not null check (channel_order_ref ~ '^[A-Za-z0-9#/_-]{1,40}$'),
  reason             text not null check (reason in ('out_of_stock', 'customer', 'price', 'other')),
  note               text check (note is null or length(note) <= 200),
  -- What the order asked for: [{product_id, name, quantity}].
  items              jsonb not null default '[]'::jsonb check (jsonb_typeof(items) = 'array'),
  order_date         date not null default public.ist_today(),
  created_by         uuid references auth.users (id) on delete set null,
  created_at         timestamptz not null default now()
);

create unique index channel_cancelled_orders_ref_uniq on public.channel_cancelled_orders (channel_id, upper(channel_order_ref));
create index channel_cancelled_orders_business_idx on public.channel_cancelled_orders (business_id, order_date desc);
create index channel_cancelled_orders_outlet_idx on public.channel_cancelled_orders (outlet_id);

-- ── 4. App refunds and claims ───────────────────────────────────────────────

create table public.channel_refunds (
  id                 uuid primary key default gen_random_uuid(),
  business_id        uuid not null references public.businesses (id) on delete cascade,
  channel_id         uuid not null references public.sales_channels (id) on delete restrict,
  invoice_id         uuid not null references public.sales_invoices (id) on delete restrict,
  credit_note_id     uuid not null unique references public.credit_notes (id) on delete restrict,
  -- restocked: back on the shelf · damaged: kept out of sellable stock · not_returned: food, nothing came back.
  condition          text not null check (condition in ('restocked', 'damaged', 'not_returned')),
  -- Claimed from the app or the courier (a damaged return, a refund the shop disputes).
  claim_paise        bigint not null default 0 check (claim_paise between 0 and 10000000000),
  claim_status       text not null default 'none' check (claim_status in ('none', 'open', 'paid', 'refused')),
  claim_paid_paise   bigint not null default 0 check (claim_paid_paise between 0 and 10000000000),
  claim_note         text check (claim_note is null or length(claim_note) <= 300),
  claim_closed_at    timestamptz,
  claim_closed_by    uuid references auth.users (id) on delete set null,
  created_by         uuid references auth.users (id) on delete set null,
  created_at         timestamptz not null default now(),
  updated_at         timestamptz not null default now(),
  constraint channel_refunds_claim_open check (claim_status = 'none' or claim_paise > 0)
);

create index channel_refunds_business_idx on public.channel_refunds (business_id, created_at desc);
create index channel_refunds_channel_idx on public.channel_refunds (channel_id);
create index channel_refunds_invoice_idx on public.channel_refunds (invoice_id);
create index channel_refunds_closed_by_idx on public.channel_refunds (claim_closed_by) where claim_closed_by is not null;
create trigger channel_refunds_set_updated_at before update on public.channel_refunds
  for each row execute function public.set_updated_at();

-- ── 5. A marketplace bill: stamped from the sale's meta ─────────────────────
-- Fires after sales_invoices_apply_meta (meta is on the row) and after
-- sales_invoices_stamp_channel (an app order from the Orders screen keeps its
-- own stamp): triggers of the same kind fire in name order.

create or replace function public.stamp_invoice_channel_meta()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_channel public.sales_channels;
  v_id uuid;
  v_ref text;
  v_taken text;
begin
  if new.sales_channel_id is not null or new.meta is null or jsonb_typeof(new.meta) <> 'object'
     or nullif(new.meta ->> 'channel_id', '') is null then
    return new;
  end if;
  begin
    v_id := (new.meta ->> 'channel_id')::uuid;
  exception when invalid_text_representation then
    raise exception 'Pick the marketplace again' using hint = 'channel_invalid';
  end;
  select * into v_channel from public.sales_channels where id = v_id and business_id = new.business_id;
  if not found then
    raise exception 'That marketplace does not belong to this business' using hint = 'channel_invalid';
  end if;
  if v_channel.kind <> 'marketplace' then
    raise exception '% orders are entered on the Orders screen', v_channel.name using hint = 'channel_invalid';
  end if;
  if not v_channel.is_active then
    raise exception '% is switched off. Turn it on in Online orders.', v_channel.name using hint = 'channel_invalid';
  end if;
  v_ref := nullif(regexp_replace(regexp_replace(coalesce(new.meta ->> 'channel_order_ref', ''), '\s', '', 'g'), '^#+', ''), '');
  if v_ref is null or v_ref !~ '^[A-Za-z0-9#/_-]{1,40}$' then
    raise exception 'Type the % order number as it shows there (letters and digits, up to 40)', v_channel.name
      using hint = 'invalid';
  end if;

  -- Two counters billing the same marketplace order at once: one of them waits, then is refused.
  perform pg_advisory_xact_lock(hashtextextended('channel_bill:' || v_channel.id::text || ':' || upper(v_ref), 0));
  select s.invoice_number into v_taken
  from public.sales_invoices s
  where s.sales_channel_id = v_channel.id and upper(s.channel_order_ref) = upper(v_ref) and s.status = 'posted'
  limit 1;
  if found then
    raise exception '% order % is already billed (%)', v_channel.name, v_ref, v_taken using hint = 'channel_ref_taken';
  end if;
  if exists (
    select 1 from public.channel_cancelled_orders c where c.channel_id = v_channel.id and upper(c.channel_order_ref) = upper(v_ref)
  ) then
    raise exception '% order % was recorded as cancelled, so it cannot be billed', v_channel.name, v_ref
      using hint = 'channel_ref_taken';
  end if;

  new.sales_channel_id := v_channel.id;
  new.channel_name := v_channel.name;
  new.channel_order_ref := v_ref;
  new.operator_gstin := v_channel.operator_gstin;
  new.operator_name := coalesce(v_channel.operator_name, v_channel.name);
  return new;
end;
$$;

create trigger sales_invoices_stamp_channel_meta before insert on public.sales_invoices
  for each row execute function public.stamp_invoice_channel_meta();

-- "Paid on the app" only on a bill that came through an app.
create or replace function public.guard_channel_payment()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if not exists (
    select 1 from public.sales_invoices s
    where s.id = new.invoice_id and s.business_id = new.business_id and s.sales_channel_id is not null
  ) then
    raise exception '"Paid on the app" is only for an order that came through an app or a marketplace'
      using hint = 'invalid';
  end if;
  return new;
end;
$$;

create trigger sales_payments_guard_channel before insert on public.sales_payments
  for each row when (new.mode = 'channel') execute function public.guard_channel_payment();

-- refund_channel_bill asks create_credit_note for a bank refund, then this
-- turns it into "refunded by the app" for that bill only (a transaction-local flag).
create or replace function public.apply_channel_refund_mode()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.refund_paise > 0
     and coalesce(current_setting('sethly.channel_refund', true), '') = new.invoice_id::text then
    new.refund_mode := 'channel';
  end if;
  return new;
end;
$$;

create trigger credit_notes_channel_refund_mode before insert on public.credit_notes
  for each row execute function public.apply_channel_refund_mode();

revoke execute on function public.guard_sales_channel_vendor() from public, anon, authenticated;
revoke execute on function public.stamp_invoice_channel_meta() from public, anon, authenticated;
revoke execute on function public.guard_channel_payment() from public, anon, authenticated;
revoke execute on function public.apply_channel_refund_mode() from public, anon, authenticated;

-- ── 6. Record a marketplace order cancelled before billing ──────────────────
-- p = {outlet_id, channel_id, channel_order_ref, reason, note?, items?: [{product_id?, name, quantity}]}
-- The same order number again returns the row already there.
create or replace function public.record_channel_order_cancel(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_channel public.sales_channels;
  v_ref text := nullif(regexp_replace(regexp_replace(coalesce(p ->> 'channel_order_ref', ''), '\s', '', 'g'), '^#+', ''), '');
  v_reason text := coalesce(nullif(p ->> 'reason', ''), 'out_of_stock');
  v_items jsonb;
  v_taken text;
  v_id uuid;
begin
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'sales.create') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_channel from public.sales_channels
  where id = nullif(p ->> 'channel_id', '')::uuid and business_id = v_outlet.business_id;
  if not found then
    raise exception 'Pick the marketplace' using hint = 'channel_invalid';
  end if;
  if v_ref is null or v_ref !~ '^[A-Za-z0-9#/_-]{1,40}$' then
    raise exception 'Type the % order number as it shows there (letters and digits, up to 40)', v_channel.name
      using hint = 'invalid';
  end if;
  if v_reason not in ('out_of_stock', 'customer', 'price', 'other') then
    raise exception 'Pick why the order was cancelled' using hint = 'invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('channel_bill:' || v_channel.id::text || ':' || upper(v_ref), 0));
  select c.id into v_id from public.channel_cancelled_orders c
  where c.channel_id = v_channel.id and upper(c.channel_order_ref) = upper(v_ref);
  if found then
    return v_id;
  end if;
  select s.invoice_number into v_taken from public.sales_invoices s
  where s.sales_channel_id = v_channel.id and upper(s.channel_order_ref) = upper(v_ref) and s.status = 'posted'
  limit 1;
  if found then
    raise exception '% order % is already billed (%). Cancel that bill or record a refund on it instead.',
      v_channel.name, v_ref, v_taken using hint = 'channel_ref_taken';
  end if;

  select coalesce(jsonb_agg(jsonb_build_object(
           'product_id', (select pr.id from public.products pr
                          where pr.id = case when (x.i ->> 'product_id') ~ '^[0-9a-fA-F-]{36}$' then (x.i ->> 'product_id')::uuid end
                            and pr.business_id = v_outlet.business_id),
           'name', left(coalesce(nullif(trim(x.i ->> 'name'), ''), 'Item'), 120),
           'quantity', case when (x.i ->> 'quantity') ~ '^[0-9]+(\.[0-9]{1,3})?$' then (x.i ->> 'quantity')::numeric else 1 end)
           order by x.n), '[]'::jsonb)
  into v_items
  from jsonb_array_elements(case when jsonb_typeof(p -> 'items') = 'array' then p -> 'items' else '[]'::jsonb end)
       with ordinality as x (i, n)
  where x.n <= 100 and jsonb_typeof(x.i) = 'object';

  insert into public.channel_cancelled_orders (business_id, outlet_id, channel_id, channel_order_ref, reason, note, items, created_by)
  values (v_outlet.business_id, v_outlet.id, v_channel.id, v_ref, v_reason, nullif(left(trim(coalesce(p ->> 'note', '')), 200), ''),
          v_items, v_user)
  returning id into v_id;

  perform public.write_audit(v_outlet.business_id, v_user, 'channel.order_cancelled', 'channel_cancelled_orders', v_id, null,
    jsonb_build_object('channel', v_channel.name, 'channel_order_ref', v_ref, 'reason', v_reason, 'items', v_items));
  return v_id;
end;
$$;

-- ── 7. "Refunded by the app" ────────────────────────────────────────────────
-- p = {invoice_id, condition: restocked | damaged | not_returned, reason?,
--      items?: [{invoice_item_id, quantity}] (default: everything not yet returned), claim_paise?}
-- Returns {credit_note_id, credit_note_number, refund_id, total_paise}.
create or replace function public.refund_channel_bill(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_inv public.sales_invoices;
  v_condition text := coalesce(nullif(p ->> 'condition', ''), 'not_returned');
  v_reason text;
  v_items jsonb;
  v_claim bigint := coalesce(nullif(p ->> 'claim_paise', '')::bigint, 0);
  v_note uuid;
  v_note_row public.credit_notes;
  v_id uuid;
begin
  select * into v_inv from public.sales_invoices where id = nullif(p ->> 'invoice_id', '')::uuid;
  if not found or not public.has_perm(v_inv.business_id, 'sales.credit_note') or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_inv.sales_channel_id is null then
    raise exception 'This bill did not come through an app or a marketplace' using hint = 'invalid';
  end if;
  if v_inv.status <> 'posted' then
    raise exception 'This bill is cancelled' using hint = 'invalid';
  end if;
  if v_condition not in ('restocked', 'damaged', 'not_returned') then
    raise exception 'Say what came back' using hint = 'invalid';
  end if;
  if v_claim < 0 or v_claim > 10000000000 then
    raise exception 'Enter the claim in rupees' using hint = 'invalid';
  end if;
  v_reason := left(coalesce(nullif(trim(p ->> 'reason'), ''),
                            format('Refunded by %s to the customer', coalesce(v_inv.channel_name, 'the app'))), 200);
  if length(v_reason) < 3 then
    raise exception 'Give a reason (at least 3 letters)' using hint = 'invalid';
  end if;

  if jsonb_typeof(p -> 'items') = 'array' and jsonb_array_length(p -> 'items') > 0 then
    v_items := p -> 'items';
  else
    select coalesce(jsonb_agg(jsonb_build_object('invoice_item_id', i.id, 'quantity', i.quantity - coalesce(r.qty, 0)) order by i.line_no), '[]'::jsonb)
    into v_items
    from public.sales_invoice_items i
    left join lateral (select sum(c.quantity) as qty from public.credit_note_items c where c.invoice_item_id = i.id) r on true
    where i.invoice_id = v_inv.id and i.quantity - coalesce(r.qty, 0) > 0;
    if jsonb_array_length(v_items) = 0 then
      raise exception 'Everything on this bill has already been returned' using hint = 'invalid';
    end if;
  end if;

  -- create_credit_note checks the permission again, numbers the note, puts goods
  -- back only when asked, and refuses more than is left on each line.
  perform set_config('sethly.channel_refund', v_inv.id::text, true);
  v_note := public.create_credit_note(v_inv.id, v_items, v_reason, v_condition = 'restocked', 'bank_transfer');
  perform set_config('sethly.channel_refund', '', true);
  select * into v_note_row from public.credit_notes where id = v_note;

  insert into public.channel_refunds (business_id, channel_id, invoice_id, credit_note_id, condition, claim_paise,
                                      claim_status, created_by)
  values (v_inv.business_id, v_inv.sales_channel_id, v_inv.id, v_note, v_condition, v_claim,
          case when v_claim > 0 then 'open' else 'none' end, v_user)
  returning id into v_id;

  perform public.write_audit(v_inv.business_id, v_user, 'channel.refunded_by_app', 'channel_refunds', v_id, null,
    jsonb_build_object('invoice_number', v_inv.invoice_number, 'channel', v_inv.channel_name,
                       'channel_order_ref', v_inv.channel_order_ref, 'credit_note_number', v_note_row.credit_note_number,
                       'total_paise', v_note_row.total_paise, 'condition', v_condition, 'claim_paise', v_claim));
  return jsonb_build_object('credit_note_id', v_note, 'credit_note_number', v_note_row.credit_note_number,
                            'refund_id', v_id, 'total_paise', v_note_row.total_paise);
end;
$$;

-- A claim against the app / courier: paid (with what came), refused, or open again.
create or replace function public.settle_channel_claim(p_refund_id uuid, p_status text, p_paid_paise bigint, p_note text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_row public.channel_refunds;
begin
  select * into v_row from public.channel_refunds where id = p_refund_id for update;
  if not found or not (public.has_perm(v_row.business_id, 'reports.view') or public.has_perm(v_row.business_id, 'sales.credit_note')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_row.claim_paise <= 0 then
    raise exception 'No claim was raised for this return' using hint = 'invalid';
  end if;
  if p_status is null or p_status not in ('open', 'paid', 'refused') then
    raise exception 'Say what happened to the claim' using hint = 'invalid';
  end if;
  if p_status = 'paid' and (p_paid_paise is null or p_paid_paise <= 0 or p_paid_paise > 10000000000) then
    raise exception 'Enter what was paid on the claim' using hint = 'invalid';
  end if;
  update public.channel_refunds
  set claim_status = p_status,
      claim_paid_paise = case when p_status = 'paid' then p_paid_paise else 0 end,
      claim_note = nullif(left(trim(coalesce(p_note, '')), 300), ''),
      claim_closed_at = case when p_status = 'open' then null else now() end,
      claim_closed_by = case when p_status = 'open' then null else v_user end
  where id = v_row.id;
  perform public.write_audit(v_row.business_id, v_user, 'channel.claim_closed', 'channel_refunds', v_row.id,
    jsonb_build_object('claim_status', v_row.claim_status, 'claim_paid_paise', v_row.claim_paid_paise),
    jsonb_build_object('claim_status', p_status, 'claim_paid_paise', case when p_status = 'paid' then p_paid_paise else 0 end));
end;
$$;

-- ── 8. The payout check: our orders and bills for a period ──────────────────
-- Same signature and keys as 20261219090000, plus: invoice_id, invoice_number,
-- billed_paise, credited_paise, app_refunded_paise, taxable_paise, kind.
-- total_paise is now net of credit notes; status: settled | cancelled | refunded.
-- Rows: (1) orders from the Orders screen (restaurant app orders), (2) bills made
-- on the billing screen for a marketplace order, (3) marketplace orders cancelled
-- before billing.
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
    select jsonb_agg(x.r order by x.d, x.no nulls last, x.ref)
    from (
      select o.order_date as d, o.order_no::bigint as no, o.channel_order_ref as ref,
             jsonb_build_object(
               'kind', 'order', 'order_id', o.id, 'order_no', o.order_no,
               'invoice_id', b.first_invoice, 'invoice_number', b.first_number,
               'order_date', o.order_date, 'outlet_id', o.outlet_id, 'channel_order_ref', o.channel_order_ref,
               'status', case when o.status = 'cancelled' or (b.posted = 0 and b.cancelled > 0) then 'cancelled'
                              when b.billed - b.credited <= 0 and b.app_refunded > 0 then 'refunded'
                              else 'settled' end,
               'total_paise', b.billed - b.credited,
               'billed_paise', b.billed, 'credited_paise', b.credited, 'app_refunded_paise', b.app_refunded,
               'taxable_paise', b.taxable - b.credited_taxable,
               'expected_compensation_paise', coalesce(o.expected_compensation_paise, 0),
               'cancel_reason', coalesce(o.cancel_reason, b.cancel_reason)) as r
      from public.orders o
      cross join lateral (
        select coalesce(sum(s.total_paise) filter (where s.status = 'posted'), 0)::bigint as billed,
               coalesce(sum(s.taxable_paise) filter (where s.status = 'posted'), 0)::bigint as taxable,
               count(*) filter (where s.status = 'posted') as posted,
               count(*) filter (where s.status = 'cancelled') as cancelled,
               coalesce(sum(cn.total) filter (where s.status = 'posted'), 0)::bigint as credited,
               coalesce(sum(cn.taxable) filter (where s.status = 'posted'), 0)::bigint as credited_taxable,
               coalesce(sum(cn.app) filter (where s.status = 'posted'), 0)::bigint as app_refunded,
               (array_agg(s.id order by s.status = 'cancelled', s.created_at))[1] as first_invoice,
               (array_agg(s.invoice_number order by s.status = 'cancelled', s.created_at))[1] as first_number,
               max(s.cancel_reason) as cancel_reason
        from public.order_bills ob
        join public.sales_invoices s on s.id = ob.invoice_id
        left join lateral (
          select sum(c.total_paise) as total, sum(c.taxable_paise) as taxable,
                 sum(c.total_paise) filter (where c.refund_mode = 'channel') as app
          from public.credit_notes c where c.invoice_id = s.id
        ) cn on true
        where ob.order_id = o.id
      ) b
      where o.business_id = v_channel.business_id and o.sales_channel_id = v_channel.id
        and o.order_date between p_from and p_to
        and (p_outlet_id is null or o.outlet_id = p_outlet_id)
        and public.can_access_outlet_of(v_channel.business_id, o.outlet_id)
        and o.status in ('settled', 'cancelled')
      union all
      select s.invoice_date, null::bigint, s.channel_order_ref,
             jsonb_build_object(
               'kind', 'bill', 'order_id', null, 'order_no', null,
               'invoice_id', s.id, 'invoice_number', s.invoice_number,
               'order_date', s.invoice_date, 'outlet_id', s.outlet_id, 'channel_order_ref', s.channel_order_ref,
               'status', case when s.status = 'cancelled' then 'cancelled'
                              when s.total_paise - coalesce(cn.total, 0) <= 0 and coalesce(cn.app, 0) > 0 then 'refunded'
                              else 'settled' end,
               'total_paise', case when s.status = 'posted' then s.total_paise - coalesce(cn.total, 0) else 0 end,
               'billed_paise', case when s.status = 'posted' then s.total_paise else 0 end,
               'credited_paise', coalesce(cn.total, 0), 'app_refunded_paise', coalesce(cn.app, 0),
               'taxable_paise', case when s.status = 'posted' then s.taxable_paise - coalesce(cn.taxable, 0) else 0 end,
               'expected_compensation_paise', 0,
               'cancel_reason', s.cancel_reason)
      from public.sales_invoices s
      left join lateral (
        select sum(c.total_paise)::bigint as total, sum(c.taxable_paise)::bigint as taxable,
               sum(c.total_paise) filter (where c.refund_mode = 'channel')::bigint as app
        from public.credit_notes c where c.invoice_id = s.id
      ) cn on true
      where s.business_id = v_channel.business_id and s.sales_channel_id = v_channel.id
        and s.invoice_date between p_from and p_to
        and (p_outlet_id is null or s.outlet_id = p_outlet_id)
        and public.can_access_outlet_of(v_channel.business_id, s.outlet_id)
        and not exists (select 1 from public.order_bills ob where ob.invoice_id = s.id)
        and not exists (select 1 from public.order_bills ob where ob.client_uuid = s.client_uuid and ob.business_id = s.business_id)
      union all
      select c.order_date, null::bigint, c.channel_order_ref,
             jsonb_build_object(
               'kind', 'cancelled_order', 'order_id', null, 'order_no', null, 'invoice_id', null, 'invoice_number', null,
               'order_date', c.order_date, 'outlet_id', c.outlet_id, 'channel_order_ref', c.channel_order_ref,
               'status', 'cancelled', 'total_paise', 0, 'billed_paise', 0, 'credited_paise', 0,
               'app_refunded_paise', 0, 'taxable_paise', 0, 'expected_compensation_paise', 0,
               'cancel_reason', case c.reason when 'out_of_stock' then 'Out of stock' when 'customer' then 'Cancelled by the customer'
                                              when 'price' then 'Wrong price' else coalesce(c.note, 'Cancelled') end)
      from public.channel_cancelled_orders c
      where c.business_id = v_channel.business_id and c.channel_id = v_channel.id
        and c.order_date between p_from and p_to
        and (p_outlet_id is null or c.outlet_id = p_outlet_id)
        and public.can_access_outlet_of(v_channel.business_id, c.outlet_id)
    ) x
  ), '[]'::jsonb);
end;
$$;

-- ── 9. Booking a payout's fees ──────────────────────────────────────────────
-- One posted purchase bill from the app for the fees on the payout (commission,
-- gateway, ads, shipping, penalties), each line with its GST, marked paid
-- (the app kept it from the payout). Returns the bill id (null: no fees).
-- Called by save_channel_payout; the purchase functions check the permissions.
create or replace function public.book_channel_payout_fees(p_payout_id uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_payout public.channel_payouts;
  v_channel public.sales_channels;
  v_outlet public.outlets;
  v_business public.businesses;
  v_vendor uuid;
  v_seller_state text;
  v_vendor_state text;
  v_inter boolean;
  v_date date;
  v_items jsonb := '[]'::jsonb;
  v_fee record;
  v_cgst bigint;
  v_sgst bigint;
  v_igst bigint;
  v_taxable bigint := 0;
  v_tax_c bigint := 0;
  v_tax_s bigint := 0;
  v_tax_i bigint := 0;
  v_number text;
  v_bill uuid;
begin
  select * into v_payout from public.channel_payouts where id = p_payout_id;
  select * into v_channel from public.sales_channels where id = v_payout.channel_id;
  select * into v_business from public.businesses where id = v_payout.business_id;
  if v_payout.outlet_id is not null then
    select * into v_outlet from public.outlets where id = v_payout.outlet_id;
  else
    select * into v_outlet from public.outlets o
    where o.business_id = v_payout.business_id and o.is_active and public.can_access_outlet(o.id)
    order by o.created_at limit 1;
  end if;
  if v_outlet.id is null then
    raise exception 'Pick the outlet the fees belong to' using hint = 'invalid';
  end if;

  v_seller_state := coalesce(left(coalesce(v_outlet.gstin, v_business.gstin), 2), v_outlet.state_code);
  v_vendor_state := coalesce(left(v_channel.operator_gstin, 2), v_seller_state);
  v_inter := v_vendor_state is distinct from v_seller_state;
  v_date := least(coalesce(v_payout.paid_on, v_payout.period_to), public.ist_today());

  for v_fee in
    select * from (values
      (1, 'Commission', '998599', v_payout.commission_paise, v_payout.commission_gst_paise),
      (2, 'Payment gateway fee', '997158', v_payout.pg_fee_paise, v_payout.pg_fee_gst_paise),
      (3, 'Ads', '998366', v_payout.ads_paise, v_payout.ads_gst_paise),
      (4, 'Shipping / delivery', '996812', v_payout.shipping_paise, v_payout.shipping_gst_paise),
      (5, 'Penalties', '998599', v_payout.penalty_paise, v_payout.penalty_gst_paise)
    ) as f (n, label, sac, amount, gst)
    where f.amount > 0 or f.gst > 0
    order by f.n
  loop
    if v_inter then
      v_igst := v_fee.gst; v_cgst := 0; v_sgst := 0;
    else
      v_igst := 0; v_cgst := v_fee.gst / 2; v_sgst := v_fee.gst - v_fee.gst / 2;
    end if;
    v_items := v_items || jsonb_build_object(
      'description', format('%s: %s (%s to %s)', v_channel.name, v_fee.label,
                            to_char(v_payout.period_from, 'DD Mon'), to_char(v_payout.period_to, 'DD Mon YYYY')),
      'hsn_code', v_fee.sac, 'quantity', 1, 'unit_code', 'OTH', 'rate_paise', v_fee.amount,
      'price_includes_tax', false, 'discount_paise', 0, 'taxable_paise', v_fee.amount,
      'gst_rate', case when v_fee.amount > 0 and v_fee.gst > 0 then least(round(v_fee.gst * 100.0 / v_fee.amount), 40) else 0 end,
      'cess_rate', 0, 'cgst_paise', v_cgst, 'sgst_paise', v_sgst, 'igst_paise', v_igst, 'cess_paise', 0,
      'total_paise', v_fee.amount + v_fee.gst, 'itc_eligible', v_channel.fees_itc);
    v_taxable := v_taxable + v_fee.amount;
    v_tax_c := v_tax_c + v_cgst;
    v_tax_s := v_tax_s + v_sgst;
    v_tax_i := v_tax_i + v_igst;
  end loop;
  if jsonb_array_length(v_items) = 0 then
    return null;
  end if;

  -- The app as a supplier: the one remembered, else the one with its GSTIN, else a new one.
  select v.id into v_vendor from public.vendors v where v.id = v_channel.vendor_id and v.business_id = v_channel.business_id;
  if v_vendor is null and v_channel.operator_gstin is not null then
    select v.id into v_vendor from public.vendors v where v.business_id = v_channel.business_id and v.gstin = v_channel.operator_gstin;
  end if;
  if v_vendor is null then
    insert into public.vendors (business_id, name, gstin, state_code, notes, created_by)
    values (v_channel.business_id, coalesce(v_channel.operator_name, v_channel.name), v_channel.operator_gstin,
            left(v_channel.operator_gstin, 2), format('Fees kept by %s from its payouts', v_channel.name), v_user)
    returning id into v_vendor;
  end if;
  if v_channel.vendor_id is distinct from v_vendor then
    update public.sales_channels set vendor_id = v_vendor where id = v_channel.id;
  end if;

  v_number := coalesce(v_payout.fee_invoice_number,
                       'FEE' || to_char(v_payout.period_to, 'YYMMDD') || upper(left(replace(v_payout.id::text, '-', ''), 4)));

  v_bill := public.save_purchase_bill(v_user, jsonb_build_object(
    'business_id', v_payout.business_id, 'outlet_id', v_outlet.id, 'vendor_id', v_vendor,
    'vendor_invoice_number', v_number, 'vendor_invoice_date', v_date,
    'place_of_supply_state', v_seller_state, 'is_inter_state', v_inter,
    'subtotal_paise', v_taxable, 'discount_paise', 0, 'taxable_paise', v_taxable,
    'cgst_paise', v_tax_c, 'sgst_paise', v_tax_s, 'igst_paise', v_tax_i, 'cess_paise', 0, 'round_off_paise', 0,
    'total_paise', v_taxable + v_tax_c + v_tax_s + v_tax_i,
    'notes', left(format('Fees kept by %s from its payout%s for %s to %s.%s', v_channel.name,
                         coalesce(' ' || v_payout.reference, ''), to_char(v_payout.period_from, 'DD Mon'),
                         to_char(v_payout.period_to, 'DD Mon YYYY'),
                         case when v_channel.fees_itc then '' else ' GST on these fees is not claimed (no ITC).' end), 500),
    'items', v_items));
  perform public.post_purchase_bill(v_bill);
  insert into public.purchase_payments (purchase_bill_id, business_id, amount_paise, mode, paid_on, reference, created_by)
  values (v_bill, v_payout.business_id, v_taxable + v_tax_c + v_tax_s + v_tax_i, 'bank_transfer', v_date,
          left(format('Kept by %s from its payout%s', v_channel.name, coalesce(' ' || v_payout.reference, '')), 100), v_user);
  update public.channel_payouts set fee_bill_id = v_bill where id = v_payout.id;
  return v_bill;
end;
$$;

-- Undo a booking: its payment and the purchase bill go (the bill is cancelled, not deleted).
create or replace function public.unbook_channel_payout_fees(p_payout_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_payout public.channel_payouts;
begin
  select * into v_payout from public.channel_payouts where id = p_payout_id;
  if v_payout.fee_bill_id is null then
    return;
  end if;
  if not public.has_perm(v_payout.business_id, 'purchases.post') then
    raise exception 'You need the purchases permission to change booked fees' using errcode = '42501';
  end if;
  if exists (select 1 from public.purchase_bills b where b.id = v_payout.fee_bill_id and b.status = 'posted') then
    delete from public.purchase_payments where purchase_bill_id = v_payout.fee_bill_id;
    perform public.cancel_purchase_bill(v_payout.fee_bill_id, coalesce(nullif(trim(p_reason), ''), 'App payout changed'));
  end if;
  update public.channel_payouts set fee_bill_id = null where id = v_payout.id;
end;
$$;

-- ── 10. Save a payout (re-created: same signature) ──────────────────────────
-- p as before, plus optional: shipping_paise, shipping_gst_paise, penalty_paise,
-- penalty_gst_paise, fee_invoice_number, book_fees (true: book the fees as a
-- purchase bill now; a booked payout saved again is booked again).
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
  v_optional text[] := array['shipping_paise', 'shipping_gst_paise', 'penalty_paise', 'penalty_gst_paise'];
  v_key text;
  v_fee_no text := nullif(upper(regexp_replace(coalesce(p ->> 'fee_invoice_number', ''), '\s', '', 'g')), '');
  v_book boolean := coalesce((p ->> 'book_fees')::boolean, false);
  v_was_booked boolean := false;
  v_bill uuid;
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
  foreach v_key in array v_optional loop
    if p ? v_key and (jsonb_typeof(p -> v_key) is distinct from 'number' or (p ->> v_key)::numeric < 0
       or (p ->> v_key)::numeric <> trunc((p ->> v_key)::numeric) or (p ->> v_key)::numeric > 100000000000) then
      raise exception 'Enter every amount in rupees (0 or more)' using hint = 'invalid';
    end if;
  end loop;
  if v_fee_no is not null and v_fee_no !~ '^[A-Z0-9/-]{1,16}$' then
    raise exception 'Their fee invoice number: letters, digits, / and - only (up to 16)' using hint = 'invalid';
  end if;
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
    -- Its fees are booked again from the new figures.
    v_was_booked := v_existing.fee_bill_id is not null;
    if v_was_booked then
      perform public.unbook_channel_payout_fees(v_id, 'App payout changed');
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
      compensation_paise = (p ->> 'compensation_paise')::bigint, net_paid_paise = (p ->> 'net_paid_paise')::bigint,
      shipping_paise = coalesce((p ->> 'shipping_paise')::bigint, 0),
      shipping_gst_paise = coalesce((p ->> 'shipping_gst_paise')::bigint, 0),
      penalty_paise = coalesce((p ->> 'penalty_paise')::bigint, 0),
      penalty_gst_paise = coalesce((p ->> 'penalty_gst_paise')::bigint, 0),
      fee_invoice_number = v_fee_no
    where id = v_id;
    delete from public.channel_payout_lines where payout_id = v_id;
  else
    insert into public.channel_payouts (
      business_id, channel_id, outlet_id, period_from, period_to, paid_on, reference, note,
      orders_gross_paise, commission_paise, commission_gst_paise, pg_fee_paise, pg_fee_gst_paise, ads_paise,
      ads_gst_paise, tds_paise, tcs_paise, refunds_paise, other_deductions_paise, compensation_paise, net_paid_paise,
      shipping_paise, shipping_gst_paise, penalty_paise, penalty_gst_paise, fee_invoice_number,
      created_by
    ) values (
      v_channel.business_id, v_channel.id, v_outlet, (p ->> 'period_from')::date, (p ->> 'period_to')::date,
      nullif(p ->> 'paid_on', '')::date, nullif(trim(coalesce(p ->> 'reference', '')), ''),
      nullif(trim(coalesce(p ->> 'note', '')), ''),
      (p ->> 'orders_gross_paise')::bigint, (p ->> 'commission_paise')::bigint, (p ->> 'commission_gst_paise')::bigint,
      (p ->> 'pg_fee_paise')::bigint, (p ->> 'pg_fee_gst_paise')::bigint, (p ->> 'ads_paise')::bigint,
      (p ->> 'ads_gst_paise')::bigint, (p ->> 'tds_paise')::bigint, (p ->> 'tcs_paise')::bigint,
      (p ->> 'refunds_paise')::bigint, (p ->> 'other_deductions_paise')::bigint, (p ->> 'compensation_paise')::bigint,
      (p ->> 'net_paid_paise')::bigint,
      coalesce((p ->> 'shipping_paise')::bigint, 0), coalesce((p ->> 'shipping_gst_paise')::bigint, 0),
      coalesce((p ->> 'penalty_paise')::bigint, 0), coalesce((p ->> 'penalty_gst_paise')::bigint, 0), v_fee_no,
      v_user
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

  if v_book or v_was_booked then
    v_bill := public.book_channel_payout_fees(v_id);
  end if;

  perform public.write_audit(v_channel.business_id, v_user, 'channel.payout_saved', 'channel_payouts', v_id, null,
    jsonb_build_object('channel', v_channel.name, 'period_from', p ->> 'period_from', 'period_to', p ->> 'period_to',
                       'net_paid_paise', (p ->> 'net_paid_paise')::bigint, 'lines', v_no, 'fee_bill_id', v_bill));
  return v_id;
end;
$$;

-- Take a payout off (typed wrongly): its booked fees are cancelled with it.
create or replace function public.delete_channel_payout(p_payout_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_payout public.channel_payouts;
  v_channel text;
begin
  select * into v_payout from public.channel_payouts where id = p_payout_id for update;
  if not found or not public.has_perm(v_payout.business_id, 'reports.view')
     or (v_payout.outlet_id is not null and not public.can_access_outlet_of(v_payout.business_id, v_payout.outlet_id)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_payout.status = 'settled' then
    raise exception 'This payout is marked settled. Open it again to change it.' using hint = 'payout_settled';
  end if;
  perform public.unbook_channel_payout_fees(v_payout.id, 'App payout taken off');
  select name into v_channel from public.sales_channels where id = v_payout.channel_id;
  delete from public.channel_payouts where id = v_payout.id;
  perform public.write_audit(v_payout.business_id, v_user, 'channel.payout_deleted', 'channel_payouts', v_payout.id,
    jsonb_build_object('channel', v_channel, 'period_from', v_payout.period_from, 'period_to', v_payout.period_to,
                       'net_paid_paise', v_payout.net_paid_paise), null);
end;
$$;

-- ── 11. Sales by app and brand (re-created: same signature) ─────────────────
-- As 20261219090000, with the channel figures net of credit notes dated in the
-- period (cancelled bills were already left out), and per channel: credit
-- notes, what payouts paid in the period (by the day paid) and what they kept,
-- and (all outlets only) the sales not yet covered by a recorded payout.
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
  ),
  notes as (
    select i.sales_channel_id, c.id, c.total_paise, c.refund_mode,
           coalesce((select sum(ci.taxable_paise) from public.credit_note_items ci
                     join public.sales_invoice_items oi on oi.id = ci.invoice_item_id
                     where ci.credit_note_id = c.id and oi.tax_by_operator), 0) as operator_paise,
           coalesce((select sum(ci.taxable_paise) from public.credit_note_items ci
                     join public.sales_invoice_items oi on oi.id = ci.invoice_item_id
                     where ci.credit_note_id = c.id and not oi.tax_by_operator), 0) as taxed_paise
    from public.credit_notes c
    join public.sales_invoices i on i.id = c.invoice_id
    where c.business_id = p_business_id and c.credit_note_date between v_from and v_to
      and (p_outlet_id is null or c.outlet_id = p_outlet_id)
      and public.can_access_outlet_of(p_business_id, c.outlet_id)
  ),
  per_bill as (
    select b.sales_channel_id, max(b.channel_name) as channel_name, count(*) as bills, sum(b.total_paise) as gross_paise,
           coalesce(sum((select sum(i.taxable_paise) from public.sales_invoice_items i
                         where i.invoice_id = b.id and i.tax_by_operator)), 0) as operator_paise,
           coalesce(sum((select sum(i.taxable_paise) from public.sales_invoice_items i
                         where i.invoice_id = b.id and not i.tax_by_operator)), 0) as taxed_paise
    from bills b
    group by b.sales_channel_id
  ),
  per_note as (
    select n.sales_channel_id, count(*) as notes, sum(n.total_paise) as credit_paise,
           sum(n.total_paise) filter (where n.refund_mode = 'channel') as app_refund_paise,
           sum(n.operator_paise) as operator_paise, sum(n.taxed_paise) as taxed_paise
    from notes n
    group by n.sales_channel_id
  ),
  keys as (
    select sales_channel_id from per_bill union select sales_channel_id from per_note
  ),
  pay as (
    select cp.channel_id, count(*) as payouts,
           sum(cp.orders_gross_paise - cp.refunds_paise) as covered_paise,
           sum(cp.commission_paise + cp.pg_fee_paise + cp.ads_paise + cp.shipping_paise + cp.penalty_paise) as fees_paise,
           sum(cp.commission_gst_paise + cp.pg_fee_gst_paise + cp.ads_gst_paise + cp.shipping_gst_paise + cp.penalty_gst_paise) as fees_gst_paise,
           sum(cp.tds_paise) as tds_paise, sum(cp.tcs_paise) as tcs_paise,
           sum(cp.other_deductions_paise) as other_paise, sum(cp.compensation_paise) as compensation_paise,
           sum(cp.net_paid_paise) as received_paise
    from public.channel_payouts cp
    where cp.business_id = p_business_id and coalesce(cp.paid_on, cp.period_to) between v_from and v_to
      and (p_outlet_id is null or cp.outlet_id is null or cp.outlet_id = p_outlet_id)
      and (cp.outlet_id is null or public.can_access_outlet_of(p_business_id, cp.outlet_id))
    group by cp.channel_id
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'channel_id', k.sales_channel_id,
           'name', coalesce(ch.name, pb.channel_name, case when k.sales_channel_id is null then 'Own sales' else 'App' end),
           'kind', ch.kind,
           'bills', coalesce(pb.bills, 0),
           'gross_paise', coalesce(pb.gross_paise, 0),
           'credit_paise', coalesce(pn.credit_paise, 0),
           'app_refund_paise', coalesce(pn.app_refund_paise, 0),
           'total_paise', coalesce(pb.gross_paise, 0) - coalesce(pn.credit_paise, 0),
           'operator_paise', coalesce(pb.operator_paise, 0) - coalesce(pn.operator_paise, 0),
           'taxed_paise', coalesce(pb.taxed_paise, 0) - coalesce(pn.taxed_paise, 0),
           'payouts', case when py.channel_id is null then null else jsonb_build_object(
               'count', py.payouts, 'covered_paise', py.covered_paise, 'fees_paise', py.fees_paise,
               'fees_gst_paise', py.fees_gst_paise, 'tds_paise', py.tds_paise, 'tcs_paise', py.tcs_paise,
               'other_paise', py.other_paise, 'compensation_paise', py.compensation_paise,
               'received_paise', py.received_paise) end,
           'unpaid_paise', case when p_outlet_id is null and k.sales_channel_id is not null
                                then public.channel_unpaid_paise(k.sales_channel_id) end)
         order by k.sales_channel_id is not null, coalesce(ch.name, pb.channel_name)), '[]'::jsonb)
  into v_channels
  from keys k
  left join per_bill pb on pb.sales_channel_id is not distinct from k.sales_channel_id
  left join per_note pn on pn.sales_channel_id is not distinct from k.sales_channel_id
  left join public.sales_channels ch on ch.id = k.sales_channel_id
  left join pay py on py.channel_id = k.sales_channel_id;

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

-- What an app still owes: its bills (net of credit notes) from the start of the
-- first recorded payout period, less what the payouts covered (orders value less
-- refunds they took back). Negative: the app will take it from a later payout
-- (a refund after it paid). Null when no payout has been recorded yet and the
-- channel is a food app (its older bills were paid before payouts were kept here).
create or replace function public.channel_unpaid_paise(p_channel_id uuid)
returns bigint
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_channel public.sales_channels;
  v_start date;
  v_bills bigint;
  v_notes bigint;
  v_covered bigint;
begin
  select * into v_channel from public.sales_channels where id = p_channel_id;
  if not found or not public.has_perm(v_channel.business_id, 'reports.view') then
    return null;
  end if;
  select min(cp.period_from), coalesce(sum(cp.orders_gross_paise - cp.refunds_paise), 0)
  into v_start, v_covered
  from public.channel_payouts cp where cp.channel_id = v_channel.id;
  if v_start is null and v_channel.kind <> 'marketplace' then
    return null;
  end if;
  select coalesce(sum(s.total_paise), 0) into v_bills
  from public.sales_invoices s
  where s.sales_channel_id = v_channel.id and s.status = 'posted' and (v_start is null or s.invoice_date >= v_start);
  select coalesce(sum(c.total_paise), 0) into v_notes
  from public.credit_notes c join public.sales_invoices s on s.id = c.invoice_id
  where s.sales_channel_id = v_channel.id and s.status = 'posted' and (v_start is null or s.invoice_date >= v_start);
  return v_bills - v_notes - v_covered;
end;
$$;

-- ── 12. GSTR-1 table 14 details (a: TCS u/s 52, b: the 9(5) part of each bill) ──
-- Same scope as gst_return_data: bills of the month under the GSTIN, at outlets
-- the caller can read.
create or replace function public.gst_eco_details(p_business_id uuid, p_period date, p_gstin text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_from date;
  v_to date;
  v_gstin text;
  v_outlets uuid[];
begin
  if not public.has_perm(p_business_id, 'reports.view') then
    raise exception 'You are not allowed to view GST returns' using errcode = '42501';
  end if;
  if p_period is null then
    raise exception 'Choose a month';
  end if;
  v_from := date_trunc('month', p_period)::date;
  v_to := (v_from + interval '1 month - 1 day')::date;
  select coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), b.gstin) into v_gstin
  from public.businesses b where b.id = p_business_id;
  select coalesce(array_agg(o.id), '{}') into v_outlets
  from public.outlets o where o.business_id = p_business_id and public.can_access_outlet(o.id);

  return jsonb_build_object(
    -- Table 14(a): our taxed lines on bills of an app / marketplace (the operator collects TCS u/s 52).
    'tcs', coalesce((
      select jsonb_agg(jsonb_build_object(
               'operator_gstin', t.gstin, 'operator_name', t.name, 'value_paise', t.taxable,
               'igst_paise', t.igst, 'cgst_paise', t.cgst, 'sgst_paise', t.sgst, 'cess_paise', t.cess,
               'returned_paise', t.returned) order by t.gstin)
      from (
        select coalesce(x.gstin, '') as gstin, max(x.name) as name,
               sum(x.taxable)::bigint as taxable, sum(x.igst)::bigint as igst, sum(x.cgst)::bigint as cgst,
               sum(x.sgst)::bigint as sgst, sum(x.cess)::bigint as cess,
               sum(case when x.taxable < 0 then -x.taxable else 0 end)::bigint as returned
        from (
          select coalesce(s.operator_gstin, ch.operator_gstin) as gstin, coalesce(s.operator_name, ch.operator_name, ch.name) as name,
                 it.taxable_paise as taxable, it.igst_paise as igst, it.cgst_paise as cgst, it.sgst_paise as sgst,
                 it.cess_paise as cess
          from public.sales_invoices s
          join public.sales_channels ch on ch.id = s.sales_channel_id
          join public.sales_invoice_items it on it.invoice_id = s.id
          where s.business_id = p_business_id and s.status = 'posted' and s.invoice_date between v_from and v_to
            and coalesce(s.seller_gstin, '') = coalesce(v_gstin, '') and s.outlet_id = any (v_outlets)
            and not it.tax_by_operator
            and not exists (select 1 from public.margin_sales ms where ms.cost_item_id = it.id)
          union all
          select coalesce(s.operator_gstin, ch.operator_gstin), coalesce(s.operator_name, ch.operator_name, ch.name),
                 -ci.taxable_paise, -ci.igst_paise, -ci.cgst_paise, -ci.sgst_paise, -ci.cess_paise
          from public.credit_notes c
          join public.sales_invoices s on s.id = c.invoice_id
          join public.sales_channels ch on ch.id = s.sales_channel_id
          join public.credit_note_items ci on ci.credit_note_id = c.id
          join public.sales_invoice_items oi on oi.id = ci.invoice_item_id
          where c.business_id = p_business_id and c.credit_note_date between v_from and v_to
            and coalesce(c.seller_gstin, '') = coalesce(v_gstin, '') and c.outlet_id = any (v_outlets)
            and not oi.tax_by_operator
            and not exists (select 1 from public.margin_sales ms where ms.cost_item_id = oi.id)
        ) x
        group by 1
      ) t), '[]'::jsonb),
    -- Per bill of the month that has food on which the app pays the GST (9(5)): that part's value.
    'operator_parts', coalesce((
      select jsonb_agg(jsonb_build_object('invoice_id', s.id, 'operator_paise', op.v) order by s.id)
      from public.sales_invoices s
      cross join lateral (
        select coalesce(sum(it.taxable_paise), 0)::bigint as v
        from public.sales_invoice_items it where it.invoice_id = s.id and it.tax_by_operator
      ) op
      where s.business_id = p_business_id and s.status = 'posted' and s.invoice_date between v_from and v_to
        and coalesce(s.seller_gstin, '') = coalesce(v_gstin, '') and s.outlet_id = any (v_outlets)
        and s.tax_by_operator and op.v > 0), '[]'::jsonb)
  );
end;
$$;

-- ── Row Level Security and privileges ───────────────────────────────────────

alter table public.channel_cancelled_orders enable row level security;
alter table public.channel_refunds          enable row level security;

-- Who may enter app orders or see the payouts sees the cancelled ones; written only by the function.
create policy channel_cancelled_orders_select on public.channel_cancelled_orders for select to authenticated
  using ((public.has_perm(business_id, 'sales.create') or public.has_perm(business_id, 'reports.view'))
         and public.can_access_outlet(outlet_id));
create policy channel_refunds_select on public.channel_refunds for select to authenticated
  using (public.has_perm(business_id, 'reports.view') or public.has_perm(business_id, 'sales.credit_note'));

revoke all on public.channel_cancelled_orders, public.channel_refunds from public, anon, authenticated;
grant select on public.channel_cancelled_orders, public.channel_refunds to authenticated;
grant all on public.channel_cancelled_orders, public.channel_refunds to service_role;

revoke execute on function public.record_channel_order_cancel(jsonb) from public, anon, authenticated;
revoke execute on function public.refund_channel_bill(jsonb) from public, anon, authenticated;
revoke execute on function public.settle_channel_claim(uuid, text, bigint, text) from public, anon, authenticated;
revoke execute on function public.channel_orders_for_payout(uuid, uuid, date, date) from public, anon, authenticated;
revoke execute on function public.book_channel_payout_fees(uuid) from public, anon, authenticated;
revoke execute on function public.unbook_channel_payout_fees(uuid, text) from public, anon, authenticated;
revoke execute on function public.save_channel_payout(jsonb) from public, anon, authenticated;
revoke execute on function public.delete_channel_payout(uuid) from public, anon, authenticated;
revoke execute on function public.channel_brand_sales(uuid, uuid, date, date) from public, anon, authenticated;
revoke execute on function public.channel_unpaid_paise(uuid) from public, anon, authenticated;
revoke execute on function public.gst_eco_details(uuid, date, text) from public, anon, authenticated;

grant execute on function public.record_channel_order_cancel(jsonb) to authenticated;
grant execute on function public.refund_channel_bill(jsonb) to authenticated;
grant execute on function public.settle_channel_claim(uuid, text, bigint, text) to authenticated;
grant execute on function public.channel_orders_for_payout(uuid, uuid, date, date) to authenticated;
grant execute on function public.save_channel_payout(jsonb) to authenticated;
grant execute on function public.delete_channel_payout(uuid) to authenticated;
grant execute on function public.channel_brand_sales(uuid, uuid, date, date) to authenticated;
grant execute on function public.channel_unpaid_paise(uuid) to authenticated;
grant execute on function public.gst_eco_details(uuid, date, text) to authenticated;
