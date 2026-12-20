-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Khata wave 2: cheques, money not matched yet, customer groups,
-- disputes, bills moved to another customer, over-limit log
-- ════════════════════════════════════════════════════════════════════════════
-- Built on 20261219020000_khata_ledger.sql and 20261219020100_khata_statements.sql.
-- Additive for the live app: new nullable columns, new tables, functions
-- re-created with the same signatures. Old callers keep the old behaviour:
--
--   * Cheques. receive_customer_payment with p.cheque_pending = true (the new
--     screen sends it for every cheque) keeps the cheque "not cleared": it is
--     shown on the khata but settles nothing and does not lower the balance the
--     credit limit uses. clear_khata_cheque() settles the oldest bills (or the
--     ones picked when it was received). bounce_khata_cheque() marks it
--     returned unpaid; a cheque that had already been counted (cleared, or one
--     saved before this change) gives back every bill and old balance it had
--     settled, with their own dates, so the ageing stays true. An optional
--     bounce charge (no GST: a penalty is not a supply) is added to the khata.
--     Without cheque_pending a cheque is counted at once, as before.
--   * Money not matched yet (unmatched_receipts): a UPI credit with no name is
--     parked, then matched to a customer later (a receipt dated the day the
--     money came, settling the oldest bills first) or marked as not ours.
--   * Customer groups (head office + branches). A payment by one member may
--     settle another member's bills (picked, or "the group's oldest" after its
--     own). The allocation keeps for_customer_id, so both statements show it:
--     the payer "Paid for <branch> bill A/12", the branch "Paid by <head office>".
--   * Disputes on an unpaid bill or old balance: kept open, skipped by the
--     automatic "oldest first" settling and left out of reminders.
--   * Bills moved to another customer (cancel + reissue, built by the
--     corrections work): khata_record_bill_move() / khata_note_bill_moved()
--     record the link. The first customer's statement keeps the bill and adds
--     "moved to another customer" on the day it was moved, so a statement
--     already sent is corrected, not silently changed.
--   * Every khata bill that goes over the credit limit is written to the audit
--     log (warning only, owner/manager, manager PIN, offline), not only refusals.

-- ── 1. Columns ───────────────────────────────────────────────────────────────

alter table public.customer_receipts
  add column if not exists cheque_status text
    constraint customer_receipts_cheque_status_check check (cheque_status is null or cheque_status in ('pending', 'cleared', 'bounced')),
  add column if not exists cheque_cleared_on date,
  add column if not exists cheque_bounced_on date,
  add column if not exists bounce_charge_entry_id uuid references public.khata_entries (id),
  -- What a pending cheque settles when it clears: {picks: [...], group: bool}.
  add column if not exists pending_allocation jsonb;

alter table public.customer_receipts
  add constraint customer_receipts_cheque_status_mode check (cheque_status is null or mode = 'cheque') not valid;
alter table public.customer_receipts validate constraint customer_receipts_cheque_status_mode;

create index if not exists customer_receipts_pending_cheques_idx
  on public.customer_receipts (business_id, receipt_date) where cheque_status = 'pending';

-- Settled for another member of the payer's group (null: the payer's own item).
alter table public.khata_allocations
  add column if not exists for_customer_id uuid references public.customers (id) on delete restrict;
create index if not exists khata_allocations_for_customer_idx on public.khata_allocations (for_customer_id) where for_customer_id is not null;

-- The last bounce charge used: the bounce screen fills it in next time.
alter table public.khata_settings
  add column if not exists cheque_bounce_charge_paise bigint
    constraint khata_settings_bounce_charge_check check (cheque_bounce_charge_paise is null or cheque_bounce_charge_paise between 0 and 10000000);

-- ── 2. New tables ────────────────────────────────────────────────────────────

-- A bill payment row a bounced cheque had written (sales_payments never change):
-- reports that count bill payments can leave these out.
create table public.khata_payment_reversals (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  receipt_id        uuid not null references public.customer_receipts (id) on delete cascade,
  allocation_id     uuid not null unique references public.khata_allocations (id) on delete cascade,
  sales_payment_id  uuid references public.sales_payments (id) on delete cascade,
  amount_paise      bigint not null check (amount_paise > 0),
  reason            text not null check (length(reason) <= 200),
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now()
);
create index khata_payment_reversals_business_idx on public.khata_payment_reversals (business_id);
create index khata_payment_reversals_payment_idx on public.khata_payment_reversals (sales_payment_id);

create table public.unmatched_receipts (
  id                   uuid primary key default gen_random_uuid(),
  business_id          uuid not null references public.businesses (id) on delete cascade,
  outlet_id            uuid not null references public.outlets (id) on delete restrict,
  received_on          date not null,
  mode                 text not null check (mode in ('upi', 'bank_transfer', 'cash', 'card', 'cheque')),
  amount_paise         bigint not null check (amount_paise > 0 and amount_paise <= 100000000000),
  -- The name the bank or UPI app showed ("ROHIT S").
  payer_name           text check (payer_name is null or length(payer_name) <= 100),
  reference            text check (reference is null or length(reference) <= 100),
  note                 text check (note is null or length(note) <= 300),
  status               text not null default 'open' check (status in ('open', 'matched', 'returned')),
  receipt_id           uuid unique references public.customer_receipts (id),
  matched_customer_id  uuid references public.customers (id) on delete restrict,
  closed_note          text check (closed_note is null or length(closed_note) <= 300),
  closed_by            uuid references auth.users (id) on delete set null,
  closed_at            timestamptz,
  client_uuid          uuid not null unique,
  created_by           uuid references auth.users (id) on delete set null,
  created_at           timestamptz not null default now(),
  constraint unmatched_receipts_match_shape check ((status = 'matched') = (receipt_id is not null and matched_customer_id is not null)),
  constraint unmatched_receipts_closed_shape check ((status = 'open') = (closed_at is null))
);
create index unmatched_receipts_open_idx on public.unmatched_receipts (business_id, received_on) where status = 'open';
create index unmatched_receipts_business_idx on public.unmatched_receipts (business_id, created_at desc);

create table public.customer_groups (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  name              text not null check (length(trim(name)) between 1 and 100),
  -- Usually the head office: pays for the branches.
  head_customer_id  uuid not null references public.customers (id) on delete restrict,
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  updated_at        timestamptz not null default now()
);
create index customer_groups_business_idx on public.customer_groups (business_id);

create table public.customer_group_members (
  group_id     uuid not null references public.customer_groups (id) on delete cascade,
  customer_id  uuid not null references public.customers (id) on delete cascade,
  business_id  uuid not null references public.businesses (id) on delete cascade,
  added_by     uuid references auth.users (id) on delete set null,
  added_at     timestamptz not null default now(),
  primary key (group_id, customer_id),
  -- A customer is in one group at most.
  unique (customer_id)
);
create index customer_group_members_business_idx on public.customer_group_members (business_id);

create table public.khata_disputes (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  customer_id   uuid not null references public.customers (id) on delete restrict,
  invoice_id    uuid references public.sales_invoices (id) on delete cascade,
  entry_id      uuid references public.khata_entries (id) on delete cascade,
  amount_paise  bigint not null check (amount_paise > 0 and amount_paise <= 100000000000),
  reason        text not null check (length(trim(reason)) between 3 and 300),
  status        text not null default 'open' check (status in ('open', 'resolved')),
  resolution    text check (resolution is null or length(resolution) <= 300),
  resolved_by   uuid references auth.users (id) on delete set null,
  resolved_at   timestamptz,
  created_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  constraint khata_disputes_one_target check (num_nonnulls(invoice_id, entry_id) = 1),
  constraint khata_disputes_resolved_shape check ((status = 'resolved') = (resolved_at is not null))
);
create unique index khata_disputes_one_open on public.khata_disputes (coalesce(invoice_id, entry_id)) where status = 'open';
create index khata_disputes_customer_idx on public.khata_disputes (customer_id) where status = 'open';
create index khata_disputes_business_idx on public.khata_disputes (business_id);

create table public.khata_bill_moves (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  from_invoice_id   uuid not null unique references public.sales_invoices (id),
  to_invoice_id     uuid references public.sales_invoices (id),
  from_customer_id  uuid references public.customers (id) on delete set null,
  to_customer_id    uuid references public.customers (id) on delete set null,
  reason            text check (reason is null or length(reason) <= 300),
  moved_by          uuid references auth.users (id) on delete set null,
  moved_at          timestamptz not null default now()
);
create index khata_bill_moves_to_idx on public.khata_bill_moves (to_invoice_id);
create index khata_bill_moves_business_idx on public.khata_bill_moves (business_id);

-- Every foreign key has an index (00_migrations checks it).
create index customer_receipts_bounce_charge_idx on public.customer_receipts (bounce_charge_entry_id) where bounce_charge_entry_id is not null;
create index khata_payment_reversals_receipt_idx on public.khata_payment_reversals (receipt_id);
create index unmatched_receipts_outlet_idx on public.unmatched_receipts (outlet_id);
create index unmatched_receipts_customer_idx on public.unmatched_receipts (matched_customer_id);
create index unmatched_receipts_closed_by_idx on public.unmatched_receipts (closed_by);
create index customer_groups_head_idx on public.customer_groups (head_customer_id);
create index customer_group_members_added_by_idx on public.customer_group_members (added_by);
create index khata_disputes_invoice_idx on public.khata_disputes (invoice_id);
create index khata_disputes_entry_idx on public.khata_disputes (entry_id);
create index khata_disputes_resolved_by_idx on public.khata_disputes (resolved_by);
create index khata_bill_moves_from_customer_idx on public.khata_bill_moves (from_customer_id);
create index khata_bill_moves_to_customer_idx on public.khata_bill_moves (to_customer_id);
create index khata_bill_moves_moved_by_idx on public.khata_bill_moves (moved_by);

-- ── 3. Guards ────────────────────────────────────────────────────────────────

