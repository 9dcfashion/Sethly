-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 3 (folio): hotel rooms and guest folios (D19)
-- ════════════════════════════════════════════════════════════════════════════
-- A café inside the business's own hotel bills room service to the guest's room
-- and the guest pays everything at check-out.
--
--   outlets.has_rooms       the owner turns rooms on for an outlet (Settings →
--                           Restaurant); then "Rooms" shows in the menu and
--                           "Charge to room" at billing.
--   folios                  one per stay: room no., guest, optional GSTIN, price
--                           per night (+ GST), check-in, check-out.
--   folio_bills             the bills on a folio: room-service bills charged to
--                           the room ("charge") and the room-nights bill made at
--                           check-out ("room").
--   folio_settlements       money taken against a folio (one row per tap, so a
--                           retried tap never takes it twice).
--
-- "Charge to room" is a normal bill: a tax invoice from the café's own series at
-- the outlet's GST (18 % at specified premises), paid "credit" (to be paid) by
-- the guest's customer record, with meta.folio_id. The trigger below links it to
-- the folio and refuses it when the room has checked out or the bill is not in
-- the guest's name. What is owed is the bills' amount_due_paise, so a credit
-- note, a cancelled bill or money taken on the bill screen all count by
-- themselves.
--
-- Check-out (folio_check_out, service role, called by the app server with a
-- payload priced by the GST engine) takes the money for the earlier bills
-- oldest first and posts the room-nights bill (SAC 996311; 18 % above ₹7,500 a
-- night, 5 % up to it) with the rest of the money, all in one transaction. Money
-- not taken stays owed: the folio is "checked out, not paid" until settled.
--
-- Additive: one defaulted column, three tables, one trigger, functions. The live
-- app never writes meta.folio_id, so it keeps working unchanged.

alter table public.outlets add column if not exists has_rooms boolean not null default false;
comment on column public.outlets.has_rooms is 'The outlet has rooms (hotel / homestay): guest folios and "Charge to room".';

-- ── Tables ──────────────────────────────────────────────────────────────────

