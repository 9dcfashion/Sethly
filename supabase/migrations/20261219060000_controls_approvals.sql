-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Manager approval by PIN, reprint log, closed-day lock
-- ════════════════════════════════════════════════════════════════════════════
-- A cashier who goes over a limit (discount above the role's limit, cancelling
-- a dish after the KOT, cancelling a bill, a reprint past the free ones, cash
-- taken out by the owner, a payment-mode fix) asks the manager on the spot:
-- the manager picks their name on the cashier's screen and types their PIN.
--
--   staff_pins         one hashed PIN per approver per business. The hash is
--                      made and checked on the app server (scrypt); nobody can
--                      read this table through the API.
--   manager_approvals  one row per approval: what, who asked, who approved,
--                      amount / percent, reason, the document. Short-lived
--                      (10 minutes) and used once, except an order discount,
--                      which covers every bill of that order.
--   bill_prints        every print of a bill: the first is the original, the
--                      rest are reprints (logged and audited; past the free
--                      count they need an approval).
--   control_settings   per business: free reprints, the cash difference that
--                      needs a reason, whether a closed day is locked.
--
-- How an approval lets the action through (the "seam"): the app server calls a
-- small *_approved wrapper with the approval id. The wrapper checks the approval
-- (business, kind, who asked, which document, not used, not expired), marks it
-- used and puts its id in the transaction setting 'sethly.approval_id'. While
-- that transaction runs:
--   * has_perm() also answers yes for the one permission the approval stands
--     for (orders.void for a dish, sales.cancel for a bill, sales.discount), and
--     only for the person who asked;
--   * max_discount_for() allows the approved percent.
-- Nothing else changes for anyone else, and when the setting is not there both
-- functions behave exactly as before.

-- ── Permission ──────────────────────────────────────────────────────────────
-- New businesses: seed_system_roles() gives the Owner every permission and the
-- Manager every permission but staff/settings, so both get this one too.

insert into public.permissions (key, group_name, label, sort_order) values
  ('approvals.grant', 'Approvals', 'Approve with a PIN on a cashier''s screen (discounts over the limit, cancellations, reprints, cash)', 95)
on conflict (key) do nothing;

do $$
begin
  perform set_config('ekdum.seeding', '1', true);
  insert into public.role_permissions (role_id, permission)
  select r.id, 'approvals.grant' from public.roles r where r.system_key in ('owner', 'manager')
  on conflict do nothing;
  perform set_config('ekdum.seeding', '0', true);
end;
$$;

-- ── Settings ────────────────────────────────────────────────────────────────

create table public.control_settings (
  business_id             uuid primary key references public.businesses (id) on delete cascade,
  -- Reprints of one bill that need no approval (the first print is the original).
  free_reprints           smallint not null default 1 check (free_reprints between 0 and 20),
  -- A cash difference above this (either way) needs a reason when a shift or day closes.
  variance_reason_paise   bigint not null default 10000 check (variance_reason_paise between 0 and 10000000),
  -- After the day is closed, cancelling its bills needs a manager.
  lock_closed_days        boolean not null default true,
  updated_by              uuid references auth.users (id) on delete set null,
  updated_at              timestamptz not null default now()
);

create trigger control_settings_set_updated_at before update on public.control_settings
  for each row execute function public.set_updated_at();

alter table public.control_settings enable row level security;
create policy control_settings_select on public.control_settings for select to authenticated
  using (public.is_member(business_id));
create policy control_settings_insert on public.control_settings for insert to authenticated
  with check (public.has_perm(business_id, 'settings.manage'));
create policy control_settings_update on public.control_settings for update to authenticated
  using (public.has_perm(business_id, 'settings.manage'))
  with check (public.has_perm(business_id, 'settings.manage'));

revoke all on public.control_settings from public, anon, authenticated;
grant select, insert, update on public.control_settings to authenticated;
grant all on public.control_settings to service_role;

-- The settings of a business, with the defaults when it never saved any.
create or replace function public.control_settings_of(p_business_id uuid)
returns public.control_settings
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v public.control_settings;
begin
  select * into v from public.control_settings where business_id = p_business_id;
  if not found then
    v.business_id := p_business_id;
    v.free_reprints := 1;
    v.variance_reason_paise := 10000;
    v.lock_closed_days := true;
  end if;
  return v;
end;
$$;

revoke execute on function public.control_settings_of(uuid) from public, anon, authenticated;

-- ── PINs ────────────────────────────────────────────────────────────────────

create table public.staff_pins (
  business_id      uuid not null references public.businesses (id) on delete cascade,
  user_id          uuid not null references auth.users (id) on delete cascade,
  -- scrypt$<salt>$<hash>, made on the app server. Never readable through the API.
  pin_hash         text not null check (length(pin_hash) between 20 and 300),
  failed_attempts  smallint not null default 0 check (failed_attempts between 0 and 100),
  locked_until     timestamptz,
  set_by           uuid references auth.users (id) on delete set null,
  updated_at       timestamptz not null default now(),
  primary key (business_id, user_id)
);

