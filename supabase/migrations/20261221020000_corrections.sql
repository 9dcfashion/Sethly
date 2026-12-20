-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Corrections: change the buyer of a bill, GST amendments of filed
-- months, credit notes for a value only, and the IRN of an e-invoice
-- ════════════════════════════════════════════════════════════════════════════
-- 30-case run (D02, D11, D18, D26): a bill made out to the wrong buyer could only
-- be cancelled and typed again (and the card charged again); a filed month had no
-- amendment; a price drop could not be credited without taking the goods back;
-- the e-invoice IRN was nowhere. This migration adds, without changing any
-- existing table, function or policy:
--
--   * reissue_sales_invoice(invoice, p)  "Change buyer" / "Move to another
--     customer". Same lines and values on a new bill with a new number, today,
--     for the new buyer. The money already paid, the tip and the table order
--     move to the new bill; nothing is charged again. Two legal routes:
--       - cancel: the month is not filed (not locked): the old bill is
--         cancelled (its number stays in the series, marked cancelled);
--       - credit_note: the month is filed (locked), or the IRN is older than
--         24 hours, or an old item / finance / bank offer paid part of it: the
--         old bill keeps its place and gets a full credit note dated today; the
--         credit pays the new bill (store credit used at once).
--     Khata: money a receipt had put on the old bill goes back to that
--     customer's account (the cancel trigger of the khata feature does it); the
--     unpaid part becomes the new customer's due (their limit is checked by the
--     khata trigger, an override is logged).
--   * invoice_irns: IRN, ack no / date and the signed QR of an e-invoice, typed
--     in or read from the IRP's response JSON; "cancel IRN" only within 24 hours
--     of the acknowledgement (the IRP rule). No IRP/GSP API is called.
--   * create_value_credit_note: a GST credit note for an amount only (price
--     drop, rate difference): GST worked back at the line's rate, no stock or
--     serial movement, section 34 deadline enforced.
--   * create_commercial_credit_note: a discount outside GST (no tax reduced, not
--     in GSTR-1): lowers what the customer owes (khata), the rest is refunded.
--   * gst_amendments + record_gst_amendment: Table 9A/10 corrections of a bill in
--     a filed (locked) month: buyer GSTIN, B2C to B2B, place of supply. The bill
--     is never edited; the amendment is reported in the month it is recorded.
--   * gst_corrections_data: what the month's GSTR-1/3B pack needs from the above.
--
-- Additive only: new tables (RLS on, read through the owning bill/business),
-- new functions. Old callers of every existing function behave as before.

-- ── Helpers ─────────────────────────────────────────────────────────────────

-- The last day a GST credit note (or an amendment) may change the tax of a bill
-- (CGST Act s.34(2) / s.37(3)): 30 November after the end of its financial year.
create or replace function public.corrections_cn_deadline(p_invoice_date date)
returns date
language sql
immutable
set search_path = ''
as $$
  select make_date(extract(year from p_invoice_date)::int
                   + case when extract(month from p_invoice_date) >= 4 then 1 else 0 end, 11, 30);
$$;

