-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 2 controls (1/5): the records
-- ════════════════════════════════════════════════════════════════════════════
-- From the 30 hard cases (D01, D20, D23, D24). Additive only: new tables, new
-- nullable / defaulted columns, two check constraints that only gain values.
-- The functions that use them come in the next files (…040100 to …040400).
--
--   outlets.day_ends_at          "the day ends at 5:00 am": a night shift is one
--                                business day for the drawer, shifts and Day close.
--                                00:00 (the default) = the calendar day, as before.
--   control_settings
--     .offline_backdate_hours    an offline bill older than this needs the manager's OK.
--   approval_requests            "Ask the owner on her phone": the cashier's request,
--                                the owner's answer (approve with a cap / deny).
--   staff_presence               which device each person has the app open on (the
--                                approvals bell pings it), to spot a borrowed PIN.
--   control_events               refused attempts, wrong PINs, borrowed-PIN flags,
--                                alerts, back-dated and after-close bills: the
--                                "needs attention" list and the exceptions report.
--   payment_attempts             UPI / card tries: pending, failed, late success,
--                                refunded, and offline UPI "to verify".
--   manager_approvals (+6 cols)  how it was approved (PIN / phone), the request,
--                                the device it was typed on, flags, the lines it covers.
--   cash_movements (+rider_id)   float handed to a rider ("rider_float").

-- ── Business day ────────────────────────────────────────────────────────────

alter table public.outlets
  add column if not exists day_ends_at time not null default '00:00'
    check (day_ends_at between time '00:00' and time '08:00');
comment on column public.outlets.day_ends_at is
  'When the business day ends (00:00 = midnight). Bills keep their calendar date; the drawer and Day close use the business day.';

alter table public.control_settings
  add column if not exists offline_backdate_hours smallint not null default 24
    check (offline_backdate_hours between 1 and 720);

-- ── Approval kinds: a back-dated offline bill accepted by the manager ───────

alter table public.manager_approvals drop constraint if exists manager_approvals_kind_check;
alter table public.manager_approvals add constraint manager_approvals_kind_check check (kind in (
  'discount', 'void_item', 'comp_item', 'cancel_order', 'cancel_bill', 'reprint',
  'payment_mode', 'cash_pickup', 'cash_variance', 'day_unlock', 'other',
  'return_override', 'credit_limit', 'backdated_bill')) not valid;
alter table public.manager_approvals validate constraint manager_approvals_kind_check;

-- ── Remote approval requests ────────────────────────────────────────────────

create table public.approval_requests (
  id                     uuid primary key default gen_random_uuid(),
  business_id            uuid not null references public.businesses (id) on delete cascade,
  outlet_id              uuid references public.outlets (id) on delete set null,
  kind                   text not null check (kind in (
                           'discount', 'void_item', 'comp_item', 'cancel_order', 'cancel_bill', 'reprint',
                           'payment_mode', 'cash_pickup', 'cash_variance', 'day_unlock', 'other',
                           'return_override', 'credit_limit', 'backdated_bill')),
  requested_by           uuid references auth.users (id) on delete set null,
  percent                numeric(5,2) check (percent is null or percent between 0 and 100),
  amount_paise           bigint check (amount_paise is null or amount_paise between 0 and 99999999999),
  reason                 text check (reason is null or length(reason) <= 300),
  -- One line for the approver: what happens when they approve.
  summary                text check (summary is null or length(summary) <= 300),
  document_type          text check (document_type is null or document_type in (
                           'bill', 'order', 'order_item', 'cart', 'payment', 'shift', 'cash_movement', 'day', 'customer')),
  document_id            uuid,
  document_ref           text check (document_ref is null or length(document_ref) <= 80),
  document_label         text check (document_label is null or length(document_label) <= 200),
  -- The bill's lines the discount may cover: [{key, label, amount_paise}]. The approver
  -- can narrow it ("bakery items only").
  lines                  jsonb check (lines is null or (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) <= 200)),
  device_key             text check (device_key is null or length(device_key) <= 80),
  device_label           text check (device_label is null or length(device_label) <= 80),
  status                 text not null default 'pending' check (status in ('pending', 'approved', 'denied', 'cancelled')),
  decided_by             uuid references auth.users (id) on delete set null,
  decided_at             timestamptz,
  decision_note          text check (decision_note is null or length(decision_note) <= 200),
  approved_percent       numeric(5,2) check (approved_percent is null or approved_percent between 0 and 100),
  approved_amount_paise  bigint check (approved_amount_paise is null or approved_amount_paise between 0 and 99999999999),
  approved_lines         jsonb check (approved_lines is null or jsonb_typeof(approved_lines) = 'array'),
  approval_id            uuid references public.manager_approvals (id) on delete set null,
  -- A request nobody answered stops waiting.
  expires_at             timestamptz not null,
  created_at             timestamptz not null default now(),
  constraint approval_requests_decided_check check ((status in ('approved', 'denied')) = (decided_at is not null))
);