create index staff_pins_user_idx on public.staff_pins (user_id);
create index staff_pins_set_by_idx on public.staff_pins (set_by);

-- No policies: only the server (service role) reads or writes PINs.
alter table public.staff_pins enable row level security;
revoke all on public.staff_pins from public, anon, authenticated;
grant all on public.staff_pins to service_role;

-- ── Approvals ───────────────────────────────────────────────────────────────

create table public.manager_approvals (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  outlet_id         uuid references public.outlets (id) on delete set null,
  kind              text not null check (kind in (
                      'discount', 'void_item', 'comp_item', 'cancel_order', 'cancel_bill', 'reprint',
                      'payment_mode', 'cash_pickup', 'cash_variance', 'day_unlock', 'other')),
  requested_by      uuid references auth.users (id) on delete set null,
  approved_by       uuid references auth.users (id) on delete set null,
  percent           numeric(5,2) check (percent is null or percent between 0 and 100),
  amount_paise      bigint check (amount_paise is null or amount_paise between 0 and 99999999999),
  reason            text check (reason is null or length(reason) <= 300),
  -- What it was for: a bill, an order (its discount), an order item, a POS cart
  -- (document_ref = the cart's client_uuid, the bill does not exist yet), a payment …
  document_type     text check (document_type is null or document_type in (
                      'bill', 'order', 'order_item', 'cart', 'payment', 'shift', 'cash_movement', 'day')),
  document_id       uuid,
  document_ref      text check (document_ref is null or length(document_ref) <= 80),
  document_label    text check (document_label is null or length(document_label) <= 200),
  expires_at        timestamptz not null,
  used_at           timestamptz,
  -- The document it was finally used on (the bill posted from a POS cart).
  used_document_id  uuid,
  created_at        timestamptz not null default now()
);

create index manager_approvals_business_idx on public.manager_approvals (business_id, created_at desc);
create index manager_approvals_outlet_idx on public.manager_approvals (outlet_id, created_at desc);
create index manager_approvals_document_idx on public.manager_approvals (document_id);
create index manager_approvals_requested_idx on public.manager_approvals (requested_by);
create index manager_approvals_approved_idx on public.manager_approvals (approved_by);

-- An approval is a record: only "used" can be filled in (once), and it is never deleted
-- (except with the whole business, or a person's name cleared when their account goes).
create or replace function public.guard_manager_approvals()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Approvals cannot be deleted';
    end if;
    return old;
  end if;
  if (to_jsonb(new) - array['used_at', 'used_document_id', 'requested_by', 'approved_by', 'outlet_id'])
     is distinct from (to_jsonb(old) - array['used_at', 'used_document_id', 'requested_by', 'approved_by', 'outlet_id'])
     or (old.used_at is not null and new.used_at is distinct from old.used_at)
     or (old.used_document_id is not null and new.used_document_id is distinct from old.used_document_id)
     or (new.requested_by is distinct from old.requested_by and new.requested_by is not null)
     or (new.approved_by is distinct from old.approved_by and new.approved_by is not null)
     or (new.outlet_id is distinct from old.outlet_id and new.outlet_id is not null) then
    raise exception 'An approval cannot be changed';
  end if;
  return new;
end;
$$;

create trigger manager_approvals_guard before update or delete on public.manager_approvals
  for each row execute function public.guard_manager_approvals();

revoke execute on function public.guard_manager_approvals() from public, anon, authenticated;

alter table public.manager_approvals enable row level security;
create policy manager_approvals_select on public.manager_approvals for select to authenticated
  using (public.is_member(business_id)
         and (public.has_perm(business_id, 'approvals.grant') or public.has_perm(business_id, 'reports.view')
              or public.has_perm(business_id, 'day.close')
              or requested_by = (select auth.uid()) or approved_by = (select auth.uid())));

revoke all on public.manager_approvals from public, anon, authenticated;
grant select on public.manager_approvals to authenticated;
grant all on public.manager_approvals to service_role;

-- ── Bill prints ─────────────────────────────────────────────────────────────

create table public.bill_prints (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses (id) on delete cascade,
  outlet_id    uuid not null references public.outlets (id) on delete restrict,
  invoice_id   uuid not null references public.sales_invoices (id) on delete cascade,
  -- 1 = the original print, 2 = the first reprint, …
  print_no     integer not null check (print_no between 1 and 10000),
  format       text check (format is null or format in ('thermal_80', 'thermal_58', 'a4')),
  printed_by   uuid references auth.users (id) on delete set null,
  approval_id  uuid references public.manager_approvals (id) on delete set null,
  created_at   timestamptz not null default now(),
  unique (invoice_id, print_no)
);

create index bill_prints_business_idx on public.bill_prints (business_id, created_at desc);
create index bill_prints_outlet_idx on public.bill_prints (outlet_id, created_at desc);
create index bill_prints_printed_by_idx on public.bill_prints (printed_by);
create index bill_prints_approval_idx on public.bill_prints (approval_id);

alter table public.bill_prints enable row level security;
create policy bill_prints_select on public.bill_prints for select to authenticated
  using (public.can_access_outlet(outlet_id)
         and (public.has_perm(business_id, 'sales.view_all') or public.has_perm(business_id, 'reports.view')
              or public.has_perm(business_id, 'day.close') or printed_by = (select auth.uid())));

revoke all on public.bill_prints from public, anon, authenticated;
grant select on public.bill_prints to authenticated;
grant all on public.bill_prints to service_role;

-- A print is a record: never changed or deleted (except with the whole business).
create or replace function public.guard_bill_prints()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' and not exists (select 1 from public.businesses b where b.id = old.business_id) then
    return old;
  end if;
  raise exception 'The print log cannot be changed';
end;
$$;

create trigger bill_prints_guard before update or delete on public.bill_prints
  for each row execute function public.guard_bill_prints();

revoke execute on function public.guard_bill_prints() from public, anon, authenticated;

-- ── The approval in this transaction (internal) ─────────────────────────────

-- The approval a *_approved wrapper has checked and put in 'sethly.approval_id'
-- for this transaction, when it is of one of these kinds, in this business, and
-- (when given) for this document. Null otherwise.
create or replace function public.approval_in_scope(p_business_id uuid, p_kinds text[], p_document_id uuid default null)
returns uuid
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_raw text := current_setting('sethly.approval_id', true);
  v_id uuid;
begin
  if v_raw is null or v_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  select a.id into v_id
  from public.manager_approvals a
  where a.id = v_raw::uuid and a.business_id = p_business_id and a.kind = any(p_kinds) and a.used_at is not null
    and (p_document_id is null or a.document_id = p_document_id or a.used_document_id = p_document_id);
  return v_id;
end;
$$;

-- True when the approval in this transaction stands for this permission, for the
-- signed-in person who asked for it. Cheap when there is none (most calls).
create or replace function public.approval_grants_perm(p_business_id uuid, p_perm text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_raw text;
begin
  if p_perm is null or p_perm not in ('orders.void', 'sales.cancel', 'sales.discount') then
    return false;
  end if;
  v_raw := current_setting('sethly.approval_id', true);
  if v_raw is null or v_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  return exists (
    select 1 from public.manager_approvals a
    where a.id = v_raw::uuid and a.business_id = p_business_id and a.used_at is not null
      and a.requested_by = auth.uid()
      and ((p_perm = 'orders.void' and a.kind in ('void_item', 'comp_item', 'cancel_order'))
        or (p_perm = 'sales.cancel' and a.kind = 'cancel_bill')
        or (p_perm = 'sales.discount' and a.kind = 'discount')));
end;
$$;

-- The discount (in percent) the approval in this transaction allows. An order's
-- approval covers that order's own discount, which the wrapper has compared with
-- what was approved: its bills carry a share of it, so any percent is fine there.
create or replace function public.approved_discount_percent(p_business_id uuid)
returns numeric
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid := public.approval_in_scope(p_business_id, array['discount']);
  v public.manager_approvals;
begin
  if v_id is null then
    return 0;
  end if;
  select * into v from public.manager_approvals where id = v_id;
  if v.document_type = 'order' then
    return 100;
  end if;
  return coalesce(v.percent, 0);
end;
$$;

revoke execute on function public.approval_in_scope(uuid, text[], uuid) from public, anon, authenticated;
revoke execute on function public.approval_grants_perm(uuid, text) from public, anon, authenticated;
revoke execute on function public.approved_discount_percent(uuid) from public, anon, authenticated;

-- Same as before, plus the approval in this transaction (see the top of this file).
create or replace function public.has_perm(p_business_id uuid, p_perm text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  -- The approval check only runs for the three permissions an approval can stand for
  -- (and only when the person does not have the permission anyway).
  select public.has_perm_for(auth.uid(), p_business_id, p_perm)
      or (p_perm in ('orders.void', 'sales.cancel', 'sales.discount')
          and public.approval_grants_perm(p_business_id, p_perm));
$$;

-- Same as before, plus the percent a manager approved in this transaction.
create or replace function public.max_discount_for(p_user uuid, p_business_id uuid)
returns numeric
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select greatest(
    coalesce((
      select case when public.has_perm_for(p_user, p_business_id, 'sales.discount')
                  then r.max_discount_percent else 0 end
      from public.business_members m
      join public.roles r on r.id = m.role_id
      where m.business_id = p_business_id and m.user_id = p_user and m.is_active
    ), 0),
    public.approved_discount_percent(p_business_id));
$$;

-- Check an approval and use it in this transaction. Raises a friendly error
-- (hint approval_invalid / approval_used / approval_expired) when it does not fit.
-- p_reusable: an approval already used may be used again (an order's discount).
create or replace function public.use_approval(
  p_approval_id uuid, p_kinds text[], p_business_id uuid, p_requested_by uuid, p_document_id uuid, p_reusable boolean)
returns public.manager_approvals
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v public.manager_approvals;
begin
  if p_approval_id is null then
    raise exception 'A manager has to approve this first.' using hint = 'approval_invalid';
  end if;
  select * into v from public.manager_approvals where id = p_approval_id for update;
  if not found or v.business_id <> p_business_id or not (v.kind = any(p_kinds))
     or (p_requested_by is not null and v.requested_by is distinct from p_requested_by)
     or (v.document_id is not null and p_document_id is not null and v.document_id <> p_document_id) then
    raise exception 'This approval is for something else. Ask the manager again.' using hint = 'approval_invalid';
  end if;
  if v.used_at is not null then
    if not p_reusable then
      raise exception 'This approval has already been used. Ask the manager again.' using hint = 'approval_used';
    end if;
  elsif v.expires_at < now() then
    raise exception 'The manager''s approval has run out (10 minutes). Ask again.' using hint = 'approval_expired';
  end if;
  update public.manager_approvals
  set used_at = coalesce(used_at, now()), used_document_id = coalesce(used_document_id, p_document_id)
  where id = v.id
  returning * into v;
  perform set_config('sethly.approval_id', v.id::text, true);
  return v;
end;
$$;

revoke execute on function public.use_approval(uuid, text[], uuid, uuid, uuid, boolean) from public, anon, authenticated;

-- How a person is named on screens and in messages.
create or replace function public.controls_person(p_user uuid)
returns text
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case when p_user is null then null else coalesce(
    (select coalesce(nullif(trim(p.full_name), ''), nullif(split_part(coalesce(p.email, ''), '@', 1), ''))
     from public.profiles p where p.id = p_user),
    'Unknown') end;
$$;

revoke execute on function public.controls_person(uuid) from public, anon, authenticated;

-- ── PIN and approval API (server only) ──────────────────────────────────────

-- Save an approver's PIN hash. Yourself, or anyone when you manage staff.
create or replace function public.set_staff_pin(p_actor uuid, p_business_id uuid, p_user_id uuid, p_pin_hash text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_member uuid;
begin
  if p_actor is null or not public.is_member_for(p_actor, p_business_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_actor <> p_user_id and not public.has_perm_for(p_actor, p_business_id, 'staff.manage') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select id into v_member from public.business_members
  where business_id = p_business_id and user_id = p_user_id and is_active;
  if v_member is null then
    raise exception 'This person is not on your staff' using hint = 'invalid';
  end if;
  if not public.has_perm_for(p_user_id, p_business_id, 'approvals.grant') then
    raise exception 'Only people who can approve need a PIN. Give their role "Approve with a PIN" first.'
      using hint = 'not_approver';
  end if;
  if p_pin_hash is null or length(p_pin_hash) < 20 or length(p_pin_hash) > 300 then
    raise exception 'Invalid PIN' using hint = 'invalid';
  end if;

  insert into public.staff_pins (business_id, user_id, pin_hash, failed_attempts, locked_until, set_by, updated_at)
  values (p_business_id, p_user_id, p_pin_hash, 0, null, p_actor, now())
  on conflict (business_id, user_id) do update
    set pin_hash = excluded.pin_hash, failed_attempts = 0, locked_until = null,
        set_by = excluded.set_by, updated_at = now();

  perform public.write_audit(p_business_id, p_actor, 'approval.pin_set', 'business_members', v_member, null,
    jsonb_build_object('for', public.controls_person(p_user_id), 'by_self', p_actor = p_user_id));
end;
$$;

-- The PIN hash of an approver and whether it is locked, for the server to check.
create or replace function public.staff_pin_for_check(p_business_id uuid, p_user_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object('pin_hash', s.pin_hash, 'locked_until', s.locked_until,
                            'locked', coalesce(s.locked_until > now(), false))
  from public.staff_pins s
  where s.business_id = p_business_id and s.user_id = p_user_id;
$$;

-- Record a PIN attempt (the server has compared the hash: p_pin_ok) and, when it
-- was right, the approval. Never raises for a wrong PIN or a lock (that would
-- undo the attempt count): it returns {ok:false, error: wrong_pin | locked | no_pin
-- | not_allowed | too_many, …} instead. Five wrong PINs lock it for 15 minutes.
-- p: business_id, outlet_id, approver_id, kind, percent, amount_paise, reason,
--    document_type, document_id, document_ref, document_label.
create or replace function public.grant_manager_approval(p_actor uuid, p jsonb, p_pin_ok boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid := nullif(p ->> 'business_id', '')::uuid;
  v_outlet uuid := nullif(p ->> 'outlet_id', '')::uuid;
  v_approver uuid := nullif(p ->> 'approver_id', '')::uuid;
  v_kind text := p ->> 'kind';
  v_percent numeric := nullif(p ->> 'percent', '')::numeric;
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_reason text := nullif(trim(coalesce(p ->> 'reason', '')), '');
  v_doc_type text := nullif(p ->> 'document_type', '');
  v_doc_id uuid := nullif(p ->> 'document_id', '')::uuid;
  v_doc_ref text := nullif(trim(coalesce(p ->> 'document_ref', '')), '');
  v_label text := nullif(trim(coalesce(p ->> 'document_label', '')), '');
  v_pin public.staff_pins;
  v_id uuid;
  v_ok boolean;
  v_left integer;
begin
  if v_kind is null or v_kind not in ('discount', 'void_item', 'comp_item', 'cancel_order', 'cancel_bill', 'reprint',
                                      'payment_mode', 'cash_pickup', 'cash_variance', 'day_unlock', 'other') then
    raise exception 'Unknown approval' using hint = 'invalid';
  end if;
  if p_actor is null or v_business is null or not public.is_member_for(p_actor, v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_outlet is not null and (not exists (select 1 from public.outlets o where o.id = v_outlet and o.business_id = v_business)
                               or not public.can_access_outlet_for(p_actor, v_outlet)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_percent is not null and (v_percent < 0 or v_percent > 100) then
    raise exception 'Enter a valid discount' using hint = 'invalid';
  end if;
  if v_amount is not null and (v_amount < 0 or v_amount > 99999999999) then
    raise exception 'Enter a valid amount' using hint = 'invalid';
  end if;
  if length(v_reason) > 300 then
    v_reason := left(v_reason, 300);
  end if;
  if v_kind = 'discount' and v_percent is null then
    raise exception 'Say how much discount' using hint = 'invalid';
  end if;

  -- The document must be of this business.
  if v_doc_id is not null then
    v_ok := case v_doc_type
      when 'bill' then exists (select 1 from public.sales_invoices x where x.id = v_doc_id and x.business_id = v_business)
      when 'order' then exists (select 1 from public.orders x where x.id = v_doc_id and x.business_id = v_business)
      when 'order_item' then exists (select 1 from public.order_items x where x.id = v_doc_id and x.business_id = v_business)
      when 'payment' then exists (select 1 from public.sales_payments x where x.id = v_doc_id and x.business_id = v_business)
      when 'shift' then exists (select 1 from public.cash_shifts x where x.id = v_doc_id and x.business_id = v_business)
      when 'cash_movement' then exists (select 1 from public.cash_movements x where x.id = v_doc_id and x.business_id = v_business)
      else false end;
    if not v_ok then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
    if v_label is null and v_doc_type = 'bill' then
      select invoice_number into v_label from public.sales_invoices where id = v_doc_id;
    end if;
  end if;
  if v_kind = 'discount' and v_doc_type = 'cart' and v_doc_ref is null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- Someone hammering the PIN pad from one login.
  if not public.check_rate_limit('approval_pin:' || p_actor::text, 30, 600) then
    return jsonb_build_object('ok', false, 'error', 'too_many');
  end if;

  -- Who may approve this: an active member at this outlet with approvals.grant, not
  -- the person asking, who could do it themselves.
  if v_approver is null or v_approver = p_actor
     or not public.has_perm_for(v_approver, v_business, 'approvals.grant')
     or (v_outlet is not null and not public.can_access_outlet_for(v_approver, v_outlet))
     or (v_kind = 'discount' and public.max_discount_for(v_approver, v_business) < v_percent)
     or (v_kind in ('void_item', 'comp_item', 'cancel_order') and not public.has_perm_for(v_approver, v_business, 'orders.void'))
     or (v_kind = 'cancel_bill' and not public.has_perm_for(v_approver, v_business, 'sales.cancel'))
     or (v_kind = 'day_unlock' and not public.has_perm_for(v_approver, v_business, 'day.close')) then
    return jsonb_build_object('ok', false, 'error', 'not_allowed');
  end if;

  select * into v_pin from public.staff_pins where business_id = v_business and user_id = v_approver for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_pin');
  end if;
  if v_pin.locked_until is not null and v_pin.locked_until > now() then
    return jsonb_build_object('ok', false, 'error', 'locked', 'locked_until', v_pin.locked_until);
  end if;

  if not coalesce(p_pin_ok, false) then
    if v_pin.failed_attempts + 1 >= 5 then
      update public.staff_pins set failed_attempts = 0, locked_until = now() + interval '15 minutes'
      where business_id = v_business and user_id = v_approver;
      perform public.write_audit(v_business, p_actor, 'approval.pin_locked', 'manager_approvals', null, null,
        jsonb_build_object('approver', public.controls_person(v_approver), 'kind', v_kind));
      return jsonb_build_object('ok', false, 'error', 'locked', 'locked_until', now() + interval '15 minutes');
    end if;
    update public.staff_pins set failed_attempts = failed_attempts + 1
    where business_id = v_business and user_id = v_approver
    returning 5 - failed_attempts into v_left;
    perform public.write_audit(v_business, p_actor, 'approval.pin_wrong', 'manager_approvals', null, null,
      jsonb_build_object('approver', public.controls_person(v_approver), 'kind', v_kind));
    return jsonb_build_object('ok', false, 'error', 'wrong_pin', 'attempts_left', v_left);
  end if;

  update public.staff_pins set failed_attempts = 0, locked_until = null
  where business_id = v_business and user_id = v_approver;

  insert into public.manager_approvals (business_id, outlet_id, kind, requested_by, approved_by, percent, amount_paise,
                                        reason, document_type, document_id, document_ref, document_label, expires_at)
  values (v_business, v_outlet, v_kind, p_actor, v_approver, v_percent, v_amount, v_reason, v_doc_type, v_doc_id,
          v_doc_ref, v_label, now() + interval '10 minutes')
  returning id into v_id;

  perform public.write_audit(v_business, p_actor, 'approval.granted', 'manager_approvals', v_id, null,
    jsonb_build_object('kind', v_kind, 'approved_by', v_approver, 'approver', public.controls_person(v_approver),
                       'requested_by', public.controls_person(p_actor), 'percent', v_percent, 'amount_paise', v_amount,
                       'reason', v_reason, 'document_type', v_doc_type, 'document_id', v_doc_id,
                       'document', coalesce(v_label, v_doc_ref)));

  return jsonb_build_object('ok', true, 'approval_id', v_id, 'approver_name', public.controls_person(v_approver),
                            'kind', v_kind, 'percent', v_percent, 'amount_paise', v_amount,
                            'expires_at', now() + interval '10 minutes');
end;
$$;

revoke execute on function public.set_staff_pin(uuid, uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.staff_pin_for_check(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.grant_manager_approval(uuid, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.set_staff_pin(uuid, uuid, uuid, text) to service_role;
grant execute on function public.staff_pin_for_check(uuid, uuid) to service_role;
grant execute on function public.grant_manager_approval(uuid, jsonb, boolean) to service_role;

-- People who can approve this at the outlet, for the "Ask manager" list (not the
-- person asking). can: they may approve this kind (and this much discount).
create or replace function public.approvers_for(p_outlet_id uuid, p_kind text, p_percent numeric default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.outlets where id = p_outlet_id;
  if v_business is null or not public.is_member(v_business) or not public.can_access_outlet(p_outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(x order by x.is_owner desc, x.name) from (
      select m.user_id, public.controls_person(m.user_id) as name, r.name as role_name, coalesce(r.system_key = 'owner', false) as is_owner,
             exists (select 1 from public.staff_pins s where s.business_id = v_business and s.user_id = m.user_id) as has_pin,
             case when public.has_perm_for(m.user_id, v_business, 'sales.discount') then r.max_discount_percent else 0 end
               as max_discount_percent,
             (case p_kind
                when 'discount' then (case when public.has_perm_for(m.user_id, v_business, 'sales.discount')
                                           then r.max_discount_percent else 0 end) >= coalesce(p_percent, 0)
                when 'void_item' then public.has_perm_for(m.user_id, v_business, 'orders.void')
                when 'comp_item' then public.has_perm_for(m.user_id, v_business, 'orders.void')
                when 'cancel_order' then public.has_perm_for(m.user_id, v_business, 'orders.void')
                when 'cancel_bill' then public.has_perm_for(m.user_id, v_business, 'sales.cancel')
                when 'day_unlock' then public.has_perm_for(m.user_id, v_business, 'day.close')
                else true end) as can
      from public.business_members m
      join public.roles r on r.id = m.role_id
      where m.business_id = v_business and m.is_active and m.user_id <> auth.uid()
        and public.has_perm_for(m.user_id, v_business, 'approvals.grant')
        and public.can_access_outlet_for(m.user_id, p_outlet_id)
    ) x), '[]'::jsonb);
end;
$$;

-- Who has a PIN (for the staff screen; never the hash).
create or replace function public.staff_pin_status(p_business_id uuid)
returns table (user_id uuid, has_pin boolean, locked boolean, updated_at timestamptz)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select s.user_id, true, coalesce(s.locked_until > now(), false), s.updated_at
  from public.staff_pins s
  where s.business_id = p_business_id and public.is_member(p_business_id)
    and (public.has_perm(p_business_id, 'staff.manage') or s.user_id = auth.uid());
$$;

revoke execute on function public.approvers_for(uuid, text, numeric) from public, anon, authenticated;
revoke execute on function public.staff_pin_status(uuid) from public, anon, authenticated;
grant execute on function public.approvers_for(uuid, text, numeric) to authenticated;
grant execute on function public.staff_pin_status(uuid) to authenticated;

-- ── Actions with an approval (the wrappers) ─────────────────────────────────

-- Cancel a dish after the KOT with a manager's approval (kind void_item).
create or replace function public.void_order_item_approved(p_item_id uuid, p_reason text, p_approval_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.order_items where id = p_item_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  perform public.use_approval(p_approval_id, array['void_item'], v_business, auth.uid(), p_item_id, false);
  perform public.void_order_item(p_item_id, p_reason);
end;
$$;

-- Give a dish free with a manager's approval (kind comp_item).
create or replace function public.comp_order_item_approved(p_item_id uuid, p_comp boolean, p_reason text, p_approval_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.order_items where id = p_item_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  perform public.use_approval(p_approval_id, array['comp_item'], v_business, auth.uid(), p_item_id, false);
  perform public.comp_order_item(p_item_id, p_comp, p_reason);
end;
$$;

-- Cancel a whole order after food went to the kitchen (kind cancel_order).
create or replace function public.cancel_order_approved(p_order_id uuid, p_reason text, p_approval_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.orders where id = p_order_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  perform public.use_approval(p_approval_id, array['cancel_order'], v_business, auth.uid(), p_order_id, false);
  perform public.cancel_order(p_order_id, p_reason);
end;
$$;

-- Cancel (void) a bill with a manager's approval (kind cancel_bill): for a
-- cashier without sales.cancel, or any bill of a day that has been closed.
create or replace function public.cancel_sales_invoice_approved(p_invoice_id uuid, p_reason text, p_approval_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.sales_invoices where id = p_invoice_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  perform public.use_approval(p_approval_id, array['cancel_bill'], v_business, auth.uid(), p_invoice_id, false);
  perform public.cancel_sales_invoice(p_invoice_id, p_reason);
end;
$$;

-- A discount on a running order above the person's limit (kind discount,
-- document_type order). The approval then also covers that order's bills.
create or replace function public.update_order_approved(p_order_id uuid, p jsonb, p_approval_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
  v public.manager_approvals;
  v_discount jsonb := p -> 'discount';
begin
  select business_id into v_business from public.orders where id = p_order_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v := public.use_approval(p_approval_id, array['discount'], v_business, auth.uid(), p_order_id, true);
  if v.document_type is distinct from 'order' or v.document_id is distinct from p_order_id then
    raise exception 'This approval is for something else. Ask the manager again.' using hint = 'approval_invalid';
  end if;
  if jsonb_typeof(v_discount) = 'object' and (
       (v_discount ->> 'kind' = 'percent' and (v_discount ->> 'percent')::numeric > coalesce(v.percent, 0))
    or (v_discount ->> 'kind' = 'amount' and v.amount_paise is not null and (v_discount ->> 'paise')::numeric > v.amount_paise)
    or (v_discount ->> 'kind' = 'amount' and v.amount_paise is null)) then
    raise exception 'That is more than the manager approved. Ask again.' using hint = 'approval_invalid';
  end if;
  perform public.update_order(p_order_id, p);
end;
$$;

-- POS bill with a discount above the cashier's limit (server only, like
-- post_sales_invoice). Two kinds of discount approval fit:
--   * a POS cart's: asked by this cashier for this cart (document_ref = client_uuid),
--     used once (a retry of the same bill is fine);
--   * an order's: for a bill of that order (order_bills.client_uuid), as long as
--     the order's discount is still no more than what was approved.
create or replace function public.post_sales_invoice_approved(p_actor uuid, p jsonb, p_approval_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v public.manager_approvals;
  v_business uuid := nullif(p ->> 'business_id', '')::uuid;
  v_client text := p ->> 'client_uuid';
  v_order_discount jsonb;
  v_result jsonb;
begin
  select * into v from public.manager_approvals where id = p_approval_id for update;
  if not found or v.business_id <> v_business or v.kind <> 'discount' then
    raise exception 'This approval is for something else. Ask the manager again.' using hint = 'approval_invalid';
  end if;
  if v.document_type = 'order' then
    if not exists (select 1 from public.order_bills b where b.client_uuid::text = v_client and b.order_id = v.document_id) then
      raise exception 'This approval is for another order. Ask the manager again.' using hint = 'approval_invalid';
    end if;
    select discount into v_order_discount from public.orders where id = v.document_id;
    if jsonb_typeof(v_order_discount) = 'object' and (
         (v_order_discount ->> 'kind' = 'percent' and (v_order_discount ->> 'percent')::numeric > coalesce(v.percent, 0))
      or (v_order_discount ->> 'kind' = 'amount' and (v_order_discount ->> 'paise')::numeric > coalesce(v.amount_paise, 0))) then
      raise exception 'The discount changed after the manager approved it. Ask again.' using hint = 'approval_invalid';
    end if;
  else
    if v.requested_by is distinct from p_actor or v.document_ref is distinct from v_client then
      raise exception 'This approval is for another bill. Ask the manager again.' using hint = 'approval_invalid';
    end if;
    if v.used_at is null and v.expires_at < now() then
      raise exception 'The manager''s approval has run out (10 minutes). Ask again.' using hint = 'approval_expired';
    end if;
    if v.used_document_id is not null and not exists (
      select 1 from public.sales_invoices s where s.id = v.used_document_id and s.client_uuid::text = v_client) then
      raise exception 'This approval has already been used. Ask the manager again.' using hint = 'approval_used';
    end if;
  end if;

  update public.manager_approvals set used_at = coalesce(used_at, now()) where id = v.id;
  perform set_config('sethly.approval_id', v.id::text, true);
  v_result := public.post_sales_invoice(p_actor, p);
  if v.document_type is distinct from 'order' then
    update public.manager_approvals
    set used_document_id = coalesce(used_document_id, nullif(v_result ->> 'invoice_id', '')::uuid)
    where id = v.id;
  end if;
  return v_result;
end;
$$;

revoke execute on function public.void_order_item_approved(uuid, text, uuid) from public, anon, authenticated;
revoke execute on function public.comp_order_item_approved(uuid, boolean, text, uuid) from public, anon, authenticated;
revoke execute on function public.cancel_order_approved(uuid, text, uuid) from public, anon, authenticated;
revoke execute on function public.cancel_sales_invoice_approved(uuid, text, uuid) from public, anon, authenticated;
revoke execute on function public.update_order_approved(uuid, jsonb, uuid) from public, anon, authenticated;
revoke execute on function public.post_sales_invoice_approved(uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.void_order_item_approved(uuid, text, uuid) to authenticated;
grant execute on function public.comp_order_item_approved(uuid, boolean, text, uuid) to authenticated;
grant execute on function public.cancel_order_approved(uuid, text, uuid) to authenticated;
grant execute on function public.cancel_sales_invoice_approved(uuid, text, uuid) to authenticated;
grant execute on function public.update_order_approved(uuid, jsonb, uuid) to authenticated;
grant execute on function public.post_sales_invoice_approved(uuid, jsonb, uuid) to service_role;

-- ── Closed-day lock ─────────────────────────────────────────────────────────
-- Once a day is closed (its Z report taken), its bills cannot be cancelled
-- unless the person can approve, or a manager approved this bill (cancel_bill).
-- The server itself (no signed-in user) is not stopped.

create or replace function public.guard_closed_day_bills()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status = 'cancelled' and old.status is distinct from 'cancelled' and auth.uid() is not null
     and exists (select 1 from public.day_closes c where c.outlet_id = old.outlet_id and c.close_date = old.invoice_date)
     and (public.control_settings_of(old.business_id)).lock_closed_days
     and not public.has_perm_for(auth.uid(), old.business_id, 'approvals.grant')
     and public.approval_in_scope(old.business_id, array['cancel_bill', 'day_unlock'], old.id) is null then
    raise exception 'This day has been closed. A manager has to approve cancelling its bills.' using hint = 'day_locked';
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_closed_day_bills() from public, anon, authenticated;

create trigger sales_invoices_day_lock before update of status on public.sales_invoices
  for each row execute function public.guard_closed_day_bills();

-- ── Bill prints ─────────────────────────────────────────────────────────────

-- Record a print of a bill. The first is the original; later ones are reprints,
-- audited, and past the business's free reprints they need an approval (kind
-- reprint) unless the person can approve. Returns {allowed, print_no, reprint,
-- needs_approval, reprint_no}. Nothing is recorded when it is not allowed.
create or replace function public.log_bill_print(p_invoice_id uuid, p_format text, p_approval_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_inv public.sales_invoices;
  v_count integer;
  v_no integer;
  v_free integer;
  v_approval public.manager_approvals;
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id;
  if not found or not public.can_access_outlet(v_inv.outlet_id)
     or not (public.has_perm(v_inv.business_id, 'sales.view_all')
             or ((public.has_perm(v_inv.business_id, 'sales.view_own') or public.has_perm(v_inv.business_id, 'sales.create'))
                 and v_inv.created_by = v_user)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_format is not null and p_format not in ('thermal_80', 'thermal_58', 'a4') then
    raise exception 'Unknown print format' using hint = 'invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('bill_print:' || p_invoice_id::text, 0));
  select count(*) into v_count from public.bill_prints where invoice_id = p_invoice_id;
  v_no := v_count + 1;
  v_free := (public.control_settings_of(v_inv.business_id)).free_reprints;

  if v_no - 1 > v_free and not public.has_perm_for(v_user, v_inv.business_id, 'approvals.grant') then
    if p_approval_id is null then
      return jsonb_build_object('allowed', false, 'needs_approval', true, 'print_no', v_no, 'reprint', true,
                                'reprint_no', v_no - 1, 'invoice_number', v_inv.invoice_number);
    end if;
    v_approval := public.use_approval(p_approval_id, array['reprint'], v_inv.business_id, v_user, p_invoice_id, false);
  end if;

  insert into public.bill_prints (business_id, outlet_id, invoice_id, print_no, format, printed_by, approval_id)
  values (v_inv.business_id, v_inv.outlet_id, p_invoice_id, v_no, p_format, v_user, v_approval.id);

  if v_no > 1 then
    perform public.write_audit(v_inv.business_id, v_user, 'sale.reprinted', 'sales_invoices', p_invoice_id, null,
      jsonb_build_object('invoice_number', v_inv.invoice_number, 'print_no', v_no, 'reprint_no', v_no - 1,
                         'approved_by', v_approval.approved_by, 'approver', public.controls_person(v_approval.approved_by)));
  end if;

  return jsonb_build_object('allowed', true, 'needs_approval', false, 'print_no', v_no, 'reprint', v_no > 1,
                            'reprint_no', v_no - 1, 'invoice_number', v_inv.invoice_number);
end;
$$;

revoke execute on function public.log_bill_print(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.log_bill_print(uuid, text, uuid) to authenticated;