create table if not exists public.folios (
  id                   uuid primary key default gen_random_uuid(),
  business_id          uuid not null references public.businesses (id) on delete cascade,
  outlet_id            uuid not null references public.outlets (id) on delete restrict,
  folio_no             integer not null check (folio_no > 0),
  room_no              text not null check (length(room_no) between 1 and 20),
  guest_name           text not null check (length(trim(guest_name)) between 1 and 100),
  guest_phone          text check (guest_phone is null or guest_phone ~ '^\+91[6-9][0-9]{9}$'),
  guest_gstin          text check (guest_gstin is null or guest_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  guest_company        text check (guest_company is null or length(guest_company) <= 150),
  guest_address        text check (guest_address is null or length(guest_address) <= 300),
  guest_state_code     text check (guest_state_code is null or guest_state_code ~ '^[0-9]{2}$'),
  -- The bills go on this record ("credit" needs a customer): the company when a GSTIN is given.
  customer_id          uuid not null references public.customers (id) on delete restrict,
  -- Price of the room per night before GST (the "value of supply per unit per day").
  nightly_rate_paise   bigint not null check (nightly_rate_paise > 0 and nightly_rate_paise <= 10000000),
  check_in_at          timestamptz not null default now(),
  check_in_date        date not null default public.ist_today(),
  expected_check_out   date,
  status               text not null default 'open' check (status in ('open', 'checked_out', 'cancelled')),
  nights               integer check (nights is null or nights between 0 and 366),
  checked_out_at       timestamptz,
  checked_out_by       uuid,
  room_invoice_id      uuid references public.sales_invoices (id) on delete set null,
  -- Idempotency key of the room-nights bill: a retried check-out gets the same bill back.
  room_client_uuid     uuid not null default gen_random_uuid() unique,
  notes                text check (notes is null or length(notes) <= 500),
  cancel_reason        text check (cancel_reason is null or length(cancel_reason) <= 300),
  created_by           uuid references auth.users (id) on delete set null,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  constraint folios_number_uniq unique (business_id, folio_no),
  constraint folios_checked_out_has_time check (status <> 'checked_out' or checked_out_at is not null)
);
-- One guest checked in per room at a time.
create unique index if not exists folios_one_open_per_room on public.folios (outlet_id, room_no) where status = 'open';
create index if not exists folios_business_status_idx on public.folios (business_id, status, check_in_at desc);
create index if not exists folios_outlet_idx on public.folios (outlet_id);
create index if not exists folios_customer_idx on public.folios (customer_id);
create index if not exists folios_room_invoice_idx on public.folios (room_invoice_id) where room_invoice_id is not null;
drop trigger if exists folios_set_updated_at on public.folios;
create trigger folios_set_updated_at before update on public.folios
  for each row execute function public.set_updated_at();

create table if not exists public.folio_bills (
  id             uuid primary key default gen_random_uuid(),
  business_id    uuid not null references public.businesses (id) on delete cascade,
  folio_id       uuid not null references public.folios (id) on delete cascade,
  invoice_id     uuid not null unique references public.sales_invoices (id) on delete cascade,
  kind           text not null check (kind in ('charge', 'room')),
  -- What was put on the room when the bill was made (the rest was paid at the counter).
  charged_paise  bigint not null check (charged_paise >= 0),
  created_at     timestamptz not null default now()
);
create index if not exists folio_bills_folio_idx on public.folio_bills (folio_id);
create index if not exists folio_bills_business_idx on public.folio_bills (business_id);

create table if not exists public.folio_settlements (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses (id) on delete cascade,
  folio_id     uuid not null references public.folios (id) on delete cascade,
  client_uuid  uuid not null unique,
  total_paise  bigint not null check (total_paise >= 0),
  payments     jsonb not null default '[]'::jsonb,
  created_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now()
);
create index if not exists folio_settlements_folio_idx on public.folio_settlements (folio_id);
create index if not exists folio_settlements_business_idx on public.folio_settlements (business_id);

-- ── Row Level Security ──────────────────────────────────────────────────────

create or replace function public.can_see_folios(p_business_id uuid, p_outlet_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select (public.has_perm(p_business_id, 'sales.create') or public.has_perm(p_business_id, 'sales.view_all')
          or public.has_perm(p_business_id, 'reports.view'))
     and public.can_access_outlet(p_outlet_id);
$$;
revoke execute on function public.can_see_folios(uuid, uuid) from public, anon;
grant execute on function public.can_see_folios(uuid, uuid) to authenticated;

alter table public.folios enable row level security;
alter table public.folio_bills enable row level security;
alter table public.folio_settlements enable row level security;

drop policy if exists folios_select on public.folios;
create policy folios_select on public.folios for select to authenticated
  using (public.can_see_folios(business_id, outlet_id));
drop policy if exists folio_bills_select on public.folio_bills;
create policy folio_bills_select on public.folio_bills for select to authenticated
  using (exists (select 1 from public.folios f where f.id = folio_id));
drop policy if exists folio_settlements_select on public.folio_settlements;
create policy folio_settlements_select on public.folio_settlements for select to authenticated
  using (exists (select 1 from public.folios f where f.id = folio_id));

-- Written only through the functions below.
revoke all on public.folios, public.folio_bills, public.folio_settlements from public, anon, authenticated;
grant select on public.folios, public.folio_bills, public.folio_settlements to authenticated;
grant all on public.folios, public.folio_bills, public.folio_settlements to service_role;

-- ── Helpers ─────────────────────────────────────────────────────────────────

-- GST on a hotel room by its price per night before GST (GST 2.0, from 22 Sep 2025):
-- up to ₹7,500 → 5 % (no input credit), above → 18 %.
create or replace function public.folio_room_gst_rate(p_rate_paise bigint)
returns numeric
language sql
immutable
set search_path = ''
as $$
  select case when p_rate_paise > 750000 then 18::numeric else 5::numeric end;
$$;
revoke execute on function public.folio_room_gst_rate(bigint) from public, anon;
grant execute on function public.folio_room_gst_rate(bigint) to authenticated, service_role;

-- The customer record a stay's bills go on: the company (by GSTIN) for a GST bill, else the
-- guest (by mobile number), else a new record. Internal: callers check permissions.
create or replace function public.folio_guest_customer(
  p_business_id uuid, p_name text, p_phone text, p_gstin text, p_company text, p_address text, p_state text, p_actor uuid
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if p_gstin is not null then
    select c.id into v_id from public.customers c
    where c.business_id = p_business_id and c.gstin = p_gstin
    order by c.created_at
    limit 1;
    if v_id is null then
      insert into public.customers (business_id, name, phone, gstin, address_line1, state_code, created_by)
      values (p_business_id, coalesce(p_company, p_name),
              case when p_phone is not null
                        and not exists (select 1 from public.customers c where c.business_id = p_business_id and c.phone = p_phone)
                   then p_phone end,
              p_gstin, p_address, coalesce(p_state, left(p_gstin, 2)), p_actor)
      returning id into v_id;
    end if;
    return v_id;
  end if;
  if p_phone is not null then
    select c.id into v_id from public.customers c where c.business_id = p_business_id and c.phone = p_phone;
    if v_id is not null then
      return v_id;
    end if;
  end if;
  insert into public.customers (business_id, name, phone, address_line1, state_code, created_by)
  values (p_business_id, p_name, p_phone, p_address, p_state, p_actor)
  returning id into v_id;
  return v_id;
end;
$$;
revoke execute on function public.folio_guest_customer(uuid, text, text, text, text, text, text, uuid) from public, anon, authenticated;

-- Clean guest fields from a payload (shared by check-in and edit).
create or replace function public.folio_clean_guest(p jsonb)
returns jsonb
language plpgsql
immutable
set search_path = ''
as $$
declare
  v_name text := left(trim(coalesce(p ->> 'guest_name', '')), 100);
  v_phone text := nullif(trim(coalesce(p ->> 'guest_phone', '')), '');
  v_gstin text := nullif(upper(trim(coalesce(p ->> 'guest_gstin', ''))), '');
  v_company text := nullif(trim(coalesce(p ->> 'guest_company', '')), '');
  v_address text := nullif(trim(coalesce(p ->> 'guest_address', '')), '');
  v_state text := nullif(trim(coalesce(p ->> 'guest_state_code', '')), '');
begin
  if v_name = '' then
    raise exception 'Enter the guest''s name';
  end if;
  if v_phone is not null and v_phone !~ '^\+91[6-9][0-9]{9}$' then
    raise exception 'Enter a valid 10-digit mobile number, or leave it blank';
  end if;
  if v_gstin is not null and v_gstin !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' then
    raise exception 'The GSTIN % is not valid', v_gstin;
  end if;
  if v_gstin is not null and v_company is null then
    raise exception 'Enter the company name for the GST bill';
  end if;
  if v_state is not null and v_state !~ '^[0-9]{2}$' then
    raise exception 'Pick the guest''s state from the list';
  end if;
  return jsonb_build_object('guest_name', v_name, 'guest_phone', v_phone, 'guest_gstin', v_gstin,
                            'guest_company', left(v_company, 150), 'guest_address', left(v_address, 300),
                            'guest_state_code', coalesce(v_state, left(v_gstin, 2)));
end;
$$;
revoke execute on function public.folio_clean_guest(jsonb) from public, anon, authenticated;

-- A price per night in paise from a payload (whole rupees or paise, more than zero).
create or replace function public.folio_rate_of(p jsonb)
returns bigint
language plpgsql
immutable
set search_path = ''
as $$
begin
  if coalesce(p ->> 'nightly_rate_paise', '') !~ '^[0-9]{1,9}$' or (p ->> 'nightly_rate_paise')::bigint <= 0 then
    raise exception 'Enter the room price per night';
  end if;
  if (p ->> 'nightly_rate_paise')::bigint > 10000000 then
    raise exception 'The room price per night is too high';
  end if;
  return (p ->> 'nightly_rate_paise')::bigint;
end;
$$;
revoke execute on function public.folio_rate_of(jsonb) from public, anon, authenticated;

-- ── A bill charged to the room ──────────────────────────────────────────────
-- Every bill with meta.folio_id is linked here, or refused. An offline bill is already
-- printed: linked when its folio exists, never refused.
create or replace function public.folio_link_invoice()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_raw text := new.meta ->> 'folio_id';
  v_room boolean := coalesce((new.meta ->> 'folio_room') = 'true', false);
  v_offline boolean := new.source = 'pos_offline';
  v_folio public.folios;
begin
  if v_raw is null or v_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    if v_offline then
      return null;
    end if;
    raise exception 'The room on this bill is not valid. Pick the room again.' using hint = 'folio_invalid';
  end if;
  select * into v_folio from public.folios where id = v_raw::uuid for update;
  if not found or v_folio.business_id <> new.business_id then
    if v_offline then
      return null;
    end if;
    raise exception 'The room on this bill was not found. Pick the room again.' using hint = 'folio_invalid';
  end if;

  -- Corrections re-issued a bill of this stay ("Change buyer": cancel + reissue, meta copied):
  -- the new bill takes the old one's place on the folio, whoever the buyer now is.
  if coalesce(current_setting('sethly.reissue', true), '') <> '' then
    insert into public.folio_bills (business_id, folio_id, invoice_id, kind, charged_paise)
    values (new.business_id, v_folio.id, new.id, case when v_room then 'room' else 'charge' end, new.amount_due_paise)
    on conflict (invoice_id) do nothing;
    return null;
  end if;

  if v_room then
    -- The room-nights bill is made only by folio_check_out.
    if coalesce(current_setting('sethly.folio_checkout', true), '') <> v_folio.id::text then
      raise exception 'The room bill is made at check-out' using hint = 'folio_invalid';
    end if;
  else
    if new.amount_due_paise <= 0 then
      raise exception 'Nothing on this bill is charged to room %', v_folio.room_no using hint = 'folio_invalid';
    end if;
    if v_folio.status <> 'open' and not v_offline then
      raise exception 'Room % has checked out. Take the payment another way.', v_folio.room_no using hint = 'folio_closed';
    end if;
  end if;
  if new.customer_id is distinct from v_folio.customer_id then
    raise exception 'A bill charged to room % must be in the name of its guest', v_folio.room_no using hint = 'folio_invalid';
  end if;

  insert into public.folio_bills (business_id, folio_id, invoice_id, kind, charged_paise)
  values (new.business_id, v_folio.id, new.id, case when v_room then 'room' else 'charge' end, new.amount_due_paise);
  return null;
end;
$$;
revoke execute on function public.folio_link_invoice() from public, anon, authenticated;

drop trigger if exists sales_invoices_folio_link on public.sales_invoices;
create trigger sales_invoices_folio_link after insert on public.sales_invoices
  for each row when (new.meta ? 'folio_id') execute function public.folio_link_invoice();

-- ── Money taken against a folio ─────────────────────────────────────────────
-- Each payment settles the folio's bills oldest first, as money collected on those bills
-- (it shows in Day close by mode). More than is owed is refused. Internal.
create or replace function public.folio_apply_collections(p_folio_id uuid, p_payments jsonb, p_actor uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_folio public.folios;
  v_pay jsonb;
  v_mode text;
  v_amount bigint;
  v_ref text;
  v_left bigint;
  v_part bigint;
  v_bill record;
  v_total bigint := 0;
  v_due bigint;
begin
  select * into v_folio from public.folios where id = p_folio_id;
  if jsonb_typeof(coalesce(p_payments, '[]'::jsonb)) <> 'array' then
    raise exception 'Payments must be a list';
  end if;
  for v_pay in select * from jsonb_array_elements(coalesce(p_payments, '[]'::jsonb)) loop
    v_mode := v_pay ->> 'mode';
    if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
      raise exception 'Take the room payment by cash, UPI, card or bank transfer';
    end if;
    if coalesce(v_pay ->> 'amount_paise', '') !~ '^[0-9]{1,13}$' then
      raise exception 'Enter a valid amount';
    end if;
    v_amount := (v_pay ->> 'amount_paise')::bigint;
    continue when v_amount = 0;
    v_ref := nullif(left(trim(coalesce(v_pay ->> 'reference', '')), 100), '');
    v_left := v_amount;
    for v_bill in
      select s.id, s.amount_due_paise
      from public.folio_bills fb
      join public.sales_invoices s on s.id = fb.invoice_id
      where fb.folio_id = p_folio_id and s.status = 'posted' and s.amount_due_paise > 0
      order by s.invoice_date, s.created_at, s.id
      for update of s
    loop
      exit when v_left <= 0;
      v_part := least(v_left, v_bill.amount_due_paise);
      insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, is_collection, created_by)
      values (v_bill.id, v_folio.business_id, v_mode, v_part, coalesce(v_ref, 'Room ' || v_folio.room_no), true, p_actor);
      update public.sales_invoices set amount_due_paise = amount_due_paise - v_part where id = v_bill.id;
      v_left := v_left - v_part;
    end loop;
    if v_left > 0 then
      select coalesce(sum(s.amount_due_paise), 0) into v_due
      from public.folio_bills fb join public.sales_invoices s on s.id = fb.invoice_id
      where fb.folio_id = p_folio_id and s.status = 'posted';
      raise exception 'Only ₹% is owed on room % now', to_char((v_due + v_amount - v_left) / 100.0, 'FM999999999990.00'), v_folio.room_no
        using hint = 'folio_overpaid';
    end if;
    v_total := v_total + v_amount;
  end loop;
  return v_total;
end;
$$;
revoke execute on function public.folio_apply_collections(uuid, jsonb, uuid) from public, anon, authenticated;

-- ── Check in ────────────────────────────────────────────────────────────────
create or replace function public.folio_check_in(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_outlet public.outlets;
  v_guest jsonb;
  v_room text := upper(trim(coalesce(p ->> 'room_no', '')));
  v_rate bigint;
  v_customer uuid;
  v_no integer;
  v_expected date;
  v_folio public.folios;
begin
  select * into v_outlet from public.outlets
  where id = case when coalesce(p ->> 'outlet_id', '') ~* '^[0-9a-f-]{36}$' then (p ->> 'outlet_id')::uuid end;
  if not found or not public.has_perm(v_outlet.business_id, 'sales.create') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'You are not allowed to check guests in at this outlet' using errcode = '42501';
  end if;
  if not v_outlet.has_rooms then
    raise exception 'Rooms are not turned on for %. The owner turns them on in Settings → Restaurant.', v_outlet.name;
  end if;
  if v_room = '' or length(v_room) > 20 then
    raise exception 'Enter the room number';
  end if;
  v_guest := public.folio_clean_guest(p);
  v_rate := public.folio_rate_of(p);
  v_expected := nullif(p ->> 'expected_check_out', '')::date;
  if v_expected is not null and v_expected < public.ist_today() then
    raise exception 'The check-out date cannot be before today';
  end if;

  if nullif(p ->> 'customer_id', '') is not null then
    select c.id into v_customer from public.customers c
    where c.id = (p ->> 'customer_id')::uuid and c.business_id = v_outlet.business_id;
    if v_customer is null then
      raise exception 'Customer not found';
    end if;
  else
    v_customer := public.folio_guest_customer(v_outlet.business_id, v_guest ->> 'guest_name', v_guest ->> 'guest_phone',
      v_guest ->> 'guest_gstin', v_guest ->> 'guest_company', v_guest ->> 'guest_address', v_guest ->> 'guest_state_code', auth.uid());
  end if;

  perform pg_advisory_xact_lock(hashtextextended('folio_no:' || v_outlet.business_id::text, 0));
  if exists (select 1 from public.folios f where f.outlet_id = v_outlet.id and f.room_no = v_room and f.status = 'open') then
    raise exception 'Room % already has a guest checked in. Check that guest out first.', v_room using hint = 'room_taken';
  end if;
  select coalesce(max(f.folio_no), 0) + 1 into v_no from public.folios f where f.business_id = v_outlet.business_id;

  insert into public.folios (business_id, outlet_id, folio_no, room_no, guest_name, guest_phone, guest_gstin, guest_company,
                             guest_address, guest_state_code, customer_id, nightly_rate_paise, expected_check_out, notes, created_by)
  values (v_outlet.business_id, v_outlet.id, v_no, v_room, v_guest ->> 'guest_name', v_guest ->> 'guest_phone',
          v_guest ->> 'guest_gstin', v_guest ->> 'guest_company', v_guest ->> 'guest_address', v_guest ->> 'guest_state_code',
          v_customer, v_rate, v_expected, nullif(left(trim(coalesce(p ->> 'notes', '')), 500), ''), auth.uid())
  returning * into v_folio;

  perform public.write_audit(v_folio.business_id, auth.uid(), 'folio.check_in', 'folios', v_folio.id, null,
    jsonb_build_object('room_no', v_folio.room_no, 'guest', v_folio.guest_name, 'nightly_rate_paise', v_folio.nightly_rate_paise,
                       'gstin', v_folio.guest_gstin, 'folio_no', v_folio.folio_no));
  return to_jsonb(v_folio);
end;
$$;
revoke execute on function public.folio_check_in(jsonb) from public, anon;
grant execute on function public.folio_check_in(jsonb) to authenticated;

-- ── Change a stay (room, price, guest, GST details) while the guest is in ──
create or replace function public.folio_update(p_folio_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_folio public.folios;
  v_after public.folios;
  v_guest jsonb;
  v_room text := upper(trim(coalesce(p ->> 'room_no', '')));
  v_rate bigint;
  v_customer uuid;
begin
  select * into v_folio from public.folios where id = p_folio_id for update;
  if not found or not public.has_perm(v_folio.business_id, 'sales.create') or not public.can_access_outlet(v_folio.outlet_id) then
    raise exception 'You are not allowed to change this stay' using errcode = '42501';
  end if;
  if v_folio.status <> 'open' then
    raise exception 'Room % has checked out, so the stay cannot be changed', v_folio.room_no;
  end if;
  if v_room = '' or length(v_room) > 20 then
    raise exception 'Enter the room number';
  end if;
  v_guest := public.folio_clean_guest(p);
  v_rate := public.folio_rate_of(p);
  if v_room <> v_folio.room_no
     and exists (select 1 from public.folios f where f.outlet_id = v_folio.outlet_id and f.room_no = v_room and f.status = 'open') then
    raise exception 'Room % already has a guest checked in', v_room using hint = 'room_taken';
  end if;
  -- New GST details: the bills from now on go on the company's record.
  v_customer := v_folio.customer_id;
  if (v_guest ->> 'guest_gstin') is distinct from v_folio.guest_gstin then
    v_customer := public.folio_guest_customer(v_folio.business_id, v_guest ->> 'guest_name', v_guest ->> 'guest_phone',
      v_guest ->> 'guest_gstin', v_guest ->> 'guest_company', v_guest ->> 'guest_address', v_guest ->> 'guest_state_code', auth.uid());
  end if;

  update public.folios
  set room_no = v_room, nightly_rate_paise = v_rate, guest_name = v_guest ->> 'guest_name', guest_phone = v_guest ->> 'guest_phone',
      guest_gstin = v_guest ->> 'guest_gstin', guest_company = v_guest ->> 'guest_company',
      guest_address = v_guest ->> 'guest_address', guest_state_code = v_guest ->> 'guest_state_code',
      customer_id = v_customer, expected_check_out = nullif(p ->> 'expected_check_out', '')::date,
      notes = nullif(left(trim(coalesce(p ->> 'notes', '')), 500), '')
  where id = v_folio.id
  returning * into v_after;

  perform public.write_audit(v_folio.business_id, auth.uid(), 'folio.updated', 'folios', v_folio.id,
    jsonb_build_object('room_no', v_folio.room_no, 'nightly_rate_paise', v_folio.nightly_rate_paise, 'guest', v_folio.guest_name,
                       'gstin', v_folio.guest_gstin),
    jsonb_build_object('room_no', v_after.room_no, 'nightly_rate_paise', v_after.nightly_rate_paise, 'guest', v_after.guest_name,
                       'gstin', v_after.guest_gstin));
  return to_jsonb(v_after);
end;
$$;
revoke execute on function public.folio_update(uuid, jsonb) from public, anon;
grant execute on function public.folio_update(uuid, jsonb) to authenticated;

-- ── Cancel a stay opened by mistake (nothing billed on it) ──────────────────
create or replace function public.folio_cancel(p_folio_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_folio public.folios;
  v_reason text := nullif(left(trim(coalesce(p_reason, '')), 300), '');
begin
  select * into v_folio from public.folios where id = p_folio_id for update;
  if not found or not public.has_perm(v_folio.business_id, 'sales.create') or not public.can_access_outlet(v_folio.outlet_id) then
    raise exception 'You are not allowed to cancel this stay' using errcode = '42501';
  end if;
  if v_folio.status <> 'open' then
    raise exception 'Only a stay that is still open can be cancelled';
  end if;
  if exists (select 1 from public.folio_bills fb join public.sales_invoices s on s.id = fb.invoice_id
             where fb.folio_id = v_folio.id and s.status = 'posted') then
    raise exception 'Room % has bills on it. Check the guest out instead.', v_folio.room_no;
  end if;
  update public.folios set status = 'cancelled', cancel_reason = coalesce(v_reason, 'Opened by mistake') where id = v_folio.id;
  perform public.write_audit(v_folio.business_id, auth.uid(), 'folio.cancelled', 'folios', v_folio.id, null,
    jsonb_build_object('room_no', v_folio.room_no, 'guest', v_folio.guest_name, 'reason', coalesce(v_reason, 'Opened by mistake')));
end;
$$;
revoke execute on function public.folio_cancel(uuid, text) from public, anon;
grant execute on function public.folio_cancel(uuid, text) to authenticated;

-- ── Check out: money for the earlier bills + the room-nights bill, in one go ─
-- p is the sale payload of the room-nights bill (built and priced by the app server, as
-- for any bill) plus p.folio = { folio_id, nights, collect: [{mode, amount_paise, reference}] }:
-- the money for the earlier bills. The room bill's own payments are in p.payments (what is
-- not paid now is "credit": owed on the folio).
create or replace function public.folio_check_out(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_f jsonb := coalesce(p -> 'folio', '{}'::jsonb);
  v_folio public.folios;
  v_business public.businesses;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_nights integer;
  v_item jsonb;
  v_rate numeric;
  v_inv public.sales_invoices;
  v_collected bigint;
  v_result jsonb;
begin
  select * into v_folio from public.folios
  where id = case when coalesce(v_f ->> 'folio_id', '') ~* '^[0-9a-f-]{36}$' then (v_f ->> 'folio_id')::uuid end
  for update;
  if not found or v_folio.business_id <> nullif(p ->> 'business_id', '')::uuid then
    raise exception 'This room bill was not found' using hint = 'folio_invalid';
  end if;
  if not public.has_perm_for(p_actor, v_folio.business_id, 'sales.create')
     or not public.can_access_outlet_for(p_actor, v_folio.outlet_id) then
    raise exception 'You are not allowed to check guests out at this outlet' using errcode = '42501';
  end if;

  -- A retried tap after it went through gets the same bill back; nothing is taken twice.
  if v_folio.status = 'checked_out' and v_folio.room_invoice_id is not null then
    select * into v_inv from public.sales_invoices where id = v_folio.room_invoice_id;
    if v_inv.client_uuid = v_client then
      return jsonb_build_object('invoice_id', v_inv.id, 'invoice_number', v_inv.invoice_number,
                                'public_token', v_inv.public_token, 'duplicate', true, 'warnings', '[]'::jsonb);
    end if;
  end if;
  if v_folio.status <> 'open' then
    raise exception 'Room % has already checked out', v_folio.room_no using hint = 'folio_closed';
  end if;
  if v_client is distinct from v_folio.room_client_uuid then
    raise exception 'Open the room bill again and check out' using hint = 'folio_invalid';
  end if;
  if nullif(p ->> 'outlet_id', '')::uuid is distinct from v_folio.outlet_id then
    raise exception 'The room bill is made at the outlet of the stay' using hint = 'folio_invalid';
  end if;
  if nullif(p ->> 'customer_id', '')::uuid is distinct from v_folio.customer_id then
    raise exception 'The room bill must be in the name of the guest' using hint = 'folio_invalid';
  end if;
  if coalesce(v_f ->> 'nights', '') !~ '^[0-9]{1,3}$' or (v_f ->> 'nights')::integer not between 1 and 366 then
    raise exception 'Enter the nights stayed';
  end if;
  v_nights := (v_f ->> 'nights')::integer;

  -- The room line: SAC 996311, the room's price per night, the nights stayed, the GST the
  -- price decides (18 % above ₹7,500, 5 % up to it), no discount on the line.
  select * into v_business from public.businesses where id = v_folio.business_id;
  v_rate := public.folio_room_gst_rate(v_folio.nightly_rate_paise);
  if jsonb_array_length(coalesce(p -> 'items', '[]'::jsonb)) <> 1 then
    raise exception 'The room bill has one line: the nights stayed' using hint = 'folio_invalid';
  end if;
  v_item := p -> 'items' -> 0;
  if coalesce(v_item ->> 'hsn_code', '') <> '996311'
     or v_item ->> 'product_id' is not null
     or coalesce((v_item ->> 'unit_price_paise')::bigint, -1) <> v_folio.nightly_rate_paise
     or coalesce((v_item ->> 'price_includes_tax')::boolean, true)
     or coalesce((v_item ->> 'quantity')::numeric, -1) <> v_nights
     or coalesce((v_item ->> 'discount_paise')::bigint, 0) <> 0
     or (v_business.gst_scheme = 'regular' and coalesce((v_item ->> 'gst_rate')::numeric, -1) <> v_rate) then
    raise exception 'The room charge does not match the room''s price. Open the room bill again.' using hint = 'folio_invalid';
  end if;
  if coalesce((p ->> 'discount_paise')::bigint, 0) <> 0 then
    raise exception 'Change the room''s price per night instead of giving a discount' using hint = 'folio_invalid';
  end if;

  -- 1. Money for the earlier bills (room service), oldest first.
  v_collected := public.folio_apply_collections(v_folio.id, coalesce(v_f -> 'collect', '[]'::jsonb), p_actor);

  -- 2. The room-nights bill, linked to the folio by its meta.
  p := jsonb_set(p - 'folio', '{meta}', coalesce(p -> 'meta', '{}'::jsonb) || jsonb_build_object('folio_id', v_folio.id, 'folio_room', true));
  perform set_config('sethly.folio_checkout', v_folio.id::text, true);
  v_result := public.post_sales_invoice_trade(p_actor, p);
  perform set_config('sethly.folio_checkout', '', true);

  update public.folios
  set status = 'checked_out', nights = v_nights, checked_out_at = now(), checked_out_by = p_actor,
      room_invoice_id = (v_result ->> 'invoice_id')::uuid
  where id = v_folio.id;

  if v_collected > 0 then
    insert into public.folio_settlements (business_id, folio_id, client_uuid, total_paise, payments, created_by)
    values (v_folio.business_id, v_folio.id, v_client, v_collected, coalesce(v_f -> 'collect', '[]'::jsonb), p_actor)
    on conflict (client_uuid) do nothing;
  end if;

  perform public.write_audit(v_folio.business_id, p_actor, 'folio.check_out', 'folios', v_folio.id, null,
    jsonb_build_object('room_no', v_folio.room_no, 'guest', v_folio.guest_name, 'nights', v_nights,
                       'room_invoice', v_result ->> 'invoice_number', 'earlier_bills_paid_paise', v_collected,
                       'owed_paise', (select coalesce(sum(s.amount_due_paise), 0) from public.folio_bills fb
                                      join public.sales_invoices s on s.id = fb.invoice_id
                                      where fb.folio_id = v_folio.id and s.status = 'posted')));
  return v_result;
end;
$$;
revoke execute on function public.folio_check_out(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.folio_check_out(uuid, jsonb) to service_role;

-- ── Take money against a folio (a stay checked out unpaid, or a check-out with no night) ─
create or replace function public.folio_collect(p_folio_id uuid, p_payments jsonb, p_client_uuid uuid, p_check_out boolean default false)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_folio public.folios;
  v_done public.folio_settlements;
  v_total bigint;
  v_owed bigint;
begin
  select * into v_folio from public.folios where id = p_folio_id for update;
  if not found or not public.has_perm(v_folio.business_id, 'sales.create') or not public.can_access_outlet(v_folio.outlet_id) then
    raise exception 'You are not allowed to take payment for this room' using errcode = '42501';
  end if;
  if p_client_uuid is null then
    raise exception 'Missing request id';
  end if;
  select * into v_done from public.folio_settlements where client_uuid = p_client_uuid;
  if found then
    if v_done.folio_id <> v_folio.id then
      raise exception 'Duplicate request id';
    end if;
    return jsonb_build_object('duplicate', true, 'total_paise', v_done.total_paise, 'owed_paise',
      (select coalesce(sum(s.amount_due_paise), 0) from public.folio_bills fb join public.sales_invoices s on s.id = fb.invoice_id
       where fb.folio_id = v_folio.id and s.status = 'posted'));
  end if;
  if v_folio.status = 'cancelled' then
    raise exception 'This stay was cancelled';
  end if;

  v_total := public.folio_apply_collections(v_folio.id, p_payments, auth.uid());
  if v_total = 0 and not (p_check_out and v_folio.status = 'open') then
    raise exception 'Enter the amount received';
  end if;
  insert into public.folio_settlements (business_id, folio_id, client_uuid, total_paise, payments, created_by)
  values (v_folio.business_id, v_folio.id, p_client_uuid, v_total, coalesce(p_payments, '[]'::jsonb), auth.uid());

  if p_check_out and v_folio.status = 'open' then
    update public.folios set status = 'checked_out', nights = 0, checked_out_at = now(), checked_out_by = auth.uid()
    where id = v_folio.id;
  end if;

  select coalesce(sum(s.amount_due_paise), 0) into v_owed
  from public.folio_bills fb join public.sales_invoices s on s.id = fb.invoice_id
  where fb.folio_id = v_folio.id and s.status = 'posted';
  perform public.write_audit(v_folio.business_id, auth.uid(),
    case when p_check_out and v_folio.status = 'open' then 'folio.check_out' else 'folio.payment' end, 'folios', v_folio.id, null,
    jsonb_build_object('room_no', v_folio.room_no, 'guest', v_folio.guest_name, 'paid_paise', v_total, 'owed_paise', v_owed));
  return jsonb_build_object('duplicate', false, 'total_paise', v_total, 'owed_paise', v_owed);
end;
$$;
revoke execute on function public.folio_collect(uuid, jsonb, uuid, boolean) from public, anon;
grant execute on function public.folio_collect(uuid, jsonb, uuid, boolean) to authenticated;

-- ── Lists and the folio statement (read; bills of every cashier on the folio) ─
-- Rooms in use and stays still owed (plus the last 30 days' check-outs), with what each owes.
create or replace function public.folio_list(p_business_id uuid, p_outlet_id uuid default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not (public.has_perm(p_business_id, 'sales.create') or public.has_perm(p_business_id, 'sales.view_all')
          or public.has_perm(p_business_id, 'reports.view')) then
    raise exception 'You are not allowed to see the rooms' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(x.row order by x.sort_status, x.room_no)
    from (
      select f.room_no,
             case when f.status = 'open' then 0 when coalesce(t.owed, 0) > 0 then 1 else 2 end as sort_status,
             jsonb_build_object(
               'id', f.id, 'folio_no', f.folio_no, 'outlet_id', f.outlet_id, 'outlet_name', o.name, 'room_no', f.room_no,
               'guest_name', f.guest_name, 'guest_phone', f.guest_phone, 'guest_gstin', f.guest_gstin,
               'guest_company', f.guest_company, 'customer_id', f.customer_id, 'status', f.status,
               'check_in_at', f.check_in_at, 'check_in_date', f.check_in_date, 'expected_check_out', f.expected_check_out,
               'checked_out_at', f.checked_out_at, 'nightly_rate_paise', f.nightly_rate_paise, 'nights', f.nights,
               'bill_count', coalesce(t.bills, 0), 'charged_paise', coalesce(t.charged, 0), 'owed_paise', coalesce(t.owed, 0)) as row
      from public.folios f
      join public.outlets o on o.id = f.outlet_id
      left join lateral (
        select count(*) filter (where s.status = 'posted') as bills,
               coalesce(sum(fb.charged_paise) filter (where s.status = 'posted'), 0) as charged,
               coalesce(sum(s.amount_due_paise) filter (where s.status = 'posted'), 0) as owed
        from public.folio_bills fb join public.sales_invoices s on s.id = fb.invoice_id
        where fb.folio_id = f.id
      ) t on true
      where f.business_id = p_business_id
        and (p_outlet_id is null or f.outlet_id = p_outlet_id)
        and public.can_access_outlet(f.outlet_id)
        and (f.status = 'open' or (f.status = 'checked_out' and (coalesce(t.owed, 0) > 0 or f.checked_out_at > now() - interval '30 days')))
    ) x
  ), '[]'::jsonb);
end;
$$;
revoke execute on function public.folio_list(uuid, uuid) from public, anon;
grant execute on function public.folio_list(uuid, uuid) to authenticated;

-- One stay: the guest, every bill on it with its lines (SAC and GST shown separately), the
-- money received on those bills, credit notes, and what is still owed.
create or replace function public.folio_statement(p_folio_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_folio public.folios;
begin
  select * into v_folio from public.folios where id = p_folio_id;
  if not found or not public.can_see_folios(v_folio.business_id, v_folio.outlet_id) then
    raise exception 'You are not allowed to see this room bill' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'folio', to_jsonb(v_folio) || jsonb_build_object(
      'outlet_name', (select o.name from public.outlets o where o.id = v_folio.outlet_id),
      'room_gst_rate', public.folio_room_gst_rate(v_folio.nightly_rate_paise)),
    'bills', coalesce((
      select jsonb_agg(jsonb_build_object(
               'invoice_id', s.id, 'invoice_number', s.invoice_number, 'invoice_date', s.invoice_date, 'created_at', s.created_at,
               'kind', fb.kind, 'status', s.status, 'outlet_name', o.name, 'document_type', s.document_type,
               'customer_name', s.customer_name, 'customer_gstin', s.customer_gstin,
               'taxable_paise', s.taxable_paise, 'cgst_paise', s.cgst_paise, 'sgst_paise', s.sgst_paise,
               'igst_paise', s.igst_paise, 'cess_paise', s.cess_paise, 'round_off_paise', s.round_off_paise,
               'total_paise', s.total_paise, 'charged_paise', fb.charged_paise,
               'owed_paise', case when s.status = 'posted' then s.amount_due_paise else 0 end,
               'lines', (select coalesce(jsonb_agg(jsonb_build_object(
                                  'description', i.description, 'hsn_code', i.hsn_code, 'quantity', i.quantity,
                                  'unit_code', i.unit_code, 'unit_price_paise', i.unit_price_paise,
                                  'price_includes_tax', i.price_includes_tax, 'gst_rate', i.gst_rate,
                                  'taxable_paise', i.taxable_paise, 'cgst_paise', i.cgst_paise, 'sgst_paise', i.sgst_paise,
                                  'igst_paise', i.igst_paise, 'cess_paise', i.cess_paise, 'total_paise', i.total_paise)
                                  order by i.line_no), '[]'::jsonb)
                         from public.sales_invoice_items i where i.invoice_id = s.id),
               'credit_notes', (select coalesce(jsonb_agg(jsonb_build_object(
                                         'number', n.credit_note_number, 'date', n.credit_note_date, 'total_paise', n.total_paise,
                                         'taken_off_paise', n.adjusted_against_due_paise, 'refund_paise', n.refund_paise)
                                         order by n.created_at), '[]'::jsonb)
                                from public.credit_notes n where n.invoice_id = s.id))
               order by s.invoice_date, s.created_at)
      from public.folio_bills fb
      join public.sales_invoices s on s.id = fb.invoice_id
      join public.outlets o on o.id = s.outlet_id
      where fb.folio_id = v_folio.id), '[]'::jsonb),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object(
               'received_on', sp.received_on, 'created_at', sp.created_at, 'mode', sp.mode, 'amount_paise', sp.amount_paise,
               'reference', sp.reference, 'invoice_number', s.invoice_number, 'at_check_out', sp.is_collection or fb.kind = 'room')
               order by sp.created_at, sp.id)
      from public.folio_bills fb
      join public.sales_invoices s on s.id = fb.invoice_id
      join public.sales_payments sp on sp.invoice_id = s.id
      where fb.folio_id = v_folio.id and s.status = 'posted' and sp.mode <> 'credit'), '[]'::jsonb),
    'owed_paise', (select coalesce(sum(s.amount_due_paise), 0) from public.folio_bills fb
                   join public.sales_invoices s on s.id = fb.invoice_id
                   where fb.folio_id = v_folio.id and s.status = 'posted'));
end;
$$;
revoke execute on function public.folio_statement(uuid) from public, anon;
grant execute on function public.folio_statement(uuid) to authenticated;

-- ── The owner turns rooms on for an outlet ──────────────────────────────────
create or replace function public.set_outlet_has_rooms(p_outlet_id uuid, p_on boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_outlet public.outlets;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found or not public.has_perm(v_outlet.business_id, 'settings.manage') then
    raise exception 'Only the owner can turn rooms on or off' using errcode = '42501';
  end if;
  if not coalesce(p_on, false) and exists (select 1 from public.folios f where f.outlet_id = v_outlet.id and f.status = 'open') then
    raise exception 'Guests are still checked in at %. Check them out first.', v_outlet.name;
  end if;
  update public.outlets set has_rooms = coalesce(p_on, false) where id = v_outlet.id;
  perform public.write_audit(v_outlet.business_id, auth.uid(), 'settings.outlet_rooms', 'outlets', v_outlet.id,
    jsonb_build_object('has_rooms', v_outlet.has_rooms), jsonb_build_object('has_rooms', coalesce(p_on, false)));
end;
$$;
revoke execute on function public.set_outlet_has_rooms(uuid, boolean) from public, anon;
grant execute on function public.set_outlet_has_rooms(uuid, boolean) to authenticated;