create index approval_requests_business_idx on public.approval_requests (business_id, status, created_at desc);
create index approval_requests_outlet_idx on public.approval_requests (outlet_id, created_at desc);
create index approval_requests_requested_idx on public.approval_requests (requested_by, created_at desc);
create index approval_requests_decided_idx on public.approval_requests (decided_by);
create index approval_requests_approval_idx on public.approval_requests (approval_id);

alter table public.approval_requests enable row level security;
create policy approval_requests_select on public.approval_requests for select to authenticated
  using (public.is_member(business_id)
         and (public.has_perm(business_id, 'approvals.grant') or public.has_perm(business_id, 'reports.view')
              or requested_by = (select auth.uid())));

revoke all on public.approval_requests from public, anon, authenticated;
grant select on public.approval_requests to authenticated;
grant all on public.approval_requests to service_role;

-- ── manager_approvals: how and where ────────────────────────────────────────
-- Set when the row is inserted, never changed (the existing guard compares the
-- whole row except the "used" columns, so these are covered by it).

alter table public.manager_approvals
  add column if not exists via text not null default 'pin' check (via in ('pin', 'remote')),
  add column if not exists request_id uuid references public.approval_requests (id) on delete set null,
  add column if not exists device_key text check (device_key is null or length(device_key) <= 80),
  add column if not exists device_label text check (device_label is null or length(device_label) <= 80),
  add column if not exists flags text[] not null default '{}',
  add column if not exists lines jsonb check (lines is null or jsonb_typeof(lines) = 'array');

create index if not exists manager_approvals_request_idx on public.manager_approvals (request_id);

-- ── Where each person has the app open ──────────────────────────────────────

create table public.staff_presence (
  business_id   uuid not null references public.businesses (id) on delete cascade,
  user_id       uuid not null references auth.users (id) on delete cascade,
  device_key    text not null check (length(device_key) between 8 and 80),
  device_label  text check (device_label is null or length(device_label) <= 80),
  outlet_id     uuid references public.outlets (id) on delete set null,
  last_seen_at  timestamptz not null default now(),
  primary key (business_id, user_id, device_key)
);

create index staff_presence_user_idx on public.staff_presence (user_id, last_seen_at desc);
create index staff_presence_outlet_idx on public.staff_presence (outlet_id);

-- Only the functions below read or write it.
alter table public.staff_presence enable row level security;
revoke all on public.staff_presence from public, anon, authenticated;
grant all on public.staff_presence to service_role;

-- ── Control events ──────────────────────────────────────────────────────────

create table public.control_events (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  outlet_id       uuid references public.outlets (id) on delete set null,
  kind            text not null check (kind in (
                    'refused',        -- an action the person was not allowed to do (no manager)
                    'pin_wrong',      -- a wrong manager PIN typed
                    'pin_borrowed',   -- a manager PIN typed while that manager was on another device
                    'denied',         -- the owner said no to a remote request
                    'alert',          -- two refused attempts in 10 minutes: the owner was told
                    'backdated',      -- an offline bill dated in the past (accepted with an OK, or flagged)
                    'after_close',    -- a bill made after Day close went to the next business day
                    'reviewed')),     -- "not a duplicate" and other checks someone ticked off
  -- What was tried (refused): cancel_bill, reprint, discount, refund, edit, page, …
  action          text check (action is null or length(action) <= 40),
  user_id         uuid references auth.users (id) on delete set null,
  approval_id     uuid references public.manager_approvals (id) on delete set null,
  document_type   text check (document_type is null or length(document_type) <= 30),
  -- Not a foreign key: a bill, an order, a cart … (a log entry outlives what it names).
  document_id     uuid,
  document_label  text check (document_label is null or length(document_label) <= 200),
  device_key      text check (device_key is null or length(device_key) <= 80),
  detail          jsonb not null default '{}'::jsonb check (jsonb_typeof(detail) = 'object'),
  reviewed_at     timestamptz,
  reviewed_by     uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now()
);

create index control_events_business_idx on public.control_events (business_id, created_at desc);
create index control_events_outlet_idx on public.control_events (outlet_id, created_at desc);
create index control_events_user_idx on public.control_events (user_id, created_at desc);
create index control_events_approval_idx on public.control_events (approval_id);
create index control_events_reviewed_by_idx on public.control_events (reviewed_by);
create index control_events_document_idx on public.control_events (document_id) where document_id is not null;

