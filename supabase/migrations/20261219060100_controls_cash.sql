-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Cash drawer: shifts, paid-outs, owner pickups, count, X/Z, day lock
-- ════════════════════════════════════════════════════════════════════════════
-- Extends Day close (20261208000300_day_close.sql); nothing there changes.
--
--   cash_shifts          a cashier's turn at the drawer: opening float, closing
--                        count (by notes), expected cash, difference + reason, and
--                        a snapshot of the shift's X report.
--   cash_movements       cash that leaves or enters the drawer without a bill:
--                        paid out (milk, porter …), taken by the owner / to the
--                        bank (pickup, needs the taker's PIN), cash put in.
--   payment_corrections  "this cash payment was really UPI": payments are never
--                        edited, a correction row moves the amount to another mode
--                        (approved by a manager, audited with the old and new mode).
--   day_closes (+3 cols) the note count, the reason for a difference and the cash
--                        left in the drawer for tomorrow.
--
-- ── Expected cash ──────────────────────────────────────────────────────────
--   expected = opening float + Σ drawer_cash_entries(outlet, from, to)
-- drawer_cash_entries() is THE list of cash sources, each a signed amount at the
-- moment it touched the drawer:
--   cash_sale        + cash taken on a bill (any bill, also one cancelled later)
--   cash_collection  + cash collected later against a bill (tabs / udhaar)
--   bill_cancelled   − the cash of a bill when it is cancelled (shown as a risk)
--   mode_fix         − / + a payment moved out of / into cash (at the payment's time)
--   cash_refund      − cash handed back on a credit note
--   paid_out         − cash paid from the drawer
--   pickup           − cash taken by the owner or sent to the bank
--   cash_in          + cash put into the drawer (change, top-up)
-- Other features add their own sources by adding a `union all` branch to that
-- function (khata receipts against a customer, advance receipts, store-credit
-- refunds …): every screen, shift, X/Z report and day close picks them up.
--
-- The day's opening float: the first shift's float that day; with no shift, the
-- cash the last closed day left in the drawer (closing_float_paise); else 0.
-- Later shifts start from the last count, so the day's difference is the sum of
-- the shifts' differences.

-- ── Closed days: three more facts ───────────────────────────────────────────

alter table public.day_closes
  add column if not exists denominations jsonb check (denominations is null or jsonb_typeof(denominations) = 'object'),
  add column if not exists variance_reason text check (variance_reason is null or length(variance_reason) <= 300),
  add column if not exists closing_float_paise bigint check (closing_float_paise is null or closing_float_paise between 0 and 99999999999);

-- Bills cancelled at an outlet, by when (the drawer and the exceptions list read these).
create index if not exists sales_invoices_outlet_cancelled_idx
  on public.sales_invoices (outlet_id, cancelled_at) where status = 'cancelled';

-- ── Shifts ──────────────────────────────────────────────────────────────────

create table public.cash_shifts (
  id                     uuid primary key default gen_random_uuid(),
  business_id            uuid not null references public.businesses (id) on delete cascade,
  outlet_id              uuid not null references public.outlets (id) on delete restrict,
  shift_date             date not null,
  shift_no               smallint not null check (shift_no between 1 and 50),
  opened_by              uuid references auth.users (id) on delete set null,
  opened_at              timestamptz not null default now(),
  opening_float_paise    bigint not null check (opening_float_paise between 0 and 99999999999),
  -- What the last count left in the drawer (the previous shift's count, or what the
  -- last closed day left for today). Null when nothing is known.
  carried_float_paise    bigint check (carried_float_paise is null or carried_float_paise between 0 and 99999999999),
  opening_denominations  jsonb check (opening_denominations is null or jsonb_typeof(opening_denominations) = 'object'),
  status                 text not null default 'open' check (status in ('open', 'closed')),
  closed_by              uuid references auth.users (id) on delete set null,
  closed_at              timestamptz,
  expected_cash_paise    bigint,
  counted_cash_paise     bigint check (counted_cash_paise is null or counted_cash_paise between 0 and 99999999999),
  difference_paise       bigint,
  denominations          jsonb check (denominations is null or jsonb_typeof(denominations) = 'object'),
  variance_reason        text check (variance_reason is null or length(variance_reason) <= 300),
  -- The shift's X report when it was closed.
  summary                jsonb check (summary is null or jsonb_typeof(summary) = 'object'),
  created_at             timestamptz not null default now(),
  unique (outlet_id, shift_date, shift_no),
  constraint cash_shifts_closed_check check (
    (status = 'open' and closed_at is null and counted_cash_paise is null)
    or (status = 'closed' and closed_at is not null and counted_cash_paise is not null and expected_cash_paise is not null
        and difference_paise = counted_cash_paise - expected_cash_paise))
);

-- One drawer per outlet: one open shift at a time.
create unique index cash_shifts_one_open on public.cash_shifts (outlet_id) where status = 'open';
create index cash_shifts_business_idx on public.cash_shifts (business_id, shift_date desc);
create index cash_shifts_outlet_idx on public.cash_shifts (outlet_id, shift_date desc, shift_no desc);
create index cash_shifts_opened_by_idx on public.cash_shifts (opened_by);
create index cash_shifts_closed_by_idx on public.cash_shifts (closed_by);

-- ── Cash in / out without a bill ────────────────────────────────────────────

create table public.cash_movements (
  id             uuid primary key default gen_random_uuid(),
  business_id    uuid not null references public.businesses (id) on delete cascade,
  outlet_id      uuid not null references public.outlets (id) on delete restrict,
  shift_id       uuid references public.cash_shifts (id) on delete set null,
  movement_date  date not null,
  kind           text not null check (kind in ('paid_out', 'pickup', 'cash_in')),
  amount_paise   bigint not null check (amount_paise between 1 and 99999999999),
  category       text check (category is null or length(trim(category)) between 1 and 40),
  note           text check (note is null or length(note) <= 200),
  -- Pickup: who took the cash.
  taken_by       uuid references auth.users (id) on delete set null,
  approval_id    uuid references public.manager_approvals (id) on delete set null,
  created_by     uuid references auth.users (id) on delete set null,
  created_at     timestamptz not null default now(),
  voided_at      timestamptz,
  voided_by      uuid references auth.users (id) on delete set null,
  void_reason    text check (void_reason is null or length(void_reason) <= 200),
  constraint cash_movements_void_check check ((voided_at is null) = (void_reason is null))
);

create index cash_movements_outlet_idx on public.cash_movements (outlet_id, created_at);
create index cash_movements_business_idx on public.cash_movements (business_id, movement_date desc);
create index cash_movements_shift_idx on public.cash_movements (shift_id);
create index cash_movements_created_by_idx on public.cash_movements (created_by);
create index cash_movements_taken_by_idx on public.cash_movements (taken_by);
create index cash_movements_voided_by_idx on public.cash_movements (voided_by);
create index cash_movements_approval_idx on public.cash_movements (approval_id);

-- ── Payment-mode corrections ────────────────────────────────────────────────

create table public.payment_corrections (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  outlet_id     uuid not null references public.outlets (id) on delete restrict,
  -- One correction per payment.
  payment_id    uuid not null unique references public.sales_payments (id) on delete cascade,
  invoice_id    uuid not null references public.sales_invoices (id) on delete cascade,
  from_mode     text not null check (from_mode in ('cash', 'upi', 'card', 'bank_transfer')),
  to_mode       text not null check (to_mode in ('cash', 'upi', 'card', 'bank_transfer')),
  amount_paise  bigint not null check (amount_paise between 1 and 99999999999),
  reason        text not null check (length(trim(reason)) between 3 and 300),
  approval_id   uuid references public.manager_approvals (id) on delete set null,
  corrected_by  uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  constraint payment_corrections_modes_differ check (from_mode <> to_mode)
);

create index payment_corrections_outlet_idx on public.payment_corrections (outlet_id, created_at);
create index payment_corrections_business_idx on public.payment_corrections (business_id, created_at desc);
create index payment_corrections_invoice_idx on public.payment_corrections (invoice_id);
create index payment_corrections_approval_idx on public.payment_corrections (approval_id);
create index payment_corrections_corrected_by_idx on public.payment_corrections (corrected_by);

-- ── Guards: records, written only by the functions below ────────────────────

create or replace function public.guard_cash_records()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_old jsonb;
  v_new jsonb;
  v_people text[] := array['opened_by', 'closed_by', 'taken_by', 'created_by', 'voided_by', 'corrected_by'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Cash records cannot be deleted';
    end if;
    return old;
  end if;
  v_old := to_jsonb(old);
  v_new := to_jsonb(new);
  -- A person's account deleted (their name goes), an approval or shift link cleared by a cascade.
  if (v_new - v_people - 'approval_id' - 'shift_id') = (v_old - v_people - 'approval_id' - 'shift_id')
     and not exists (select 1 from unnest(v_people || array['approval_id', 'shift_id']) k
                     where v_new ->> k is not null and v_new ->> k is distinct from v_old ->> k) then
    return new;
  end if;
  if tg_table_name = 'cash_shifts' and v_old ->> 'status' = 'open' and v_new ->> 'status' = 'closed' then
    return new;
  end if;
  if tg_table_name = 'cash_movements' and (v_old ->> 'voided_at') is null and (v_new ->> 'voided_at') is not null
     and (v_new - array['voided_at', 'voided_by', 'void_reason']) = (v_old - array['voided_at', 'voided_by', 'void_reason']) then
    return new;
  end if;
  raise exception 'Cash records cannot be changed';
end;
$$;

create trigger cash_shifts_guard before update or delete on public.cash_shifts
  for each row execute function public.guard_cash_records();
create trigger cash_movements_guard before update or delete on public.cash_movements
  for each row execute function public.guard_cash_records();
create trigger payment_corrections_guard before update or delete on public.payment_corrections
  for each row execute function public.guard_cash_records();

revoke execute on function public.guard_cash_records() from public, anon, authenticated;

-- ── Row level security: read only, for the outlet's people ──────────────────

alter table public.cash_shifts enable row level security;
alter table public.cash_movements enable row level security;
alter table public.payment_corrections enable row level security;

create policy cash_shifts_select on public.cash_shifts for select to authenticated
  using (public.can_access_outlet(outlet_id)
         and (public.has_perm(business_id, 'day.close') or public.has_perm(business_id, 'reports.view')
              or opened_by = (select auth.uid())));
create policy cash_movements_select on public.cash_movements for select to authenticated
  using (public.can_access_outlet(outlet_id)
         and (public.has_perm(business_id, 'day.close') or public.has_perm(business_id, 'reports.view')
              or created_by = (select auth.uid())));
create policy payment_corrections_select on public.payment_corrections for select to authenticated
  using (public.can_access_outlet(outlet_id)
         and (public.has_perm(business_id, 'day.close') or public.has_perm(business_id, 'reports.view')
              or public.has_perm(business_id, 'sales.view_all')));

revoke all on public.cash_shifts, public.cash_movements, public.payment_corrections from public, anon, authenticated;
grant select on public.cash_shifts, public.cash_movements, public.payment_corrections to authenticated;
grant all on public.cash_shifts, public.cash_movements, public.payment_corrections to service_role;

-- ── Helpers (internal) ──────────────────────────────────────────────────────

-- [start, end) of an IST calendar day.
create or replace function public.ist_day_start(p_date date)
returns timestamptz
language sql
immutable
set search_path = public, pg_temp
as $$
  select (p_date::timestamp) at time zone 'Asia/Kolkata';
$$;

-- When a payment touched the drawer: when it was saved, unless it is dated
-- another day (an offline bill synced later), then midday of its own date.
create or replace function public.drawer_payment_time(p_created_at timestamptz, p_received_on date)
returns timestamptz
language sql
immutable
set search_path = public, pg_temp
as $$
  select case when (p_created_at at time zone 'Asia/Kolkata')::date = p_received_on then p_created_at
              else (p_received_on + time '12:00') at time zone 'Asia/Kolkata' end;
$$;

-- Total of a count by notes: {"500": 40, "200": 3, …} → paise. Raises on anything else.
create or replace function public.denomination_total(p_counts jsonb)
returns bigint
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_total bigint := 0;
  r record;
begin
  if p_counts is null or jsonb_typeof(p_counts) = 'null' then
    return null;
  end if;
  if jsonb_typeof(p_counts) <> 'object' then
    raise exception 'Count the notes again' using hint = 'invalid';
  end if;
  for r in select key, value from jsonb_each(p_counts) loop
    if r.key not in ('500', '200', '100', '50', '20', '10', '5', '2', '1')
       or jsonb_typeof(r.value) <> 'number' or (r.value #>> '{}')::numeric < 0
       or (r.value #>> '{}')::numeric <> trunc((r.value #>> '{}')::numeric)
       or (r.value #>> '{}')::numeric > 1000000 then
      raise exception 'Count the notes again' using hint = 'invalid';
    end if;
    v_total := v_total + r.key::bigint * 100 * (r.value #>> '{}')::bigint;
  end loop;
  return v_total;
end;
$$;

revoke execute on function public.ist_day_start(date) from public, anon, authenticated;
revoke execute on function public.drawer_payment_time(timestamptz, date) from public, anon, authenticated;
revoke execute on function public.denomination_total(jsonb) from public, anon, authenticated;

-- ── THE list of cash sources (the seam for other features) ──────────────────
-- Every cash amount that touched the drawer of an outlet in [p_from, p_to), signed
-- (+ in, − out). source: see the top of this file. invoice_id: the bill it belongs
-- to (when it does). To add a source, add a `union all` branch at the end.
create or replace function public.drawer_cash_entries(p_outlet_id uuid, p_from timestamptz, p_to timestamptz)
returns table (source text, ref_id uuid, invoice_id uuid, label text, amount_paise bigint, happened_at timestamptz,
               user_id uuid)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
  v_from_date date := (p_from at time zone 'Asia/Kolkata')::date - 1;
  v_to_date date := (p_to at time zone 'Asia/Kolkata')::date + 1;
begin
  select o.business_id into v_business from public.outlets o where o.id = p_outlet_id;
  if v_business is null then
    return;
  end if;

  return query
  with pay as (
    -- Cash payments of the outlet's bills (and payments a correction moved into cash).
    select sp.id, sp.invoice_id, sp.mode, sp.amount_paise, sp.is_collection, sp.created_by,
           public.drawer_payment_time(sp.created_at, sp.received_on) as at,
           i.invoice_number
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    left join public.payment_corrections pc on pc.payment_id = sp.id
    where sp.business_id = v_business and sp.received_on between v_from_date and v_to_date
      and i.outlet_id = p_outlet_id
      and (sp.mode = 'cash' or pc.to_mode = 'cash')
  )
  -- 1. Cash taken on a bill, or collected later against it.
  select case when pay.is_collection then 'cash_collection' else 'cash_sale' end::text, pay.id, pay.invoice_id,
         pay.invoice_number::text, pay.amount_paise, pay.at, pay.created_by
  from pay
  where pay.mode = 'cash' and pay.at >= p_from and pay.at < p_to
  union all
  -- 2. A payment moved out of cash (−) or into cash (+), at the payment's own time.
  select 'mode_fix'::text, pc.id, pc.invoice_id, pay.invoice_number::text,
         case when pc.to_mode = 'cash' then pc.amount_paise else -pc.amount_paise end, pay.at, pc.corrected_by
  from public.payment_corrections pc
  join pay on pay.id = pc.payment_id
  where (pc.from_mode = 'cash' or pc.to_mode = 'cash') and pay.at >= p_from and pay.at < p_to
  union all
  -- 3. The cash of a bill goes out when the bill is cancelled (whenever the bill was made).
  select 'bill_cancelled'::text, x.id, x.invoice_id, x.invoice_number::text, -x.cash_now, x.cancelled_at, x.cancelled_by
  from (
    select sp.id, i.id as invoice_id, i.invoice_number, i.cancelled_at, i.cancelled_by,
           case when sp.mode = 'cash' then sp.amount_paise - coalesce(case when pc.from_mode = 'cash' then pc.amount_paise end, 0)
                else coalesce(case when pc.to_mode = 'cash' then pc.amount_paise end, 0) end as cash_now
    from public.sales_invoices i
    join public.sales_payments sp on sp.invoice_id = i.id
    left join public.payment_corrections pc on pc.payment_id = sp.id
    where i.outlet_id = p_outlet_id and i.status = 'cancelled' and i.cancelled_at >= p_from and i.cancelled_at < p_to
  ) x
  where x.cash_now > 0
  union all
  -- 4. Cash refunds on credit notes (returns).
  select 'cash_refund'::text, c.id, c.invoice_id, c.credit_note_number::text, -c.refund_paise, c.created_at, c.created_by
  from public.credit_notes c
  where c.business_id = v_business and c.outlet_id = p_outlet_id
    and c.credit_note_date between v_from_date and v_to_date
    and c.refund_mode = 'cash' and c.refund_paise > 0 and c.created_at >= p_from and c.created_at < p_to
  union all
  -- 5. Paid out, taken out (owner / bank), put in.
  select m.kind, m.id, null::uuid, coalesce(m.category, m.note, m.kind)::text,
         case when m.kind = 'cash_in' then m.amount_paise else -m.amount_paise end, m.created_at, m.created_by
  from public.cash_movements m
  where m.outlet_id = p_outlet_id and m.voided_at is null and m.created_at >= p_from and m.created_at < p_to
  -- 6. ── Other features: add `union all` branches here ──────────────────────
  --    khata receipts (cash received against a customer, not a bill), advance
  --    receipt vouchers paid in cash (+), refund vouchers / store-credit paid out in
  --    cash (−). Same columns: source, ref_id, invoice_id, label, amount_paise
  --    (signed), happened_at, user_id. Filter by outlet and [p_from, p_to).
  ;
end;
$$;

revoke execute on function public.drawer_cash_entries(uuid, timestamptz, timestamptz) from public, anon, authenticated;

-- What the drawer should hold: float + every source in the window, with a total
-- per source (in the order a shopkeeper reads them; unknown sources at the end).
create or replace function public.drawer_summary(p_outlet_id uuid, p_from timestamptz, p_to timestamptz, p_float bigint)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with e as (
    select * from public.drawer_cash_entries(p_outlet_id, p_from, p_to)
  ),
  s as (
    select e.source, sum(e.amount_paise)::bigint as amount, count(*)::int as n from e group by e.source
  )
  select jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'float_paise', coalesce(p_float, 0),
    'expected_paise', coalesce(p_float, 0) + coalesce((select sum(amount) from s), 0),
    'components', coalesce((
      select jsonb_agg(jsonb_build_object('source', s.source, 'amount_paise', s.amount, 'count', s.n)
                       order by coalesce(array_position(array['cash_sale', 'cash_collection', 'cash_refund', 'bill_cancelled',
                                                              'mode_fix', 'paid_out', 'pickup', 'cash_in'], s.source), 50), s.source)
      from s), '[]'::jsonb));
$$;

-- The entries themselves (newest first, at most p_limit), for "tap a line to see its bills".
create or replace function public.drawer_entry_list(p_outlet_id uuid, p_from timestamptz, p_to timestamptz, p_limit integer)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(to_jsonb(x) order by x.happened_at desc), '[]'::jsonb) from (
    select e.source, e.ref_id, e.invoice_id, e.label, e.amount_paise, e.happened_at, public.controls_person(e.user_id) as by_name,
           (e.source = 'cash_sale' and exists (select 1 from public.payment_corrections pc where pc.payment_id = e.ref_id)) as fixed
    from public.drawer_cash_entries(p_outlet_id, p_from, p_to) e
    order by e.happened_at desc
    limit greatest(coalesce(p_limit, 200), 1)
  ) x;
$$;

revoke execute on function public.drawer_summary(uuid, timestamptz, timestamptz, bigint) from public, anon, authenticated;
revoke execute on function public.drawer_entry_list(uuid, timestamptz, timestamptz, integer) from public, anon, authenticated;

-- The day's opening float and where it came from.
create or replace function public.drawer_day_float(p_outlet_id uuid, p_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_shift public.cash_shifts;
  v_carried bigint;
begin
  select * into v_shift from public.cash_shifts
  where outlet_id = p_outlet_id and shift_date = p_date order by shift_no limit 1;
  if found then
    return jsonb_build_object('float_paise', v_shift.opening_float_paise, 'source', 'shift',
                              'carried_paise', v_shift.carried_float_paise);
  end if;
  select c.closing_float_paise into v_carried from public.day_closes c
  where c.outlet_id = p_outlet_id and c.close_date < p_date and c.closing_float_paise is not null
  order by c.close_date desc limit 1;
  if v_carried is not null then
    return jsonb_build_object('float_paise', v_carried, 'source', 'carried', 'carried_paise', v_carried);
  end if;
  return jsonb_build_object('float_paise', 0, 'source', 'none', 'carried_paise', null);
end;
$$;

revoke execute on function public.drawer_day_float(uuid, date) from public, anon, authenticated;

-- Money received by mode in a window (after mode corrections), and the bills made.
create or replace function public.drawer_modes(p_outlet_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with pay as (
    select sp.id, sp.mode, sp.amount_paise, pc.to_mode, coalesce(pc.amount_paise, 0) as moved
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    left join public.payment_corrections pc on pc.payment_id = sp.id
    where i.outlet_id = p_outlet_id and i.status = 'posted' and sp.mode <> 'credit'
      and public.drawer_payment_time(sp.created_at, sp.received_on) >= p_from
      and public.drawer_payment_time(sp.created_at, sp.received_on) < p_to
  ),
  parts as (
    select mode, amount_paise - moved as amount from pay
    union all
    select to_mode, moved from pay where to_mode is not null
  ),
  modes as (
    select mode, sum(amount)::bigint as amount from parts where amount <> 0 group by mode
  ),
  bills as (
    select count(*)::int as n, coalesce(sum(i.total_paise), 0)::bigint as total,
           coalesce(sum(i.amount_due_paise), 0)::bigint as due
    from public.sales_invoices i
    where i.outlet_id = p_outlet_id and i.status = 'posted' and i.created_at >= p_from and i.created_at < p_to
  )
  select jsonb_build_object(
    'modes', coalesce((select jsonb_agg(jsonb_build_object('mode', m.mode, 'amount_paise', m.amount)
                                        order by coalesce(array_position(array['cash', 'upi', 'card', 'bank_transfer'], m.mode), 9))
                       from modes m), '[]'::jsonb),
    'bill_count', (select n from bills),
    'bills_paise', (select total from bills),
    'credit_paise', (select due from bills));
$$;

revoke execute on function public.drawer_modes(uuid, timestamptz, timestamptz) from public, anon, authenticated;

-- A shift's X report: who, when, float, the drawer, money by mode, the movements.
create or replace function public.shift_report(p_shift public.cash_shifts)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'id', p_shift.id,
    'shift_no', p_shift.shift_no,
    'shift_date', p_shift.shift_date,
    'status', p_shift.status,
    'opened_by', p_shift.opened_by,
    'opened_by_name', public.controls_person(p_shift.opened_by),
    'opened_at', p_shift.opened_at,
    'closed_by_name', public.controls_person(p_shift.closed_by),
    'closed_at', p_shift.closed_at,
    'opening_float_paise', p_shift.opening_float_paise,
    'carried_float_paise', p_shift.carried_float_paise,
    'counted_cash_paise', p_shift.counted_cash_paise,
    'difference_paise', p_shift.difference_paise,
    'variance_reason', p_shift.variance_reason,
    'denominations', p_shift.denominations,
    'generated_at', now(),
    'drawer', public.drawer_summary(p_shift.outlet_id, p_shift.opened_at, coalesce(p_shift.closed_at, now()),
                                    p_shift.opening_float_paise),
    'sales', public.drawer_modes(p_shift.outlet_id, p_shift.opened_at, coalesce(p_shift.closed_at, now())));
$$;

revoke execute on function public.shift_report(public.cash_shifts) from public, anon, authenticated;

-- May this person work the drawer at this outlet?
create or replace function public.can_work_drawer(p_outlet_id uuid)
returns uuid
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.outlets where id = p_outlet_id and is_active;
  if v_business is null or not public.can_access_outlet(p_outlet_id)
     or not (public.has_perm(v_business, 'day.close') or public.has_perm(v_business, 'sales.create')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return v_business;
end;
$$;

revoke execute on function public.can_work_drawer(uuid) from public, anon, authenticated;

-- ── The exceptions of a day (internal) ──────────────────────────────────────
-- What an owner checks at night: approvals, bills cancelled (with whether they
-- were printed and whether cash had been taken), reprints, payment-mode fixes,
-- cash paid out / taken, shift differences, a float that did not match.
create or replace function public.controls_exceptions(p_outlet_id uuid, p_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_from timestamptz := public.ist_day_start(p_date);
  v_to timestamptz := public.ist_day_start(p_date + 1);
  v_approvals jsonb;
  v_cancelled jsonb;
  v_reprints jsonb;
  v_fixes jsonb;
  v_moves jsonb;
  v_shifts jsonb;
  v_floats jsonb;
begin
  select jsonb_build_object(
           'count', count(*),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'id', a.id, 'kind', a.kind, 'requested_by_name', public.controls_person(a.requested_by),
             'approved_by_name', public.controls_person(a.approved_by), 'percent', a.percent,
             'amount_paise', a.amount_paise, 'reason', a.reason,
             'document', coalesce(a.document_label, a.document_ref), 'used', a.used_at is not null,
             'created_at', a.created_at) order by a.created_at desc), '[]'::jsonb))
  into v_approvals
  from public.manager_approvals a
  where a.outlet_id = p_outlet_id and a.created_at >= v_from and a.created_at < v_to;

  with c as (
    select i.id, i.invoice_number, i.total_paise, i.cancel_reason, i.cancelled_at, i.cancelled_by, i.invoice_date,
           exists (select 1 from public.bill_prints bp where bp.invoice_id = i.id) as printed,
           coalesce((select sum(case when sp.mode = 'cash' then sp.amount_paise - coalesce(case when pc.from_mode = 'cash' then pc.amount_paise end, 0)
                                     else coalesce(case when pc.to_mode = 'cash' then pc.amount_paise end, 0) end)
                     from public.sales_payments sp left join public.payment_corrections pc on pc.payment_id = sp.id
                     where sp.invoice_id = i.id), 0)::bigint as cash_paise,
           (select public.controls_person(a.approved_by) from public.manager_approvals a
            where a.document_id = i.id and a.kind = 'cancel_bill' and a.used_at is not null
            order by a.created_at desc limit 1) as approved_by_name
    from public.sales_invoices i
    where i.outlet_id = p_outlet_id and i.status = 'cancelled' and i.cancelled_at >= v_from and i.cancelled_at < v_to
  )
  select jsonb_build_object(
           'count', count(*), 'total_paise', coalesce(sum(c.total_paise), 0)::bigint,
           'after_print', count(*) filter (where c.printed),
           'cash_taken', count(*) filter (where c.cash_paise > 0),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'id', c.id, 'invoice_number', c.invoice_number, 'total_paise', c.total_paise, 'reason', c.cancel_reason,
             'cancelled_at', c.cancelled_at, 'by_name', public.controls_person(c.cancelled_by), 'printed', c.printed,
             'cash_paise', c.cash_paise, 'approved_by_name', c.approved_by_name,
             'other_day', c.invoice_date <> p_date) order by c.cancelled_at desc), '[]'::jsonb))
  into v_cancelled
  from c;

  select jsonb_build_object(
           'count', count(*),
           'bills', count(distinct bp.invoice_id),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'invoice_id', bp.invoice_id, 'invoice_number', i.invoice_number, 'print_no', bp.print_no,
             'by_name', public.controls_person(bp.printed_by), 'approved_by_name', public.controls_person(a.approved_by),
             'printed_at', bp.created_at) order by bp.created_at desc), '[]'::jsonb))
  into v_reprints
  from public.bill_prints bp
  join public.sales_invoices i on i.id = bp.invoice_id
  left join public.manager_approvals a on a.id = bp.approval_id
  where bp.outlet_id = p_outlet_id and bp.print_no > 1 and bp.created_at >= v_from and bp.created_at < v_to;

  select jsonb_build_object(
           'count', count(*),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'id', pc.id, 'invoice_id', pc.invoice_id, 'invoice_number', i.invoice_number, 'from_mode', pc.from_mode,
             'to_mode', pc.to_mode, 'amount_paise', pc.amount_paise, 'reason', pc.reason,
             'by_name', public.controls_person(pc.corrected_by), 'approved_by_name', public.controls_person(a.approved_by),
             'created_at', pc.created_at) order by pc.created_at desc), '[]'::jsonb))
  into v_fixes
  from public.payment_corrections pc
  join public.sales_invoices i on i.id = pc.invoice_id
  left join public.manager_approvals a on a.id = pc.approval_id
  where pc.outlet_id = p_outlet_id and pc.created_at >= v_from and pc.created_at < v_to;

  select jsonb_build_object(
           'paid_out_paise', coalesce(sum(m.amount_paise) filter (where m.kind = 'paid_out' and m.voided_at is null), 0)::bigint,
           'pickup_paise', coalesce(sum(m.amount_paise) filter (where m.kind = 'pickup' and m.voided_at is null), 0)::bigint,
           'cash_in_paise', coalesce(sum(m.amount_paise) filter (where m.kind = 'cash_in' and m.voided_at is null), 0)::bigint,
           'voided', count(*) filter (where m.voided_at is not null))
  into v_moves
  from public.cash_movements m
  where m.outlet_id = p_outlet_id and m.created_at >= v_from and m.created_at < v_to;

  select coalesce(jsonb_agg(jsonb_build_object(
           'shift_no', s.shift_no, 'by_name', public.controls_person(s.opened_by),
           'difference_paise', s.difference_paise, 'reason', s.variance_reason) order by s.shift_no), '[]'::jsonb)
  into v_shifts
  from public.cash_shifts s
  where s.outlet_id = p_outlet_id and s.shift_date = p_date and s.status = 'closed' and s.difference_paise <> 0;

  select coalesce(jsonb_agg(jsonb_build_object(
           'shift_no', s.shift_no, 'by_name', public.controls_person(s.opened_by),
           'float_paise', s.opening_float_paise, 'carried_paise', s.carried_float_paise,
           'gap_paise', s.opening_float_paise - s.carried_float_paise) order by s.shift_no), '[]'::jsonb)
  into v_floats
  from public.cash_shifts s
  where s.outlet_id = p_outlet_id and s.shift_date = p_date and s.carried_float_paise is not null
    and s.opening_float_paise <> s.carried_float_paise;

  return jsonb_build_object(
    'approvals', v_approvals,
    'discounts_approved', (select count(*) from jsonb_array_elements(v_approvals -> 'list') e where e ->> 'kind' = 'discount'),
    'bills_cancelled', v_cancelled,
    'reprints', v_reprints,
    'mode_fixes', v_fixes,
    'cash', v_moves || jsonb_build_object('shift_differences', v_shifts, 'float_gaps', v_floats));