-- Money that khata receipts put on a bill (it goes back to that customer's account when the bill is cancelled).
create or replace function public.corrections_khata_collections(p_invoice_id uuid)
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(sum(sp.amount_paise), 0)::bigint
  from public.sales_payments sp
  where sp.invoice_id = p_invoice_id
    and exists (select 1 from public.khata_allocations a where a.sales_payment_id = sp.id and a.reversed_at is null);
$$;

-- The bill as GSTR-1 sees it (buyer, place of supply, tax by rate).
create or replace function public.corrections_invoice_snapshot(p_inv public.sales_invoices)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  select jsonb_build_object(
    'customer_gstin', p_inv.customer_gstin, 'customer_name', p_inv.customer_name,
    'customer_address', p_inv.customer_address, 'customer_state_code', p_inv.customer_state_code,
    'supply_type', p_inv.supply_type, 'place_of_supply_state', p_inv.place_of_supply_state,
    'is_inter_state', p_inv.is_inter_state,
    'taxable_paise', p_inv.taxable_paise, 'igst_paise', p_inv.igst_paise, 'cgst_paise', p_inv.cgst_paise,
    'sgst_paise', p_inv.sgst_paise, 'cess_paise', p_inv.cess_paise, 'total_paise', p_inv.total_paise,
    'rates', coalesce((
      select jsonb_agg(jsonb_build_object(
               'gst_rate', r.gst_rate, 'taxable_paise', r.taxable_paise, 'igst_paise', r.igst_paise,
               'cgst_paise', r.cgst_paise, 'sgst_paise', r.sgst_paise, 'cess_paise', r.cess_paise) order by r.gst_rate)
      from (
        select it.gst_rate, sum(it.taxable_paise)::bigint as taxable_paise, sum(it.igst_paise)::bigint as igst_paise,
               sum(it.cgst_paise)::bigint as cgst_paise, sum(it.sgst_paise)::bigint as sgst_paise,
               sum(it.cess_paise)::bigint as cess_paise
        from public.sales_invoice_items it
        where it.invoice_id = p_inv.id
        group by it.gst_rate
      ) r), '[]'::jsonb));
$$;

revoke execute on function public.corrections_cn_deadline(date) from public, anon, authenticated;
revoke execute on function public.corrections_khata_collections(uuid) from public, anon, authenticated;
revoke execute on function public.corrections_invoice_snapshot(public.sales_invoices) from public, anon, authenticated;

-- ── IRN of an e-invoice ─────────────────────────────────────────────────────

create table public.invoice_irns (
  invoice_id          uuid primary key references public.sales_invoices (id) on delete cascade,
  business_id         uuid not null references public.businesses (id) on delete cascade,
  -- SHA-256 of the document, 64 hex characters, as the IRP returns it.
  irn                 text not null check (irn ~ '^[0-9a-f]{64}$'),
  ack_no              text not null check (ack_no ~ '^[0-9]{1,20}$'),
  ack_date            timestamptz not null,
  -- The signed QR code (a JWT the IRP returns); printed as a QR on the invoice.
  signed_qr           text check (signed_qr is null or length(signed_qr) between 20 and 6000),
  source              text not null default 'manual' check (source in ('manual', 'irp_json')),
  status              text not null default 'active' check (status in ('active', 'cancelled')),
  -- IRP cancel reasons: 1 duplicate, 2 data entry mistake, 3 order cancelled, 4 others.
  cancel_reason_code  smallint check (cancel_reason_code is null or cancel_reason_code between 1 and 4),
  cancel_remark       text check (cancel_remark is null or length(cancel_remark) <= 100),
  cancelled_at        timestamptz,
  cancelled_by        uuid references auth.users (id) on delete set null,
  created_by          uuid references auth.users (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint invoice_irns_cancel_shape check (
    (status = 'cancelled') = (cancelled_at is not null and cancel_reason_code is not null))
);

create unique index invoice_irns_irn_uniq on public.invoice_irns (business_id, irn);
create index invoice_irns_business_idx on public.invoice_irns (business_id);
create index invoice_irns_cancelled_by_idx on public.invoice_irns (cancelled_by) where cancelled_by is not null;
create trigger invoice_irns_set_updated_at before update on public.invoice_irns
  for each row execute function public.set_updated_at();

-- A cancelled IRN is final (the IRP never re-issues one for that bill number).
create or replace function public.guard_invoice_irns()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'An IRN cannot be deleted. Cancel it within 24 hours instead.';
    end if;
    return old;
  end if;
  if old.status = 'cancelled' then
    raise exception 'A cancelled IRN cannot be changed';
  end if;
  if new.invoice_id <> old.invoice_id or new.business_id <> old.business_id or new.irn <> old.irn then
    raise exception 'The IRN of a bill cannot be replaced. Cancel it within 24 hours instead.';
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_invoice_irns() from public, anon, authenticated;

create trigger invoice_irns_guard before update or delete on public.invoice_irns
  for each row execute function public.guard_invoice_irns();

alter table public.invoice_irns enable row level security;

-- Visible exactly when the bill is (the bill's own policy applies inside the subquery).
create policy invoice_irns_select on public.invoice_irns for select to authenticated
  using (exists (select 1 from public.sales_invoices i where i.id = invoice_id));

revoke all on public.invoice_irns from public, anon, authenticated;
grant select on public.invoice_irns to authenticated;
grant all on public.invoice_irns to service_role;

-- Save the IRN of a bill (typed in, or read from the IRP's response JSON by the app).
-- p: { irn, ack_no, ack_date (timestamptz), signed_qr?, source? }
create or replace function public.save_invoice_irn(p_invoice_id uuid, p jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inv public.sales_invoices;
  v_row public.invoice_irns;
  v_other text;
  v_irn text := lower(regexp_replace(coalesce(p ->> 'irn', ''), '\s', '', 'g'));
  v_ack text := regexp_replace(coalesce(p ->> 'ack_no', ''), '\s', '', 'g');
  v_ack_date timestamptz;
  v_qr text := nullif(regexp_replace(coalesce(p ->> 'signed_qr', ''), '\s', '', 'g'), '');
  v_source text := coalesce(nullif(p ->> 'source', ''), 'manual');
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id;
  if not found
     or not public.has_perm(v_inv.business_id, 'sales.create')
     or not public.can_access_outlet(v_inv.outlet_id)
     or not (public.has_perm(v_inv.business_id, 'sales.view_all') or v_inv.created_by = auth.uid()) then
    raise exception 'You are not allowed to change this bill''s e-invoice details' using errcode = '42501';
  end if;
  if v_inv.status = 'cancelled' then
    raise exception 'This bill is cancelled';
  end if;
  if v_inv.document_type <> 'tax_invoice' then
    raise exception 'Only a tax invoice gets an IRN';
  end if;
  if v_irn !~ '^[0-9a-f]{64}$' then
    raise exception 'The IRN is the 64-character number on the IRP''s reply. Check it and try again.' using hint = 'invalid';
  end if;
  if v_ack !~ '^[0-9]{1,20}$' then
    raise exception 'Enter the acknowledgement number (digits only)' using hint = 'invalid';
  end if;
  begin
    v_ack_date := nullif(p ->> 'ack_date', '')::timestamptz;
  exception when others then
    v_ack_date := null;
  end;
  if v_ack_date is null then
    raise exception 'Enter the acknowledgement date and time' using hint = 'invalid';
  end if;
  if v_ack_date > now() + interval '10 minutes' then
    raise exception 'The acknowledgement time cannot be in the future' using hint = 'invalid';
  end if;
  if v_ack_date < (v_inv.invoice_date - 1)::timestamp at time zone 'Asia/Kolkata' then
    raise exception 'The acknowledgement cannot be older than the bill (%)', to_char(v_inv.invoice_date, 'DD/MM/YYYY')
      using hint = 'invalid';
  end if;
  if v_source not in ('manual', 'irp_json') then
    v_source := 'manual';
  end if;
  if v_qr is not null and length(v_qr) not between 20 and 6000 then
    raise exception 'The signed QR code does not look right' using hint = 'invalid';
  end if;

  select i.invoice_number into v_other
  from public.invoice_irns r join public.sales_invoices i on i.id = r.invoice_id
  where r.business_id = v_inv.business_id and r.irn = v_irn and r.invoice_id <> v_inv.id;
  if found then
    raise exception 'This IRN belongs to bill %', v_other using hint = 'invalid';
  end if;

  select * into v_row from public.invoice_irns where invoice_id = v_inv.id for update;
  if found then
    if v_row.status = 'cancelled' then
      raise exception 'The IRN of this bill was cancelled. A bill number gets only one IRN: change the buyer to make a new bill.'
        using hint = 'irn_cancelled';
    end if;
    if v_row.irn <> v_irn then
      raise exception 'This bill already has an IRN (% …). Cancel it first (within 24 hours) to replace it.', left(v_row.irn, 8)
        using hint = 'irn_exists';
    end if;
    update public.invoice_irns
    set ack_no = v_ack, ack_date = v_ack_date, signed_qr = coalesce(v_qr, signed_qr), source = v_source
    where invoice_id = v_inv.id;
  else
    insert into public.invoice_irns (invoice_id, business_id, irn, ack_no, ack_date, signed_qr, source, created_by)
    values (v_inv.id, v_inv.business_id, v_irn, v_ack, v_ack_date, v_qr, v_source, auth.uid());
  end if;

  perform public.write_audit(v_inv.business_id, auth.uid(), 'sale.irn_saved', 'sales_invoices', v_inv.id, null,
    jsonb_build_object('invoice_number', v_inv.invoice_number, 'irn', v_irn, 'ack_no', v_ack, 'ack_date', v_ack_date,
                       'source', v_source));
end;
$$;

-- Record that the IRN was cancelled on the IRP. Only within 24 hours of the acknowledgement.
create or replace function public.cancel_invoice_irn(p_invoice_id uuid, p_reason_code integer, p_remark text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inv public.sales_invoices;
  v_row public.invoice_irns;
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id;
  if not found or not public.has_perm(v_inv.business_id, 'sales.cancel') or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'You are not allowed to cancel an IRN' using errcode = '42501';
  end if;
  select * into v_row from public.invoice_irns where invoice_id = p_invoice_id for update;
  if not found or v_row.status <> 'active' then
    raise exception 'This bill has no IRN to cancel';
  end if;
  if now() - v_row.ack_date > interval '24 hours' then
    raise exception 'The IRP lets an IRN be cancelled only within 24 hours of its acknowledgement (% at %). Correct the bill with a credit note instead: Change buyer does it.',
      to_char(v_row.ack_date at time zone 'Asia/Kolkata', 'DD/MM/YYYY'), to_char(v_row.ack_date at time zone 'Asia/Kolkata', 'HH24:MI')
      using hint = 'irn_window_passed';
  end if;
  if p_reason_code is null or p_reason_code not between 1 and 4 then
    raise exception 'Pick why the IRN is cancelled' using hint = 'invalid';
  end if;
  update public.invoice_irns
  set status = 'cancelled', cancel_reason_code = p_reason_code,
      cancel_remark = nullif(left(trim(coalesce(p_remark, '')), 100), ''),
      cancelled_at = now(), cancelled_by = auth.uid()
  where invoice_id = p_invoice_id;
  perform public.write_audit(v_inv.business_id, auth.uid(), 'sale.irn_cancelled', 'sales_invoices', v_inv.id, null,
    jsonb_build_object('invoice_number', v_inv.invoice_number, 'irn', v_row.irn, 'reason_code', p_reason_code,
                       'remark', nullif(trim(coalesce(p_remark, '')), '')));
end;
$$;

revoke execute on function public.save_invoice_irn(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.cancel_invoice_irn(uuid, integer, text) from public, anon, authenticated;
grant execute on function public.save_invoice_irn(uuid, jsonb) to authenticated;
grant execute on function public.cancel_invoice_irn(uuid, integer, text) to authenticated;

-- ── Change buyer: cancel (or credit-note) and reissue ───────────────────────

create table public.invoice_reissues (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  outlet_id        uuid not null references public.outlets (id) on delete restrict,
  -- Idempotency key from the screen; also the new bill's client_uuid.
  client_uuid      uuid not null unique,
  old_invoice_id   uuid not null unique references public.sales_invoices (id) on delete restrict,
  new_invoice_id   uuid not null unique references public.sales_invoices (id) on delete restrict,
  credit_note_id   uuid unique references public.credit_notes (id) on delete restrict,
  method           text not null check (method in ('cancel', 'credit_note')),
  reason           text not null check (length(trim(reason)) between 3 and 300),
  old_buyer        jsonb not null,
  new_buyer        jsonb not null,
  -- Money already paid that moved to the new bill (not charged again).
  moved_paise      bigint not null default 0 check (moved_paise >= 0),
  -- What the buyer of the new bill still owes on it (khata).
  due_paise        bigint not null default 0 check (due_paise >= 0),
  -- Credit-note route, other customer: their khata money on the old bill, kept as their store credit.
  kept_paise       bigint not null default 0 check (kept_paise >= 0),
  -- The old bill had an IRN still inside its 24-hour window: cancel it on the IRP.
  irn_cancel_due   boolean not null default false,
  -- The new customer's khata went over their limit: who allowed it, by how much.
  over_limit       jsonb,
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now(),
  constraint invoice_reissues_method_note check ((method = 'credit_note') = (credit_note_id is not null))
);

create index invoice_reissues_business_idx on public.invoice_reissues (business_id, created_at desc);
create index invoice_reissues_outlet_idx on public.invoice_reissues (outlet_id);
create trigger invoice_reissues_immutable before update or delete on public.invoice_reissues
  for each row execute function public.forbid_change();

-- Which payment row of the old bill became which row of the new bill. A seam for the
-- drawer / day-close reports: a moved payment is not new money.
create table public.invoice_reissue_payments (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  reissue_id      uuid not null references public.invoice_reissues (id) on delete cascade,
  old_payment_id  uuid not null unique references public.sales_payments (id) on delete restrict,
  new_payment_id  uuid not null unique references public.sales_payments (id) on delete restrict
);

create index invoice_reissue_payments_reissue_idx on public.invoice_reissue_payments (reissue_id);
create index invoice_reissue_payments_business_idx on public.invoice_reissue_payments (business_id);
create trigger invoice_reissue_payments_immutable before update or delete on public.invoice_reissue_payments
  for each row execute function public.forbid_change();

alter table public.invoice_reissues enable row level security;
alter table public.invoice_reissue_payments enable row level security;

create policy invoice_reissues_select on public.invoice_reissues for select to authenticated
  using (exists (select 1 from public.sales_invoices i where i.id in (old_invoice_id, new_invoice_id)));
create policy invoice_reissue_payments_select on public.invoice_reissue_payments for select to authenticated
  using (exists (select 1 from public.invoice_reissues r where r.id = reissue_id));

revoke all on public.invoice_reissues, public.invoice_reissue_payments from public, anon, authenticated;
grant select on public.invoice_reissues, public.invoice_reissue_payments to authenticated;
grant all on public.invoice_reissues, public.invoice_reissue_payments to service_role;

-- Why the buyer of this bill cannot be changed here (null: it can).
create or replace function public.corrections_reissue_block(p_inv public.sales_invoices)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_lock boolean := public.gst_period_locked(p_inv.business_id, p_inv.invoice_date);
  v_old_irn boolean := exists (
    select 1 from public.invoice_irns r
    where r.invoice_id = p_inv.id and r.status = 'active' and now() - r.ack_date > interval '24 hours');
  v_trade boolean := exists (
    select 1 from public.sales_payments sp
    where sp.invoice_id = p_inv.id and sp.mode in ('exchange', 'finance', 'bank_offer'));
begin
  if p_inv.status <> 'posted' then
    return 'This bill is cancelled.';
  end if;
  if exists (select 1 from public.credit_notes c where c.invoice_id = p_inv.id) then
    return 'This bill has a return or credit note against it, so its buyer cannot be changed. Make a credit note for the rest and a new bill instead.';
  end if;
  if p_inv.tax_by_operator then
    return 'This is an app order on which the app pays the GST: its buyer is the app''s customer.';
  end if;
  if exists (select 1 from public.margin_sales m where m.invoice_id = p_inv.id) then
    return 'A second-hand (margin scheme) bill cannot change buyer here. Return the piece and sell it again.';
  end if;
  if (v_lock or v_old_irn or v_trade)
     and p_inv.cgst_paise + p_inv.sgst_paise + p_inv.igst_paise + p_inv.cess_paise > 0
     and public.ist_today() > public.corrections_cn_deadline(p_inv.invoice_date) then
    return format('Bill %s is dated %s. GST credit notes for it were allowed only until %s (section 34), so it cannot be corrected under GST now.',
                  p_inv.invoice_number, to_char(p_inv.invoice_date, 'DD/MM/YYYY'),
                  to_char(public.corrections_cn_deadline(p_inv.invoice_date), 'DD/MM/YYYY'));
  end if;
  return null;
end;
$$;

-- How the buyer is changed: 'cancel' (month not filed) or 'credit_note', and why, in plain words.
create or replace function public.corrections_reissue_method(p_inv public.sales_invoices, out method text, out why text)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if public.gst_period_locked(p_inv.business_id, p_inv.invoice_date) then
    method := 'credit_note';
    why := format('%s is filed (locked), so this bill stays as it is and gets a credit note dated today; the new bill is paid from that credit.',
                  public.gst_period_label(p_inv.invoice_date));
  elsif exists (select 1 from public.invoice_irns r
                where r.invoice_id = p_inv.id and r.status = 'active' and now() - r.ack_date > interval '24 hours') then
    method := 'credit_note';
    why := 'Its e-invoice IRN is more than 24 hours old and cannot be cancelled, so this bill gets a credit note dated today; the new bill is paid from that credit.';
  elsif exists (select 1 from public.sales_payments sp
                where sp.invoice_id = p_inv.id and sp.mode in ('exchange', 'finance', 'bank_offer')) then
    method := 'credit_note';
    why := 'An old item, finance or a bank offer paid part of this bill and stays on it, so this bill gets a credit note; the new bill is paid from that credit.';
  else
    method := 'cancel';
    why := 'This bill is cancelled (its number stays in the series, marked cancelled) and a new bill with a new number is made.';
  end if;
end;
$$;

revoke execute on function public.corrections_reissue_block(public.sales_invoices) from public, anon, authenticated;
revoke execute on function public.corrections_reissue_method(public.sales_invoices) from public, anon, authenticated;

-- What "Change buyer" will do, for the confirm screen. p_customer_id: the customer
-- picked (null: none, or not yet picked).
create or replace function public.reissue_plan(p_invoice_id uuid, p_customer_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_inv public.sales_invoices;
  v_method text;
  v_why text;
  v_irn public.invoice_irns;
  v_khata bigint;
  v_due bigint;
  v_balance bigint;
  v_limit bigint;
  v_same boolean;
  v_day_closed boolean;
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id;
  if not found or not public.can_access_outlet(v_inv.outlet_id)
     or not (public.has_perm(v_inv.business_id, 'sales.view_all')
             or (public.has_perm(v_inv.business_id, 'sales.view_own') and v_inv.created_by = auth.uid())) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select m.method, m.why into v_method, v_why from public.corrections_reissue_method(v_inv) m;
  select * into v_irn from public.invoice_irns where invoice_id = v_inv.id and status = 'active';
  v_khata := public.corrections_khata_collections(v_inv.id);
  v_same := p_customer_id is not distinct from v_inv.customer_id;
  v_due := v_inv.amount_due_paise + case when v_method = 'cancel' or not v_same then v_khata else 0 end;
  if p_customer_id is not null then
    if not exists (select 1 from public.customers c where c.id = p_customer_id and c.business_id = v_inv.business_id) then
      raise exception 'Customer not found';
    end if;
    v_balance := public.khata_balance_of(p_customer_id);
    select k.credit_limit_paise into v_limit from public.customer_khata k where k.customer_id = p_customer_id;
  end if;
  v_day_closed := v_method = 'cancel'
    and exists (select 1 from public.day_closes c where c.outlet_id = v_inv.outlet_id and c.close_date = v_inv.invoice_date)
    and coalesce((public.control_settings_of(v_inv.business_id)).lock_closed_days, false);

  return jsonb_build_object(
    'invoice_id', v_inv.id,
    'invoice_number', v_inv.invoice_number,
    'blocked', public.corrections_reissue_block(v_inv),
    'method', v_method,
    'why', v_why,
    'month_locked', public.gst_period_locked(v_inv.business_id, v_inv.invoice_date),
    'month_label', public.gst_period_label(v_inv.invoice_date),
    'earlier_month_open', date_trunc('month', v_inv.invoice_date) < date_trunc('month', public.ist_today()::timestamp)
                          and not public.gst_period_locked(v_inv.business_id, v_inv.invoice_date),
    'irn', case when v_irn.invoice_id is null then null else jsonb_build_object(
             'irn', v_irn.irn, 'ack_no', v_irn.ack_no, 'ack_date', v_irn.ack_date,
             'within_24h', now() - v_irn.ack_date <= interval '24 hours') end,
    'paid_paise', v_inv.total_paise - v_due,
    'due_paise', v_due,
    'old_customer_id', v_inv.customer_id,
    'khata', case when p_customer_id is null then null else jsonb_build_object(
               'customer_id', p_customer_id, 'balance_paise', v_balance, 'limit_paise', v_limit,
               'after_paise', v_balance + case when v_same then 0 else v_due end,
               'over', v_limit is not null and v_balance + case when v_same then 0 else v_due end > v_limit) end,
    'needs_approval', not public.has_perm(v_inv.business_id, 'sales.cancel')
                      or (v_day_closed and not public.has_perm(v_inv.business_id, 'approvals.grant')),
    'day_closed', v_day_closed
  );
end;
$$;

revoke execute on function public.reissue_plan(uuid, uuid) from public, anon, authenticated;
grant execute on function public.reissue_plan(uuid, uuid) to authenticated;

-- Change the buyer of a bill (or move a khata bill to another customer).
-- p: { client_uuid, reason, customer_id?, buyer?: { name, gstin, phone, email, address, pincode, state_code },
--      approval_id? (kind cancel_bill: a cashier without sales.cancel, or a closed day) }
-- Keys present in buyer win over the picked customer's record.
-- Returns { reissue_id, new_invoice_id, new_invoice_number, method, credit_note_id, credit_note_number,
--           irn_cancel_due, moved_paise, due_paise, over_limit, old_customer_id, new_customer_id, duplicate }.
create or replace function public.reissue_sales_invoice(p_invoice_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_buyer jsonb := coalesce(p -> 'buyer', '{}'::jsonb);
  v_customer_id uuid := nullif(p ->> 'customer_id', '')::uuid;
  v_approval uuid := nullif(p ->> 'approval_id', '')::uuid;
  v_existing public.invoice_reissues;
  v_old public.sales_invoices;
  v_new public.sales_invoices;
  v_customer public.customers;
  v_name text; v_gstin text; v_phone text; v_email text; v_address text; v_pincode text; v_state text;
  v_supply text;
  v_block text;
  v_method text;
  v_why text;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_series public.invoice_series;
  v_number text;
  v_new_id uuid := gen_random_uuid();
  v_khata bigint;
  v_due bigint;
  v_applied bigint := 0;
  v_kept bigint := 0;
  v_moved bigint := 0;
  v_cn_series public.invoice_series;
  v_note_id uuid;
  v_note_number text;
  v_irn_due boolean := false;
  v_serials jsonb;
  v_s jsonb;
  v_item record;
  v_line public.sales_invoice_items;
  v_new_line public.sales_invoice_items;
  v_product public.products;
  v_pay public.sales_payments;
  v_new_pay uuid;
  v_pairs jsonb := '[]'::jsonb;
  v_seen uuid[];
  v_order uuid;
  v_limit bigint;
  v_balance bigint;
  v_over jsonb;
  v_reissue_id uuid := gen_random_uuid();
  v_track boolean;
  v_prev_no_return text;
begin
  if v_client is null then
    raise exception 'Missing request id';
  end if;
  -- A retried "Confirm" returns what was already done.
  select * into v_existing from public.invoice_reissues where client_uuid = v_client;
  if found then
    if v_existing.old_invoice_id <> p_invoice_id then
      raise exception 'Duplicate request id';
    end if;
    return jsonb_build_object('reissue_id', v_existing.id, 'new_invoice_id', v_existing.new_invoice_id,
      'new_invoice_number', (select i.invoice_number from public.sales_invoices i where i.id = v_existing.new_invoice_id),
      'method', v_existing.method, 'credit_note_id', v_existing.credit_note_id,
      'credit_note_number', (select c.credit_note_number from public.credit_notes c where c.id = v_existing.credit_note_id),
      'irn_cancel_due', v_existing.irn_cancel_due, 'moved_paise', v_existing.moved_paise, 'due_paise', v_existing.due_paise,
      'over_limit', v_existing.over_limit, 'old_customer_id', (v_existing.old_buyer ->> 'customer_id'),
      'new_customer_id', (v_existing.new_buyer ->> 'customer_id'), 'duplicate', true);
  end if;

  select * into v_old from public.sales_invoices where id = p_invoice_id for update;
  if not found or not public.is_member(v_old.business_id) then
    raise exception 'You are not allowed to change this bill' using errcode = '42501';
  end if;
  if v_approval is not null then
    perform public.use_approval(v_approval, array['cancel_bill'], v_old.business_id, v_actor, v_old.id, false);
  end if;
  if not public.has_perm(v_old.business_id, 'sales.cancel') or not public.can_access_outlet(v_old.outlet_id) then
    raise exception 'Changing the buyer cancels this bill: a manager has to approve it.' using errcode = '42501', hint = 'needs_approval';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Say why the buyer is changed';
  end if;
  if length(v_reason) > 200 then
    v_reason := left(v_reason, 200);
  end if;
  v_block := public.corrections_reissue_block(v_old);
  if v_block is not null then
    raise exception '%', v_block using hint = 'reissue_blocked';
  end if;
  select m.method, m.why into v_method, v_why from public.corrections_reissue_method(v_old) m;

  -- The new buyer.
  if v_customer_id is not null then
    select * into v_customer from public.customers where id = v_customer_id and business_id = v_old.business_id;
    if not found then
      raise exception 'Customer not found';
    end if;
  end if;
  v_gstin := nullif(upper(regexp_replace(coalesce(case when v_buyer ? 'gstin' then v_buyer ->> 'gstin' else v_customer.gstin end, ''), '\s', '', 'g')), '');
  v_name := nullif(trim(coalesce(case when v_buyer ? 'name' then v_buyer ->> 'name' else v_customer.name end, '')), '');
  v_phone := nullif(trim(coalesce(case when v_buyer ? 'phone' then v_buyer ->> 'phone' else v_customer.phone end, '')), '');
  v_email := nullif(lower(trim(coalesce(case when v_buyer ? 'email' then v_buyer ->> 'email' else v_customer.email end, ''))), '');
  v_address := nullif(trim(coalesce(case when v_buyer ? 'address' then v_buyer ->> 'address'
                                     else concat_ws(', ', v_customer.address_line1, v_customer.address_line2, v_customer.city) end, '')), '');
  v_pincode := nullif(trim(coalesce(case when v_buyer ? 'pincode' then v_buyer ->> 'pincode' else v_customer.pincode end, '')), '');
  v_state := nullif(trim(coalesce(case when v_buyer ? 'state_code' then v_buyer ->> 'state_code' else v_customer.state_code end, '')), '');
  if v_gstin is not null and v_gstin !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' then
    raise exception 'Check the GSTIN: it should look like 27AAPFU0939F1ZV' using hint = 'invalid';
  end if;
  if v_gstin is not null and v_name is null then
    raise exception 'Enter the buyer''s name (as on their GST registration)' using hint = 'invalid';
  end if;
  if v_pincode is not null and v_pincode !~ '^[1-9][0-9]{5}$' then
    raise exception 'Check the PIN code' using hint = 'invalid';
  end if;
  if v_state is not null and v_state !~ '^[0-9]{2}$' then
    v_state := null;
  end if;
  v_supply := case when v_gstin is not null then 'b2b' else 'b2c' end;
  if v_gstin is not null then
    v_state := left(v_gstin, 2);
  end if;
  if v_customer_id is not distinct from v_old.customer_id
     and v_gstin is not distinct from v_old.customer_gstin
     and coalesce(v_name, '') = coalesce(v_old.customer_name, '') then
    raise exception 'That is already the buyer on this bill' using hint = 'invalid';
  end if;

  v_khata := public.corrections_khata_collections(v_old.id);
  if v_method = 'cancel' then
    v_due := v_old.amount_due_paise + v_khata;
  else
    v_kept := case when v_customer_id is distinct from v_old.customer_id then v_khata else 0 end;
    v_due := v_old.amount_due_paise + v_kept;
    v_applied := v_old.total_paise - v_due;
  end if;
  if v_due > 0 and v_customer_id is null then
    raise exception 'Rs % of this bill is still unpaid (khata). Pick a customer from your list to move it to.',
      to_char(v_due / 100.0, 'FM999999999990.00') using hint = 'needs_customer';
  end if;
  v_irn_due := v_method = 'cancel' and exists (
    select 1 from public.invoice_irns r where r.invoice_id = v_old.id and r.status = 'active');

  -- Serial pieces on the bill: sold again on the new bill (same warranty).
  select coalesce(jsonb_agg(jsonb_build_object('line_no', it.line_no, 'serial', s.serial, 'serial_id', s.serial_id,
                                               'sold_on', ps.sold_on, 'warranty_until', ps.warranty_until)), '[]'::jsonb)
  into v_serials
  from public.sales_item_serials s
  join public.sales_invoice_items it on it.id = s.invoice_item_id
  join public.product_serials ps on ps.id = s.serial_id
  where s.invoice_id = v_old.id and s.state = 'sold';

  -- The new number first, so the old bill can name it.
  v_series := public.lock_series(v_old.business_id, v_old.outlet_id, null, 'invoice', v_fy);
  v_number := public.format_series_number(v_series.number_format, v_series.prefix, v_fy, v_series.next_number);
  update public.invoice_series set next_number = v_series.next_number + 1 where id = v_series.id;

  if v_method = 'cancel' then
    -- Stock back exactly as it went out (as cancel_sales_invoice does); the new bill takes it again below.
    for v_item in
      select m.product_id, sum(m.quantity_delta) as qty
      from public.stock_movements m
      where m.source_table = 'sales_invoices' and m.source_id = v_old.id and m.movement_type = 'sale'
      group by m.product_id
      having sum(m.quantity_delta) <> 0
      order by m.product_id
    loop
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_old.business_id, v_old.outlet_id, v_item.product_id, -v_item.qty, 'sale_cancel',
              'sales_invoices', v_old.id, left('Cancelled ' || v_old.invoice_number || ': buyer changed, reissued as ' || v_number, 300), v_actor);
    end loop;
    -- The cancel triggers give back what the bill used: khata receipts' money, store credit, an
    -- advance, gift vouchers, serial pieces, recipe stock, reward points. The month and day locks apply.
    update public.sales_invoices
    set status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor,
        cancel_reason = left(v_reason || ' · buyer changed, reissued as ' || v_number, 300), amount_due_paise = 0
    where id = v_old.id;
    update public.notification_jobs
    set status = 'failed', last_error = 'Invoice was cancelled before sending'
    where related_table = 'sales_invoices' and related_id = v_old.id and status = 'queued';
  else
    -- A credit note for the whole bill, dated today, against the old bill.
    v_cn_series := public.lock_series(v_old.business_id, v_old.outlet_id, null, 'credit_note', v_fy);
    v_note_number := public.format_series_number(v_cn_series.number_format, v_cn_series.prefix, v_fy, v_cn_series.next_number);
    update public.invoice_series set next_number = v_cn_series.next_number + 1 where id = v_cn_series.id;
    v_note_id := gen_random_uuid();
    insert into public.credit_notes (
      id, business_id, outlet_id, invoice_id, series_id, credit_note_number, financial_year, credit_note_date,
      seller_gstin, reason, restock, is_inter_state,
      taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, round_off_paise, total_paise,
      adjusted_against_due_paise, refund_paise, refund_mode, created_by
    ) values (
      v_note_id, v_old.business_id, v_old.outlet_id, v_old.id, v_cn_series.id, v_note_number, v_fy, v_today,
      v_old.seller_gstin, left('Buyer changed: ' || v_reason || ' · new bill ' || v_number, 300), true, v_old.is_inter_state,
      v_old.taxable_paise, v_old.cgst_paise, v_old.sgst_paise, v_old.igst_paise, v_old.cess_paise, v_old.round_off_paise,
      v_old.total_paise,
      -- What was owed on the old bill, plus what pays for the new one; the rest is kept as store credit.
      v_old.amount_due_paise + v_applied, v_kept, null, v_actor
    );
    -- Nothing physically comes back (the new bill sells the same lines), so a product marked
    -- "cannot be returned" is no reason to refuse this note (refunds guard on credit_note_items).
    v_prev_no_return := current_setting('sethly.allow_no_return', true);
    perform set_config('sethly.allow_no_return', 'on', true);
    for v_line in select * from public.sales_invoice_items where invoice_id = v_old.id order by line_no loop
      insert into public.credit_note_items (
        credit_note_id, business_id, invoice_item_id, line_no, product_id, description, hsn_code, quantity,
        unit_code, unit_price_paise, taxable_paise, gst_rate, cess_rate,
        cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise, return_reason, restocked
      ) values (
        v_note_id, v_old.business_id, v_line.id, v_line.line_no, v_line.product_id, v_line.description, v_line.hsn_code,
        v_line.quantity, v_line.unit_code, v_line.unit_price_paise, v_line.taxable_paise, v_line.gst_rate, v_line.cess_rate,
        v_line.cgst_paise, v_line.sgst_paise, v_line.igst_paise, v_line.cess_paise, v_line.total_paise, 'other', true
      );
    end loop;
    perform set_config('sethly.allow_no_return', coalesce(v_prev_no_return, ''), true);
    -- Stock back as a return would (the new bill takes it again below).
    for v_item in
      select m.product_id, sum(m.quantity_delta) as qty
      from public.stock_movements m
      where m.source_table = 'sales_invoices' and m.source_id = v_old.id and m.movement_type = 'sale'
      group by m.product_id
      having sum(m.quantity_delta) <> 0
      order by m.product_id
    loop
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_old.business_id, v_old.outlet_id, v_item.product_id, -v_item.qty, 'sale_return',
              'credit_notes', v_note_id, left('Credit note ' || v_note_number || ': buyer changed on ' || v_old.invoice_number, 300), v_actor);
    end loop;
    if v_old.amount_due_paise > 0 then
      update public.sales_invoices set amount_due_paise = 0 where id = v_old.id;
    end if;
    if v_applied + v_kept > 0 then
      insert into public.store_credits (business_id, outlet_id, credit_note_id, customer_id, customer_name, customer_phone,
                                        code, original_paise, balance_paise, created_by)
      values (v_old.business_id, v_old.outlet_id, v_note_id, v_old.customer_id, v_old.customer_name, v_old.customer_phone,
              v_note_number, v_applied + v_kept, v_applied + v_kept, v_actor);
      insert into public.store_credit_entries (business_id, store_credit_id, kind, amount_paise, note, created_by)
      select v_old.business_id, sc.id, 'issued', v_applied + v_kept,
             left('Credit note ' || v_note_number || ': buyer changed on ' || v_old.invoice_number, 300), v_actor
      from public.store_credits sc where sc.credit_note_id = v_note_id;
    end if;
  end if;

  -- The new bill: same lines and values (every column, so features that add columns keep theirs), new
  -- number, today, the new buyer. It names the bill it replaces.
  v_new := jsonb_populate_record(null::public.sales_invoices, to_jsonb(v_old) || jsonb_build_object(
    'id', v_new_id, 'series_id', v_series.id, 'pos_device_id', null, 'invoice_number', v_number,
    'financial_year', v_fy, 'invoice_date', v_today,
    'customer_id', v_customer_id, 'customer_name', v_name, 'customer_phone', v_phone, 'customer_email', v_email,
    'customer_gstin', v_gstin, 'customer_address', v_address, 'customer_pincode', v_pincode,
    'customer_state_code', v_state, 'supply_type', v_supply, 'amount_due_paise', v_due,
    'status', 'posted', 'cancelled_at', null, 'cancelled_by', null, 'cancel_reason', null,
    'public_token', public.random_token(), 'public_token_revoked_at', null,
    'client_uuid', v_client, 'source', 'back_office', 'created_by', v_actor, 'created_at', now(), 'updated_at', now(),
    'notes', left(concat_ws(' · ', nullif(trim(coalesce(v_old.notes, '')), ''),
                  format('Issued in place of bill %s dated %s (buyer corrected)', v_old.invoice_number,
                         to_char(v_old.invoice_date, 'DD/MM/YYYY'))), 500),
    'meta', coalesce(v_old.meta, '{}'::jsonb) || jsonb_build_object('reissue_of', v_old.id, 'reissue_of_number', v_old.invoice_number)
  ));
  insert into public.sales_invoices select (v_new).*;

  for v_line in select * from public.sales_invoice_items where invoice_id = v_old.id order by line_no loop
    v_seen := array(select m.id from public.stock_movements m
                    where m.source_table = 'sales_invoices' and m.source_id = v_new_id and m.movement_type = 'consumption');
    v_new_line := jsonb_populate_record(null::public.sales_invoice_items, to_jsonb(v_line) || jsonb_build_object(
      'id', gen_random_uuid(), 'invoice_id', v_new_id, 'created_at', now(), 'updated_at', now()));
    insert into public.sales_invoice_items select (v_new_line).*;
    -- Credit-note route: recipe stock was used once by the first sale and a credit note does not give it
    -- back, so the second use is undone. (A kit's parts did come back on the credit note.)
    if v_method = 'credit_note'
       and not coalesce((select pr.is_kit from public.products pr where pr.id = v_line.product_id), false) then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      select v_old.business_id, m.outlet_id, m.product_id, -sum(m.quantity_delta), 'consumption_reversal',
             'sales_invoices', v_new_id, left('Already used on ' || v_old.invoice_number || ' (buyer changed)', 300), v_actor
      from public.stock_movements m
      where m.source_table = 'sales_invoices' and m.source_id = v_new_id and m.movement_type = 'consumption'
        and m.id <> all (v_seen)
      group by m.outlet_id, m.product_id
      having sum(m.quantity_delta) <> 0;
    end if;
  end loop;

  -- The new bill takes the stock the old one gave back.
  for v_item in
    select m.product_id, sum(m.quantity_delta) as qty
    from public.stock_movements m
    where m.source_table = 'sales_invoices' and m.source_id = v_old.id and m.movement_type = 'sale'
    group by m.product_id
    having sum(m.quantity_delta) <> 0
    order by m.product_id
  loop
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    values (v_old.business_id, v_old.outlet_id, v_item.product_id, v_item.qty, 'sale',
            'sales_invoices', v_new_id, left('Sale ' || v_number || ' (in place of ' || v_old.invoice_number || ')', 300), v_actor);
  end loop;

  for v_s in select value from jsonb_array_elements(v_serials) loop
    select * into v_new_line from public.sales_invoice_items where invoice_id = v_new_id and line_no = (v_s ->> 'line_no')::integer;
    select * into v_product from public.products where id = v_new_line.product_id;
    perform public.trade_sell_serial(v_new, v_new_line, v_product, v_s ->> 'serial', v_actor);
    update public.product_serials
    set sold_on = coalesce(nullif(v_s ->> 'sold_on', '')::date, sold_on),
        warranty_until = nullif(v_s ->> 'warranty_until', '')::date
    where id = (v_s ->> 'serial_id')::uuid;
  end loop;

  -- Payments: the money already taken moves to the new bill. Nothing is charged again.
  if v_method = 'cancel' then
    for v_pay in
      select sp.* from public.sales_payments sp
      where sp.invoice_id = v_old.id
        -- a khata receipt's share went back to that customer's account with the cancel
        and not exists (select 1 from public.khata_allocations a where a.sales_payment_id = sp.id)
      order by sp.created_at, sp.id
    loop
      insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, is_collection, received_on, created_by)
      values (v_new_id, v_old.business_id, v_pay.mode, v_pay.amount_paise, v_pay.reference, v_pay.is_collection,
              -- Cash: the drawer took the old bill's cash out when it was cancelled, so it comes back in now.
              case when v_pay.mode = 'cash' then v_today else v_pay.received_on end, v_actor)
      returning id into v_new_pay;
      if v_pay.mode <> 'credit' then
        v_moved := v_moved + v_pay.amount_paise;
      end if;
      v_pairs := v_pairs || jsonb_build_object('old', v_pay.id, 'new', v_new_pay);
    end loop;
  else
    if v_applied > 0 then
      insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, is_collection, received_on, created_by)
      values (v_new_id, v_old.business_id, 'store_credit', v_applied, v_note_number, false, v_today, v_actor);
      v_moved := v_applied;
    end if;
    if v_due > 0 then
      insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, is_collection, received_on, created_by)
      values (v_new_id, v_old.business_id, 'credit', v_due, null, false, v_today, v_actor);
    end if;
  end if;

  -- The tip, the table order and the transport details follow the bill.
  update public.bill_tips set invoice_id = v_new_id where invoice_id = v_old.id;
  update public.order_bills set invoice_id = v_new_id, client_uuid = v_client where invoice_id = v_old.id
  returning order_id into v_order;
  if v_order is not null then
    begin
      perform public.loyalty_earn(v_new_id, v_order);
    exception when others then
      raise warning 'Reward points were not given for bill %: %', v_number, sqlerrm;
    end;
  end if;
  insert into public.invoice_transport_details
  select (jsonb_populate_record(null::public.invoice_transport_details, to_jsonb(t) || jsonb_build_object(
            'invoice_id', v_new_id, 'updated_by', v_actor, 'created_at', now(), 'updated_at', now()))).*
  from public.invoice_transport_details t where t.invoice_id = v_old.id;

  -- The new customer's khata limit: the khata trigger refused the bill if the business blocks it and
  -- this person may not allow it; otherwise an override is logged.
  if v_customer_id is not null and v_due > 0 and v_customer_id is distinct from v_old.customer_id then
    select k.credit_limit_paise into v_limit from public.customer_khata k where k.customer_id = v_customer_id;
    v_balance := public.khata_balance_of(v_customer_id);
    if v_limit is not null and v_balance > v_limit then
      v_over := jsonb_build_object('limit_paise', v_limit, 'balance_paise', v_balance, 'over_paise', v_balance - v_limit,
                                   'allowed_by', v_actor);
      perform public.write_audit(v_old.business_id, v_actor, 'khata.over_limit_allowed', 'sales_invoices', v_new_id, null,
        jsonb_build_object('invoice_number', v_number, 'customer_id', v_customer_id) || v_over);
    end if;
  end if;

  insert into public.invoice_reissues (id, business_id, outlet_id, client_uuid, old_invoice_id, new_invoice_id, credit_note_id,
                                       method, reason, old_buyer, new_buyer, moved_paise, due_paise, kept_paise,
                                       irn_cancel_due, over_limit, created_by)
  values (v_reissue_id, v_old.business_id, v_old.outlet_id, v_client, v_old.id, v_new_id, v_note_id, v_method, v_reason,
          jsonb_build_object('customer_id', v_old.customer_id, 'name', v_old.customer_name, 'gstin', v_old.customer_gstin,
                             'phone', v_old.customer_phone, 'supply_type', v_old.supply_type),
          jsonb_build_object('customer_id', v_customer_id, 'name', v_name, 'gstin', v_gstin, 'phone', v_phone,
                             'supply_type', v_supply),
          v_moved, v_due, v_kept, v_irn_due, v_over, v_actor);
  insert into public.invoice_reissue_payments (business_id, reissue_id, old_payment_id, new_payment_id)
  select v_old.business_id, v_reissue_id, (x ->> 'old')::uuid, (x ->> 'new')::uuid from jsonb_array_elements(v_pairs) x;

  if v_method = 'cancel' then
    perform public.write_audit(v_old.business_id, v_actor, 'sale.cancelled', 'sales_invoices', v_old.id,
      jsonb_build_object('status', 'posted', 'total_paise', v_old.total_paise),
      jsonb_build_object('status', 'cancelled', 'reason', v_reason, 'invoice_number', v_old.invoice_number,
                         'reissued_as', v_number));
  else
    perform public.write_audit(v_old.business_id, v_actor, 'sale.credit_note', 'credit_notes', v_note_id, null,
      jsonb_build_object('credit_note_number', v_note_number, 'invoice_number', v_old.invoice_number,
                         'total_paise', v_old.total_paise, 'reason', v_reason, 'reissued_as', v_number));
  end if;
  perform public.write_audit(v_old.business_id, v_actor, 'sale.reissued', 'sales_invoices', v_new_id,
    jsonb_build_object('invoice_number', v_old.invoice_number, 'customer_id', v_old.customer_id,
                       'customer_name', v_old.customer_name, 'customer_gstin', v_old.customer_gstin,
                       'created_by', v_old.created_by),
    jsonb_build_object('invoice_number', v_number, 'customer_id', v_customer_id, 'customer_name', v_name,
                       'customer_gstin', v_gstin, 'method', v_method, 'reason', v_reason, 'moved_paise', v_moved,
                       'credit_note_number', v_note_number));

  return jsonb_build_object('reissue_id', v_reissue_id, 'new_invoice_id', v_new_id, 'new_invoice_number', v_number,
    'method', v_method, 'credit_note_id', v_note_id, 'credit_note_number', v_note_number, 'irn_cancel_due', v_irn_due,
    'moved_paise', v_moved, 'due_paise', v_due, 'over_limit', v_over, 'old_customer_id', v_old.customer_id,
    'new_customer_id', v_customer_id, 'duplicate', false);
end;
$$;

revoke execute on function public.reissue_sales_invoice(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.reissue_sales_invoice(uuid, jsonb) to authenticated;

-- ── Credit note for a value only (price drop, rate difference) ──────────────

create table public.credit_note_values (
  credit_note_id  uuid primary key references public.credit_notes (id) on delete cascade,
  business_id     uuid not null references public.businesses (id) on delete cascade,
  client_uuid     uuid not null unique,
  kind            text not null default 'price_drop' check (kind in ('price_drop', 'rate_difference', 'other')),
  created_at      timestamptz not null default now()
);

-- The GST of a value-only note, line by line (the note has no returned quantities).
create table public.credit_note_value_lines (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  credit_note_id   uuid not null references public.credit_notes (id) on delete cascade,
  invoice_item_id  uuid not null references public.sales_invoice_items (id) on delete restrict,
  line_no          integer not null,
  description      text not null,
  hsn_code         text,
  unit_code        text not null default 'PCS',
  gst_rate         numeric(5,2) not null default 0,
  cess_rate        numeric(5,2) not null default 0,
  -- What the customer gets back for this line, tax included, as entered.
  amount_paise     bigint not null check (amount_paise > 0),
  taxable_paise    bigint not null check (taxable_paise >= 0),
  cgst_paise       bigint not null default 0 check (cgst_paise >= 0),
  sgst_paise       bigint not null default 0 check (sgst_paise >= 0),
  igst_paise       bigint not null default 0 check (igst_paise >= 0),
  cess_paise       bigint not null default 0 check (cess_paise >= 0),
  total_paise      bigint not null check (total_paise >= 0),
  created_at       timestamptz not null default now(),
  unique (credit_note_id, line_no),
  constraint credit_note_value_lines_total check (total_paise = taxable_paise + cgst_paise + sgst_paise + igst_paise + cess_paise)
);

create index credit_note_values_business_idx on public.credit_note_values (business_id);
create index credit_note_value_lines_business_idx on public.credit_note_value_lines (business_id);
create index credit_note_value_lines_item_idx on public.credit_note_value_lines (invoice_item_id);
create trigger credit_note_values_immutable before update or delete on public.credit_note_values
  for each row execute function public.forbid_change();
create trigger credit_note_value_lines_immutable before update or delete on public.credit_note_value_lines
  for each row execute function public.forbid_change();

alter table public.credit_note_values enable row level security;
alter table public.credit_note_value_lines enable row level security;

create policy credit_note_values_select on public.credit_note_values for select to authenticated
  using (exists (select 1 from public.credit_notes c where c.id = credit_note_id));
create policy credit_note_value_lines_select on public.credit_note_value_lines for select to authenticated
  using (exists (select 1 from public.credit_notes c where c.id = credit_note_id));

revoke all on public.credit_note_values, public.credit_note_value_lines from public, anon, authenticated;
grant select on public.credit_note_values, public.credit_note_value_lines to authenticated;
grant all on public.credit_note_values, public.credit_note_value_lines to service_role;

-- One line's GST worked back from an amount that includes it: taxable = amount ÷ (1 + rate) to the paisa,
-- CGST = SGST = taxable × half the rate (each rounded), IGST = taxable × rate.
create or replace function public.corrections_value_tax(
  p_amount bigint, p_rate numeric, p_cess_rate numeric, p_inter boolean,
  out taxable bigint, out cgst bigint, out sgst bigint, out igst bigint, out cess bigint)
language plpgsql
immutable
set search_path = ''
as $$
begin
  taxable := round(p_amount * 100.0 / (100 + coalesce(p_rate, 0) + coalesce(p_cess_rate, 0)))::bigint;
  cgst := 0; sgst := 0; igst := 0;
  if p_inter then
    igst := round(taxable * coalesce(p_rate, 0) / 100.0)::bigint;
  else
    cgst := round(taxable * coalesce(p_rate, 0) / 200.0)::bigint;
    sgst := cgst;
  end if;
  cess := round(taxable * coalesce(p_cess_rate, 0) / 100.0)::bigint;
end;
$$;

revoke execute on function public.corrections_value_tax(bigint, numeric, numeric, boolean) from public, anon, authenticated;

-- p: { client_uuid, reason, kind?, lines: [{ invoice_item_id, amount_paise }], refund_mode }
-- refund_mode: cash | upi | card | bank_transfer | store_credit. What the customer still owes on the
-- bill is reduced first; the rest is paid back that way.
-- Returns { credit_note_id, credit_note_number, total_paise, adjusted_paise, refund_paise, duplicate }.
create or replace function public.create_value_credit_note(p_invoice_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_kind text := coalesce(nullif(p ->> 'kind', ''), 'price_drop');
  v_mode text := nullif(p ->> 'refund_mode', '');
  v_existing public.credit_note_values;
  v_inv public.sales_invoices;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_series public.invoice_series;
  v_number text;
  v_note_id uuid := gen_random_uuid();
  v_req jsonb;
  v_item public.sales_invoice_items;
  v_amount bigint;
  v_left bigint;
  v_tax record;
  v_rows jsonb := '[]'::jsonb;
  v_row jsonb;
  v_line integer := 0;
  v_sum_amount bigint := 0;
  v_taxable bigint := 0; v_cgst bigint := 0; v_sgst bigint := 0; v_igst bigint := 0; v_cess bigint := 0;
  v_total bigint;
  v_adjust bigint;
  v_refund bigint;
  v_prev_no_return text := current_setting('sethly.allow_no_return', true);
begin
  if v_client is null then
    raise exception 'Missing request id';
  end if;
  select * into v_existing from public.credit_note_values where client_uuid = v_client;
  if found then
    return (select jsonb_build_object('credit_note_id', c.id, 'credit_note_number', c.credit_note_number,
                                      'total_paise', c.total_paise, 'adjusted_paise', c.adjusted_against_due_paise,
                                      'refund_paise', c.refund_paise, 'duplicate', true)
            from public.credit_notes c where c.id = v_existing.credit_note_id);
  end if;

  select * into v_inv from public.sales_invoices where id = p_invoice_id for update;
  if not found or not public.has_perm(v_inv.business_id, 'sales.credit_note') or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'You are not allowed to issue credit notes' using errcode = '42501';
  end if;
  if v_inv.status <> 'posted' then
    raise exception 'This bill is cancelled';
  end if;
  if v_inv.document_type <> 'tax_invoice' then
    raise exception 'No GST was charged on this bill. Give a discount outside GST (commercial credit note) instead.' using hint = 'not_taxed';
  end if;
  if v_inv.cgst_paise + v_inv.sgst_paise + v_inv.igst_paise + v_inv.cess_paise > 0
     and v_today > public.corrections_cn_deadline(v_inv.invoice_date) then
    raise exception 'Bill % is dated %. GST credit notes for it were allowed only until % (section 34), so its GST cannot be reduced now. Give the customer a discount outside GST (a commercial credit note) instead.',
      v_inv.invoice_number, to_char(v_inv.invoice_date, 'DD/MM/YYYY'), to_char(public.corrections_cn_deadline(v_inv.invoice_date), 'DD/MM/YYYY')
      using hint = 'cn_deadline';
  end if;
  if length(v_reason) < 3 then
    raise exception 'A reason is required for a credit note';
  end if;
  if v_kind not in ('price_drop', 'rate_difference', 'other') then
    v_kind := 'other';
  end if;
  if p -> 'lines' is null or jsonb_typeof(p -> 'lines') <> 'array' or jsonb_array_length(p -> 'lines') = 0 then
    raise exception 'Enter the amount to give back';
  end if;

  for v_req in select value from jsonb_array_elements(p -> 'lines') loop
    v_amount := nullif(v_req ->> 'amount_paise', '')::bigint;
    if v_amount is null or v_amount <= 0 then
      continue;
    end if;
    select * into v_item from public.sales_invoice_items
    where id = nullif(v_req ->> 'invoice_item_id', '')::uuid and invoice_id = v_inv.id;
    if not found then
      raise exception 'Item does not belong to this bill';
    end if;
    if v_rows @> jsonb_build_array(jsonb_build_object('invoice_item_id', v_item.id)) then
      raise exception 'The same line was listed twice';
    end if;
    -- What is left of the line after returns and earlier value notes.
    v_left := v_item.total_paise
      - coalesce((select sum(ci.total_paise) from public.credit_note_items ci where ci.invoice_item_id = v_item.id), 0)
      - coalesce((select sum(vl.amount_paise) from public.credit_note_value_lines vl where vl.invoice_item_id = v_item.id), 0);
    if v_amount > v_left then
      raise exception 'Only Rs % of "%" can still be credited', to_char(greatest(v_left, 0) / 100.0, 'FM999999999990.00'), v_item.description
        using hint = 'too_much';
    end if;
    if v_item.tax_by_operator or (v_item.gst_rate = 0 and v_item.cess_rate = 0) then
      select v_amount as taxable, 0::bigint as cgst, 0::bigint as sgst, 0::bigint as igst, 0::bigint as cess into v_tax;
    else
      select * into v_tax from public.corrections_value_tax(v_amount, v_item.gst_rate, v_item.cess_rate, v_inv.is_inter_state);
    end if;
    v_line := v_line + 1;
    v_rows := v_rows || jsonb_build_object(
      'invoice_item_id', v_item.id, 'line_no', v_line, 'description', v_item.description, 'hsn_code', v_item.hsn_code,
      'unit_code', v_item.unit_code, 'gst_rate', v_item.gst_rate, 'cess_rate', v_item.cess_rate, 'amount_paise', v_amount,
      'taxable_paise', v_tax.taxable, 'cgst_paise', v_tax.cgst, 'sgst_paise', v_tax.sgst, 'igst_paise', v_tax.igst,
      'cess_paise', v_tax.cess);
    v_sum_amount := v_sum_amount + v_amount;
    v_taxable := v_taxable + v_tax.taxable;
    v_cgst := v_cgst + v_tax.cgst;
    v_sgst := v_sgst + v_tax.sgst;
    v_igst := v_igst + v_tax.igst;
    v_cess := v_cess + v_tax.cess;
  end loop;
  if v_line = 0 then
    raise exception 'Enter the amount to give back';
  end if;

  -- The note is for exactly the amount entered; a paisa of rounding goes on its round-off.
  v_total := v_sum_amount;
  v_adjust := least(v_inv.amount_due_paise, v_total);
  v_refund := v_total - v_adjust;
  if v_refund > 0 and (v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer', 'store_credit')) then
    raise exception 'Choose how the money goes back to the customer' using hint = 'invalid';
  end if;

  v_series := public.lock_series(v_inv.business_id, v_inv.outlet_id, null, 'credit_note', v_fy);
  v_number := public.format_series_number(v_series.number_format, v_series.prefix, v_fy, v_series.next_number);
  update public.invoice_series set next_number = v_series.next_number + 1 where id = v_series.id;

  -- No goods come back: a product marked "cannot be returned" may still get a price drop. (This note
  -- writes no credit_note_items rows today; the flag keeps the refunds guard out of it if it ever does.)
  perform set_config('sethly.allow_no_return', 'on', true);
  insert into public.credit_notes (
    id, business_id, outlet_id, invoice_id, series_id, credit_note_number, financial_year, credit_note_date,
    seller_gstin, reason, restock, is_inter_state,
    taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, round_off_paise, total_paise,
    adjusted_against_due_paise, refund_paise, refund_mode, created_by
  ) values (
    v_note_id, v_inv.business_id, v_inv.outlet_id, v_inv.id, v_series.id, v_number, v_fy, v_today,
    v_inv.seller_gstin, left(v_reason, 300), false, v_inv.is_inter_state,
    v_taxable, v_cgst, v_sgst, v_igst, v_cess, v_total - (v_taxable + v_cgst + v_sgst + v_igst + v_cess), v_total,
    v_adjust, v_refund, case when v_refund > 0 and v_mode <> 'store_credit' then v_mode end, v_actor
  );
  insert into public.credit_note_values (credit_note_id, business_id, client_uuid, kind)
  values (v_note_id, v_inv.business_id, v_client, v_kind);
  for v_row in select value from jsonb_array_elements(v_rows) loop
    insert into public.credit_note_value_lines (
      business_id, credit_note_id, invoice_item_id, line_no, description, hsn_code, unit_code, gst_rate, cess_rate,
      amount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise
    ) values (
      v_inv.business_id, v_note_id, (v_row ->> 'invoice_item_id')::uuid, (v_row ->> 'line_no')::integer,
      v_row ->> 'description', v_row ->> 'hsn_code', v_row ->> 'unit_code', (v_row ->> 'gst_rate')::numeric,
      (v_row ->> 'cess_rate')::numeric, (v_row ->> 'amount_paise')::bigint, (v_row ->> 'taxable_paise')::bigint,
      (v_row ->> 'cgst_paise')::bigint, (v_row ->> 'sgst_paise')::bigint, (v_row ->> 'igst_paise')::bigint,
      (v_row ->> 'cess_paise')::bigint,
      (v_row ->> 'taxable_paise')::bigint + (v_row ->> 'cgst_paise')::bigint + (v_row ->> 'sgst_paise')::bigint
        + (v_row ->> 'igst_paise')::bigint + (v_row ->> 'cess_paise')::bigint
    );
  end loop;
  perform set_config('sethly.allow_no_return', coalesce(v_prev_no_return, ''), true);
  if v_adjust > 0 then
    update public.sales_invoices set amount_due_paise = amount_due_paise - v_adjust where id = v_inv.id;
  end if;
  if v_refund > 0 and v_mode = 'store_credit' then
    insert into public.store_credits (business_id, outlet_id, credit_note_id, customer_id, customer_name, customer_phone,
                                      code, original_paise, balance_paise, created_by)
    values (v_inv.business_id, v_inv.outlet_id, v_note_id, v_inv.customer_id, v_inv.customer_name, v_inv.customer_phone,
            v_number, v_refund, v_refund, v_actor);
    insert into public.store_credit_entries (business_id, store_credit_id, kind, amount_paise, note, created_by)
    select v_inv.business_id, sc.id, 'issued', v_refund, left('Credit note ' || v_number, 300), v_actor
    from public.store_credits sc where sc.credit_note_id = v_note_id;
  end if;

  perform public.write_audit(v_inv.business_id, v_actor, 'sale.credit_note_value', 'credit_notes', v_note_id, null,
    jsonb_build_object('credit_note_number', v_number, 'invoice_number', v_inv.invoice_number, 'total_paise', v_total,
                       'taxable_paise', v_taxable, 'tax_paise', v_cgst + v_sgst + v_igst + v_cess, 'reason', v_reason,
                       'kind', v_kind, 'refund_mode', v_mode));
  return jsonb_build_object('credit_note_id', v_note_id, 'credit_note_number', v_number, 'total_paise', v_total,
                            'adjusted_paise', v_adjust, 'refund_paise', v_refund, 'duplicate', false);
end;
$$;

revoke execute on function public.create_value_credit_note(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.create_value_credit_note(uuid, jsonb) to authenticated;

-- ── Commercial credit note: a discount outside GST ──────────────────────────
-- No tax is reduced and it is not a GST document (not in GSTR-1). It lowers what
-- the customer owes (a khata 'credit' set against their unpaid bills, the named
-- bill first); whatever is left is paid back.

create table public.commercial_credit_counters (
  business_id     uuid not null references public.businesses (id) on delete cascade,
  financial_year  text not null,
  last_value      bigint not null default 0 check (last_value >= 0),
  primary key (business_id, financial_year)
);

create table public.commercial_credit_notes (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  outlet_id       uuid not null references public.outlets (id) on delete restrict,
  client_uuid     uuid not null unique,
  note_number     text not null check (length(note_number) <= 24),
  financial_year  text not null,
  note_date       date not null,
  invoice_id      uuid references public.sales_invoices (id) on delete restrict,
  customer_id     uuid references public.customers (id) on delete set null,
  customer_name   text,
  amount_paise    bigint not null check (amount_paise > 0 and amount_paise <= 100000000000),
  reason          text not null check (length(trim(reason)) between 3 and 300),
  -- Taken off what the customer owes.
  khata_paise     bigint not null default 0 check (khata_paise >= 0),
  refund_paise    bigint not null default 0 check (refund_paise >= 0),
  refund_mode     text check (refund_mode is null or refund_mode in ('cash', 'upi', 'card', 'bank_transfer')),
  khata_entry_id  uuid references public.khata_entries (id) on delete restrict,
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now(),
  constraint commercial_credit_notes_adds_up check (amount_paise = khata_paise + refund_paise),
  constraint commercial_credit_notes_refund_mode check ((refund_paise > 0) = (refund_mode is not null)),
  unique (business_id, financial_year, note_number)
);

create index commercial_credit_notes_business_idx on public.commercial_credit_notes (business_id, note_date desc);
create index commercial_credit_notes_outlet_idx on public.commercial_credit_notes (outlet_id);
create index commercial_credit_notes_invoice_idx on public.commercial_credit_notes (invoice_id) where invoice_id is not null;
create index commercial_credit_notes_customer_idx on public.commercial_credit_notes (customer_id) where customer_id is not null;
create index commercial_credit_notes_entry_idx on public.commercial_credit_notes (khata_entry_id) where khata_entry_id is not null;
create trigger commercial_credit_notes_immutable before update or delete on public.commercial_credit_notes
  for each row execute function public.forbid_change();

alter table public.commercial_credit_counters enable row level security; -- no policies: server only
alter table public.commercial_credit_notes enable row level security;

create policy commercial_credit_notes_select on public.commercial_credit_notes for select to authenticated
  using (
    public.can_access_outlet(outlet_id)
    and (public.has_perm(business_id, 'sales.view_all') or public.has_perm(business_id, 'reports.view')
         or (public.has_perm(business_id, 'sales.view_own') and created_by = (select auth.uid())))
  );

revoke all on public.commercial_credit_counters, public.commercial_credit_notes from public, anon, authenticated;
grant select on public.commercial_credit_notes to authenticated;
grant all on public.commercial_credit_counters, public.commercial_credit_notes to service_role;

-- p: { client_uuid, invoice_id?, customer_id?, outlet_id? (without a bill), amount_paise, reason, refund_mode? }
create or replace function public.create_commercial_credit_note(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_mode text := nullif(p ->> 'refund_mode', '');
  v_existing public.commercial_credit_notes;
  v_inv public.sales_invoices;
  v_customer public.customers;
  v_business uuid;
  v_outlet uuid;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_seq bigint;
  v_number text;
  v_id uuid := gen_random_uuid();
  v_entry uuid;
  v_open bigint := 0;
  v_take bigint := 0;
  v_left bigint;
  v_item record;
  v_part bigint;
begin
  if v_client is null then
    raise exception 'Missing request id';
  end if;
  select * into v_existing from public.commercial_credit_notes where client_uuid = v_client;
  if found then
    return jsonb_build_object('id', v_existing.id, 'note_number', v_existing.note_number, 'khata_paise', v_existing.khata_paise,
                              'refund_paise', v_existing.refund_paise, 'duplicate', true);
  end if;

  if nullif(p ->> 'invoice_id', '') is not null then
    select * into v_inv from public.sales_invoices where id = (p ->> 'invoice_id')::uuid;
    if not found then
      raise exception 'You are not allowed to issue credit notes' using errcode = '42501';
    end if;
    if v_inv.status <> 'posted' then
      raise exception 'This bill is cancelled';
    end if;
    v_business := v_inv.business_id;
    v_outlet := v_inv.outlet_id;
    if v_inv.customer_id is not null then
      select * into v_customer from public.customers where id = v_inv.customer_id;
    end if;
  else
    select * into v_customer from public.customers where id = nullif(p ->> 'customer_id', '')::uuid;
    if not found then
      raise exception 'Pick the bill or the customer the discount is for';
    end if;
    v_business := v_customer.business_id;
    v_outlet := nullif(p ->> 'outlet_id', '')::uuid;
    if v_outlet is null or not exists (select 1 from public.outlets o where o.id = v_outlet and o.business_id = v_business) then
      raise exception 'Pick the outlet';
    end if;
  end if;
  if not public.has_perm(v_business, 'sales.credit_note') or not public.can_access_outlet(v_outlet) then
    raise exception 'You are not allowed to issue credit notes' using errcode = '42501';
  end if;
  if v_amount is null or v_amount <= 0 then
    raise exception 'Enter the amount of the discount';
  end if;
  if v_amount > 100000000000 then
    raise exception 'Amount is too large';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Write a reason for the discount';
  end if;

  -- Number CCN/{FY}/{n}, per business.
  insert into public.commercial_credit_counters as c (business_id, financial_year, last_value)
  values (v_business, v_fy, 1)
  on conflict (business_id, financial_year) do update set last_value = c.last_value + 1
  returning last_value into v_seq;
  v_number := 'CCN/' || v_fy || '/' || lpad(v_seq::text, greatest(5, length(v_seq::text)), '0');

  -- What the customer owes: the named bill first, then their other unpaid items, oldest first.
  if v_customer.id is not null then
    perform 1 from public.customers where id = v_customer.id for update;
    v_open := greatest(public.khata_balance_of(v_customer.id), 0);
    v_open := least(v_open, coalesce((select sum(x.due_paise) from public.khata_open_items(v_customer.id) x), 0));
    v_take := least(v_amount, v_open);
  end if;
  if v_amount - v_take > 0 and (v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer')) then
    raise exception 'Rs % is more than the customer owes. Choose how it is paid back.',
      to_char((v_amount - v_take) / 100.0, 'FM999999999990.00') using hint = 'needs_refund_mode';
  end if;

  if v_take > 0 then
    v_entry := gen_random_uuid();
    insert into public.khata_entries (id, business_id, customer_id, kind, entry_date, amount_paise, amount_due_paise, note, created_by)
    values (v_entry, v_business, v_customer.id, 'credit', v_today, v_take, 0,
            left('Discount ' || v_number || ' (no GST)' || coalesce(' on bill ' || v_inv.invoice_number, '') || ': ' || v_reason, 300), v_actor);
    v_left := v_take;
    for v_item in
      select x.kind, x.id, x.due_paise from public.khata_open_items(v_customer.id) x
      order by case when x.kind = 'invoice' and x.id = v_inv.id then 0 else 1 end, x.item_date,
               case when x.kind = 'opening' then 0 else 1 end, x.created_at, x.id
    loop
      exit when v_left <= 0;
      v_part := least(v_left, v_item.due_paise);
      continue when v_part <= 0;
      if v_item.kind = 'invoice' then
        update public.sales_invoices set amount_due_paise = amount_due_paise - v_part where id = v_item.id;
        insert into public.khata_allocations (business_id, customer_id, credit_entry_id, invoice_id, amount_paise, created_by)
        values (v_business, v_customer.id, v_entry, v_item.id, v_part, v_actor);
      else
        update public.khata_entries set amount_due_paise = amount_due_paise - v_part where id = v_item.id;
        insert into public.khata_allocations (business_id, customer_id, credit_entry_id, entry_id, amount_paise, created_by)
        values (v_business, v_customer.id, v_entry, v_item.id, v_part, v_actor);
      end if;
      v_left := v_left - v_part;
    end loop;
  end if;

  insert into public.commercial_credit_notes (id, business_id, outlet_id, client_uuid, note_number, financial_year, note_date,
                                              invoice_id, customer_id, customer_name, amount_paise, reason, khata_paise,
                                              refund_paise, refund_mode, khata_entry_id, created_by)
  values (v_id, v_business, v_outlet, v_client, v_number, v_fy, v_today, v_inv.id, v_customer.id,
          coalesce(v_customer.name, v_inv.customer_name), v_amount, left(v_reason, 300), v_take, v_amount - v_take,
          case when v_amount - v_take > 0 then v_mode end, v_entry, v_actor);

  perform public.write_audit(v_business, v_actor, 'sale.commercial_credit_note', 'commercial_credit_notes', v_id, null,
    jsonb_build_object('note_number', v_number, 'invoice_number', v_inv.invoice_number, 'customer_id', v_customer.id,
                       'amount_paise', v_amount, 'khata_paise', v_take, 'refund_paise', v_amount - v_take,
                       'refund_mode', case when v_amount - v_take > 0 then v_mode end, 'reason', v_reason));
  return jsonb_build_object('id', v_id, 'note_number', v_number, 'khata_paise', v_take, 'refund_paise', v_amount - v_take,
                            'duplicate', false);
end;
$$;

revoke execute on function public.create_commercial_credit_note(jsonb) from public, anon, authenticated;
grant execute on function public.create_commercial_credit_note(jsonb) to authenticated;

-- ── GST amendments of a filed month (GSTR-1 Tables 9A and 10) ───────────────

create table public.gst_amendments (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  outlet_id         uuid not null references public.outlets (id) on delete restrict,
  invoice_id        uuid not null references public.sales_invoices (id) on delete restrict,
  kind              text not null check (kind in ('buyer_gstin', 'b2c_to_b2b', 'place_of_supply')),
  -- First day of the bill's month (filed) and of the month whose return carries the amendment.
  invoice_period    date not null check (invoice_period = date_trunc('month', invoice_period)::date),
  report_period     date not null check (report_period = date_trunc('month', report_period)::date),
  -- The bill as last reported (the bill itself, or the previous amendment's revised details) and as amended.
  original          jsonb not null,
  revised           jsonb not null,
  -- Tax change by head (revised minus original), reported in the report month's GSTR-3B.
  igst_delta_paise  bigint not null default 0,
  cgst_delta_paise  bigint not null default 0,
  sgst_delta_paise  bigint not null default 0,
  cess_delta_paise  bigint not null default 0,
  reason            text not null check (length(trim(reason)) between 3 and 300),
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  -- Taken back before its month was filed.
  withdrawn_at      timestamptz,
  withdrawn_by      uuid references auth.users (id) on delete set null,
  withdraw_reason   text check (withdraw_reason is null or length(trim(withdraw_reason)) between 3 and 200),
  constraint gst_amendments_later_month check (report_period > invoice_period),
  constraint gst_amendments_withdraw_shape check ((withdrawn_at is null) = (withdraw_reason is null))
);

create index gst_amendments_business_idx on public.gst_amendments (business_id, report_period);
create index gst_amendments_invoice_idx on public.gst_amendments (invoice_id, created_at);
create index gst_amendments_outlet_idx on public.gst_amendments (outlet_id);
create index gst_amendments_withdrawn_by_idx on public.gst_amendments (withdrawn_by) where withdrawn_by is not null;

create or replace function public.guard_gst_amendments()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Amendments cannot be deleted. Withdraw it before its month is filed.';
    end if;
    return old;
  end if;
  if old.withdrawn_at is not null
     or (to_jsonb(new) - array['withdrawn_at', 'withdrawn_by', 'withdraw_reason'])
        is distinct from (to_jsonb(old) - array['withdrawn_at', 'withdrawn_by', 'withdraw_reason']) then
    raise exception 'An amendment cannot be edited. Withdraw it and record a new one.';
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_gst_amendments() from public, anon, authenticated;

create trigger gst_amendments_guard before update or delete on public.gst_amendments
  for each row execute function public.guard_gst_amendments();

alter table public.gst_amendments enable row level security;

create policy gst_amendments_select on public.gst_amendments for select to authenticated
  using (
    public.can_access_outlet(outlet_id)
    and (public.has_perm(business_id, 'reports.view') or public.has_perm(business_id, 'settings.manage')
         or public.has_perm(business_id, 'sales.view_all'))
  );

revoke all on public.gst_amendments from public, anon, authenticated;
grant select on public.gst_amendments to authenticated;
grant all on public.gst_amendments to service_role;

-- Record a correction of a bill in a filed (locked) month. The owner records it.
-- p: { kind, gstin?, name?, address?, place_of_supply_state?, reason }
create or replace function public.record_gst_amendment(p_invoice_id uuid, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_kind text := p ->> 'kind';
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_inv public.sales_invoices;
  v_current jsonb;
  v_revised jsonb;
  v_gstin text := nullif(upper(regexp_replace(coalesce(p ->> 'gstin', ''), '\s', '', 'g')), '');
  v_name text := nullif(trim(coalesce(p ->> 'name', '')), '');
  v_address text := nullif(trim(coalesce(p ->> 'address', '')), '');
  v_pos text := nullif(trim(coalesce(p ->> 'place_of_supply_state', '')), '');
  v_inter boolean;
  v_rates jsonb;
  v_report date := date_trunc('month', public.ist_today()::timestamp)::date;
  v_id uuid := gen_random_uuid();
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id for update;
  if not found or not public.has_perm(v_inv.business_id, 'settings.manage') or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'Only the owner can record a GST amendment' using errcode = '42501';
  end if;
  if v_inv.status <> 'posted' then
    raise exception 'This bill is cancelled';
  end if;
  if v_inv.document_type <> 'tax_invoice' then
    raise exception 'Only a tax invoice is amended in GSTR-1';
  end if;
  if not public.gst_period_locked(v_inv.business_id, v_inv.invoice_date) then
    raise exception '% is not locked as filed. Until it is filed, use Change buyer on the bill (or lock the month after filing).',
      public.gst_period_label(v_inv.invoice_date) using hint = 'month_open';
  end if;
  if public.ist_today() > public.corrections_cn_deadline(v_inv.invoice_date) then
    raise exception 'Bill % is dated %. Its GST details could be amended only until %.',
      v_inv.invoice_number, to_char(v_inv.invoice_date, 'DD/MM/YYYY'), to_char(public.corrections_cn_deadline(v_inv.invoice_date), 'DD/MM/YYYY')
      using hint = 'cn_deadline';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Say what was wrong';
  end if;

  -- The bill as last reported: the latest amendment still standing, else the bill.
  select a.revised into v_current from public.gst_amendments a
  where a.invoice_id = v_inv.id and a.withdrawn_at is null
  order by a.created_at desc limit 1;
  v_current := coalesce(v_current, public.corrections_invoice_snapshot(v_inv));
  v_revised := v_current;

  if v_kind in ('buyer_gstin', 'b2c_to_b2b') then
    if v_kind = 'buyer_gstin' and v_current ->> 'supply_type' <> 'b2b' then
      raise exception 'This bill was reported as B2C. Choose "B2C bill should be B2B" instead.';
    end if;
    if v_kind = 'b2c_to_b2b' and v_current ->> 'supply_type' <> 'b2c' then
      raise exception 'This bill was already reported as B2B. Choose "Wrong buyer GSTIN" instead.';
    end if;
    if v_gstin is null or v_gstin !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' then
      raise exception 'Check the GSTIN: it should look like 27AAPFU0939F1ZV' using hint = 'invalid';
    end if;
    if v_gstin = coalesce(v_current ->> 'customer_gstin', '') then
      raise exception 'That GSTIN is already on the bill' using hint = 'invalid';
    end if;
    if v_name is null then
      raise exception 'Enter the buyer''s name (as on their GST registration)' using hint = 'invalid';
    end if;
    v_revised := v_revised || jsonb_build_object('customer_gstin', v_gstin, 'customer_name', v_name,
      'customer_address', coalesce(v_address, v_current ->> 'customer_address'), 'customer_state_code', left(v_gstin, 2),
      'supply_type', 'b2b');
  elsif v_kind = 'place_of_supply' then
    if v_pos is null or v_pos !~ '^[0-9]{2}$' then
      raise exception 'Pick the right place of supply' using hint = 'invalid';
    end if;
    if v_pos = v_current ->> 'place_of_supply_state' then
      raise exception 'That is already the place of supply on the bill' using hint = 'invalid';
    end if;
    if v_current ->> 'supply_type' <> 'b2b' then
      raise exception 'A B2C bill''s place of supply is corrected in the B2C totals: issue a credit note and a new bill instead.'
        using hint = 'invalid';
    end if;
    v_inter := v_pos <> v_inv.seller_state_code;
    -- Same taxable value and rate; only the tax head changes (IGST, or CGST + SGST in halves).
    select coalesce(jsonb_agg(jsonb_build_object(
             'gst_rate', (r ->> 'gst_rate')::numeric,
             'taxable_paise', (r ->> 'taxable_paise')::bigint,
             'igst_paise', case when v_inter then round((r ->> 'taxable_paise')::bigint * (r ->> 'gst_rate')::numeric / 100.0)::bigint else 0 end,
             'cgst_paise', case when v_inter then 0 else round((r ->> 'taxable_paise')::bigint * (r ->> 'gst_rate')::numeric / 200.0)::bigint end,
             'sgst_paise', case when v_inter then 0 else round((r ->> 'taxable_paise')::bigint * (r ->> 'gst_rate')::numeric / 200.0)::bigint end,
             'cess_paise', (r ->> 'cess_paise')::bigint) order by (r ->> 'gst_rate')::numeric), '[]'::jsonb)
    into v_rates
    from jsonb_array_elements(v_current -> 'rates') r;
    v_revised := v_revised || jsonb_build_object(
      'place_of_supply_state', v_pos, 'is_inter_state', v_inter, 'rates', v_rates,
      'igst_paise', (select coalesce(sum((r ->> 'igst_paise')::bigint), 0) from jsonb_array_elements(v_rates) r),
      'cgst_paise', (select coalesce(sum((r ->> 'cgst_paise')::bigint), 0) from jsonb_array_elements(v_rates) r),
      'sgst_paise', (select coalesce(sum((r ->> 'sgst_paise')::bigint), 0) from jsonb_array_elements(v_rates) r));
    v_revised := v_revised || jsonb_build_object('total_paise',
      (v_revised ->> 'taxable_paise')::bigint + (v_revised ->> 'igst_paise')::bigint + (v_revised ->> 'cgst_paise')::bigint
      + (v_revised ->> 'sgst_paise')::bigint + (v_revised ->> 'cess_paise')::bigint
      + ((v_current ->> 'total_paise')::bigint - (v_current ->> 'taxable_paise')::bigint - (v_current ->> 'igst_paise')::bigint
         - (v_current ->> 'cgst_paise')::bigint - (v_current ->> 'sgst_paise')::bigint - (v_current ->> 'cess_paise')::bigint));
  else
    raise exception 'Choose what is wrong on the bill' using hint = 'invalid';
  end if;

  insert into public.gst_amendments (id, business_id, outlet_id, invoice_id, kind, invoice_period, report_period,
                                     original, revised, igst_delta_paise, cgst_delta_paise, sgst_delta_paise, cess_delta_paise,
                                     reason, created_by)
  values (v_id, v_inv.business_id, v_inv.outlet_id, v_inv.id, v_kind, date_trunc('month', v_inv.invoice_date::timestamp)::date,
          v_report, v_current, v_revised,
          (v_revised ->> 'igst_paise')::bigint - (v_current ->> 'igst_paise')::bigint,
          (v_revised ->> 'cgst_paise')::bigint - (v_current ->> 'cgst_paise')::bigint,
          (v_revised ->> 'sgst_paise')::bigint - (v_current ->> 'sgst_paise')::bigint,
          (v_revised ->> 'cess_paise')::bigint - (v_current ->> 'cess_paise')::bigint,
          left(v_reason, 300), v_actor);

  perform public.write_audit(v_inv.business_id, v_actor, 'gst.amendment_recorded', 'gst_amendments', v_id,
    v_current - 'rates', (v_revised - 'rates') || jsonb_build_object('invoice_number', v_inv.invoice_number, 'kind', v_kind,
                                                                     'reason', v_reason, 'report_period', v_report));
  return v_id;
end;
$$;

-- Take an amendment back before the month that carries it is filed (only the latest one of a bill).
create or replace function public.withdraw_gst_amendment(p_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v public.gst_amendments;
begin
  select * into v from public.gst_amendments where id = p_id for update;
  if not found or not public.has_perm(v.business_id, 'settings.manage') or not public.can_access_outlet(v.outlet_id) then
    raise exception 'Only the owner can withdraw a GST amendment' using errcode = '42501';
  end if;
  if v.withdrawn_at is not null then
    raise exception 'This amendment is already withdrawn';
  end if;
  if public.gst_period_locked(v.business_id, v.report_period) then
    raise exception '% is filed (locked), so its amendments stay. Record a new amendment instead.', public.gst_period_label(v.report_period);
  end if;
  if exists (select 1 from public.gst_amendments a where a.invoice_id = v.invoice_id and a.withdrawn_at is null
             and a.created_at > v.created_at) then
    raise exception 'A later amendment of this bill stands. Withdraw that one first.';
  end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then
    raise exception 'Say why the amendment is withdrawn';
  end if;
  update public.gst_amendments set withdrawn_at = now(), withdrawn_by = auth.uid(), withdraw_reason = left(trim(p_reason), 200)
  where id = p_id;
  perform public.write_audit(v.business_id, auth.uid(), 'gst.amendment_withdrawn', 'gst_amendments', v.id, null,
    jsonb_build_object('reason', left(trim(p_reason), 200), 'kind', v.kind));
end;
$$;

revoke execute on function public.record_gst_amendment(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.withdraw_gst_amendment(uuid, text) from public, anon, authenticated;
grant execute on function public.record_gst_amendment(uuid, jsonb) to authenticated;
grant execute on function public.withdraw_gst_amendment(uuid, text) to authenticated;

-- ── What the month's GST pack needs from the corrections ────────────────────
-- * amendments recorded for this month (B2BA, and B2CSA for B2C bills made B2B)
-- * b2cs_base: for those B2C→B2B bills, the original month's B2CS totals of the same place of supply
--   and rate, and how much of it has been amended out so far (Table 10 reports the revised total)
-- * value_lines: the GST lines of this month's value-only credit notes (they have no item rows)
-- * commercial: this month's discounts outside GST (no GST effect; for the owner's summary)
create or replace function public.gst_corrections_data(p_business_id uuid, p_period date, p_gstin text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_b2cl_paise constant bigint := 10000000;
  v_from date;
  v_to date;
  v_gstin text;
  v_outlets uuid[];
begin
  if not public.has_perm(p_business_id, 'reports.view') then
    raise exception 'You are not allowed to view GST returns' using errcode = '42501';
  end if;
  v_from := date_trunc('month', p_period::timestamp)::date;
  v_to := (v_from + interval '1 month - 1 day')::date;
  select coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), b.gstin) into v_gstin from public.businesses b where b.id = p_business_id;
  select coalesce(array_agg(o.id), '{}') into v_outlets
  from public.outlets o where o.business_id = p_business_id and public.can_access_outlet(o.id);

  return jsonb_build_object(
    'amendments', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', a.id, 'kind', a.kind, 'invoice_id', i.id, 'invoice_number', i.invoice_number,
               'invoice_date', i.invoice_date, 'reverse_charge', i.reverse_charge, 'invoice_period', a.invoice_period,
               'original', a.original, 'revised', a.revised, 'reason', a.reason, 'created_at', a.created_at,
               'igst_delta_paise', a.igst_delta_paise, 'cgst_delta_paise', a.cgst_delta_paise,
               'sgst_delta_paise', a.sgst_delta_paise, 'cess_delta_paise', a.cess_delta_paise)
             order by i.invoice_date, i.invoice_number, a.created_at)
      from public.gst_amendments a
      join public.sales_invoices i on i.id = a.invoice_id
      where a.business_id = p_business_id and a.report_period = v_from and a.withdrawn_at is null
        and coalesce(i.seller_gstin, '') = coalesce(v_gstin, '') and a.outlet_id = any (v_outlets)), '[]'::jsonb),
    'b2cs_base', coalesce((
      with touched as (
        select distinct a.invoice_period, i.place_of_supply_state as pos, i.is_inter_state as inter, it.gst_rate
        from public.gst_amendments a
        join public.sales_invoices i on i.id = a.invoice_id
        join public.sales_invoice_items it on it.invoice_id = i.id
        where a.business_id = p_business_id and a.report_period = v_from and a.withdrawn_at is null and a.kind = 'b2c_to_b2b'
          and coalesce(i.seller_gstin, '') = coalesce(v_gstin, '')
      ),
      orig as (
        select t.invoice_period, t.pos, t.inter, t.gst_rate,
               coalesce(sum(it.taxable_paise), 0)::bigint as taxable_paise, coalesce(sum(it.igst_paise), 0)::bigint as igst_paise,
               coalesce(sum(it.cgst_paise), 0)::bigint as cgst_paise, coalesce(sum(it.sgst_paise), 0)::bigint as sgst_paise,
               coalesce(sum(it.cess_paise), 0)::bigint as cess_paise
        from touched t
        left join public.sales_invoices i
          on i.business_id = p_business_id and i.status = 'posted'
         and i.invoice_date between t.invoice_period and (t.invoice_period + interval '1 month - 1 day')::date
         and coalesce(i.seller_gstin, '') = coalesce(v_gstin, '')
         and i.place_of_supply_state = t.pos and i.is_inter_state = t.inter
         and not (i.supply_type = 'b2b' and i.customer_gstin is not null)
         and not (i.is_inter_state and i.total_paise > v_b2cl_paise)
        left join public.sales_invoice_items it on it.invoice_id = i.id and it.gst_rate = t.gst_rate
        group by t.invoice_period, t.pos, t.inter, t.gst_rate
      ),
      moved as (
        select t.invoice_period, t.pos, t.inter, t.gst_rate,
               coalesce(sum(it.taxable_paise), 0)::bigint as taxable_paise, coalesce(sum(it.igst_paise), 0)::bigint as igst_paise,
               coalesce(sum(it.cgst_paise), 0)::bigint as cgst_paise, coalesce(sum(it.sgst_paise), 0)::bigint as sgst_paise,
               coalesce(sum(it.cess_paise), 0)::bigint as cess_paise
        from touched t
        join public.gst_amendments a
          on a.business_id = p_business_id and a.kind = 'b2c_to_b2b' and a.withdrawn_at is null
         and a.invoice_period = t.invoice_period and a.report_period <= v_from
        join public.sales_invoices i on i.id = a.invoice_id and i.place_of_supply_state = t.pos and i.is_inter_state = t.inter
        join public.sales_invoice_items it on it.invoice_id = i.id and it.gst_rate = t.gst_rate
        group by t.invoice_period, t.pos, t.inter, t.gst_rate
      )
      select jsonb_agg(jsonb_build_object(
               'invoice_period', o.invoice_period, 'place_of_supply_state', o.pos, 'is_inter_state', o.inter,
               'gst_rate', o.gst_rate,
               'original', jsonb_build_object('taxable_paise', o.taxable_paise, 'igst_paise', o.igst_paise,
                                              'cgst_paise', o.cgst_paise, 'sgst_paise', o.sgst_paise, 'cess_paise', o.cess_paise),
               'moved', jsonb_build_object('taxable_paise', coalesce(m.taxable_paise, 0), 'igst_paise', coalesce(m.igst_paise, 0),
                                           'cgst_paise', coalesce(m.cgst_paise, 0), 'sgst_paise', coalesce(m.sgst_paise, 0),
                                           'cess_paise', coalesce(m.cess_paise, 0)))
             order by o.invoice_period, o.pos, o.gst_rate)
      from orig o
      left join moved m on m.invoice_period = o.invoice_period and m.pos = o.pos and m.inter = o.inter and m.gst_rate = o.gst_rate
    ), '[]'::jsonb),
    'value_lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'credit_note_id', c.id, 'gst_rate', vl.gst_rate, 'hsn_code', vl.hsn_code, 'description', vl.description,
               'unit_code', vl.unit_code, 'taxable_paise', vl.taxable_paise, 'igst_paise', vl.igst_paise,
               'cgst_paise', vl.cgst_paise, 'sgst_paise', vl.sgst_paise, 'cess_paise', vl.cess_paise)
             order by c.credit_note_date, c.credit_note_number, vl.line_no)
      from public.credit_note_value_lines vl
      join public.credit_notes c on c.id = vl.credit_note_id
      where c.business_id = p_business_id and c.credit_note_date between v_from and v_to
        and coalesce(c.seller_gstin, '') = coalesce(v_gstin, '') and c.outlet_id = any (v_outlets)), '[]'::jsonb),
    'commercial', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', n.id, 'note_number', n.note_number, 'note_date', n.note_date, 'amount_paise', n.amount_paise,
               'customer_name', n.customer_name, 'reason', n.reason,
               'invoice_number', (select i.invoice_number from public.sales_invoices i where i.id = n.invoice_id))
             order by n.note_date, n.note_number)
      from public.commercial_credit_notes n
      where n.business_id = p_business_id and n.note_date between v_from and v_to and n.outlet_id = any (v_outlets)), '[]'::jsonb),
    'reissues', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', r.id, 'method', r.method, 'old_invoice_number', oi.invoice_number, 'new_invoice_number', ni.invoice_number,
               'credit_note_id', r.credit_note_id)
             order by r.created_at)
      from public.invoice_reissues r
      join public.sales_invoices oi on oi.id = r.old_invoice_id
      join public.sales_invoices ni on ni.id = r.new_invoice_id
      where r.business_id = p_business_id and ni.invoice_date between v_from and v_to
        and coalesce(ni.seller_gstin, '') = coalesce(v_gstin, '') and r.outlet_id = any (v_outlets)), '[]'::jsonb)
  );
end;
$$;

revoke execute on function public.gst_corrections_data(uuid, date, text) from public, anon, authenticated;
grant execute on function public.gst_corrections_data(uuid, date, text) to authenticated;
