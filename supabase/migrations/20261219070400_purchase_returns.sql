-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Stock operations 5/7 · Debit notes: purchase returns and shortage
-- claims; purchase posting with free goods, short supply and batches
-- ════════════════════════════════════════════════════════════════════════════
-- A debit note is the shop's document to its supplier, always against one
-- posted purchase bill (GST: it references the original invoice):
--
--   kind 'return'    goods sent back (expired, damaged, wrong). Stock goes out
--                    (movement 'purchase_return') at the bill's outlet.
--   kind 'shortage'  goods billed but never received. Raised automatically when
--                    a bill with short quantities is posted. No stock moves
--                    (it never came in). Cancelling a shortage claim means the
--                    goods arrived after all: they go into stock then.
--
--   * Numbers: DN/{FY}/{00001}, one series per business per financial year,
--     never reused (cancelled notes keep their number).
--   * Value: a returned unit is valued at what it really cost after the scheme
--     and the shortage on that line (taxable of the line less its shortage
--     share, spread over billed − short + free units), and so is its GST. A
--     shortage is valued at the billed rate. The last return of a line takes
--     exactly what is left, so rounding never leaves a paisa behind.
--   * Money: purchase_bills.returned_paise = Σ posted debit notes of the bill.
--     What is still to pay on a bill is total − paid − returned. Payments
--     can no longer exceed that (sync_purchase_payment_status is replaced).
--   * When the supplier's own credit note arrives, its number and date are
--     written on the debit note ("matched"), which closes the claim.
--   * Posted debit notes are locked; a wrong one is cancelled with a reason.
--
-- Also replaced here (same signatures, same behaviour when the new columns
-- keep their defaults, so the current app keeps working):
--   save_purchase_bill   stores the new line columns and the due date
--   post_purchase_bill   stock in = billed − short + free; cost per unit after
--                        the scheme; batches (a product bought with a batch or
--                        expiry is marked track_batches); due date from the
--                        vendor's credit days; raises the shortage claim
--   cancel_purchase_bill refused while a return debit note stands; cancels
--                        the bill's shortage claims itself
--   guard_purchase_bills returned_paise and due_date may change after posting
--   sync_purchase_payment_status   counts debit notes as settled
--   vendor_payables      outstanding = total − paid − returned

-- ── Tables ──────────────────────────────────────────────────────────────────

create table public.purchase_returns (
  id                       uuid primary key default gen_random_uuid(),
  business_id              uuid not null references public.businesses (id) on delete cascade,
  outlet_id                uuid not null references public.outlets (id) on delete restrict,
  vendor_id                uuid not null references public.vendors (id) on delete restrict,
  purchase_bill_id         uuid not null references public.purchase_bills (id) on delete restrict,
  kind                     text not null check (kind in ('return', 'shortage')),
  financial_year           text not null check (financial_year ~ '^[0-9]{4}$'),
  seq                      integer not null check (seq > 0),
  document_number          text not null,
  return_date              date not null default public.ist_today(),
  is_inter_state           boolean not null default false,
  reason                   text check (reason is null or length(reason) <= 300),
  taxable_paise            bigint not null default 0 check (taxable_paise >= 0),
  cgst_paise               bigint not null default 0 check (cgst_paise >= 0),
  sgst_paise               bigint not null default 0 check (sgst_paise >= 0),
  igst_paise               bigint not null default 0 check (igst_paise >= 0),
  cess_paise               bigint not null default 0 check (cess_paise >= 0),
  total_paise              bigint not null default 0 check (total_paise >= 0),
  status                   text not null default 'posted' check (status in ('posted', 'cancelled')),
  -- The supplier's credit note that settles this claim.
  vendor_credit_note_no    text check (vendor_credit_note_no is null or length(trim(vendor_credit_note_no)) between 1 and 50),
  vendor_credit_note_date  date,
  matched_at               timestamptz,
  client_uuid              uuid not null unique,
  created_by               uuid references auth.users (id) on delete set null,
  created_at               timestamptz not null default now(),
  cancelled_at             timestamptz,
  cancelled_by             uuid references auth.users (id) on delete set null,
  cancel_reason            text check (cancel_reason is null or length(cancel_reason) <= 200),
  updated_at               timestamptz not null default now(),
  unique (business_id, financial_year, seq),
  unique (business_id, document_number),
  constraint purchase_returns_totals_add_up check (
    total_paise = taxable_paise + cgst_paise + sgst_paise + igst_paise + cess_paise),
  constraint purchase_returns_cancel_shape check ((status = 'cancelled') = (cancelled_at is not null))
);