end;
$$;

revoke execute on function public.controls_exceptions(uuid, date) from public, anon, authenticated;

-- ── Drawer API ──────────────────────────────────────────────────────────────

-- Everything the Day close screen needs about the drawer for a date: the open
-- shift with its live X report, the day's shifts, the expected cash with every
-- source, the cash movements, the exceptions. Null date = today.
create or replace function public.cash_drawer_day(p_outlet_id uuid, p_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
  v_date date := coalesce(p_date, public.ist_today());
  v_from timestamptz := public.ist_day_start(coalesce(p_date, public.ist_today()));
  v_to timestamptz := public.ist_day_start(coalesce(p_date, public.ist_today()) + 1);
  v_float jsonb;
  v_open public.cash_shifts;
  v_settings public.control_settings;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found
     or not (public.has_perm(v_outlet.business_id, 'day.close') or public.has_perm(v_outlet.business_id, 'reports.view'))
     or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_date > public.ist_today() then
    raise exception 'That day has not started yet' using hint = 'invalid';
  end if;
  v_float := public.drawer_day_float(v_outlet.id, v_date);
  v_settings := public.control_settings_of(v_outlet.business_id);
  select * into v_open from public.cash_shifts where outlet_id = v_outlet.id and status = 'open';

  return jsonb_build_object(
    'date', v_date,
    'closed', exists (select 1 from public.day_closes c where c.outlet_id = v_outlet.id and c.close_date = v_date),
    'settings', jsonb_build_object('variance_reason_paise', v_settings.variance_reason_paise,
                                   'free_reprints', v_settings.free_reprints,
                                   'lock_closed_days', v_settings.lock_closed_days),
    'float', v_float,
    'drawer', public.drawer_summary(v_outlet.id, v_from, least(v_to, now()), (v_float ->> 'float_paise')::bigint),
    'entries', public.drawer_entry_list(v_outlet.id, v_from, least(v_to, now()), 300),
    'modes', public.drawer_modes(v_outlet.id, v_from, least(v_to, now())),
    'open_shift', case when v_open.id is null then null else public.shift_report(v_open) end,
    'shifts', coalesce((
      select jsonb_agg(public.shift_report(s) order by s.shift_no)
      from public.cash_shifts s where s.outlet_id = v_outlet.id and s.shift_date = v_date), '[]'::jsonb),
    'movements', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', m.id, 'kind', m.kind, 'amount_paise', m.amount_paise, 'category', m.category, 'note', m.note,
        'taken_by_name', public.controls_person(m.taken_by), 'by_name', public.controls_person(m.created_by),
        'approved_by_name', public.controls_person(a.approved_by), 'created_at', m.created_at,
        'voided', m.voided_at is not null, 'void_reason', m.void_reason, 'shift_id', m.shift_id) order by m.created_at desc)
      from public.cash_movements m
      left join public.manager_approvals a on a.id = m.approval_id
      where m.outlet_id = v_outlet.id and m.created_at >= v_from and m.created_at < v_to), '[]'::jsonb),
    'exceptions', public.controls_exceptions(v_outlet.id, v_date));