-- Same as 20261219020000, plus the cheque columns, which only move forward:
-- pending → cleared / bounced, cleared → bounced, and a cheque saved before
-- cheque status existed (counted at once) → bounced.
create or replace function public.guard_customer_receipts()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_free text[] := array['unapplied_paise', 'balance_after_paise', 'cheque_status', 'cheque_cleared_on',
                         'cheque_bounced_on', 'bounce_charge_entry_id', 'pending_allocation'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Receipts cannot be deleted. Add a correction to the khata instead.';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id)
       or not exists (select 1 from public.outlets o where o.id = new.outlet_id and o.business_id = new.business_id) then
      raise exception 'Customer or outlet does not belong to this business';
    end if;
    if new.cheque_status is not null and new.cheque_status <> 'pending' then
      raise exception 'A cheque starts as not cleared';
    end if;
    return new;
  end if;
  if (to_jsonb(new) - v_free) is distinct from (to_jsonb(old) - v_free) then
    raise exception 'Receipts cannot be edited. Add a correction to the khata instead.';
  end if;
  if new.cheque_status is distinct from old.cheque_status
     and not ((old.cheque_status = 'pending' and new.cheque_status in ('cleared', 'bounced'))
              or (old.cheque_status = 'cleared' and new.cheque_status = 'bounced')
              or (old.cheque_status is null and old.mode = 'cheque' and new.cheque_status = 'bounced')) then
    raise exception 'This cheque has already been marked %', coalesce(old.cheque_status, 'paid');
  end if;
  if new.cheque_status = 'pending' and new.unapplied_paise <> 0 then
    raise exception 'A cheque that has not cleared cannot settle bills';
  end if;
  return new;
end;
$$;

create or replace function public.guard_unmatched_receipts()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Money received cannot be deleted. Mark it as not ours instead.';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.outlets o where o.id = new.outlet_id and o.business_id = new.business_id) then
      raise exception 'Outlet does not belong to this business';
    end if;
    return new;
  end if;
  if old.status <> 'open' then
    raise exception 'This payment is already %', case old.status when 'matched' then 'matched' else 'closed' end;
  end if;
  if (to_jsonb(new) - array['status', 'receipt_id', 'matched_customer_id', 'closed_note', 'closed_by', 'closed_at'])
     is distinct from (to_jsonb(old) - array['status', 'receipt_id', 'matched_customer_id', 'closed_note', 'closed_by', 'closed_at']) then
    raise exception 'Money received cannot be edited';
  end if;
  return new;
end;
$$;

create trigger unmatched_receipts_guard before insert or update or delete on public.unmatched_receipts
  for each row execute function public.guard_unmatched_receipts();

create or replace function public.guard_khata_business_rows()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_table_name = 'customer_group_members' then
    if not exists (select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id)
       or not exists (select 1 from public.customer_groups g where g.id = new.group_id and g.business_id = new.business_id) then
      raise exception 'Customer does not belong to this business';
    end if;
  elsif tg_table_name = 'customer_groups' then
    if not exists (select 1 from public.customers c where c.id = new.head_customer_id and c.business_id = new.business_id) then
      raise exception 'Customer does not belong to this business';
    end if;
    new.updated_at := now();
  elsif tg_table_name = 'khata_disputes' then
    if not exists (select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id) then
      raise exception 'Customer does not belong to this business';
    end if;
    if tg_op = 'UPDATE' and ((to_jsonb(new) - array['status', 'resolution', 'resolved_by', 'resolved_at'])
                              is distinct from (to_jsonb(old) - array['status', 'resolution', 'resolved_by', 'resolved_at'])
                             or old.status = 'resolved') then
      raise exception 'A dispute can only be closed';
    end if;
  end if;
  return new;
end;
$$;

create trigger customer_groups_guard before insert or update on public.customer_groups
  for each row execute function public.guard_khata_business_rows();
create trigger customer_group_members_guard before insert or update on public.customer_group_members
  for each row execute function public.guard_khata_business_rows();
create trigger khata_disputes_guard before insert or update on public.khata_disputes
  for each row execute function public.guard_khata_business_rows();
create trigger khata_payment_reversals_immutable before update or delete on public.khata_payment_reversals
  for each row execute function public.forbid_change();
create trigger khata_bill_moves_immutable before update on public.khata_bill_moves
  for each row execute function public.forbid_change();

revoke execute on function public.guard_customer_receipts() from public, anon, authenticated;
revoke execute on function public.guard_unmatched_receipts() from public, anon, authenticated;
revoke execute on function public.guard_khata_business_rows() from public, anon, authenticated;

-- ── 4. Row Level Security ────────────────────────────────────────────────────

alter table public.khata_payment_reversals enable row level security;
alter table public.unmatched_receipts      enable row level security;
alter table public.customer_groups         enable row level security;
alter table public.customer_group_members  enable row level security;
alter table public.khata_disputes          enable row level security;
alter table public.khata_bill_moves        enable row level security;

create policy khata_payment_reversals_select on public.khata_payment_reversals for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));
create policy unmatched_receipts_select on public.unmatched_receipts for select to authenticated
  using (public.has_perm(business_id, 'customers.view') or public.has_perm(business_id, 'sales.create'));
create policy customer_groups_select on public.customer_groups for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));
create policy customer_group_members_select on public.customer_group_members for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));
create policy khata_disputes_select on public.khata_disputes for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));
create policy khata_bill_moves_select on public.khata_bill_moves for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));

revoke all on public.khata_payment_reversals, public.unmatched_receipts, public.customer_groups,
              public.customer_group_members, public.khata_disputes, public.khata_bill_moves
  from public, anon, authenticated;
grant select on public.khata_payment_reversals, public.unmatched_receipts, public.customer_groups,
                public.customer_group_members, public.khata_disputes, public.khata_bill_moves to authenticated;
grant all on public.khata_payment_reversals, public.unmatched_receipts, public.customer_groups,
             public.customer_group_members, public.khata_disputes, public.khata_bill_moves to service_role;

-- ── 5. Helpers ───────────────────────────────────────────────────────────────

-- "₹10,150.00" for messages (Indian grouping).
create or replace function public.khata_rupees(p_paise bigint)
returns text
language sql
immutable
set search_path = ''
as $$
  select '₹' || to_char(coalesce(p_paise, 0) / 100.0, 'FM99,99,99,99,990.00');
$$;

create or replace function public.khata_group_of(p_customer_id uuid)
returns uuid
language sql
stable
security definer
set search_path = ''
as $$
  select m.group_id from public.customer_group_members m where m.customer_id = p_customer_id;
$$;

-- Is the item's customer the payer, or in the payer's group?
create or replace function public.khata_can_settle_for(p_payer uuid, p_target uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select p_payer = p_target
      or exists (select 1 from public.customer_group_members a
                 join public.customer_group_members b on b.group_id = a.group_id
                 where a.customer_id = p_payer and b.customer_id = p_target);
$$;

-- The disputed part of an unpaid item (0 without an open dispute).
create or replace function public.khata_disputed_of(p_kind text, p_id uuid)
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((
    select least(d.amount_paise, case when p_kind = 'invoice'
                                      then (select i.amount_due_paise from public.sales_invoices i where i.id = p_id)
                                      else (select e.amount_due_paise from public.khata_entries e where e.id = p_id) end)
    from public.khata_disputes d
    where d.status = 'open' and (d.invoice_id = p_id or d.entry_id = p_id)
    limit 1), 0)::bigint;
$$;

-- Unpaid items "oldest first" settles by itself: the customer's own, then (with
-- p_group) the other members' of their group, each oldest first. Items with an
-- open dispute are left for the shop to pick.
create or replace function public.khata_auto_items(p_customer_id uuid, p_group boolean)
returns table (kind text, id uuid, item_date date, customer_id uuid)
language sql
stable
security definer
set search_path = ''
as $$
  with members as (
    select p_customer_id as customer_id, 0 as rank
    union all
    select m2.customer_id, 1
    from public.customer_group_members m1
    join public.customer_group_members m2 on m2.group_id = m1.group_id and m2.customer_id <> p_customer_id
    where p_group and m1.customer_id = p_customer_id
  ),
  items as (
    select e.kind, e.id, e.entry_date as d, e.created_at as ts, e.customer_id, mb.rank
    from public.khata_entries e
    join members mb on mb.customer_id = e.customer_id
    where e.kind in ('opening', 'debit') and e.amount_due_paise > 0
    union all
    select 'invoice', i.id, i.invoice_date, i.created_at, i.customer_id, mb.rank
    from public.sales_invoices i
    join members mb on mb.customer_id = i.customer_id
    where i.status = 'posted' and i.amount_due_paise > 0
  )
  select x.kind, x.id, x.d, x.customer_id
  from items x
  where not exists (select 1 from public.khata_disputes d where d.status = 'open' and (d.invoice_id = x.id or d.entry_id = x.id))
  order by x.rank, x.d, case when x.kind = 'opening' then 0 else 1 end, x.ts, x.id;
$$;

revoke execute on function public.khata_rupees(bigint) from public, anon, authenticated;
revoke execute on function public.khata_group_of(uuid) from public, anon, authenticated;
revoke execute on function public.khata_can_settle_for(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.khata_disputed_of(text, uuid) from public, anon, authenticated;
revoke execute on function public.khata_auto_items(uuid, boolean) from public, anon, authenticated;

-- ── 6. Settling (same rules as before, group-aware) ──────────────────────────

-- Same as 20261219020000, except the item may belong to another member of the
-- payer's group (recorded in for_customer_id and on the bill payment's reference).
create or replace function public.khata_settle_one(
  p_receipt public.customer_receipts,
  p_kind text,
  p_target_id uuid,
  p_max_paise bigint,
  p_actor uuid
)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_inv public.sales_invoices;
  v_entry public.khata_entries;
  v_amount bigint;
  v_payment uuid;
  v_reference text;
  v_for uuid;
begin
  if p_max_paise <= 0 then
    return 0;
  end if;
  if p_kind = 'invoice' then
    select * into v_inv from public.sales_invoices i
    where i.id = p_target_id and i.business_id = p_receipt.business_id and i.status = 'posted'
    for update;
    if not found or v_inv.customer_id is null or not public.khata_can_settle_for(p_receipt.customer_id, v_inv.customer_id) then
      raise exception 'This bill is not on this customer''s khata';
    end if;
    v_amount := least(p_max_paise, v_inv.amount_due_paise);
    if v_amount <= 0 then
      return 0;
    end if;
    v_for := nullif(v_inv.customer_id, p_receipt.customer_id);
    v_reference := 'Receipt ' || p_receipt.receipt_number
      || case when p_receipt.mode = 'cheque' then ' · cheque' || coalesce(' ' || p_receipt.reference, '')
              when p_receipt.reference is not null then ' · ' || p_receipt.reference
              else '' end
      || case when v_for is not null
              then ' · paid by ' || coalesce((select c.name from public.customers c where c.id = p_receipt.customer_id), 'group')
              else '' end;
    insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, is_collection, received_on, created_by)
    values (v_inv.id, v_inv.business_id, case when p_receipt.mode = 'cheque' then 'bank_transfer' else p_receipt.mode end,
            v_amount, left(v_reference, 120), true, p_receipt.receipt_date, p_actor)
    returning id into v_payment;
    update public.sales_invoices set amount_due_paise = amount_due_paise - v_amount where id = v_inv.id;
    insert into public.khata_allocations (business_id, customer_id, receipt_id, invoice_id, sales_payment_id, amount_paise,
                                          for_customer_id, created_by)
    values (p_receipt.business_id, p_receipt.customer_id, p_receipt.id, v_inv.id, v_payment, v_amount, v_for, p_actor);
  elsif p_kind in ('opening', 'debit') then
    select * into v_entry from public.khata_entries e
    where e.id = p_target_id and e.business_id = p_receipt.business_id and e.kind in ('opening', 'debit')
    for update;
    if not found or not public.khata_can_settle_for(p_receipt.customer_id, v_entry.customer_id) then
      raise exception 'This entry is not on this customer''s khata';
    end if;
    v_amount := least(p_max_paise, v_entry.amount_due_paise);
    if v_amount <= 0 then
      return 0;
    end if;
    v_for := nullif(v_entry.customer_id, p_receipt.customer_id);
    update public.khata_entries set amount_due_paise = amount_due_paise - v_amount where id = v_entry.id;
    insert into public.khata_allocations (business_id, customer_id, receipt_id, entry_id, amount_paise, for_customer_id, created_by)
    values (p_receipt.business_id, p_receipt.customer_id, p_receipt.id, v_entry.id, v_amount, v_for, p_actor);
  else
    raise exception 'Unknown khata item %', p_kind;
  end if;
  return v_amount;