create index purchase_returns_business_date_idx on public.purchase_returns (business_id, return_date desc, created_at desc);
create index purchase_returns_bill_idx on public.purchase_returns (purchase_bill_id);
create index purchase_returns_vendor_idx on public.purchase_returns (vendor_id, return_date);
create index purchase_returns_outlet_idx on public.purchase_returns (outlet_id);
create trigger purchase_returns_set_updated_at before update on public.purchase_returns
  for each row execute function public.set_updated_at();

create table public.purchase_return_items (
  id                     uuid primary key default gen_random_uuid(),
  return_id              uuid not null references public.purchase_returns (id) on delete cascade,
  business_id            uuid not null references public.businesses (id) on delete cascade,
  line_no                smallint not null check (line_no between 1 and 200),
  purchase_bill_item_id  uuid not null references public.purchase_bill_items (id) on delete restrict,
  product_id             uuid references public.products (id) on delete restrict,
  batch_id               uuid references public.stock_batches (id) on delete restrict,
  description            text not null,
  hsn_code               text,
  quantity               numeric(12,3) not null check (quantity > 0),
  unit_code              text not null references public.units (code),
  gst_rate               numeric(5,2) not null default 0,
  cess_rate              numeric(5,2) not null default 0,
  taxable_paise          bigint not null check (taxable_paise >= 0),
  cgst_paise             bigint not null default 0 check (cgst_paise >= 0),
  sgst_paise             bigint not null default 0 check (sgst_paise >= 0),
  igst_paise             bigint not null default 0 check (igst_paise >= 0),
  cess_paise             bigint not null default 0 check (cess_paise >= 0),
  total_paise            bigint not null,
  created_at             timestamptz not null default now(),
  unique (return_id, line_no),
  constraint purchase_return_items_total_adds_up check (
    total_paise = taxable_paise + cgst_paise + sgst_paise + igst_paise + cess_paise)
);

create index purchase_return_items_return_idx on public.purchase_return_items (return_id, line_no);
create index purchase_return_items_bill_item_idx on public.purchase_return_items (purchase_bill_item_id);
create index purchase_return_items_business_idx on public.purchase_return_items (business_id);
create index purchase_return_items_batch_idx on public.purchase_return_items (batch_id);
create index purchase_return_items_product_idx on public.purchase_return_items (product_id);

create table public.purchase_return_counters (
  business_id     uuid not null references public.businesses (id) on delete cascade,
  financial_year  text not null,
  last_value      integer not null default 0 check (last_value >= 0),
  primary key (business_id, financial_year)
);

-- ── Guards ──────────────────────────────────────────────────────────────────