-- A record: only "reviewed" may be filled in, once.
create or replace function public.guard_control_events()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Control events cannot be deleted';
    end if;
    return old;
  end if;
  if (to_jsonb(new) - array['reviewed_at', 'reviewed_by', 'user_id', 'approval_id', 'outlet_id'])
     is distinct from (to_jsonb(old) - array['reviewed_at', 'reviewed_by', 'user_id', 'approval_id', 'outlet_id'])
     or (old.reviewed_at is not null and new.reviewed_at is distinct from old.reviewed_at)
     or (new.user_id is distinct from old.user_id and new.user_id is not null)
     or (new.approval_id is distinct from old.approval_id and new.approval_id is not null)
     or (new.outlet_id is distinct from old.outlet_id and new.outlet_id is not null) then
    raise exception 'A control event cannot be changed';
  end if;
  return new;
end;
$$;

create trigger control_events_guard before update or delete on public.control_events
  for each row execute function public.guard_control_events();

revoke execute on function public.guard_control_events() from public, anon, authenticated;

alter table public.control_events enable row level security;
create policy control_events_select on public.control_events for select to authenticated
  using (public.is_member(business_id)
         and (public.has_perm(business_id, 'approvals.grant') or public.has_perm(business_id, 'reports.view')
              or public.has_perm(business_id, 'day.close')));

revoke all on public.control_events from public, anon, authenticated;
grant select on public.control_events to authenticated;
grant all on public.control_events to service_role;

-- ── Payment attempts ────────────────────────────────────────────────────────

create table public.payment_attempts (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  outlet_id         uuid not null references public.outlets (id) on delete restrict,
  -- The bill it ended up on (linked when the bill is saved), and the payment row
  -- for an offline UPI payment that has to be checked.
  invoice_id        uuid references public.sales_invoices (id) on delete cascade,
  payment_id        uuid unique references public.sales_payments (id) on delete cascade,
  -- The POS cart's client_uuid while the bill is not saved yet.
  client_ref        text check (client_ref is null or length(client_ref) <= 80),
  mode              text not null check (mode in ('upi', 'card', 'bank_transfer')),
  amount_paise      bigint not null check (amount_paise between 1 and 99999999999),
  status            text not null check (status in (
                      'pending',         -- waiting at the counter
                      'failed',          -- did not come; another way was taken
                      'success',         -- came in, the bill was paid with it
                      'late_success',    -- came in after the bill was paid another way: money to give back
                      'refunded',        -- that extra money was given back
                      'kept_as_credit',  -- the customer left it with the shop
                      'to_verify',       -- UPI taken while offline: not checked yet
                      'verified',        -- checked: it came in
                      'not_received')),  -- checked: it never came (the bill stays, the money is short)
  source            text not null default 'pos' check (source in ('pos', 'offline', 'manual')),
  reference         text check (reference is null or length(reference) <= 80),
  note              text check (note is null or length(note) <= 200),
  refund_mode       text check (refund_mode is null or refund_mode in ('upi', 'card', 'bank_transfer', 'cash')),
  refund_reference  text check (refund_reference is null or length(refund_reference) <= 80),
  refunded_at       timestamptz,
  refunded_by       uuid references auth.users (id) on delete set null,
  resolved_by       uuid references auth.users (id) on delete set null,
  resolved_at       timestamptz,
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now(),
  constraint payment_attempts_refund_check check ((status = 'refunded') = (refunded_at is not null and refund_mode is not null))
);

create index payment_attempts_outlet_idx on public.payment_attempts (outlet_id, created_at desc);
create index payment_attempts_business_idx on public.payment_attempts (business_id, status, created_at desc);
create index payment_attempts_invoice_idx on public.payment_attempts (invoice_id);
create index payment_attempts_client_idx on public.payment_attempts (business_id, client_ref) where client_ref is not null;
create index payment_attempts_refunded_by_idx on public.payment_attempts (refunded_by);
create index payment_attempts_resolved_by_idx on public.payment_attempts (resolved_by);

create trigger payment_attempts_set_updated_at before update on public.payment_attempts
  for each row execute function public.set_updated_at();

alter table public.payment_attempts enable row level security;
create policy payment_attempts_select on public.payment_attempts for select to authenticated
  using (public.can_access_outlet(outlet_id)
         and (public.has_perm(business_id, 'sales.view_all') or public.has_perm(business_id, 'day.close')
              or public.has_perm(business_id, 'reports.view') or created_by = (select auth.uid())));

revoke all on public.payment_attempts from public, anon, authenticated;
grant select on public.payment_attempts to authenticated;
grant all on public.payment_attempts to service_role;

-- ── Cash handed to a rider ──────────────────────────────────────────────────

alter table public.cash_movements
  add column if not exists rider_id uuid references public.riders (id) on delete restrict;
create index if not exists cash_movements_rider_idx on public.cash_movements (rider_id, created_at);

alter table public.cash_movements drop constraint if exists cash_movements_kind_check;
alter table public.cash_movements add constraint cash_movements_kind_check
  check (kind in ('paid_out', 'pickup', 'cash_in', 'rider_float')) not valid;
alter table public.cash_movements validate constraint cash_movements_kind_check;