end;
$$;

-- Open a shift at the outlet's drawer with the cash counted in it. The float
-- offered is what the last count left (the previous shift today, or what the last
-- closed day left for today).
create or replace function public.open_cash_shift(p_outlet_id uuid, p_float_paise bigint, p_denominations jsonb default null)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_business uuid := public.can_work_drawer(p_outlet_id);
  v_today date := public.ist_today();
  v_no smallint;
  v_carried bigint;
  v_counted bigint := public.denomination_total(p_denominations);
  v_id uuid;
begin
  if p_float_paise is null or p_float_paise < 0 or p_float_paise > 99999999999 then
    raise exception 'Enter the cash in the drawer' using hint = 'invalid';
  end if;
  if v_counted is not null and v_counted <> p_float_paise then
    raise exception 'The notes add up to a different amount. Count again.' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('cash_drawer:' || p_outlet_id::text, 0));
  if exists (select 1 from public.cash_shifts where outlet_id = p_outlet_id and status = 'open') then
    raise exception 'A shift is already open at this counter. Close it first.' using hint = 'shift_open';
  end if;
  if exists (select 1 from public.day_closes where outlet_id = p_outlet_id and close_date = v_today) then
    raise exception 'Today has been closed. Open the next shift tomorrow.' using hint = 'day_closed';
  end if;

  select coalesce(max(shift_no), 0) + 1 into v_no from public.cash_shifts where outlet_id = p_outlet_id and shift_date = v_today;
  if v_no > 1 then
    select counted_cash_paise into v_carried from public.cash_shifts
    where outlet_id = p_outlet_id and shift_date = v_today and status = 'closed' order by shift_no desc limit 1;
  else
    select c.closing_float_paise into v_carried from public.day_closes c
    where c.outlet_id = p_outlet_id and c.close_date < v_today and c.closing_float_paise is not null
    order by c.close_date desc limit 1;
  end if;

  insert into public.cash_shifts (business_id, outlet_id, shift_date, shift_no, opened_by, opening_float_paise,
                                  carried_float_paise, opening_denominations)
  values (v_business, p_outlet_id, v_today, v_no, v_user, p_float_paise, v_carried, p_denominations)
  returning id into v_id;

  perform public.write_audit(v_business, v_user, 'shift.opened', 'cash_shifts', v_id, null,
    jsonb_build_object('outlet_id', p_outlet_id, 'shift_no', v_no, 'float_paise', p_float_paise,
                       'carried_paise', v_carried));
  return v_id;