-- Posted debit notes are locked. The header totals are written once, right
-- after the lines, while they are still all zero (raise_shortage_claim and
-- post_purchase_return are the only writers); after that only the
-- cancellation and the supplier's credit note may change.
create or replace function public.guard_purchase_returns()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_mutable text[] := array['status', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'vendor_credit_note_no',
                            'vendor_credit_note_date', 'matched_at', 'updated_at'];
  v_totals text[] := array['taxable_paise', 'cgst_paise', 'sgst_paise', 'igst_paise', 'cess_paise', 'total_paise'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'A debit note cannot be deleted. Cancel it instead.';
    end if;
    return old;
  end if;
  if old.status = 'cancelled' then
    raise exception 'A cancelled debit note cannot be changed';
  end if;
  if old.total_paise = 0 and old.taxable_paise = 0 and old.status = 'posted' and new.status = 'posted' then
    v_mutable := v_mutable || v_totals;
  end if;
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception 'A debit note cannot be edited. Cancel it and make a new one.';
  end if;
  return new;
end;
$$;

create trigger purchase_returns_guard before update or delete on public.purchase_returns
  for each row execute function public.guard_purchase_returns();
create trigger purchase_return_items_immutable before update or delete on public.purchase_return_items
  for each row execute function public.forbid_change();

revoke execute on function public.guard_purchase_returns() from public, anon, authenticated;

-- ── Row Level Security ──────────────────────────────────────────────────────

alter table public.purchase_returns          enable row level security;
alter table public.purchase_return_items     enable row level security;
alter table public.purchase_return_counters  enable row level security; -- no policies: server only

create policy purchase_returns_select on public.purchase_returns for select to authenticated
  using (public.has_perm(business_id, 'purchases.view') and public.can_access_outlet(outlet_id));
create policy purchase_return_items_select on public.purchase_return_items for select to authenticated
  using (exists (select 1 from public.purchase_returns r where r.id = return_id));

revoke all on public.purchase_returns, public.purchase_return_items, public.purchase_return_counters
  from public, anon, authenticated;
grant select on public.purchase_returns, public.purchase_return_items to authenticated;
grant all on public.purchase_returns, public.purchase_return_items, public.purchase_return_counters to service_role;

-- ── Internal helpers (not callable through the API) ─────────────────────────

-- Next debit note number of the business for the financial year of p_date.
create or replace function public.next_debit_note_number(p_business_id uuid, p_date date)
returns table (financial_year text, seq integer, document_number text)
language plpgsql
security definer
set search_path = public, pg_temp
as $$
#variable_conflict use_column
declare
  v_fy text := public.financial_year(p_date);
  v_seq integer;
begin
  insert into public.purchase_return_counters as c (business_id, financial_year, last_value)
  values (p_business_id, v_fy, 1)
  on conflict (business_id, financial_year) do update set last_value = c.last_value + 1
  returning c.last_value into v_seq;
  return query select v_fy, v_seq, public.format_document_number('DN', v_fy, v_seq);
end;
$$;

-- returned_paise and payment_status of a bill, from its debit notes and payments.
create or replace function public.refresh_purchase_bill_balance(p_bill_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_returned bigint;
begin
  select coalesce(sum(r.total_paise), 0) into v_returned
  from public.purchase_returns r where r.purchase_bill_id = p_bill_id and r.status = 'posted';
  update public.purchase_bills b
  set returned_paise = v_returned,
      payment_status = case when b.amount_paid_paise + v_returned <= 0 then 'unpaid'
                            when b.amount_paid_paise + v_returned >= b.total_paise then 'paid'
                            else 'partial' end
  where b.id = p_bill_id and b.status = 'posted';
end;
$$;

-- The shortage claim of a bill being posted: one line per short line, valued
-- at the billed rate (the line's taxable and taxes × short ÷ billed).
create or replace function public.raise_shortage_claim(p_bill_id uuid, p_actor uuid)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_bill public.purchase_bills;
  v_num record;
  v_return public.purchase_returns;
  v_date date := public.ist_today();
begin
  select * into v_bill from public.purchase_bills where id = p_bill_id;
  if not exists (select 1 from public.purchase_bill_items i where i.purchase_bill_id = p_bill_id and i.short_quantity > 0) then
    return null;
  end if;
  select * into v_num from public.next_debit_note_number(v_bill.business_id, v_date);

  insert into public.purchase_returns (business_id, outlet_id, vendor_id, purchase_bill_id, kind, financial_year, seq,
                                       document_number, return_date, is_inter_state, reason, client_uuid, created_by)
  values (v_bill.business_id, v_bill.outlet_id, v_bill.vendor_id, v_bill.id, 'shortage', v_num.financial_year, v_num.seq,
          v_num.document_number, v_date, v_bill.is_inter_state,
          'Short supply on bill ' || coalesce(v_bill.vendor_invoice_number, ''), gen_random_uuid(), p_actor)
  returning * into v_return;

  insert into public.purchase_return_items (return_id, business_id, line_no, purchase_bill_item_id, product_id, description,
                                            hsn_code, quantity, unit_code, gst_rate, cess_rate, taxable_paise,
                                            cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise)
  select v_return.id, v_bill.business_id, row_number() over (order by x.line_no), x.id, x.product_id, x.description,
         x.hsn_code, x.short_quantity, x.unit_code, x.gst_rate, x.cess_rate, x.t,
         x.c, x.s, x.ig, x.ce, x.t + x.c + x.s + x.ig + x.ce
  from (
    select i.*,
           round(i.taxable_paise * i.short_quantity / i.quantity)::bigint as t,
           round(i.cgst_paise * i.short_quantity / i.quantity)::bigint as c,
           round(i.sgst_paise * i.short_quantity / i.quantity)::bigint as s,
           round(i.igst_paise * i.short_quantity / i.quantity)::bigint as ig,
           round(i.cess_paise * i.short_quantity / i.quantity)::bigint as ce
    from public.purchase_bill_items i
    where i.purchase_bill_id = p_bill_id and i.short_quantity > 0
  ) x;

  update public.purchase_returns r
  set taxable_paise = s.t, cgst_paise = s.c, sgst_paise = s.s, igst_paise = s.ig, cess_paise = s.ce, total_paise = s.tot
  from (select coalesce(sum(taxable_paise), 0) t, coalesce(sum(cgst_paise), 0) c, coalesce(sum(sgst_paise), 0) s,
               coalesce(sum(igst_paise), 0) ig, coalesce(sum(cess_paise), 0) ce, coalesce(sum(total_paise), 0) tot
        from public.purchase_return_items where return_id = v_return.id) s
  where r.id = v_return.id;

  perform public.refresh_purchase_bill_balance(p_bill_id);
  perform public.write_audit(v_bill.business_id, p_actor, 'purchase.shortage_claimed', 'purchase_returns', v_return.id, null,
    jsonb_build_object('document_number', v_num.document_number, 'purchase_bill_id', p_bill_id,
                       'vendor_invoice_number', v_bill.vendor_invoice_number,
                       'total_paise', (select total_paise from public.purchase_returns where id = v_return.id)));
  return v_return.id;
end;
$$;

revoke execute on function public.next_debit_note_number(uuid, date) from public, anon, authenticated;
revoke execute on function public.refresh_purchase_bill_balance(uuid) from public, anon, authenticated;
revoke execute on function public.raise_shortage_claim(uuid, uuid) from public, anon, authenticated;


-- ── Replaced: purchase bill guard, payment sync, payables ───────────────────

create or replace function public.guard_purchase_bills()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_mutable text[] := array['status', 'cancelled_at', 'cancelled_by', 'cancel_reason',
                            'amount_paid_paise', 'payment_status', 'notes', 'updated_at',
                            'returned_paise', 'due_date'];
begin
  if tg_op = 'DELETE' then
    if old.status <> 'draft' and exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'A % purchase bill cannot be deleted', old.status;
    end if;
    return old;
  end if;

  if old.status = 'cancelled' and (to_jsonb(new) - 'updated_at') is distinct from (to_jsonb(old) - 'updated_at') then
    raise exception 'A cancelled purchase bill cannot be changed';
  end if;
  if old.status = 'posted' then
    if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
      raise exception 'A posted purchase bill cannot be edited. Cancel it and enter a new one.';
    end if;
    if new.status not in ('posted', 'cancelled') then
      raise exception 'A posted purchase bill cannot go back to draft';
    end if;
  end if;
  return new;
end;
$$;

create or replace function public.sync_purchase_payment_status()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_bill_id uuid := case when tg_op = 'DELETE' then old.purchase_bill_id else new.purchase_bill_id end;
  v_bill public.purchase_bills;
  v_paid bigint;
begin
  select * into v_bill from public.purchase_bills where id = v_bill_id for update;
  if not found then
    if tg_op = 'DELETE' then return old; end if;
    return new;
  end if;

  if tg_op = 'INSERT' then
    if v_bill.status <> 'posted' then
      raise exception 'Payments can only be recorded against a posted purchase bill';
    end if;
    if new.business_id <> v_bill.business_id then
      raise exception 'Payment business does not match the bill';
    end if;
  end if;

  select coalesce(sum(amount_paise), 0) into v_paid from public.purchase_payments where purchase_bill_id = v_bill_id;
  if tg_op = 'INSERT' and v_paid > v_bill.total_paise - v_bill.returned_paise then
    if v_bill.returned_paise > 0 then
      raise exception 'Payments (%) cannot be more than the bill total less its debit notes (%)',
        to_char(v_paid / 100.0, 'FM999999999990.00'),
        to_char(greatest(v_bill.total_paise - v_bill.returned_paise, 0) / 100.0, 'FM999999999990.00');
    end if;
    raise exception 'Payments (%) cannot be more than the bill total (%)',
      to_char(v_paid / 100.0, 'FM999999999990.00'), to_char(v_bill.total_paise / 100.0, 'FM999999999990.00');
  end if;

  update public.purchase_bills
  set amount_paid_paise = v_paid,
      payment_status = case when v_paid + returned_paise <= 0 then 'unpaid'
                            when v_paid + returned_paise >= total_paise then 'paid'
                            else 'partial' end
  where id = v_bill_id;

  if tg_op = 'DELETE' then return old; end if;
  return new;
end;
$$;

create or replace function public.vendor_payables(p_business_id uuid)
returns table (vendor_id uuid, bill_count bigint, outstanding_paise bigint)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.has_perm(p_business_id, 'purchases.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return query
  select b.vendor_id, count(*), sum(greatest(b.total_paise - b.amount_paid_paise - b.returned_paise, 0))::bigint
  from public.purchase_bills b
  where b.business_id = p_business_id and b.status = 'posted' and b.payment_status <> 'paid'
    and b.vendor_id is not null
  group by b.vendor_id;
end;
$$;

-- ── Replaced: save a draft purchase bill (new line columns, due date) ───────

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
  -- No due date typed: bill date + the vendor's credit days, when both are known.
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
    if nullif(v_item ->> 'product_id', '') is not null and not exists (
      select 1 from public.products where id = (v_item ->> 'product_id')::uuid and business_id = v_business
    ) then
      raise exception 'Line %: product does not belong to this business', v_line;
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

    insert into public.purchase_bill_items (
      purchase_bill_id, business_id, line_no, product_id, description, hsn_code, quantity, unit_code,
      rate_paise, price_includes_tax, discount_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise,
      free_quantity, short_quantity, itc_eligible, batch_no, expiry_date, mrp_paise
    ) values (
      v_bill_id, v_business, v_line,
      nullif(v_item ->> 'product_id', '')::uuid,
      v_item ->> 'description',
      nullif(v_item ->> 'hsn_code', ''),
      v_qty,
      coalesce(nullif(v_item ->> 'unit_code', ''), 'PCS'),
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
      nullif(v_item ->> 'mrp_paise', '')::bigint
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

-- ── Replaced: post a purchase bill ──────────────────────────────────────────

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
    select i.*, p.track_inventory
    from public.purchase_bill_items i
    join public.products p on p.id = i.product_id
    where i.purchase_bill_id = p_bill_id
    order by i.line_no
  loop
    -- What arrived: billed − short + free.
    v_received := v_item.quantity - v_item.short_quantity + v_item.free_quantity;

    if v_item.track_inventory and v_received > 0 then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_bill.business_id, v_bill.outlet_id, v_item.product_id, v_received, 'purchase',
              'purchase_bills', p_bill_id,
              'Purchase ' || v_bill.vendor_invoice_number
                || case when v_item.free_quantity > 0 then format(' (incl. %s free)', trim_scale(v_item.free_quantity)) else '' end
                || case when v_item.short_quantity > 0 then format(' (%s short)', trim_scale(v_item.short_quantity)) else '' end,
              v_actor);

      if v_item.batch_no is not null or v_item.expiry_date is not null or v_item.mrp_paise is not null then
        insert into public.stock_batches (business_id, outlet_id, product_id, purchase_bill_id, purchase_bill_item_id,
                                          batch_no, expiry_date, mrp_paise, received_qty, received_on)
        values (v_bill.business_id, v_bill.outlet_id, v_item.product_id, p_bill_id, v_item.id,
                v_item.batch_no, v_item.expiry_date, v_item.mrp_paise, v_received,
                coalesce(v_bill.vendor_invoice_date, public.ist_today()));
        -- Remember it: the next bill asks for batch and expiry for this product by itself.
        if v_item.batch_no is not null or v_item.expiry_date is not null then
          update public.products set track_batches = true where id = v_item.product_id and not track_batches;
        end if;
      end if;
    end if;

    -- Latest landed cost per unit before tax, after the scheme: what was paid
    -- for the units that arrived, spread over every unit that arrived.
    if v_received > 0 then
      insert into public.product_costs as pc (product_id, business_id, purchase_price_paise, updated_by)
      values (v_item.product_id, v_bill.business_id,
              round(v_item.taxable_paise * (v_item.quantity - v_item.short_quantity) / v_item.quantity / v_received)::bigint,
              v_actor)
      on conflict (product_id) do update
        set purchase_price_paise = excluded.purchase_price_paise, updated_by = excluded.updated_by;
    end if;
  end loop;

  select credit_days into v_credit_days from public.vendors where id = v_bill.vendor_id;

  update public.purchase_bills
  set status = 'posted', posted_at = now(), posted_by = v_actor,
      due_date = coalesce(due_date, case when v_credit_days is not null then vendor_invoice_date + v_credit_days end)
  where id = p_bill_id;

  v_claim := public.raise_shortage_claim(p_bill_id, v_actor);

  perform public.write_audit(v_bill.business_id, v_actor, 'purchase.posted', 'purchase_bills', p_bill_id, null,
    jsonb_build_object('vendor_invoice_number', v_bill.vendor_invoice_number, 'total_paise', v_bill.total_paise,
                       'shortage_claim_id', v_claim));
end;
$$;

-- ── Post a debit note (purchase return) ─────────────────────────────────────
-- p: {client_uuid, purchase_bill_id, reason?, items: [{purchase_bill_item_id, quantity, batch_id?}]}
-- Returns {id, document_number, total_paise}. Safe to retry with the same client_uuid.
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

  -- One return at a time per bill, so "what is left to return" stays right.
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

    -- The line's value after its shortage share, spread over what arrived.
    select v_bi.taxable_paise - round(v_bi.taxable_paise * v_bi.short_quantity / v_bi.quantity)::bigint as t,
           v_bi.cgst_paise - round(v_bi.cgst_paise * v_bi.short_quantity / v_bi.quantity)::bigint as c,
           v_bi.sgst_paise - round(v_bi.sgst_paise * v_bi.short_quantity / v_bi.quantity)::bigint as s,
           v_bi.igst_paise - round(v_bi.igst_paise * v_bi.short_quantity / v_bi.quantity)::bigint as ig,
           v_bi.cess_paise - round(v_bi.cess_paise * v_bi.short_quantity / v_bi.quantity)::bigint as ce
    into v_net;
    if v_qty = v_received - v_done_qty then
      -- The last of the line: exactly what is left.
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

    insert into public.purchase_return_items (return_id, business_id, line_no, purchase_bill_item_id, product_id, batch_id,
                                              description, hsn_code, quantity, unit_code, gst_rate, cess_rate,
                                              taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise)
    values (v_return.id, v_bill.business_id, v_line, v_bi.id, v_bi.product_id, v_batch, v_bi.description, v_bi.hsn_code,
            v_qty, v_bi.unit_code, v_bi.gst_rate, v_bi.cess_rate, greatest(v_amt.t, 0), greatest(v_amt.c, 0),
            greatest(v_amt.s, 0), greatest(v_amt.ig, 0), greatest(v_amt.ce, 0),
            greatest(v_amt.t, 0) + greatest(v_amt.c, 0) + greatest(v_amt.s, 0) + greatest(v_amt.ig, 0) + greatest(v_amt.ce, 0));
  end loop;

  -- Stock out at the bill's outlet, in product order, then the negative-stock rule.
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, reason, note, created_by)
  select v_bill.business_id, v_bill.outlet_id, ri.product_id, -sum(ri.quantity), 'purchase_return',
         'purchase_returns', v_return.id, 'returned', format('Debit note %s · bill %s', v_num.document_number, v_bill.vendor_invoice_number), v_user
  from public.purchase_return_items ri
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

-- ── Cancel a debit note ─────────────────────────────────────────────────────
-- A return: the goods come back into stock. A shortage claim: the goods
-- arrived after all, so they go into stock now.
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
  if v_return.matched_at is not null then
    raise exception 'The supplier has already given a credit note for this. It cannot be cancelled.' using hint = 'matched';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Give a reason (at least 3 letters)' using hint = 'reason_required';
  end if;
  if length(v_reason) > 200 then
    raise exception 'Keep the reason under 200 letters' using hint = 'invalid';
  end if;

  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, reason, note, created_by)
  select v_return.business_id, v_return.outlet_id, ri.product_id, sum(ri.quantity),
         case when v_return.kind = 'return' then 'purchase_return' else 'purchase' end,
         'purchase_returns', v_return.id, null,
         case when v_return.kind = 'return'
              then format('Cancelled debit note %s: %s', v_return.document_number, v_reason)
              else format('Short goods arrived (%s): %s', v_return.document_number, v_reason) end,
         v_user
  from public.purchase_return_items ri
  join public.products pr on pr.id = ri.product_id
  where ri.return_id = v_return.id and pr.track_inventory
  group by ri.product_id
  order by ri.product_id;

  update public.purchase_returns
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_user, cancel_reason = v_reason
  where id = v_return.id;

  perform public.refresh_purchase_bill_balance(v_return.purchase_bill_id);

  perform public.write_audit(v_return.business_id, v_user, 'purchase.return_cancelled', 'purchase_returns', v_return.id,
    jsonb_build_object('status', 'posted', 'document_number', v_return.document_number, 'kind', v_return.kind),
    jsonb_build_object('status', 'cancelled', 'reason', v_reason));
end;
$$;

-- ── Match the supplier's credit note ────────────────────────────────────────
create or replace function public.match_purchase_return(p_return_id uuid, p_credit_note_no text, p_credit_note_date date)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_return public.purchase_returns;
  v_no text := nullif(trim(coalesce(p_credit_note_no, '')), '');
begin
  select * into v_return from public.purchase_returns where id = p_return_id;
  if not found or not public.has_perm(v_return.business_id, 'purchases.post')
     or not public.can_access_outlet(v_return.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_return.status <> 'posted' then
    raise exception 'This debit note is cancelled' using hint = 'cancelled';
  end if;
  if v_no is null or length(v_no) > 50 then
    raise exception 'Enter the supplier''s credit note number' using hint = 'invalid';
  end if;
  if p_credit_note_date is null or p_credit_note_date > public.ist_today() then
    raise exception 'Enter the credit note date (not in the future)' using hint = 'invalid';
  end if;

  update public.purchase_returns
  set vendor_credit_note_no = v_no, vendor_credit_note_date = p_credit_note_date, matched_at = now()
  where id = v_return.id;

  perform public.write_audit(v_return.business_id, v_user, 'purchase.return_matched', 'purchase_returns', v_return.id,
    jsonb_build_object('vendor_credit_note_no', v_return.vendor_credit_note_no),
    jsonb_build_object('vendor_credit_note_no', v_no, 'vendor_credit_note_date', p_credit_note_date,
                       'document_number', v_return.document_number));
end;
$$;

-- ── Replaced: cancel a purchase bill ────────────────────────────────────────
-- As before, plus: refused while a return debit note stands against it; its
-- shortage claims are cancelled with it (nothing arrived, nothing to stock).
create or replace function public.cancel_purchase_bill(p_bill_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_bill public.purchase_bills;
  v_move record;
begin
  select * into v_bill from public.purchase_bills where id = p_bill_id for update;
  if not found or not public.can_access_outlet(v_bill.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_bill.status = 'cancelled' then
    raise exception 'This purchase bill is already cancelled';
  end if;

  if v_bill.status = 'draft' then
    if not public.has_perm(v_bill.business_id, 'purchases.create') then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
    delete from public.purchase_bills where id = p_bill_id;
    return;
  end if;

  if not public.has_perm(v_bill.business_id, 'purchases.post') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if length(trim(coalesce(p_reason, ''))) = 0 then
    raise exception 'A reason is required to cancel a posted purchase bill';
  end if;
  if v_bill.amount_paid_paise > 0 then
    raise exception 'Remove the recorded payments before cancelling this bill';
  end if;
  if exists (select 1 from public.purchase_returns r
             where r.purchase_bill_id = p_bill_id and r.kind = 'return' and r.status = 'posted') then
    raise exception 'Cancel the debit notes (returns) of this bill first';
  end if;
  if exists (select 1 from public.purchase_returns r
             where r.purchase_bill_id = p_bill_id and r.status = 'posted' and r.matched_at is not null) then
    raise exception 'The supplier has already given a credit note against this bill, so it cannot be cancelled';
  end if;

  update public.purchase_returns
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor, cancel_reason = 'Bill cancelled'
  where purchase_bill_id = p_bill_id and kind = 'shortage' and status = 'posted';
  update public.purchase_bills set returned_paise = 0 where id = p_bill_id;

  -- Everything this bill put into stock, including short goods that arrived later.
  for v_move in
    select product_id, sum(quantity_delta) as qty
    from public.stock_movements
    where movement_type = 'purchase'
      and ((source_table = 'purchase_bills' and source_id = p_bill_id)
           or (source_table = 'purchase_returns'
               and source_id in (select r.id from public.purchase_returns r where r.purchase_bill_id = p_bill_id)))
    group by product_id
    having sum(quantity_delta) <> 0
  loop
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    values (v_bill.business_id, v_bill.outlet_id, v_move.product_id, -v_move.qty, 'purchase_cancel',
            'purchase_bills', p_bill_id, 'Purchase cancelled: ' || trim(p_reason), v_actor);
    perform public.assert_stock_available(v_bill.business_id, v_bill.outlet_id, v_move.product_id);
  end loop;

  update public.purchase_bills
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor, cancel_reason = trim(p_reason)
  where id = p_bill_id;

  perform public.write_audit(v_bill.business_id, v_actor, 'purchase.cancelled', 'purchase_bills', p_bill_id,
    jsonb_build_object('status', 'posted'),
    jsonb_build_object('status', 'cancelled', 'reason', trim(p_reason)));
end;
$$;

revoke execute on function public.post_purchase_return(jsonb) from public, anon, authenticated;
revoke execute on function public.cancel_purchase_return(uuid, text) from public, anon, authenticated;
revoke execute on function public.match_purchase_return(uuid, text, date) from public, anon, authenticated;
grant execute on function public.post_purchase_return(jsonb) to authenticated;
grant execute on function public.cancel_purchase_return(uuid, text) to authenticated;
grant execute on function public.match_purchase_return(uuid, text, date) to authenticated;