end;
$$;

-- Picked items first (in the order given), then the payer's oldest, then (with
-- p_group) the group's oldest. A cleared cheque's bill payments are dated the
-- day it cleared.
create or replace function public.khata_allocate_receipt(p_receipt_id uuid, p_actor uuid, p_picks jsonb, p_group boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_receipt public.customer_receipts;
  v_left bigint;
  v_pick jsonb;
  v_want bigint;
  v_item record;
begin
  select * into v_receipt from public.customer_receipts where id = p_receipt_id for update;
  if not found then
    raise exception 'Receipt not found';
  end if;
  if v_receipt.cheque_status in ('pending', 'bounced') then
    return;
  end if;
  v_left := v_receipt.unapplied_paise;
  v_receipt.receipt_date := coalesce(v_receipt.cheque_cleared_on, v_receipt.receipt_date);

  if p_picks is not null and jsonb_typeof(p_picks) = 'array' then
    for v_pick in select * from jsonb_array_elements(p_picks) loop
      exit when v_left <= 0;
      v_want := nullif(v_pick ->> 'amount_paise', '')::bigint;
      if v_want is not null and v_want <= 0 then
        raise exception 'Amounts set against a bill must be more than zero';
      end if;
      v_left := v_left - public.khata_settle_one(v_receipt, v_pick ->> 'kind', (v_pick ->> 'id')::uuid,
                                                  least(v_left, coalesce(v_want, v_left)), p_actor);
    end loop;
  end if;

  for v_item in select * from public.khata_auto_items(v_receipt.customer_id, coalesce(p_group, false)) loop
    exit when v_left <= 0;
    v_left := v_left - public.khata_settle_one(v_receipt, v_item.kind, v_item.id, v_left, p_actor);
  end loop;

  update public.customer_receipts set unapplied_paise = v_left where id = v_receipt.id;
end;
$$;

create or replace function public.khata_allocate_receipt(p_receipt_id uuid, p_actor uuid, p_picks jsonb default null)
returns void
language sql
security definer
set search_path = ''
as $$
  select public.khata_allocate_receipt(p_receipt_id, p_actor, p_picks, false);
$$;

-- Same as before; the "anything still open" test skips disputed items.
create or replace function public.khata_apply_advance(p_customer_id uuid, p_actor uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_receipt record;
begin
  perform 1 from public.customers where id = p_customer_id for update;
  for v_receipt in
    select r.id from public.customer_receipts r
    where r.customer_id = p_customer_id and r.unapplied_paise > 0
    order by r.receipt_date, r.created_at, r.id
  loop
    exit when not exists (select 1 from public.khata_auto_items(p_customer_id, false));
    perform public.khata_allocate_receipt(v_receipt.id, p_actor, null, false);
  end loop;
end;
$$;

revoke execute on function public.khata_settle_one(public.customer_receipts, text, uuid, bigint, uuid) from public, anon, authenticated;
revoke execute on function public.khata_allocate_receipt(uuid, uuid, jsonb, boolean) from public, anon, authenticated;
revoke execute on function public.khata_allocate_receipt(uuid, uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.khata_apply_advance(uuid, uuid) from public, anon, authenticated;

-- ── 7. Receipts: the one place a receipt row is made ─────────────────────────

create or replace function public.khata_insert_receipt(
  p_customer public.customers, p_outlet uuid, p_date date, p_mode text, p_amount bigint,
  p_reference text, p_payer text, p_note text, p_client uuid, p_actor uuid, p_pending boolean, p_allocation jsonb
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_fy text := public.financial_year(p_date);
  v_seq bigint;
  v_number text;
  v_id uuid := gen_random_uuid();
begin
  insert into public.khata_receipt_counters as c (business_id, financial_year, last_value)
  values (p_customer.business_id, v_fy, 1)
  on conflict (business_id, financial_year) do update set last_value = c.last_value + 1
  returning last_value into v_seq;
  v_number := 'RCPT/' || v_fy || '/' || lpad(v_seq::text, greatest(5, length(v_seq::text)), '0');

  insert into public.customer_receipts (id, business_id, outlet_id, customer_id, receipt_number, financial_year, receipt_date,
                                        mode, amount_paise, unapplied_paise, reference, payer_name, note, client_uuid, created_by,
                                        cheque_status, pending_allocation)
  values (v_id, p_customer.business_id, p_outlet, p_customer.id, v_number, v_fy, p_date, p_mode, p_amount,
          case when p_pending then 0 else p_amount end,
          nullif(trim(coalesce(p_reference, '')), ''), nullif(trim(coalesce(p_payer, '')), ''),
          nullif(trim(coalesce(p_note, '')), ''), p_client, p_actor,
          case when p_pending then 'pending' end, case when p_pending then p_allocation end);

  if not p_pending then
    perform public.khata_allocate_receipt(v_id, p_actor, p_allocation -> 'picks', coalesce((p_allocation ->> 'group')::boolean, false));
  end if;
  update public.customer_receipts set balance_after_paise = public.khata_balance_of(p_customer.id) where id = v_id;
  return v_id;
end;
$$;
revoke execute on function public.khata_insert_receipt(public.customers, uuid, date, text, bigint, text, text, text, uuid, uuid, boolean, jsonb)
  from public, anon, authenticated;

-- Same contract as 20261219020000, plus:
--   p.cheque_pending (bool)  a cheque that counts only when it clears
--   p.group (bool)           after the payer's own oldest, settle the group's oldest
-- Returns also cheque_pending.
create or replace function public.receive_customer_payment(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_customer public.customers;
  v_existing public.customer_receipts;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_outlet uuid := nullif(p ->> 'outlet_id', '')::uuid;
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_mode text := p ->> 'mode';
  v_today date := public.ist_today();
  v_date date := coalesce(nullif(p ->> 'receipt_date', '')::date, public.ist_today());
  v_pending boolean;
  v_group boolean := coalesce((p ->> 'group')::boolean, false);
  v_id uuid;
  v_receipt public.customer_receipts;
begin
  select * into v_customer from public.customers where id = nullif(p ->> 'customer_id', '')::uuid;
  if not found
     or not public.has_perm(v_customer.business_id, 'sales.create')
     or v_outlet is null
     or not exists (select 1 from public.outlets o where o.id = v_outlet and o.business_id = v_customer.business_id)
     or not public.can_access_outlet(v_outlet) then
    raise exception 'You are not allowed to take payments here' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'Missing request id';
  end if;

  select * into v_existing from public.customer_receipts where client_uuid = v_client;
  if found then
    if v_existing.customer_id <> v_customer.id then
      raise exception 'This request was already used for another customer';
    end if;
    return jsonb_build_object('receipt_id', v_existing.id, 'receipt_number', v_existing.receipt_number, 'duplicate', true,
      'unapplied_paise', v_existing.unapplied_paise, 'balance_after_paise', v_existing.balance_after_paise,
      'cheque_pending', coalesce(v_existing.cheque_status = 'pending', false));
  end if;

  if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'cheque', 'bank_transfer') then
    raise exception 'Choose how the money was paid';
  end if;
  if v_amount is null or v_amount <= 0 then
    raise exception 'Amount must be more than zero';
  end if;
  if v_amount > 100000000000 then
    raise exception 'Amount is too large';
  end if;
  if v_date > v_today then
    raise exception 'The payment date cannot be in the future';
  end if;
  if v_date < v_today - 366 then
    raise exception 'The payment date is more than a year ago';
  end if;
  v_pending := v_mode = 'cheque' and coalesce((p ->> 'cheque_pending')::boolean, false);

  -- One payment at a time per customer, so two counters never settle the same bill twice.
  perform 1 from public.customers where id = v_customer.id for update;

  v_id := public.khata_insert_receipt(v_customer, v_outlet, v_date, v_mode, v_amount, p ->> 'reference', p ->> 'payer_name',
                                      p ->> 'note', v_client, v_actor, v_pending,
                                      jsonb_build_object('picks', p -> 'picks', 'group', v_group));
  select * into v_receipt from public.customer_receipts where id = v_id;

  perform public.write_audit(v_customer.business_id, v_actor,
    case when v_pending then 'khata.cheque_received' else 'khata.payment_received' end, 'customer_receipts', v_id, null,
    jsonb_build_object('receipt_number', v_receipt.receipt_number, 'customer', v_customer.name, 'amount_paise', v_amount,
                       'mode', v_mode, 'receipt_date', v_date, 'advance_paise', v_receipt.unapplied_paise,
                       'balance_after_paise', v_receipt.balance_after_paise, 'cheque_pending', v_pending, 'group', v_group));

  return jsonb_build_object('receipt_id', v_id, 'receipt_number', v_receipt.receipt_number, 'duplicate', false,
    'unapplied_paise', v_receipt.unapplied_paise, 'balance_after_paise', v_receipt.balance_after_paise,
    'cheque_pending', v_pending);
end;
$$;

-- ── 8. Cheques: cleared, bounced ─────────────────────────────────────────────

-- The cheque cleared: it settles the bills now (the ones picked when it came,
-- then the oldest). Returns {receipt_number, balance_after_paise, advance_paise}.
create or replace function public.clear_khata_cheque(p_receipt_id uuid, p_cleared_on date default null)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_receipt public.customer_receipts;
  v_customer public.customers;
  v_on date := coalesce(p_cleared_on, public.ist_today());
  v_balance bigint;
begin
  select * into v_receipt from public.customer_receipts where id = p_receipt_id;
  if not found or not public.has_perm(v_receipt.business_id, 'khata.manage') then
    raise exception 'Only the owner or a manager can mark a cheque cleared' using errcode = '42501';
  end if;
  perform 1 from public.customers where id = v_receipt.customer_id for update;
  select * into v_receipt from public.customer_receipts where id = p_receipt_id for update;
  if v_receipt.cheque_status is distinct from 'pending' then
    raise exception 'This cheque is already %', case v_receipt.cheque_status when 'cleared' then 'cleared'
                                                                      when 'bounced' then 'marked returned unpaid'
                                                                      else 'counted' end;
  end if;
  if v_on > public.ist_today() or v_on < v_receipt.receipt_date then
    raise exception 'Pick the day the cheque cleared (between % and today)', to_char(v_receipt.receipt_date, 'DD Mon YYYY');
  end if;
  select * into v_customer from public.customers where id = v_receipt.customer_id;

  update public.customer_receipts
  set cheque_status = 'cleared', cheque_cleared_on = v_on, unapplied_paise = amount_paise
  where id = v_receipt.id;
  perform public.khata_allocate_receipt(v_receipt.id, v_actor, v_receipt.pending_allocation -> 'picks',
                                        coalesce((v_receipt.pending_allocation ->> 'group')::boolean, false));
  v_balance := public.khata_balance_of(v_receipt.customer_id);
  update public.customer_receipts set balance_after_paise = v_balance where id = v_receipt.id;
  select * into v_receipt from public.customer_receipts where id = p_receipt_id;

  perform public.write_audit(v_receipt.business_id, v_actor, 'khata.cheque_cleared', 'customer_receipts', v_receipt.id, null,
    jsonb_build_object('receipt_number', v_receipt.receipt_number, 'customer', v_customer.name, 'amount_paise', v_receipt.amount_paise,
                       'reference', v_receipt.reference, 'cleared_on', v_on, 'balance_after_paise', v_balance));
  return jsonb_build_object('receipt_number', v_receipt.receipt_number, 'balance_after_paise', v_balance,
                            'advance_paise', v_receipt.unapplied_paise);
end;
$$;

-- The cheque came back unpaid. p: {bounced_on?, charge_paise?, note?}.
-- A cheque that had been counted gives back every bill and old balance it had
-- settled (they are due again with their own dates). The charge, if any, is a
-- khata entry without GST. Returns {balance_after_paise, reopened: [...], charge_entry_id}.
create or replace function public.bounce_khata_cheque(p_receipt_id uuid, p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_receipt public.customer_receipts;
  v_customer public.customers;
  v_on date := coalesce(nullif(p ->> 'bounced_on', '')::date, public.ist_today());
  v_charge bigint := coalesce(nullif(p ->> 'charge_paise', '')::bigint, 0);
  v_note text := nullif(trim(coalesce(p ->> 'note', '')), '');
  v_alloc public.khata_allocations;
  v_reopened jsonb := '[]'::jsonb;
  v_entry uuid;
  v_label text;
  v_counted boolean;
  v_balance bigint;
begin
  select * into v_receipt from public.customer_receipts where id = p_receipt_id;
  if not found or not public.has_perm(v_receipt.business_id, 'khata.manage') then
    raise exception 'Only the owner or a manager can mark a cheque returned' using errcode = '42501';
  end if;
  if v_receipt.mode <> 'cheque' then
    raise exception 'This payment is not a cheque';
  end if;
  if v_charge < 0 or v_charge > 10000000 then
    raise exception 'Enter a bounce charge between ₹0 and ₹1,00,000';
  end if;
  perform 1 from public.customers where id = v_receipt.customer_id for update;
  select * into v_receipt from public.customer_receipts where id = p_receipt_id for update;
  if v_receipt.cheque_status = 'bounced' then
    raise exception 'This cheque is already marked returned unpaid';
  end if;
  if v_on > public.ist_today() or v_on < v_receipt.receipt_date then
    raise exception 'Pick the day the cheque came back (between % and today)', to_char(v_receipt.receipt_date, 'DD Mon YYYY');
  end if;
  select * into v_customer from public.customers where id = v_receipt.customer_id;
  v_counted := v_receipt.cheque_status is distinct from 'pending';

  -- Undo what it settled (only a cheque that had been counted settled anything).
  for v_alloc in
    select * from public.khata_allocations a
    where a.receipt_id = v_receipt.id and a.reversed_at is null
    order by a.created_at
    for update
  loop
    update public.khata_allocations set reversed_at = now() where id = v_alloc.id;
    if v_alloc.invoice_id is not null then
      update public.sales_invoices set amount_due_paise = least(total_paise, amount_due_paise + v_alloc.amount_paise)
      where id = v_alloc.invoice_id and status = 'posted';
      select i.invoice_number into v_label from public.sales_invoices i where i.id = v_alloc.invoice_id;
    else
      update public.khata_entries set amount_due_paise = least(amount_paise, amount_due_paise + v_alloc.amount_paise)
      where id = v_alloc.entry_id;
      select case when e.kind = 'opening' then 'Opening balance' else coalesce(e.note, 'Khata entry') end
      into v_label from public.khata_entries e where e.id = v_alloc.entry_id;
    end if;
    insert into public.khata_payment_reversals (business_id, receipt_id, allocation_id, sales_payment_id, amount_paise, reason, created_by)
    values (v_receipt.business_id, v_receipt.id, v_alloc.id, v_alloc.sales_payment_id, v_alloc.amount_paise,
            'Cheque returned unpaid', v_actor);
    v_reopened := v_reopened || jsonb_build_object('label', v_label, 'amount_paise', v_alloc.amount_paise,
                                                   'customer_id', coalesce(v_alloc.for_customer_id, v_alloc.customer_id));
  end loop;

  update public.customer_receipts
  set cheque_status = 'bounced', cheque_bounced_on = v_on, unapplied_paise = 0,
      -- A cheque counted before cheque status existed is treated as cleared on the day it came.
      cheque_cleared_on = case when v_counted then coalesce(cheque_cleared_on, receipt_date) else cheque_cleared_on end
  where id = v_receipt.id;

  if v_charge > 0 then
    insert into public.khata_entries (business_id, customer_id, kind, entry_date, amount_paise, amount_due_paise, note, created_by)
    values (v_receipt.business_id, v_receipt.customer_id, 'debit', v_on, v_charge, v_charge,
            left('Cheque bounce charge' || coalesce(' (cheque ' || v_receipt.reference || ')', ''), 300), v_actor)
    returning id into v_entry;
    update public.customer_receipts set bounce_charge_entry_id = v_entry where id = v_receipt.id;
    insert into public.khata_settings (business_id, cheque_bounce_charge_paise, updated_by, updated_at)
    values (v_receipt.business_id, v_charge, v_actor, now())
    on conflict (business_id) do update set cheque_bounce_charge_paise = excluded.cheque_bounce_charge_paise;
  end if;

  -- Money still held as advance (another receipt) now settles the reopened bills.
  perform public.khata_apply_advance(v_receipt.customer_id, v_actor);
  for v_alloc in
    select distinct on (coalesce(a.for_customer_id, a.customer_id)) a.*
    from public.khata_allocations a
    where a.receipt_id = v_receipt.id and a.for_customer_id is not null
  loop
    perform public.khata_apply_advance(v_alloc.for_customer_id, v_actor);
  end loop;
  v_balance := public.khata_balance_of(v_receipt.customer_id);

  perform public.write_audit(v_receipt.business_id, v_actor, 'khata.cheque_bounced', 'customer_receipts', v_receipt.id, null,
    jsonb_build_object('receipt_number', v_receipt.receipt_number, 'customer', v_customer.name, 'amount_paise', v_receipt.amount_paise,
                       'reference', v_receipt.reference, 'bounced_on', v_on, 'was_counted', v_counted,
                       'reopened', v_reopened, 'charge_paise', v_charge, 'note', v_note, 'balance_after_paise', v_balance));
  return jsonb_build_object('balance_after_paise', v_balance, 'reopened', v_reopened, 'charge_entry_id', v_entry,
                            'was_counted', v_counted);
end;
$$;

revoke execute on function public.receive_customer_payment(jsonb) from public, anon, authenticated;
revoke execute on function public.clear_khata_cheque(uuid, date) from public, anon, authenticated;
revoke execute on function public.bounce_khata_cheque(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.receive_customer_payment(jsonb) to authenticated;
grant execute on function public.clear_khata_cheque(uuid, date) to authenticated;
grant execute on function public.bounce_khata_cheque(uuid, jsonb) to authenticated;

-- ── 9. Money not matched yet ─────────────────────────────────────────────────

-- p: {outlet_id, amount_paise, mode?, received_on?, payer_name?, reference?, note?, client_uuid}
create or replace function public.park_unmatched_receipt(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_outlet public.outlets;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_mode text := coalesce(nullif(p ->> 'mode', ''), 'upi');
  v_date date := coalesce(nullif(p ->> 'received_on', '')::date, public.ist_today());
  v_row public.unmatched_receipts;
begin
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'sales.create') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'You are not allowed to take payments here' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'Missing request id';
  end if;
  select * into v_row from public.unmatched_receipts where client_uuid = v_client;
  if found then
    if v_row.business_id <> v_outlet.business_id then
      raise exception 'This request was already used';
    end if;
    return jsonb_build_object('id', v_row.id, 'duplicate', true);
  end if;
  if v_mode not in ('upi', 'bank_transfer', 'cash', 'card', 'cheque') then
    raise exception 'Choose how the money came';
  end if;
  if v_amount is null or v_amount <= 0 or v_amount > 100000000000 then
    raise exception 'Enter the amount received';
  end if;
  if v_date > public.ist_today() or v_date < public.ist_today() - 366 then
    raise exception 'Pick the day the money came (within the last year)';
  end if;
  insert into public.unmatched_receipts (business_id, outlet_id, received_on, mode, amount_paise, payer_name, reference, note,
                                         client_uuid, created_by)
  values (v_outlet.business_id, v_outlet.id, v_date, v_mode, v_amount,
          nullif(left(trim(coalesce(p ->> 'payer_name', '')), 100), ''), nullif(left(trim(coalesce(p ->> 'reference', '')), 100), ''),
          nullif(left(trim(coalesce(p ->> 'note', '')), 300), ''), v_client, v_actor)
  returning * into v_row;
  perform public.write_audit(v_row.business_id, v_actor, 'khata.unmatched_received', 'unmatched_receipts', v_row.id, null,
    jsonb_build_object('amount_paise', v_amount, 'mode', v_mode, 'received_on', v_date, 'payer_name', v_row.payer_name,
                       'reference', v_row.reference));
  return jsonb_build_object('id', v_row.id, 'duplicate', false);
end;
$$;

-- Match parked money to a customer: a receipt dated the day the money came,
-- settling the picked bills, then the oldest. p: {customer_id, picks?, group?, client_uuid}.
create or replace function public.match_unmatched_receipt(p_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_row public.unmatched_receipts;
  v_customer public.customers;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_id uuid;
  v_receipt public.customer_receipts;
begin
  select * into v_row from public.unmatched_receipts where id = p_id;
  if not found or not public.has_perm(v_row.business_id, 'sales.create') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_customer from public.customers where id = nullif(p ->> 'customer_id', '')::uuid and business_id = v_row.business_id;
  if not found then
    raise exception 'Pick the customer this money is from';
  end if;
  if v_client is null then
    raise exception 'Missing request id';
  end if;
  perform 1 from public.customers where id = v_customer.id for update;
  select * into v_row from public.unmatched_receipts where id = p_id for update;
  if v_row.status = 'matched' then
    select * into v_receipt from public.customer_receipts where id = v_row.receipt_id;
    if v_row.matched_customer_id = v_customer.id then
      return jsonb_build_object('receipt_id', v_receipt.id, 'receipt_number', v_receipt.receipt_number, 'duplicate', true,
                                'unapplied_paise', v_receipt.unapplied_paise, 'balance_after_paise', v_receipt.balance_after_paise);
    end if;
    raise exception 'This payment is already matched to another customer';
  end if;
  if v_row.status <> 'open' then
    raise exception 'This payment was marked as not ours';
  end if;

  v_id := public.khata_insert_receipt(v_customer, v_row.outlet_id, v_row.received_on, v_row.mode, v_row.amount_paise,
                                      v_row.reference, v_row.payer_name,
                                      left(concat_ws(' · ', 'Matched from money not matched yet', v_row.note), 300),
                                      v_client, v_actor, false,
                                      jsonb_build_object('picks', p -> 'picks', 'group', coalesce((p ->> 'group')::boolean, false)));
  update public.unmatched_receipts
  set status = 'matched', receipt_id = v_id, matched_customer_id = v_customer.id, closed_by = v_actor, closed_at = now()
  where id = v_row.id;
  select * into v_receipt from public.customer_receipts where id = v_id;
  perform public.write_audit(v_row.business_id, v_actor, 'khata.unmatched_matched', 'unmatched_receipts', v_row.id, null,
    jsonb_build_object('customer', v_customer.name, 'customer_id', v_customer.id, 'amount_paise', v_row.amount_paise,
                       'receipt_number', v_receipt.receipt_number, 'payer_name', v_row.payer_name));
  return jsonb_build_object('receipt_id', v_id, 'receipt_number', v_receipt.receipt_number, 'duplicate', false,
                            'unapplied_paise', v_receipt.unapplied_paise, 'balance_after_paise', v_receipt.balance_after_paise);
end;
$$;

-- Not ours (sent back to the payer, or a test credit): closed with a note.
create or replace function public.close_unmatched_receipt(p_id uuid, p_note text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.unmatched_receipts;
begin
  select * into v_row from public.unmatched_receipts where id = p_id;
  if not found or not public.has_perm(v_row.business_id, 'khata.manage') then
    raise exception 'Only the owner or a manager can close this' using errcode = '42501';
  end if;
  if length(trim(coalesce(p_note, ''))) < 3 then
    raise exception 'Say what happened to this money (at least 3 letters)';
  end if;
  update public.unmatched_receipts
  set status = 'returned', closed_note = left(trim(p_note), 300), closed_by = auth.uid(), closed_at = now()
  where id = p_id;
  perform public.write_audit(v_row.business_id, auth.uid(), 'khata.unmatched_closed', 'unmatched_receipts', v_row.id, null,
    jsonb_build_object('amount_paise', v_row.amount_paise, 'note', trim(p_note)));
end;
$$;

revoke execute on function public.park_unmatched_receipt(jsonb) from public, anon, authenticated;
revoke execute on function public.match_unmatched_receipt(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.close_unmatched_receipt(uuid, text) from public, anon, authenticated;
grant execute on function public.park_unmatched_receipt(jsonb) to authenticated;
grant execute on function public.match_unmatched_receipt(uuid, jsonb) to authenticated;
grant execute on function public.close_unmatched_receipt(uuid, text) to authenticated;

-- ── 10. Customer groups ──────────────────────────────────────────────────────

-- p: {id?, name, head_customer_id, member_ids: [uuid]} (the head is always a member).
-- Returns the group id.
create or replace function public.save_customer_group(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_head public.customers;
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_name text := nullif(trim(coalesce(p ->> 'name', '')), '');
  v_member uuid;
  v_other text;
begin
  select * into v_head from public.customers where id = nullif(p ->> 'head_customer_id', '')::uuid;
  if not found or not public.has_perm(v_head.business_id, 'customers.manage') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_name is null or length(v_name) > 100 then
    raise exception 'Give the group a name';
  end if;
  if jsonb_typeof(coalesce(p -> 'member_ids', '[]'::jsonb)) <> 'array' or jsonb_array_length(coalesce(p -> 'member_ids', '[]'::jsonb)) > 50 then
    raise exception 'A group can have at most 50 members';
  end if;
  if v_id is null then
    insert into public.customer_groups (business_id, name, head_customer_id, created_by)
    values (v_head.business_id, v_name, v_head.id, v_actor) returning id into v_id;
  else
    if not exists (select 1 from public.customer_groups g where g.id = v_id and g.business_id = v_head.business_id) then
      raise exception 'Group not found';
    end if;
    update public.customer_groups set name = v_name, head_customer_id = v_head.id where id = v_id;
    delete from public.customer_group_members where group_id = v_id;
  end if;
  for v_member in
    select distinct x::uuid from (
      select v_head.id::text as x
      union all
      select jsonb_array_elements_text(coalesce(p -> 'member_ids', '[]'::jsonb))
    ) s
  loop
    select g.name into v_other from public.customer_group_members m join public.customer_groups g on g.id = m.group_id
    where m.customer_id = v_member and m.group_id <> v_id;
    if v_other is not null then
      raise exception '% is already in the group %', (select c.name from public.customers c where c.id = v_member), v_other;
    end if;
    insert into public.customer_group_members (group_id, customer_id, business_id, added_by)
    values (v_id, v_member, v_head.business_id, v_actor);
  end loop;
  perform public.write_audit(v_head.business_id, v_actor, 'khata.group_saved', 'customer_groups', v_id, null,
    jsonb_build_object('name', v_name, 'head', v_head.name, 'members', p -> 'member_ids'));
  return v_id;
end;
$$;

create or replace function public.delete_customer_group(p_group_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_group public.customer_groups;
begin
  select * into v_group from public.customer_groups where id = p_group_id;
  if not found or not public.has_perm(v_group.business_id, 'customers.manage') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  delete from public.customer_groups where id = p_group_id;
  perform public.write_audit(v_group.business_id, auth.uid(), 'khata.group_deleted', 'customer_groups', p_group_id, null,
    jsonb_build_object('name', v_group.name));
end;
$$;

-- Advance held by any member settles the group's unpaid bills (each member's
-- own first, then the group's oldest). Returns the amount set.
create or replace function public.khata_apply_group_advance(p_group_id uuid)
returns bigint
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_group public.customer_groups;
  v_before bigint;
  v_after bigint;
  v_receipt record;
begin
  select * into v_group from public.customer_groups where id = p_group_id;
  if not found or not public.has_perm(v_group.business_id, 'sales.create') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  perform 1 from public.customers c join public.customer_group_members m on m.customer_id = c.id
  where m.group_id = p_group_id order by c.id for update of c;
  select coalesce(sum(r.unapplied_paise), 0) into v_before
  from public.customer_receipts r join public.customer_group_members m on m.customer_id = r.customer_id
  where m.group_id = p_group_id and r.unapplied_paise > 0;
  for v_receipt in
    select r.id from public.customer_receipts r join public.customer_group_members m on m.customer_id = r.customer_id
    where m.group_id = p_group_id and r.unapplied_paise > 0
    order by r.receipt_date, r.created_at, r.id
  loop
    perform public.khata_allocate_receipt(v_receipt.id, v_actor, null, true);
  end loop;
  select coalesce(sum(r.unapplied_paise), 0) into v_after
  from public.customer_receipts r join public.customer_group_members m on m.customer_id = r.customer_id
  where m.group_id = p_group_id and r.unapplied_paise > 0;
  if v_before > v_after then
    perform public.write_audit(v_group.business_id, v_actor, 'khata.group_advance_used', 'customer_groups', p_group_id, null,
      jsonb_build_object('name', v_group.name, 'amount_paise', v_before - v_after));
  end if;
  return v_before - v_after;
end;
$$;

revoke execute on function public.save_customer_group(jsonb) from public, anon, authenticated;
revoke execute on function public.delete_customer_group(uuid) from public, anon, authenticated;
revoke execute on function public.khata_apply_group_advance(uuid) from public, anon, authenticated;
grant execute on function public.save_customer_group(jsonb) to authenticated;
grant execute on function public.delete_customer_group(uuid) to authenticated;
grant execute on function public.khata_apply_group_advance(uuid) to authenticated;

-- ── 11. Disputes ─────────────────────────────────────────────────────────────

-- p: {customer_id, kind ('invoice'|'opening'|'debit'), id, amount_paise?, reason}. Returns the dispute id.
create or replace function public.open_khata_dispute(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_customer public.customers;
  v_kind text := p ->> 'kind';
  v_target uuid := nullif(p ->> 'id', '')::uuid;
  v_due bigint;
  v_label text;
  v_amount bigint;
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_id uuid;
begin
  select * into v_customer from public.customers where id = nullif(p ->> 'customer_id', '')::uuid;
  if not found or not public.has_perm(v_customer.business_id, 'khata.manage') then
    raise exception 'Only the owner or a manager can mark a dispute' using errcode = '42501';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Write what the dispute is about (at least 3 letters)';
  end if;
  if v_kind = 'invoice' then
    select i.amount_due_paise, i.invoice_number into v_due, v_label from public.sales_invoices i
    where i.id = v_target and i.customer_id = v_customer.id and i.status = 'posted';
  elsif v_kind in ('opening', 'debit') then
    select e.amount_due_paise, case when e.kind = 'opening' then 'Opening balance' else coalesce(e.note, 'Khata entry') end
    into v_due, v_label from public.khata_entries e
    where e.id = v_target and e.customer_id = v_customer.id and e.kind in ('opening', 'debit');
  end if;
  if v_due is null then
    raise exception 'This item is not on this customer''s khata';
  end if;
  if v_due <= 0 then
    raise exception 'Nothing is due on %', v_label;
  end if;
  v_amount := coalesce(nullif(p ->> 'amount_paise', '')::bigint, v_due);
  if v_amount <= 0 or v_amount > v_due then
    raise exception 'The disputed amount must be between ₹0.01 and %', public.khata_rupees(v_due);
  end if;
  if exists (select 1 from public.khata_disputes d where d.status = 'open' and (d.invoice_id = v_target or d.entry_id = v_target)) then
    raise exception '% is already marked as disputed', v_label;
  end if;
  insert into public.khata_disputes (business_id, customer_id, invoice_id, entry_id, amount_paise, reason, created_by)
  values (v_customer.business_id, v_customer.id, case when v_kind = 'invoice' then v_target end,
          case when v_kind <> 'invoice' then v_target end, v_amount, v_reason, v_actor)
  returning id into v_id;
  perform public.write_audit(v_customer.business_id, v_actor, 'khata.dispute_opened', 'khata_disputes', v_id, null,
    jsonb_build_object('customer', v_customer.name, 'item', v_label, 'amount_paise', v_amount, 'reason', v_reason));
  return v_id;
end;
$$;

create or replace function public.resolve_khata_dispute(p_id uuid, p_resolution text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_dispute public.khata_disputes;
begin
  select * into v_dispute from public.khata_disputes where id = p_id;
  if not found or not public.has_perm(v_dispute.business_id, 'khata.manage') then
    raise exception 'Only the owner or a manager can close a dispute' using errcode = '42501';
  end if;
  if v_dispute.status <> 'open' then
    raise exception 'This dispute is already closed';
  end if;
  update public.khata_disputes
  set status = 'resolved', resolution = nullif(left(trim(coalesce(p_resolution, '')), 300), ''), resolved_by = auth.uid(), resolved_at = now()
  where id = p_id;
  perform public.write_audit(v_dispute.business_id, auth.uid(), 'khata.dispute_resolved', 'khata_disputes', p_id, null,
    jsonb_build_object('amount_paise', v_dispute.amount_paise, 'resolution', p_resolution));
  -- An advance held back while the item was disputed may settle it now.
  perform public.khata_apply_advance(v_dispute.customer_id, auth.uid());
end;
$$;

revoke execute on function public.open_khata_dispute(jsonb) from public, anon, authenticated;
revoke execute on function public.resolve_khata_dispute(uuid, text) from public, anon, authenticated;
grant execute on function public.open_khata_dispute(jsonb) to authenticated;
grant execute on function public.resolve_khata_dispute(uuid, text) to authenticated;

-- ── 12. Bills moved to another customer (seam for the corrections work) ─────
-- The corrections work cancels the wrong bill and issues the new one; then it
-- calls khata_record_bill_move (from SQL, as the actor) or khata_note_bill_moved
-- (from the app), or puts meta.replaces_invoice_id on the new bill. Money that
-- khata receipts had set against the old bill goes back to the first customer's
-- account when it is cancelled (khata_on_invoice_cancelled), and their
-- statement shows the bill and "moved to another customer" on the day it moved.

create or replace function public.khata_record_bill_move(p_from_invoice uuid, p_to_invoice uuid, p_actor uuid, p_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_from public.sales_invoices;
  v_to public.sales_invoices;
  v_id uuid;
begin
  select * into v_from from public.sales_invoices where id = p_from_invoice;
  if not found then
    raise exception 'Bill not found';
  end if;
  if p_to_invoice is not null then
    select * into v_to from public.sales_invoices where id = p_to_invoice;
    if not found or v_to.business_id <> v_from.business_id or v_to.id = v_from.id then
      raise exception 'The new bill must be another bill of the same business';
    end if;
  end if;
  insert into public.khata_bill_moves (business_id, from_invoice_id, to_invoice_id, from_customer_id, to_customer_id, reason, moved_by)
  values (v_from.business_id, v_from.id, v_to.id, v_from.customer_id, v_to.customer_id,
          nullif(left(trim(coalesce(p_reason, '')), 300), ''), p_actor)
  on conflict (from_invoice_id) do nothing
  returning id into v_id;
  if v_id is null then
    select id into v_id from public.khata_bill_moves where from_invoice_id = v_from.id;
  else
    perform public.write_audit(v_from.business_id, p_actor, 'khata.bill_moved', 'sales_invoices', v_from.id, null,
      jsonb_build_object('from_invoice', v_from.invoice_number, 'to_invoice', v_to.invoice_number,
                         'from_customer_id', v_from.customer_id, 'to_customer_id', v_to.customer_id, 'reason', p_reason));
  end if;
  return v_id;
end;
$$;

create or replace function public.khata_note_bill_moved(p_from_invoice uuid, p_to_invoice uuid, p_reason text)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business uuid;
begin
  select i.business_id into v_business from public.sales_invoices i where i.id = p_from_invoice;
  if v_business is null or not public.has_perm(v_business, 'sales.cancel') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return public.khata_record_bill_move(p_from_invoice, p_to_invoice, auth.uid(), p_reason);
end;
$$;

-- A new bill carrying meta.replaces_invoice_id records the move by itself.
create or replace function public.khata_on_invoice_replaces()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old uuid;
begin
  begin
    v_old := nullif(new.meta ->> 'replaces_invoice_id', '')::uuid;
  exception when others then
    return null;
  end;
  if v_old is not null and exists (select 1 from public.sales_invoices i where i.id = v_old and i.business_id = new.business_id) then
    perform public.khata_record_bill_move(v_old, new.id, new.created_by, new.meta ->> 'move_reason');
  end if;
  return null;
end;
$$;

create trigger sales_invoices_khata_replaces after insert on public.sales_invoices
  for each row when (new.meta is not null and new.meta ? 'replaces_invoice_id')
  execute function public.khata_on_invoice_replaces();

-- What the first customer is told: their entry was posted by mistake and removed.
create or replace function public.khata_bill_move_notice(p_from_invoice uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_move public.khata_bill_moves;
  v_from public.sales_invoices;
  v_customer public.customers;
  v_counter bigint;
begin
  select * into v_from from public.sales_invoices where id = p_from_invoice;
  if not found or not public.has_perm(v_from.business_id, 'customers.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_move from public.khata_bill_moves where from_invoice_id = p_from_invoice;
  select * into v_customer from public.customers where id = v_from.customer_id;
  select coalesce(sum(sp.amount_paise), 0) into v_counter from public.sales_payments sp
  where sp.invoice_id = v_from.id and not sp.is_collection and sp.mode not in ('credit', 'store_credit');
  return jsonb_build_object(
    'moved', v_move.id is not null,
    'cancelled', v_from.status = 'cancelled',
    'customer', case when v_customer.id is null then null
                     else jsonb_build_object('id', v_customer.id, 'name', v_customer.name, 'phone', v_customer.phone) end,
    'invoice_number', v_from.invoice_number,
    'invoice_date', v_from.invoice_date,
    'khata_paise', greatest(v_from.total_paise - v_counter, 0),
    'moved_on', coalesce((v_move.moved_at at time zone 'Asia/Kolkata')::date, (v_from.cancelled_at at time zone 'Asia/Kolkata')::date),
    'to_invoice_number', (select i.invoice_number from public.sales_invoices i where i.id = v_move.to_invoice_id),
    'reason', coalesce(v_move.reason, v_from.cancel_reason),
    'balance_now_paise', case when v_customer.id is null then null else public.khata_balance_of(v_customer.id) end);
end;
$$;

revoke execute on function public.khata_record_bill_move(uuid, uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.khata_note_bill_moved(uuid, uuid, text) from public, anon, authenticated;
revoke execute on function public.khata_on_invoice_replaces() from public, anon, authenticated;
revoke execute on function public.khata_bill_move_notice(uuid) from public, anon, authenticated;
grant execute on function public.khata_note_bill_moved(uuid, uuid, text) to authenticated;
grant execute on function public.khata_bill_move_notice(uuid) to authenticated;
grant execute on function public.khata_record_bill_move(uuid, uuid, uuid, text) to service_role;

-- ── 13. Credit limit: every bill over it is logged ───────────────────────────

-- Same rules as 20261219120000: refused when the business blocks bills over the
-- limit, unless the person billing has khata.manage or a manager approved it on
-- the spot. New: a bill that goes over is written to the audit log in every
-- case (warning only, owner/manager, manager PIN, offline), and the refusal
-- shows rupees with commas.
create or replace function public.khata_check_credit_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit bigint;
  v_balance bigint;
  v_after bigint;
  v_block boolean;
  v_how text;
begin
  select k.credit_limit_paise into v_limit from public.customer_khata k where k.customer_id = new.customer_id;
  if v_limit is null then
    return new;
  end if;
  v_balance := public.khata_balance_of(new.customer_id);
  v_after := v_balance + new.amount_due_paise;
  if v_after <= v_limit then
    return new;
  end if;
  v_block := coalesce((select s.block_over_limit from public.khata_settings s where s.business_id = new.business_id), false);
  if new.source = 'pos_offline' then
    v_how := 'offline';
  elsif not v_block then
    v_how := 'warning_only';
  elsif public.has_perm_for(new.created_by, new.business_id, 'khata.manage') then
    v_how := 'owner_or_manager';
  elsif public.khata_credit_override_ok(new.business_id, new.customer_id, new.created_by, new.client_uuid, v_after) then
    v_how := 'manager_pin';
  else
    raise exception 'This bill takes the khata to % (limit %). Take more of it now, or ask the owner or a manager to approve it.',
      public.khata_rupees(v_after), public.khata_rupees(v_limit)
      using errcode = 'P0001', hint = 'credit_limit_exceeded';
  end if;
  perform public.write_audit(new.business_id, new.created_by, 'khata.over_limit', 'sales_invoices', new.id, null,
    jsonb_build_object('customer_id', new.customer_id,
                       'customer', (select c.name from public.customers c where c.id = new.customer_id),
                       'invoice_number', new.invoice_number, 'balance_before_paise', v_balance, 'after_paise', v_after,
                       'limit_paise', v_limit, 'over_by_paise', v_after - v_limit, 'allowed_by', v_how));
  return new;
end;
$$;

revoke execute on function public.khata_check_credit_limit() from public, anon, authenticated;

-- ── 14. Statement ────────────────────────────────────────────────────────────
-- Same rows as 20261219120300, plus:
--   cheque_pending     a cheque not cleared (or returned before it cleared): no money, pending_paise
--   receipt            a cheque counts on the day it cleared
--   cheque_bounced     a returned cheque; debit = the amount when it had been counted
--   paid_for_member    this customer's payment settled another group member's item (debit)
--   paid_by_member     another group member's payment settled this customer's item (credit)
--   bill_moved         a bill moved to another customer, on the day it moved (credit)
-- and extra keys on rows: dispute {amount_paise, reason}, bought_by, moved_from,
-- cheque {status, received_on, cleared_on, bounced_on}.

create or replace function public.khata_statement_data(p_customer_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_customer public.customers;
  v_opening bigint;
  v_rows jsonb;
  v_debit bigint;
  v_credit bigint;
begin
  select * into v_customer from public.customers where id = p_customer_id;
  if not found then
    return null;
  end if;

  with ev as (
    select e.entry_date as d, e.created_at as ts, e.kind as kind, e.id as id, null::text as ref, e.note as note,
           case when e.kind = 'credit' then 0 else e.amount_paise end::bigint as debit,
           case when e.kind = 'credit' then e.amount_paise else 0 end::bigint as credit,
           null::text as modes, null::text as against, null::bigint as taxable, null::bigint as tax, null::jsonb as settles,
           jsonb_strip_nulls(jsonb_build_object('dispute', (
             select jsonb_build_object('amount_paise', least(dp.amount_paise, e.amount_due_paise), 'reason', dp.reason)
             from public.khata_disputes dp where dp.entry_id = e.id and dp.status = 'open' limit 1))) as extra
    from public.khata_entries e
    where e.customer_id = p_customer_id
    union all
    -- A bill (posted, or cancelled because it moved to another customer).
    select i.invoice_date,
           i.created_at + case when exists (select 1 from public.exchanges nx where nx.new_invoice_id = i.id)
                               then interval '2 microseconds' else interval '0' end,
           'bill', i.id, i.invoice_number, null,
           i.total_paise, coalesce(pc.paid, 0)::bigint, pc.modes, null,
           i.taxable_paise, (i.cgst_paise + i.sgst_paise + i.igst_paise + i.cess_paise)::bigint, null,
           jsonb_strip_nulls(jsonb_build_object(
             'dispute', (select jsonb_build_object('amount_paise', least(dp.amount_paise, i.amount_due_paise), 'reason', dp.reason)
                         from public.khata_disputes dp where dp.invoice_id = i.id and dp.status = 'open' limit 1),
             'bought_by', nullif(left(trim(coalesce(i.meta ->> 'bought_by', '')), 100), ''),
             'moved_from', (select fi.invoice_number from public.khata_bill_moves mv
                            join public.sales_invoices fi on fi.id = mv.from_invoice_id
                            where mv.to_invoice_id = i.id limit 1),
             'moved', case when i.status = 'cancelled' then true end))
    from public.sales_invoices i
    left join lateral (
      select sum(sp.amount_paise) as paid, string_agg(distinct sp.mode, ',') as modes
      from public.sales_payments sp
      where sp.invoice_id = i.id and not sp.is_collection and sp.mode not in ('credit', 'store_credit')
    ) pc on true
    where i.customer_id = p_customer_id
      and (i.status = 'posted'
           or (i.status = 'cancelled' and exists (select 1 from public.khata_bill_moves mv where mv.from_invoice_id = i.id)))
    union all
    -- The day a bill moved away: what it had put on this khata comes off.
    select coalesce((mv.moved_at at time zone 'Asia/Kolkata')::date, (i.cancelled_at at time zone 'Asia/Kolkata')::date),
           greatest(coalesce(i.cancelled_at, mv.moved_at), mv.moved_at),
           'bill_moved', mv.id, i.invoice_number, coalesce(mv.reason, i.cancel_reason),
           0::bigint, greatest(i.total_paise - coalesce(pc.paid, 0), 0)::bigint, null,
           (select c.name from public.customers c where c.id = mv.to_customer_id),
           null, null, null,
           jsonb_strip_nulls(jsonb_build_object('moved_to', (select ti.invoice_number from public.sales_invoices ti where ti.id = mv.to_invoice_id)))
    from public.khata_bill_moves mv
    join public.sales_invoices i on i.id = mv.from_invoice_id
    left join lateral (
      select sum(sp.amount_paise) as paid
      from public.sales_payments sp
      where sp.invoice_id = i.id and not sp.is_collection and sp.mode not in ('credit', 'store_credit')
    ) pc on true
    where i.customer_id = p_customer_id and i.status = 'cancelled'
    union all
    select c.credit_note_date, c.created_at, 'return', c.id, c.credit_note_number, c.reason,
           case when x.id is null then c.refund_paise
                when x.refund_mode is not null then x.refund_paise else 0 end::bigint,
           c.total_paise,
           case when x.id is null then c.refund_mode else x.refund_mode end, i.invoice_number,
           -c.taxable_paise, -(c.cgst_paise + c.sgst_paise + c.igst_paise + c.cess_paise)::bigint, null, null::jsonb
    from public.credit_notes c
    join public.sales_invoices i on i.id = c.invoice_id
    left join public.exchanges x on x.credit_note_id = c.id
    where i.customer_id = p_customer_id and i.status = 'posted'
    union all
    select c.credit_note_date, c.created_at + interval '1 microsecond', 'store_credit', c.id,
           coalesce(sc.code, c.credit_note_number),
           concat_ws(' · ',
             case when x.applied_paise > 0 then 'Used on bill ' || coalesce(ni.invoice_number, '') end,
             case when x.kept_paise > 0 then 'Kept as store credit' end),
           (x.applied_paise + x.kept_paise)::bigint, 0::bigint, null, i.invoice_number, null, null, null, null::jsonb
    from public.exchanges x
    join public.credit_notes c on c.id = x.credit_note_id
    join public.sales_invoices i on i.id = c.invoice_id
    left join public.store_credits sc on sc.credit_note_id = c.id
    left join public.sales_invoices ni on ni.id = x.new_invoice_id
    where i.customer_id = p_customer_id and i.status = 'posted' and x.applied_paise + x.kept_paise > 0
    union all
    select i.invoice_date, sp.created_at + interval '3 microseconds', 'store_credit_used', sp.id, sp.reference, null,
           0::bigint, sp.amount_paise, null, i.invoice_number, null, null, null, null::jsonb
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    where i.customer_id = p_customer_id and i.status = 'posted' and sp.mode = 'store_credit' and not sp.is_collection
    union all
    select sp.received_on, sp.created_at, 'bill_payment', sp.id, sp.reference, null,
           0, sp.amount_paise, sp.mode, i.invoice_number, null, null, null, null::jsonb
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    where i.customer_id = p_customer_id and i.status = 'posted' and sp.is_collection
      and not exists (select 1 from public.khata_allocations a where a.sales_payment_id = sp.id)
    union all
    -- A receipt that counted (not a cheque, a cleared cheque on the day it cleared, or an old cheque).
    select coalesce(r.cheque_cleared_on, r.receipt_date), r.created_at, 'receipt', r.id, r.receipt_number, r.note,
           0, r.amount_paise, r.mode, r.payer_name, null, null,
           (select coalesce(jsonb_agg(jsonb_build_object(
                     'label', coalesce(si.invoice_number, case when en.kind = 'opening' then 'Opening balance' else coalesce(en.note, 'Khata entry') end)
                              || case when a.for_customer_id is not null
                                      then ' (' || coalesce((select fc.name from public.customers fc where fc.id = a.for_customer_id), '') || ')'
                                      else '' end,
                     'amount_paise', a.amount_paise) order by a.created_at), '[]'::jsonb)
            from public.khata_allocations a
            left join public.sales_invoices si on si.id = a.invoice_id
            left join public.khata_entries en on en.id = a.entry_id
            where a.receipt_id = r.id and a.reversed_at is null),
           case when r.mode = 'cheque' then jsonb_build_object('cheque', jsonb_strip_nulls(jsonb_build_object(
             'status', coalesce(r.cheque_status, 'counted'), 'reference', r.reference, 'received_on', r.receipt_date,
             'cleared_on', r.cheque_cleared_on, 'bounced_on', r.cheque_bounced_on))) end
    from public.customer_receipts r
    where r.customer_id = p_customer_id
      and (r.cheque_status is null or r.cheque_cleared_on is not null)
    union all
    -- A cheque that has not counted: shown, no money.
    select r.receipt_date, r.created_at, 'cheque_pending', r.id, r.receipt_number, r.note,
           0, 0, r.mode, r.payer_name, null, null, null,
           jsonb_build_object('pending_paise', case when r.cheque_status = 'pending' then r.amount_paise else 0 end,
                              'cheque', jsonb_strip_nulls(jsonb_build_object(
                                'status', r.cheque_status, 'reference', r.reference, 'received_on', r.receipt_date,
                                'bounced_on', r.cheque_bounced_on, 'amount_paise', r.amount_paise)))
    from public.customer_receipts r
    where r.customer_id = p_customer_id and r.cheque_status in ('pending', 'bounced') and r.cheque_cleared_on is null
    union all
    -- A cheque returned unpaid, on the day it came back.
    select r.cheque_bounced_on, r.created_at + (r.cheque_bounced_on - r.receipt_date) * interval '1 day' + interval '4 microseconds',
           'cheque_bounced', r.id, r.receipt_number, r.reference,
           case when r.cheque_cleared_on is not null then r.amount_paise else 0 end::bigint, 0, r.mode, null, null, null, null,
           jsonb_build_object('cheque', jsonb_strip_nulls(jsonb_build_object(
             'status', 'bounced', 'reference', r.reference, 'received_on', r.receipt_date, 'bounced_on', r.cheque_bounced_on,
             'amount_paise', r.amount_paise, 'was_counted', r.cheque_cleared_on is not null)))
    from public.customer_receipts r
    where r.customer_id = p_customer_id and r.cheque_status = 'bounced'
    union all
    -- This customer's payment settled another group member's item.
    select coalesce(r.cheque_cleared_on, r.receipt_date), r.created_at + interval '5 microseconds', 'paid_for_member', a.id,
           coalesce(si.invoice_number, case when en.kind = 'opening' then 'Opening balance' else coalesce(en.note, 'Khata entry') end),
           null, a.amount_paise, 0, null, fc.name, null, null, null,
           jsonb_build_object('member_id', a.for_customer_id, 'receipt', r.receipt_number)
    from public.khata_allocations a
    join public.customer_receipts r on r.id = a.receipt_id
    join public.customers fc on fc.id = a.for_customer_id
    left join public.sales_invoices si on si.id = a.invoice_id
    left join public.khata_entries en on en.id = a.entry_id
    where a.customer_id = p_customer_id and a.for_customer_id is not null and a.reversed_at is null
    union all
    -- Another group member's payment settled this customer's item.
    select coalesce(r.cheque_cleared_on, r.receipt_date), r.created_at + interval '6 microseconds', 'paid_by_member', a.id,
           r.receipt_number,
           coalesce(si.invoice_number, case when en.kind = 'opening' then 'Opening balance' else coalesce(en.note, 'Khata entry') end),
           0, a.amount_paise, r.mode, pc.name, null, null, null,
           jsonb_build_object('member_id', a.customer_id)
    from public.khata_allocations a
    join public.customer_receipts r on r.id = a.receipt_id
    join public.customers pc on pc.id = a.customer_id
    left join public.sales_invoices si on si.id = a.invoice_id
    left join public.khata_entries en on en.id = a.entry_id
    where a.for_customer_id = p_customer_id and a.reversed_at is null
  ),
  prior as (
    select coalesce(sum(debit - credit), 0)::bigint as opening from ev where d < p_from
  ),
  inside as (
    select ev.*, row_number() over (order by d, ts, id) as n,
           sum(debit - credit) over (order by d, ts, id rows between unbounded preceding and current row) as running
    from ev
    where d >= p_from and d <= p_to
  )
  select b.opening,
         coalesce((select jsonb_agg(jsonb_build_object(
                    'date', p.d, 'kind', p.kind, 'id', p.id, 'ref', p.ref, 'note', p.note,
                    'debit_paise', p.debit, 'credit_paise', p.credit, 'balance_paise', b.opening + p.running,
                    'modes', p.modes, 'against', p.against, 'taxable_paise', p.taxable, 'tax_paise', p.tax,
                    'settles', p.settles) || coalesce(p.extra, '{}'::jsonb) order by p.n) from inside p), '[]'::jsonb),
         coalesce((select sum(debit) from inside), 0)::bigint,
         coalesce((select sum(credit) from inside), 0)::bigint
  into v_opening, v_rows, v_debit, v_credit
  from prior b;

  return jsonb_build_object(
    'customer', jsonb_build_object('id', v_customer.id, 'name', v_customer.name, 'phone', v_customer.phone,
                                   'gstin', v_customer.gstin,
                                   'address', nullif(concat_ws(', ', v_customer.address_line1, v_customer.address_line2,
                                                              v_customer.city, v_customer.pincode), '')),
    'from', p_from, 'to', p_to,
    'opening_paise', v_opening,
    'debit_paise', v_debit,
    'credit_paise', v_credit,
    'closing_paise', v_opening + v_debit - v_credit,
    'balance_now_paise', public.khata_balance_of(p_customer_id),
    'pending_cheque_paise', coalesce((select sum(r.amount_paise) from public.customer_receipts r
                                      where r.customer_id = p_customer_id and r.cheque_status = 'pending'), 0),
    'rows', v_rows);
end;
$$;

revoke execute on function public.khata_statement_data(uuid, date, date) from public, anon, authenticated;

-- ── 15. Summary (customer page, POS, receive dialog) ─────────────────────────
-- Same keys as 20261219020100, plus: open_items[].disputed_paise,
-- pending_cheques, pending_cheque_paise, bounced_cheques (last 180 days),
-- disputes, disputed_paise, group (with members and their balances),
-- group_open_items (other members' unpaid items), cheque_bounce_charge_paise.
create or replace function public.khata_customer_summary(p_customer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_customer public.customers;
  v_opening public.khata_entries;
  v_group public.customer_groups;
begin
  select * into v_customer from public.customers where id = p_customer_id;
  if not found
     or not (public.has_perm(v_customer.business_id, 'customers.view') or public.has_perm(v_customer.business_id, 'sales.create')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_opening from public.khata_entries where customer_id = p_customer_id and kind = 'opening';
  select g.* into v_group from public.customer_groups g join public.customer_group_members m on m.group_id = g.id
  where m.customer_id = p_customer_id;
  return jsonb_build_object(
    'customer_id', v_customer.id,
    'name', v_customer.name,
    'phone', v_customer.phone,
    'balance_paise', public.khata_balance_of(p_customer_id),
    'advance_paise', coalesce((select sum(r.unapplied_paise) from public.customer_receipts r
                               where r.customer_id = p_customer_id and r.unapplied_paise > 0), 0),
    'credit_limit_paise', (select k.credit_limit_paise from public.customer_khata k where k.customer_id = p_customer_id),
    'block_over_limit', coalesce((select s.block_over_limit from public.khata_settings s where s.business_id = v_customer.business_id), false),
    'cheque_bounce_charge_paise', (select s.cheque_bounce_charge_paise from public.khata_settings s where s.business_id = v_customer.business_id),
    'opening', case when v_opening.id is null then null
                    else jsonb_build_object('id', v_opening.id, 'amount_paise', v_opening.amount_paise,
                                            'date', v_opening.entry_date, 'note', v_opening.note) end,
    'last_receipt', (select jsonb_build_object('id', r.id, 'number', r.receipt_number, 'date', r.receipt_date,
                                               'amount_paise', r.amount_paise, 'mode', r.mode)
                     from public.customer_receipts r
                     where r.customer_id = p_customer_id and (r.cheque_status is null or r.cheque_status = 'cleared')
                     order by r.receipt_date desc, r.created_at desc limit 1),
    'open_items', coalesce((select jsonb_agg(jsonb_build_object('kind', o.kind, 'id', o.id, 'date', o.item_date, 'label', o.label,
                                                               'amount_paise', o.amount_paise, 'due_paise', o.due_paise,
                                                               'disputed_paise', public.khata_disputed_of(o.kind, o.id)))
                            from (select * from public.khata_open_items(p_customer_id) limit 200) o), '[]'::jsonb),
    'pending_cheques', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'number', r.receipt_number, 'date', r.receipt_date,
                                                                    'amount_paise', r.amount_paise, 'reference', r.reference)
                                                  order by r.receipt_date, r.created_at)
                                 from public.customer_receipts r
                                 where r.customer_id = p_customer_id and r.cheque_status = 'pending'), '[]'::jsonb),
    'pending_cheque_paise', coalesce((select sum(r.amount_paise) from public.customer_receipts r
                                      where r.customer_id = p_customer_id and r.cheque_status = 'pending'), 0),
    'bounced_cheques', coalesce((select jsonb_agg(jsonb_build_object('id', r.id, 'number', r.receipt_number,
                                                                    'bounced_on', r.cheque_bounced_on, 'amount_paise', r.amount_paise,
                                                                    'reference', r.reference)
                                                  order by r.cheque_bounced_on desc)
                                 from public.customer_receipts r
                                 where r.customer_id = p_customer_id and r.cheque_status = 'bounced'
                                   and r.cheque_bounced_on >= public.ist_today() - 180), '[]'::jsonb),
    'disputes', coalesce((select jsonb_agg(jsonb_build_object(
                              'id', d.id, 'kind', case when d.invoice_id is not null then 'invoice' else e.kind end,
                              'item_id', coalesce(d.invoice_id, d.entry_id),
                              'label', coalesce(i.invoice_number, case when e.kind = 'opening' then 'Opening balance' else coalesce(e.note, 'Khata entry') end),
                              'date', coalesce(i.invoice_date, e.entry_date),
                              'amount_paise', least(d.amount_paise, coalesce(i.amount_due_paise, e.amount_due_paise)),
                              'reason', d.reason, 'opened_at', d.created_at) order by d.created_at)
                          from public.khata_disputes d
                          left join public.sales_invoices i on i.id = d.invoice_id
                          left join public.khata_entries e on e.id = d.entry_id
                          where d.customer_id = p_customer_id and d.status = 'open'), '[]'::jsonb),
    'disputed_paise', coalesce((select sum(public.khata_disputed_of(case when d.invoice_id is not null then 'invoice' else 'debit' end,
                                                                    coalesce(d.invoice_id, d.entry_id)))
                                from public.khata_disputes d where d.customer_id = p_customer_id and d.status = 'open'), 0),
    'group', case when v_group.id is null then null else jsonb_build_object(
               'id', v_group.id, 'name', v_group.name, 'head_customer_id', v_group.head_customer_id,
               'members', (select jsonb_agg(jsonb_build_object('id', c.id, 'name', c.name, 'gstin', c.gstin,
                                                              'balance_paise', public.khata_balance_of(c.id))
                                            order by (c.id = v_group.head_customer_id) desc, c.name)
                           from public.customer_group_members m join public.customers c on c.id = m.customer_id
                           where m.group_id = v_group.id)) end,
    'group_open_items', case when v_group.id is null then '[]'::jsonb else coalesce((
      select jsonb_agg(jsonb_build_object('kind', x.kind, 'id', x.id, 'date', x.item_date, 'label', x.label,
                                          'amount_paise', x.amount_paise, 'due_paise', x.due_paise,
                                          'disputed_paise', public.khata_disputed_of(x.kind, x.id),
                                          'customer_id', x.customer_id, 'customer_name', x.customer_name)
                       order by x.item_date, x.created_at)
      from (
        select o.*, c.id as customer_id, c.name as customer_name
        from public.customer_group_members m
        join public.customers c on c.id = m.customer_id
        cross join lateral public.khata_open_items(c.id) o
        where m.group_id = v_group.id and c.id <> p_customer_id
        limit 200
      ) x), '[]'::jsonb) end
  );
end;
$$;

-- Flags for "who owes me" (one row per customer that has any): cheques not
-- cleared, cheques returned in the last 180 days, disputed amounts, group.
create or replace function public.khata_dues_flags(p_business_id uuid)
returns table (
  customer_id uuid, pending_cheque_paise bigint, bounced_cheques integer, last_bounced_on date,
  disputed_paise bigint, group_id uuid, group_name text
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.has_perm(p_business_id, 'customers.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return query
  with ids as (
    select r.customer_id from public.customer_receipts r
    where r.business_id = p_business_id
      and (r.cheque_status = 'pending' or (r.cheque_status = 'bounced' and r.cheque_bounced_on >= public.ist_today() - 180))
    union
    select d.customer_id from public.khata_disputes d where d.business_id = p_business_id and d.status = 'open'
    union
    select m.customer_id from public.customer_group_members m where m.business_id = p_business_id
  )
  select ids.customer_id,
         coalesce((select sum(r.amount_paise) from public.customer_receipts r
                   where r.customer_id = ids.customer_id and r.cheque_status = 'pending'), 0)::bigint,
         (select count(*) from public.customer_receipts r
          where r.customer_id = ids.customer_id and r.cheque_status = 'bounced'
            and r.cheque_bounced_on >= public.ist_today() - 180)::integer,
         (select max(r.cheque_bounced_on) from public.customer_receipts r
          where r.customer_id = ids.customer_id and r.cheque_status = 'bounced'),
         coalesce((select sum(public.khata_disputed_of(case when d.invoice_id is not null then 'invoice' else 'debit' end,
                                                       coalesce(d.invoice_id, d.entry_id)))
                   from public.khata_disputes d where d.customer_id = ids.customer_id and d.status = 'open'), 0)::bigint,
         g.id, g.name
  from ids
  left join public.customer_group_members m on m.customer_id = ids.customer_id
  left join public.customer_groups g on g.id = m.group_id;
end;
$$;

revoke execute on function public.khata_customer_summary(uuid) from public, anon, authenticated;
revoke execute on function public.khata_dues_flags(uuid) from public, anon, authenticated;
grant execute on function public.khata_customer_summary(uuid) to authenticated;
grant execute on function public.khata_dues_flags(uuid) to authenticated;

-- ── 16. Receipt print: the cheque's status ───────────────────────────────────
-- Same as 20261219020100, plus cheque_status / cheque_cleared_on / cheque_bounced_on,
-- so a cheque receipt never reads as money received while it has not cleared.
create or replace function public.khata_receipt(p_receipt_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_receipt public.customer_receipts;
  v_customer public.customers;
begin
  select * into v_receipt from public.customer_receipts where id = p_receipt_id;
  if not found or not public.has_perm(v_receipt.business_id, 'customers.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_customer from public.customers where id = v_receipt.customer_id;
  return jsonb_build_object(
    'id', v_receipt.id, 'number', v_receipt.receipt_number, 'date', v_receipt.receipt_date,
    'created_at', v_receipt.created_at, 'mode', v_receipt.mode, 'amount_paise', v_receipt.amount_paise,
    'advance_paise', v_receipt.unapplied_paise, 'balance_after_paise', v_receipt.balance_after_paise,
    'reference', v_receipt.reference, 'payer_name', v_receipt.payer_name, 'note', v_receipt.note,
    'cheque_status', v_receipt.cheque_status, 'cheque_cleared_on', v_receipt.cheque_cleared_on,
    'cheque_bounced_on', v_receipt.cheque_bounced_on,
    'outlet', (select jsonb_build_object('id', o.id, 'name', o.name) from public.outlets o where o.id = v_receipt.outlet_id),
    'received_by', (select pr.full_name from public.profiles pr where pr.id = v_receipt.created_by),
    'customer', jsonb_build_object('id', v_customer.id, 'name', v_customer.name, 'phone', v_customer.phone, 'gstin', v_customer.gstin),
    'balance_now_paise', public.khata_balance_of(v_customer.id),
    'settled', coalesce((select jsonb_agg(jsonb_build_object(
                  'kind', case when a.invoice_id is not null then 'invoice' else en.kind end,
                  'id', coalesce(a.invoice_id, a.entry_id),
                  'label', coalesce(si.invoice_number, case when en.kind = 'opening' then 'Opening balance' else coalesce(en.note, 'Khata entry') end)
                           || case when a.for_customer_id is not null
                                   then ' (' || coalesce((select fc.name from public.customers fc where fc.id = a.for_customer_id), '') || ')'
                                   else '' end,
                  'date', coalesce(si.invoice_date, en.entry_date),
                  'amount_paise', a.amount_paise,
                  'reversed', a.reversed_at is not null,
                  'due_now_paise', coalesce(si.amount_due_paise, en.amount_due_paise)) order by a.created_at)
                from public.khata_allocations a
                left join public.sales_invoices si on si.id = a.invoice_id
                left join public.khata_entries en on en.id = a.entry_id
                where a.receipt_id = v_receipt.id), '[]'::jsonb)
  );
end;
$$;

revoke execute on function public.khata_receipt(uuid) from public, anon, authenticated;
grant execute on function public.khata_receipt(uuid) to authenticated;