end;
$$;

-- Paid out / taken out / put in. p: kind, amount_paise, category, note, approval_id.
-- Cash taken out (pickup) is approved by whoever takes it (their PIN), unless the
-- person entering it can approve: they are then the one who took it.
create or replace function public.record_cash_movement(p_outlet_id uuid, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_business uuid := public.can_work_drawer(p_outlet_id);
  v_today date := public.ist_today();
  v_kind text := p ->> 'kind';
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_category text := nullif(trim(coalesce(p ->> 'category', '')), '');
  v_note text := nullif(trim(coalesce(p ->> 'note', '')), '');
  v_approval public.manager_approvals;
  v_taken uuid;
  v_shift uuid;
  v_id uuid;
begin
  if v_kind is null or v_kind not in ('paid_out', 'pickup', 'cash_in') then
    raise exception 'Choose paid out, taken out or put in' using hint = 'invalid';
  end if;
  if v_amount is null or v_amount <= 0 or v_amount > 99999999999 then
    raise exception 'Enter the amount' using hint = 'invalid';
  end if;
  if length(v_category) > 40 or length(v_note) > 200 then
    raise exception 'Keep the note short' using hint = 'invalid';
  end if;
  if v_kind = 'paid_out' and v_category is null and v_note is null then
    raise exception 'Say what it was paid for' using hint = 'invalid';
  end if;
  if exists (select 1 from public.day_closes where outlet_id = p_outlet_id and close_date = v_today) then
    raise exception 'Today has been closed. Cash cannot be added to it now.' using hint = 'day_closed';
  end if;

  if v_kind = 'pickup' then
    if public.has_perm_for(v_user, v_business, 'approvals.grant') and nullif(p ->> 'approval_id', '') is null then
      v_taken := v_user;
    else
      v_approval := public.use_approval(nullif(p ->> 'approval_id', '')::uuid, array['cash_pickup'], v_business, v_user, null, false);
      if coalesce(v_approval.amount_paise, 0) < v_amount then
        raise exception 'That is more than was approved. Ask again.' using hint = 'approval_invalid';
      end if;
      v_taken := v_approval.approved_by;
    end if;
  end if;

  select id into v_shift from public.cash_shifts where outlet_id = p_outlet_id and status = 'open';

  insert into public.cash_movements (business_id, outlet_id, shift_id, movement_date, kind, amount_paise, category, note,
                                     taken_by, approval_id, created_by)
  values (v_business, p_outlet_id, v_shift, v_today, v_kind, v_amount, v_category, v_note, v_taken, v_approval.id, v_user)
  returning id into v_id;

  if v_approval.id is not null then
    update public.manager_approvals set used_document_id = v_id where id = v_approval.id and used_document_id is null;
  end if;

  perform public.write_audit(v_business, v_user, 'cash.' || v_kind, 'cash_movements', v_id, null,
    jsonb_build_object('outlet_id', p_outlet_id, 'amount_paise', v_amount, 'category', v_category, 'note', v_note,
                       'taken_by', v_taken, 'approved_by', v_approval.approved_by));
  return v_id;
end;
$$;

-- Take back a cash entry made by mistake (same day, before the day is closed).
create or replace function public.void_cash_movement(p_movement_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_move public.cash_movements;
  v_reason text := nullif(trim(coalesce(p_reason, '')), '');
begin
  select * into v_move from public.cash_movements where id = p_movement_id for update;
  if not found or not public.can_access_outlet(v_move.outlet_id)
     or not (v_move.created_by = v_user or public.has_perm(v_move.business_id, 'approvals.grant')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_move.voided_at is not null then
    return;
  end if;
  if v_reason is null or length(v_reason) < 3 or length(v_reason) > 200 then
    raise exception 'Give a short reason' using hint = 'invalid';
  end if;
  if exists (select 1 from public.day_closes where outlet_id = v_move.outlet_id and close_date = v_move.movement_date) then
    raise exception 'That day has been closed.' using hint = 'day_closed';
  end if;
  if exists (select 1 from public.cash_shifts s where s.id = v_move.shift_id and s.status = 'closed') then
    raise exception 'That shift has been closed.' using hint = 'shift_closed';
  end if;
  update public.cash_movements set voided_at = now(), voided_by = v_user, void_reason = v_reason where id = v_move.id;
  perform public.write_audit(v_move.business_id, v_user, 'cash.voided', 'cash_movements', v_move.id,
    jsonb_build_object('kind', v_move.kind, 'amount_paise', v_move.amount_paise), jsonb_build_object('reason', v_reason));
end;
$$;

-- Close a shift with the count. p: counted_cash_paise, denominations, variance_reason,
-- expected_cash_paise (what the cashier counted against: refused when it moved).
create or replace function public.close_cash_shift(p_shift_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_shift public.cash_shifts;
  v_counted bigint := nullif(p ->> 'counted_cash_paise', '')::bigint;
  v_notes jsonb := case when jsonb_typeof(p -> 'denominations') = 'object' then p -> 'denominations' end;
  v_reason text := nullif(trim(coalesce(p ->> 'variance_reason', '')), '');
  v_report jsonb;
  v_expected bigint;
  v_limit bigint;
begin
  select * into v_shift from public.cash_shifts where id = p_shift_id for update;
  if not found or not public.can_access_outlet(v_shift.outlet_id)
     or not (v_shift.opened_by = v_user or public.has_perm(v_shift.business_id, 'day.close')
             or public.has_perm(v_shift.business_id, 'approvals.grant')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_shift.status <> 'open' then
    raise exception 'This shift has already been closed' using hint = 'shift_closed';
  end if;
  if v_counted is null or v_counted < 0 or v_counted > 99999999999 then
    raise exception 'Count the cash in the drawer and enter the total' using hint = 'invalid';
  end if;
  if v_notes is not null and public.denomination_total(v_notes) <> v_counted then
    raise exception 'The notes add up to a different amount. Count again.' using hint = 'invalid';
  end if;
  if length(v_reason) > 300 then
    raise exception 'Keep the reason under 300 letters' using hint = 'invalid';
  end if;

  v_shift.closed_at := now();
  v_report := public.shift_report(v_shift);
  v_expected := (v_report #>> '{drawer,expected_paise}')::bigint;
  if nullif(p ->> 'expected_cash_paise', '') is not null and (p ->> 'expected_cash_paise')::bigint <> v_expected then
    raise exception 'Cash came in or went out while you were counting: the drawer should now hold %. Check your count.',
      public.day_close_inr(v_expected) using hint = 'expected_changed';
  end if;
  v_limit := (public.control_settings_of(v_shift.business_id)).variance_reason_paise;
  if abs(v_counted - v_expected) > v_limit and v_reason is null then
    raise exception 'The cash is % by %. Say why before closing.',
      case when v_counted < v_expected then 'short' else 'over' end, public.day_close_inr(abs(v_counted - v_expected))
      using hint = 'reason_needed';
  end if;

  update public.cash_shifts
  set status = 'closed', closed_by = v_user, closed_at = v_shift.closed_at, expected_cash_paise = v_expected,
      counted_cash_paise = v_counted, difference_paise = v_counted - v_expected, denominations = v_notes,
      variance_reason = v_reason,
      summary = v_report || jsonb_build_object('status', 'closed', 'counted_cash_paise', v_counted,
                                               'difference_paise', v_counted - v_expected, 'variance_reason', v_reason,
                                               'closed_by_name', public.controls_person(v_user), 'closed_at', v_shift.closed_at,
                                               'denominations', v_notes)
  where id = v_shift.id;

  perform public.write_audit(v_shift.business_id, v_user, 'shift.closed', 'cash_shifts', v_shift.id, null,
    jsonb_build_object('shift_no', v_shift.shift_no, 'expected_cash_paise', v_expected, 'counted_cash_paise', v_counted,
                       'difference_paise', v_counted - v_expected, 'reason', v_reason));

  return jsonb_build_object('expected_cash_paise', v_expected, 'counted_cash_paise', v_counted,
                            'difference_paise', v_counted - v_expected);
end;
$$;

-- "This payment was really UPI": move a payment (or part of it) to another mode.
-- Needs a manager's approval (kind payment_mode) unless the person can approve.
-- p: to_mode, amount_paise (default: all of it), reason, approval_id.
create or replace function public.correct_payment_mode(p_payment_id uuid, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_pay public.sales_payments;
  v_inv public.sales_invoices;
  v_to text := p ->> 'to_mode';
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_reason text := nullif(trim(coalesce(p ->> 'reason', '')), '');
  v_approval public.manager_approvals;
  v_id uuid;
begin
  select * into v_pay from public.sales_payments where id = p_payment_id;
  if not found then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_inv from public.sales_invoices where id = v_pay.invoice_id for update;
  if not public.can_access_outlet(v_inv.outlet_id)
     or not (public.has_perm(v_inv.business_id, 'day.close') or public.has_perm(v_inv.business_id, 'approvals.grant')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_inv.status <> 'posted' then
    raise exception 'This bill is cancelled' using hint = 'invalid';
  end if;
  if v_pay.mode = 'credit' then
    raise exception 'A tab is not a payment. Collect it instead.' using hint = 'invalid';
  end if;
  if v_to is null or v_to not in ('cash', 'upi', 'card', 'bank_transfer') or v_to = v_pay.mode then
    raise exception 'Choose the mode it was really paid by' using hint = 'invalid';
  end if;
  v_amount := coalesce(v_amount, v_pay.amount_paise);
  if v_amount <= 0 or v_amount > v_pay.amount_paise then
    raise exception 'The amount can be at most %', public.day_close_inr(v_pay.amount_paise) using hint = 'invalid';
  end if;
  if v_reason is null or length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Give a short reason' using hint = 'invalid';
  end if;
  if exists (select 1 from public.payment_corrections where payment_id = p_payment_id) then
    raise exception 'This payment has already been corrected' using hint = 'already_fixed';
  end if;

  if not public.has_perm_for(v_user, v_inv.business_id, 'approvals.grant') or nullif(p ->> 'approval_id', '') is not null then
    v_approval := public.use_approval(nullif(p ->> 'approval_id', '')::uuid, array['payment_mode'], v_inv.business_id,
                                      v_user, p_payment_id, false);
  end if;

  insert into public.payment_corrections (business_id, outlet_id, payment_id, invoice_id, from_mode, to_mode, amount_paise,
                                          reason, approval_id, corrected_by)
  values (v_inv.business_id, v_inv.outlet_id, p_payment_id, v_inv.id, v_pay.mode, v_to, v_amount, v_reason, v_approval.id, v_user)
  returning id into v_id;

  perform public.write_audit(v_inv.business_id, v_user, 'payment.mode_corrected', 'sales_invoices', v_inv.id,
    jsonb_build_object('mode', v_pay.mode, 'amount_paise', v_amount, 'payment_id', p_payment_id),
    jsonb_build_object('mode', v_to, 'amount_paise', v_amount, 'invoice_number', v_inv.invoice_number,
                       'reason', v_reason, 'approved_by', v_approval.approved_by));
  return v_id;
end;
$$;

-- ── Close the day with the count (the Z report) ─────────────────────────────

-- The exceptions message to the owner after the day is closed. Only when there is
-- something to report. Returns the number of messages queued.
create or replace function public.controls_send_exceptions(p_close_id uuid, p_actor uuid)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_close public.day_closes;
  v_outlet public.outlets;
  v_business public.businesses;
  v_x jsonb;
  v_s jsonb;
  v_name text;
  v_place text;
  v_date_label text;
  v_cash text;
  v_disc text;
  v_voids text;
  v_bills text;
  v_reprints text;
  v_fixes text;
  v_moves text;
  v_lines text[] := '{}';
  v_payload jsonb;
  v_digits text;
  v_mobile text;
  v_key text;
  v_count integer := 0;
  v_n integer;
begin
  select * into v_close from public.day_closes where id = p_close_id;
  if not found then
    return 0;
  end if;
  select * into v_outlet from public.outlets where id = v_close.outlet_id;
  select * into v_business from public.businesses where id = v_close.business_id;
  v_s := v_close.summary;
  v_x := coalesce(v_s -> 'exceptions', '{}'::jsonb);
  v_name := coalesce(nullif(trim(coalesce(v_business.trade_name, '')), ''), v_business.legal_name);
  v_place := case when lower(trim(v_name)) = lower(v_outlet.name) then v_outlet.name else v_name || ' – ' || v_outlet.name end;
  v_date_label := to_char(v_close.close_date, 'Dy, FMDD Mon YYYY');

  v_cash := case when v_close.difference_paise = 0 then 'matches'
                 when v_close.difference_paise < 0 then 'short by ' || public.day_close_inr(-v_close.difference_paise)
                 else 'over by ' || public.day_close_inr(v_close.difference_paise) end
            || coalesce(' (' || v_close.variance_reason || ')', '');
  select v_cash || coalesce('; ' || string_agg('shift ' || (e ->> 'shift_no') || ' ' || left(e ->> 'by_name', 20) || ' '
                    || case when (e ->> 'difference_paise')::bigint < 0 then 'short ' else 'over ' end
                    || public.day_close_inr(abs((e ->> 'difference_paise')::bigint)), ', '), '')
  into v_cash
  from jsonb_array_elements(coalesce(v_x #> '{cash,shift_differences}', '[]'::jsonb)) e;

  v_moves := 'Paid out ' || public.day_close_inr(coalesce((v_x #>> '{cash,paid_out_paise}')::bigint, 0))
          || ' · Taken out ' || public.day_close_inr(coalesce((v_x #>> '{cash,pickup_paise}')::bigint, 0));

  select count(*)::int, string_agg(left(e ->> 'requested_by_name', 20) || ' ' || trim(to_char((e ->> 'percent')::numeric, 'FM990.##'), '.')
                                   || '% (ok ' || left(e ->> 'approved_by_name', 20) || ')', ', ')
  into v_n, v_disc
  from jsonb_array_elements(coalesce(v_x #> '{approvals,list}', '[]'::jsonb)) e
  where e ->> 'kind' = 'discount' and (e ->> 'used')::boolean;
  v_disc := case when v_n = 0 then 'none' else v_n || ': ' || v_disc end;

  v_n := coalesce((v_s #>> '{voids,count}')::integer, 0);
  v_voids := case when v_n = 0 then 'none'
                  else v_n || case when v_n = 1 then ' item, ' else ' items, ' end
                       || public.day_close_inr(coalesce((v_s #>> '{voids,amount_paise}')::bigint, 0)) end;

  v_n := coalesce((v_x #>> '{bills_cancelled,count}')::integer, 0);
  if v_n = 0 then
    v_bills := 'none';
  else
    select v_n || ', ' || public.day_close_inr(coalesce((v_x #>> '{bills_cancelled,total_paise}')::bigint, 0)) || ' ('
           || string_agg(left(e ->> 'by_name', 20) || ' ' || public.day_close_inr((e ->> 'total_paise')::bigint) || ' at '
                         || to_char((e ->> 'cancelled_at')::timestamptz at time zone 'Asia/Kolkata', 'FMHH12:MI am')
                         || case when (e ->> 'printed')::boolean then ', printed' else '' end
                         || case when (e ->> 'cash_paise')::bigint > 0 then ', cash taken' else '' end, '; ') || ')'
    into v_bills
    from (select e from jsonb_array_elements(coalesce(v_x #> '{bills_cancelled,list}', '[]'::jsonb)) e limit 3) t;
  end if;

  v_n := coalesce((v_x #>> '{reprints,count}')::integer, 0);
  v_reprints := case when v_n = 0 then 'none'
                     else v_n || ' on ' || coalesce((v_x #>> '{reprints,bills}')::integer, 0) || ' bill(s)' end;

  v_n := coalesce((v_x #>> '{mode_fixes,count}')::integer, 0);
  if v_n = 0 then
    v_fixes := 'none';
  else
    select v_n || ': ' || string_agg((e ->> 'invoice_number') || ' ' || (e ->> 'from_mode') || '→' || (e ->> 'to_mode') || ' '
                                     || public.day_close_inr((e ->> 'amount_paise')::bigint), ', ')
    into v_fixes
    from (select e from jsonb_array_elements(coalesce(v_x #> '{mode_fixes,list}', '[]'::jsonb)) e limit 3) t;
  end if;

  if v_close.difference_paise = 0 and v_disc = 'none' and v_voids = 'none' and v_bills = 'none'
     and v_reprints = 'none' and v_fixes = 'none'
     and jsonb_array_length(coalesce(v_x #> '{cash,shift_differences}', '[]'::jsonb)) = 0 then
    return 0;
  end if;

  v_lines := v_lines || ('*Exceptions · ' || v_outlet.name || '*');
  v_lines := v_lines || v_date_label;
  v_lines := v_lines || ''::text;
  v_lines := v_lines || ('Cash: ' || v_cash);
  v_lines := v_lines || v_moves;
  v_lines := v_lines || ('Discounts over the limit: ' || v_disc);
  v_lines := v_lines || ('Cancelled after KOT: ' || v_voids);
  v_lines := v_lines || ('Bills cancelled: ' || v_bills);
  v_lines := v_lines || ('Reprints: ' || v_reprints);
  v_lines := v_lines || ('Payment mode fixed: ' || v_fixes);

  v_payload := jsonb_build_object(
    'kind', 'exceptions',
    'subject', 'Exceptions · ' || v_outlet.name || ' · ' || to_char(v_close.close_date, 'FMDD Mon') || ': cash ' || v_cash,
    'text', array_to_string(v_lines, E'\n'),
    'html', null,
    'business_name', v_name,
    'brand_color', v_business.brand_color,
    'consent', 'none',
    'customer_id', null,
    -- Body e.g. "Exceptions for {{1}}, {{2}}. Cash: {{3}}. {{4}}. Discounts over the limit: {{5}}.
    -- Cancelled after KOT: {{6}}. Bills cancelled: {{7}}. Reprints: {{8}}. Payment mode fixed: {{9}}."
    'meta_template', jsonb_build_object('name_env', 'META_WA_EXCEPTIONS_TEMPLATE_NAME',
                                        'params', jsonb_build_array(v_place, v_date_label, v_cash, v_moves, v_disc,
                                                                    v_voids, v_bills, v_reprints, v_fixes)));
  v_key := 'exceptions:' || v_close.outlet_id || ':' || v_close.close_date || ':';

  if public.queue_message(v_business.id, 'email', lower(trim(coalesce(v_business.email, ''))), v_payload,
                          'day_closes', v_close.id, p_actor, v_key || 'email') is not null then
    v_count := v_count + 1;
  end if;
  v_digits := regexp_replace(coalesce(v_business.phone, ''), '\D', '', 'g');
  if length(v_digits) = 12 and left(v_digits, 2) = '91' then
    v_digits := substr(v_digits, 3);
  elsif length(v_digits) = 11 and left(v_digits, 1) = '0' then
    v_digits := substr(v_digits, 2);
  end if;
  v_mobile := case when v_digits ~ '^[6-9][0-9]{9}$' then '+91' || v_digits end;
  if v_mobile is not null and public.queue_message(v_business.id, 'whatsapp', v_mobile, v_payload, 'day_closes', v_close.id,
                                                   p_actor, v_key || 'whatsapp') is not null then
    v_count := v_count + 1;
  end if;
  return v_count;
end;
$$;

revoke execute on function public.controls_send_exceptions(uuid, uuid) from public, anon, authenticated;

-- Count the drawer and close the day (with the open shift of that day, if any):
-- stores the count by notes, the reason for a difference, the cash left for
-- tomorrow, a snapshot of the day with its drawer and exceptions (the Z report);
-- the day's bills are then locked; the night report and the exceptions go to the
-- owner. p: counted_cash_paise, denominations, variance_reason, note,
-- closing_float_paise, expected_cash_paise.
create or replace function public.close_day_counted(p_outlet_id uuid, p_date date, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_date date := coalesce(p_date, public.ist_today());
  v_counted bigint := nullif(p ->> 'counted_cash_paise', '')::bigint;
  v_notes jsonb := case when jsonb_typeof(p -> 'denominations') = 'object' then p -> 'denominations' end;
  v_reason text := nullif(trim(coalesce(p ->> 'variance_reason', '')), '');
  v_note text := nullif(trim(coalesce(p ->> 'note', '')), '');
  v_keep bigint := nullif(p ->> 'closing_float_paise', '')::bigint;
  v_shift public.cash_shifts;
  v_float jsonb;
  v_drawer jsonb;
  v_summary jsonb;
  v_expected bigint;
  v_limit bigint;
  v_id uuid;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found or not public.has_perm(v_outlet.business_id, 'day.close') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_date > public.ist_today() then
    raise exception 'That day has not started yet' using hint = 'invalid';
  end if;
  if v_counted is null or v_counted < 0 or v_counted > 99999999999 then
    raise exception 'Enter the cash you counted' using hint = 'invalid';
  end if;
  if v_notes is not null and public.denomination_total(v_notes) <> v_counted then
    raise exception 'The notes add up to a different amount. Count again.' using hint = 'invalid';
  end if;
  if v_keep is not null and (v_keep < 0 or v_keep > v_counted) then
    raise exception 'You can leave at most the cash you counted in the drawer' using hint = 'invalid';
  end if;
  if length(v_note) > 500 or length(v_reason) > 300 then
    raise exception 'Keep the note short' using hint = 'invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('close_day:' || v_outlet.id::text || ':' || v_date::text, 0));
  if exists (select 1 from public.day_closes c where c.outlet_id = v_outlet.id and c.close_date = v_date) then
    raise exception 'This day has already been closed' using hint = 'already_closed';
  end if;

  v_float := public.drawer_day_float(v_outlet.id, v_date);
  v_drawer := public.drawer_summary(v_outlet.id, public.ist_day_start(v_date), least(public.ist_day_start(v_date + 1), now()),
                                    (v_float ->> 'float_paise')::bigint);
  v_expected := (v_drawer ->> 'expected_paise')::bigint;
  if nullif(p ->> 'expected_cash_paise', '') is not null and (p ->> 'expected_cash_paise')::bigint <> v_expected then
    raise exception 'Cash came in or went out while you were counting: the drawer should now hold %. Check your count and close again.',
      public.day_close_inr(v_expected) using hint = 'expected_changed';
  end if;
  v_limit := (public.control_settings_of(v_outlet.business_id)).variance_reason_paise;
  if abs(v_counted - v_expected) > v_limit and v_reason is null then
    raise exception 'The cash is % by %. Say why before closing.',
      case when v_counted < v_expected then 'short' else 'over' end, public.day_close_inr(abs(v_counted - v_expected))
      using hint = 'reason_needed';
  end if;

  -- The shift still open on this day ends with the same count.
  select * into v_shift from public.cash_shifts
  where outlet_id = v_outlet.id and status = 'open' and shift_date <= v_date for update;
  if found then
    perform public.close_cash_shift(v_shift.id, jsonb_build_object(
      'counted_cash_paise', v_counted, 'denominations', v_notes, 'variance_reason', coalesce(v_reason, 'Closed with the day')));
  end if;

  v_summary := public.day_close_build_summary(v_outlet.id, v_date);
  v_summary := jsonb_set(v_summary, '{cash,expected_paise}', to_jsonb(v_expected))
            || jsonb_build_object(
                 'drawer', v_drawer || jsonb_build_object('float', v_float),
                 'drawer_modes', public.drawer_modes(v_outlet.id, public.ist_day_start(v_date), least(public.ist_day_start(v_date + 1), now())),
                 'shifts', coalesce((select jsonb_agg(s.summary order by s.shift_no) from public.cash_shifts s
                                     where s.outlet_id = v_outlet.id and s.shift_date = v_date and s.status = 'closed'), '[]'::jsonb),
                 'exceptions', public.controls_exceptions(v_outlet.id, v_date),
                 'z', jsonb_build_object('counted_cash_paise', v_counted, 'difference_paise', v_counted - v_expected,
                                         'variance_reason', v_reason, 'closing_float_paise', v_keep,
                                         'taken_out_paise', case when v_keep is null then null else v_counted - v_keep end,
                                         'denominations', v_notes));

  insert into public.day_closes (business_id, outlet_id, close_date, expected_cash_paise, counted_cash_paise,
                                 difference_paise, summary, note, closed_by, denominations, variance_reason, closing_float_paise)
  values (v_outlet.business_id, v_outlet.id, v_date, v_expected, v_counted, v_counted - v_expected, v_summary, v_note, v_user,
          v_notes, v_reason, v_keep)
  returning id into v_id;

  perform public.write_audit(v_outlet.business_id, v_user, 'day.closed', 'day_closes', v_id, null,
    jsonb_build_object('outlet_id', v_outlet.id, 'outlet_name', v_outlet.name, 'close_date', v_date,
                       'expected_cash_paise', v_expected, 'counted_cash_paise', v_counted,
                       'difference_paise', v_counted - v_expected, 'variance_reason', v_reason,
                       'closing_float_paise', v_keep,
                       'bill_count', (v_summary #>> '{sales,bill_count}')::integer,
                       'sales_paise', (v_summary #>> '{sales,total_paise}')::bigint,
                       'note', v_note));

  perform public.day_close_send_report(v_outlet.id, v_date, v_summary, v_id, v_user);
  perform public.controls_send_exceptions(v_id, v_user);
  return v_id;
end;
$$;

revoke execute on function public.cash_drawer_day(uuid, date) from public, anon, authenticated;
revoke execute on function public.open_cash_shift(uuid, bigint, jsonb) from public, anon, authenticated;
revoke execute on function public.record_cash_movement(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.void_cash_movement(uuid, text) from public, anon, authenticated;
revoke execute on function public.close_cash_shift(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.correct_payment_mode(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.close_day_counted(uuid, date, jsonb) from public, anon, authenticated;

grant execute on function public.cash_drawer_day(uuid, date) to authenticated;
grant execute on function public.open_cash_shift(uuid, bigint, jsonb) to authenticated;
grant execute on function public.record_cash_movement(uuid, jsonb) to authenticated;
grant execute on function public.void_cash_movement(uuid, text) to authenticated;
grant execute on function public.close_cash_shift(uuid, jsonb) to authenticated;
grant execute on function public.correct_payment_mode(uuid, jsonb) to authenticated;
grant execute on function public.close_day_counted(uuid, date, jsonb) to authenticated;
