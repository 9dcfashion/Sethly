-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · GST pack 1: month lock, and the MRP on every bill line
-- ════════════════════════════════════════════════════════════════════════════
-- * Month lock: once the GSTR-1 for a month is filed, the owner locks the month.
--   A locked month refuses new bills, cancelled bills and new credit notes dated
--   in it (a trigger, so every code path is covered: POS, offline sync, tables,
--   back office). Collections against old bills still work: they do not change
--   the return. A lock can be undone by the owner with a reason (audited).
-- * MRP: each bill line keeps the product's printed MRP from the moment of the
--   sale, so the bill can say "You saved ₹40" and the MRP never changes on an old
--   bill. Filled by a trigger, so post_sales_invoice and every other writer of
--   bill lines need no change.
-- Additive only: two new tables' worth of columns/rows, triggers that only refuse
-- writes into a locked month (no month is locked until the owner locks one).

-- ── Month locks ─────────────────────────────────────────────────────────────

create table public.gst_period_locks (
  id             uuid primary key default gen_random_uuid(),
  business_id    uuid not null references public.businesses (id) on delete cascade,
  -- The first day of the locked month.
  period         date not null check (period = date_trunc('month', period)::date),
  note           text check (note is null or length(note) <= 200),
  -- Counts and totals when the month was locked, so a later change after an unlock shows up.
  snapshot       jsonb not null default '{}'::jsonb,
  created_by     uuid references auth.users (id) on delete set null,
  created_at     timestamptz not null default now(),
  unlocked_at    timestamptz,
  unlocked_by    uuid references auth.users (id) on delete set null,
  unlock_reason  text check (unlock_reason is null or length(trim(unlock_reason)) between 3 and 200),
  constraint gst_period_locks_unlock_reason check (unlocked_at is null or unlock_reason is not null)
);

-- At most one live lock per month; unlocked rows stay as history.
create unique index gst_period_locks_live_uniq on public.gst_period_locks (business_id, period) where unlocked_at is null;
create index gst_period_locks_business_idx on public.gst_period_locks (business_id, period desc);
create index gst_period_locks_unlocked_by_idx on public.gst_period_locks (unlocked_by);

alter table public.gst_period_locks enable row level security;

create policy gst_period_locks_select on public.gst_period_locks for select to authenticated
  using (public.has_perm(business_id, 'reports.view') or public.has_perm(business_id, 'settings.manage'));

revoke all on public.gst_period_locks from anon, authenticated;
grant select on public.gst_period_locks to authenticated;
grant all on public.gst_period_locks to service_role;

-- True when the month of p_date is locked for the business.
create or replace function public.gst_period_locked(p_business_id uuid, p_date date)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.gst_period_locks l
    where l.business_id = p_business_id
      and l.period = date_trunc('month', p_date)::date
      and l.unlocked_at is null
  );
$$;

-- "November 2026"
create or replace function public.gst_period_label(p_date date)
returns text
language sql
immutable
set search_path = ''
as $$
  select trim(to_char(p_date, 'Month')) || ' ' || to_char(p_date, 'YYYY');
$$;

create or replace function public.guard_gst_period_lock_invoice()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  -- Collections, the public link and other allowed updates never change the return. Only a cancellation does.
  if tg_op = 'UPDATE' and new.status is not distinct from old.status then
    return new;
  end if;
  if public.gst_period_locked(new.business_id, new.invoice_date) then
    if tg_op = 'UPDATE' then
      raise exception '% is locked because its GST return has been filed, so bill % cannot be cancelled. Issue a credit note instead, or ask the owner to unlock the month (Reports > GST returns).',
        public.gst_period_label(new.invoice_date), new.invoice_number
        using hint = 'gst_period_locked';
    end if;
    raise exception '% is locked because its GST return has been filed, so a bill dated % cannot be added. Ask the owner to unlock the month (Reports > GST returns).',
      public.gst_period_label(new.invoice_date), to_char(new.invoice_date, 'DD/MM/YYYY')
      using hint = 'gst_period_locked';
  end if;
  return new;
end;
$$;

create or replace function public.guard_gst_period_lock_credit_note()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if public.gst_period_locked(new.business_id, new.credit_note_date) then
    raise exception '% is locked because its GST return has been filed, so a credit note dated % cannot be added. Ask the owner to unlock the month (Reports > GST returns).',
      public.gst_period_label(new.credit_note_date), to_char(new.credit_note_date, 'DD/MM/YYYY')
      using hint = 'gst_period_locked';
  end if;
  return new;
end;
$$;

create trigger sales_invoices_gst_period_lock before insert or update on public.sales_invoices
  for each row execute function public.guard_gst_period_lock_invoice();
create trigger credit_notes_gst_period_lock before insert on public.credit_notes
  for each row execute function public.guard_gst_period_lock_credit_note();

-- Counts and totals of a month (every GSTIN of the business), kept with each lock.
create or replace function public.gst_period_snapshot(p_business_id uuid, p_period date)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with bounds as (
    select date_trunc('month', p_period)::date as d_from,
           (date_trunc('month', p_period) + interval '1 month - 1 day')::date as d_to
  ),
  inv as (
    select i.* from public.sales_invoices i, bounds b
    where i.business_id = p_business_id and i.invoice_date between b.d_from and b.d_to
  ),
  cn as (
    select c.* from public.credit_notes c, bounds b
    where c.business_id = p_business_id and c.credit_note_date between b.d_from and b.d_to
  )
  select jsonb_build_object(
    'invoices', (select count(*) from inv where status = 'posted'),
    'cancelled', (select count(*) from inv where status = 'cancelled'),
    'taxable_paise', (select coalesce(sum(taxable_paise), 0) from inv where status = 'posted'),
    'tax_paise', (select coalesce(sum(cgst_paise + sgst_paise + igst_paise + cess_paise), 0) from inv where status = 'posted'),
    'credit_notes', (select count(*) from cn),
    'credit_taxable_paise', (select coalesce(sum(taxable_paise), 0) from cn),
    'credit_tax_paise', (select coalesce(sum(cgst_paise + sgst_paise + igst_paise + cess_paise), 0) from cn)
  );
$$;

-- The owner locks a month after filing its return. Only months that have ended.
create or replace function public.lock_gst_period(p_business_id uuid, p_period date, p_note text default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_period date := date_trunc('month', p_period)::date;
  v_snapshot jsonb;
  v_id uuid;
begin
  if not public.has_perm(p_business_id, 'settings.manage') then
    raise exception 'Only the owner can lock a month' using errcode = '42501';
  end if;
  if v_period is null then
    raise exception 'Choose a month to lock';
  end if;
  if v_period >= date_trunc('month', public.ist_today())::date then
    raise exception 'You can lock % only after it has ended', public.gst_period_label(v_period);
  end if;
  if public.gst_period_locked(p_business_id, v_period) then
    raise exception '% is already locked', public.gst_period_label(v_period);
  end if;

  v_snapshot := public.gst_period_snapshot(p_business_id, v_period);
  insert into public.gst_period_locks (business_id, period, note, snapshot, created_by)
  values (p_business_id, v_period, nullif(trim(coalesce(p_note, '')), ''), v_snapshot, auth.uid())
  returning id into v_id;

  perform public.write_audit(p_business_id, auth.uid(), 'gst.period_locked', 'gst_period_locks', v_id, null,
    jsonb_build_object('period', v_period, 'note', nullif(trim(coalesce(p_note, '')), '')) || v_snapshot);
  return v_id;
end;
$$;

-- Undo a lock (a correction is needed). A reason is required and audited.
create or replace function public.unlock_gst_period(p_business_id uuid, p_period date, p_reason text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_period date := date_trunc('month', p_period)::date;
  v_lock public.gst_period_locks;
begin
  if not public.has_perm(p_business_id, 'settings.manage') then
    raise exception 'Only the owner can unlock a month' using errcode = '42501';
  end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then
    raise exception 'Say why the month is being unlocked';
  end if;
  select * into v_lock from public.gst_period_locks
  where business_id = p_business_id and period = v_period and unlocked_at is null
  for update;
  if not found then
    raise exception '% is not locked', public.gst_period_label(v_period);
  end if;

  update public.gst_period_locks
  set unlocked_at = now(), unlocked_by = auth.uid(), unlock_reason = left(trim(p_reason), 200)
  where id = v_lock.id;

  perform public.write_audit(p_business_id, auth.uid(), 'gst.period_unlocked', 'gst_period_locks', v_lock.id,
    jsonb_build_object('period', v_period, 'locked_at', v_lock.created_at),
    jsonb_build_object('reason', left(trim(p_reason), 200)));
end;
$$;

revoke execute on function public.gst_period_locked(uuid, date) from public, anon, authenticated;
revoke execute on function public.gst_period_label(date) from public, anon, authenticated;
revoke execute on function public.guard_gst_period_lock_invoice() from public, anon, authenticated;
revoke execute on function public.guard_gst_period_lock_credit_note() from public, anon, authenticated;
revoke execute on function public.gst_period_snapshot(uuid, date) from public, anon, authenticated;
revoke execute on function public.lock_gst_period(uuid, date, text) from public, anon, authenticated;
revoke execute on function public.unlock_gst_period(uuid, date, text) from public, anon, authenticated;
grant execute on function public.lock_gst_period(uuid, date, text) to authenticated;
grant execute on function public.unlock_gst_period(uuid, date, text) to authenticated;

-- ── MRP on bill lines ───────────────────────────────────────────────────────

alter table public.sales_invoice_items
  add column mrp_paise bigint check (mrp_paise is null or mrp_paise >= 0);

comment on column public.sales_invoice_items.mrp_paise is
  'Printed MRP per unit at the time of the sale (copied from the product). Used for "You saved" on the bill.';

create or replace function public.stamp_invoice_item_mrp()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if new.mrp_paise is null and new.product_id is not null then
    select p.mrp_paise into new.mrp_paise
    from public.products p
    where p.id = new.product_id and p.business_id = new.business_id and p.mrp_paise > 0;
  end if;
  return new;
end;
$$;

create trigger sales_invoice_items_stamp_mrp before insert on public.sales_invoice_items
  for each row execute function public.stamp_invoice_item_mrp();

revoke execute on function public.stamp_invoice_item_mrp() from public, anon, authenticated;
