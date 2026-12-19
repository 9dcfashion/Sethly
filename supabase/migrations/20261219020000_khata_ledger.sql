-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Khata: the customer's running account
-- ════════════════════════════════════════════════════════════════════════════
-- A khata customer pays against the ACCOUNT, not bill by bill. This migration
-- adds, without changing any existing table:
--
--   * khata_entries        the opening balance from the old paper bahi-khata
--                          (once per customer) and manual corrections
--                          ('debit' adds to what they owe, 'credit' lowers it)
--   * customer_receipts    money received against the account, numbered
--                          RCPT/{FY}/{n} per business, with outlet, mode,
--                          amount and created_at (the cash-shift work counts
--                          the cash ones from here)
--   * khata_allocations    which bill (or old balance) each receipt settled
--   * customer_khata       per-customer credit limit and the public statement link
--   * customer_linked_payers  other phones that buy on the same account
--                          (husband, office staff)
--   * khata_settings       per business: does a bill over the limit only warn
--                          (default) or get refused?
--   * permission khata.manage (owner, manager): opening balance, limits, corrections
--
-- One source of truth for every bill: when a receipt settles a bill, the same
-- two rows the per-bill "Record payment" writes are written here too: a
-- sales_payments row (is_collection = true, received_on = the receipt date) and
-- a lower sales_invoices.amount_due_paise. So the bill page, the day close and
-- every report keep working unchanged. A cheque is stored on that payment row
-- as 'bank_transfer' (the existing check allows no 'cheque'); the receipt keeps
-- the real mode.
--
-- Rules kept by the functions below:
--   * a receipt settles the oldest unpaid items first (opening balance, then
--     bills and debit corrections by date), after any bills the user picked;
--   * money left over stays on the receipt (unapplied_paise) as the customer's
--     advance, and is used up automatically by their next khata bill
--     (trigger on sales_invoices insert), so a customer never has both an
--     advance and unpaid bills;
--   * cancelling a bill that a receipt had settled gives that money back to the
--     account (it then settles the next oldest bill, or stays as advance);
--   * balance = unpaid opening/debit entries + unpaid posted bills - advance.
--
-- Receipts are never edited or deleted. A wrong receipt or a bounced cheque is
-- put right with a 'debit' correction, which keeps the story on the statement.

-- ── Permission ──────────────────────────────────────────────────────────────

insert into public.permissions (key, group_name, label, sort_order) values
  ('khata.manage', 'Customers', 'Set opening balances, credit limits and khata corrections', 52)
on conflict (key) do nothing;

-- Owners and managers of existing businesses get it (new businesses get it from
-- seed_system_roles, which gives owner/manager every permission in the table).
do $$
begin
  perform set_config('ekdum.seeding', '1', true);
  insert into public.role_permissions (role_id, permission)
  select r.id, 'khata.manage' from public.roles r where r.system_key in ('owner', 'manager')
  on conflict do nothing;
  perform set_config('ekdum.seeding', '0', true);
end;
$$;

-- ── Tables ──────────────────────────────────────────────────────────────────

create table public.khata_settings (
  business_id       uuid primary key references public.businesses (id) on delete cascade,
  -- false: a bill that takes a customer over their limit only warns.
  -- true: it is refused unless khata_credit_override_ok() allows it (owner/manager).
  block_over_limit  boolean not null default false,
  updated_by        uuid references auth.users (id) on delete set null,
  updated_at        timestamptz not null default now()
);

create table public.customer_khata (
  customer_id         uuid primary key references public.customers (id) on delete cascade,
  business_id         uuid not null references public.businesses (id) on delete cascade,
  -- Null: no limit.
  credit_limit_paise  bigint check (credit_limit_paise is null or credit_limit_paise between 0 and 100000000000),
  -- Public statement link /k/{token}. Null until first shared; cleared to turn the link off.
  share_token         text unique,
  updated_by          uuid references auth.users (id) on delete set null,
  updated_at          timestamptz not null default now()
);

create index customer_khata_business_idx on public.customer_khata (business_id);

create table public.customer_linked_payers (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses (id) on delete cascade,
  customer_id  uuid not null references public.customers (id) on delete cascade,
  name         text not null check (length(trim(name)) between 1 and 100),
  -- E.164 like customers.phone
  phone        text not null check (phone ~ '^\+91[6-9][0-9]{9}$'),
  created_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  -- One number finds one account.
  unique (business_id, phone)
);

create index customer_linked_payers_customer_idx on public.customer_linked_payers (customer_id);

create table public.khata_entries (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  customer_id       uuid not null references public.customers (id) on delete restrict,
  -- opening: the old bahi-khata balance (once). debit: adds to what they owe. credit: lowers it.
  kind              text not null check (kind in ('opening', 'debit', 'credit')),
  entry_date        date not null,
  amount_paise      bigint not null check (amount_paise > 0 and amount_paise <= 100000000000),
  -- Debits: what is still unpaid. Credits: always 0 (they are used up at once).
  amount_due_paise  bigint not null check (amount_due_paise >= 0),
  note              text check (note is null or length(note) <= 300),
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  constraint khata_entries_due_within_amount check (amount_due_paise <= amount_paise),
  constraint khata_entries_credit_has_no_due check (kind <> 'credit' or amount_due_paise = 0)
);

create unique index khata_entries_one_opening on public.khata_entries (customer_id) where kind = 'opening';
create index khata_entries_customer_idx on public.khata_entries (customer_id, entry_date);
create index khata_entries_business_idx on public.khata_entries (business_id, entry_date);

-- Receipt numbers per business and financial year. Only receive_customer_payment() touches it.
create table public.khata_receipt_counters (
  business_id      uuid not null references public.businesses (id) on delete cascade,
  financial_year   text not null,
  last_value       bigint not null default 0 check (last_value >= 0),
  primary key (business_id, financial_year)
);

create table public.customer_receipts (
  id                   uuid primary key default gen_random_uuid(),
  business_id          uuid not null references public.businesses (id) on delete cascade,
  -- Where the money was taken (the drawer it went into).
  outlet_id            uuid not null references public.outlets (id) on delete restrict,
  customer_id          uuid not null references public.customers (id) on delete restrict,
  receipt_number       text not null check (length(receipt_number) <= 20),
  financial_year       text not null,
  receipt_date         date not null,
  mode                 text not null check (mode in ('cash', 'upi', 'card', 'cheque', 'bank_transfer')),
  amount_paise         bigint not null check (amount_paise > 0 and amount_paise <= 100000000000),
  -- Not yet set against any bill: the customer's advance.
  unapplied_paise      bigint not null check (unapplied_paise >= 0),
  -- What the customer owed right after this receipt (printed on the receipt). Below zero = advance.
  balance_after_paise  bigint not null default 0,
  reference            text check (reference is null or length(reference) <= 100),
  -- Who handed the money over, when it was not the customer (e.g. the husband).
  payer_name           text check (payer_name is null or length(payer_name) <= 100),
  note                 text check (note is null or length(note) <= 300),
  -- Idempotency key from the client: a retried "Save" never records the money twice.
  client_uuid          uuid not null unique,
  created_by           uuid references auth.users (id) on delete set null,
  created_at           timestamptz not null default now(),
  constraint customer_receipts_unapplied_within_amount check (unapplied_paise <= amount_paise),
  unique (business_id, financial_year, receipt_number)
);

create index customer_receipts_customer_idx on public.customer_receipts (customer_id, receipt_date);
create index customer_receipts_outlet_idx on public.customer_receipts (outlet_id, receipt_date);
create index customer_receipts_advance_idx on public.customer_receipts (customer_id) where unapplied_paise > 0;

create table public.khata_allocations (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  customer_id       uuid not null references public.customers (id) on delete restrict,
  -- Source: a receipt, or a 'credit' correction.
  receipt_id        uuid references public.customer_receipts (id) on delete cascade,
  credit_entry_id   uuid references public.khata_entries (id) on delete cascade,
  -- Target: a bill, or an opening/debit entry.
  invoice_id        uuid references public.sales_invoices (id) on delete cascade,
  entry_id          uuid references public.khata_entries (id) on delete cascade,
  -- The bill payment row written for a receipt settling a bill.
  sales_payment_id  uuid unique references public.sales_payments (id) on delete cascade,
  amount_paise      bigint not null check (amount_paise > 0),
  -- Set when the bill was cancelled and the money went back to the account.
  reversed_at       timestamptz,
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  constraint khata_allocations_one_source check (num_nonnulls(receipt_id, credit_entry_id) = 1),
  constraint khata_allocations_one_target check (num_nonnulls(invoice_id, entry_id) = 1),
  constraint khata_allocations_payment_shape check (
    (sales_payment_id is not null) = (receipt_id is not null and invoice_id is not null)
  )
);

create index khata_allocations_business_idx on public.khata_allocations (business_id);
create index khata_allocations_customer_idx on public.khata_allocations (customer_id);
create index khata_allocations_receipt_idx on public.khata_allocations (receipt_id);
create index khata_allocations_credit_entry_idx on public.khata_allocations (credit_entry_id);
create index khata_allocations_invoice_idx on public.khata_allocations (invoice_id);
create index khata_allocations_entry_idx on public.khata_allocations (entry_id);

-- ── Guards ──────────────────────────────────────────────────────────────────
-- Money records stay locked whatever code path writes them.

create or replace function public.guard_khata_entries()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Khata entries cannot be deleted. Add a correction instead.';
    end if;
    return old;
  end if;
  if tg_op = 'INSERT' then
    if not exists (select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id) then
      raise exception 'Customer does not belong to this business';
    end if;
    return new;
  end if;
  if (to_jsonb(new) - 'amount_due_paise') is distinct from (to_jsonb(old) - 'amount_due_paise') then
    raise exception 'Khata entries cannot be edited. Add a correction instead.';
  end if;
  return new;
end;
$$;

create trigger khata_entries_guard before insert or update or delete on public.khata_entries
  for each row execute function public.guard_khata_entries();

create or replace function public.guard_customer_receipts()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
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
    return new;
  end if;
  if (to_jsonb(new) - array['unapplied_paise', 'balance_after_paise']) is distinct from
     (to_jsonb(old) - array['unapplied_paise', 'balance_after_paise']) then
    raise exception 'Receipts cannot be edited. Add a correction to the khata instead.';
  end if;
  return new;
end;
$$;

create trigger customer_receipts_guard before insert or update or delete on public.customer_receipts
  for each row execute function public.guard_customer_receipts();

create or replace function public.guard_khata_allocations()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Khata allocations cannot be deleted';
    end if;
    return old;
  end if;
  if (to_jsonb(new) - 'reversed_at') is distinct from (to_jsonb(old) - 'reversed_at')
     or old.reversed_at is not null then
    raise exception 'Khata allocations cannot be edited';
  end if;
  return new;
end;
$$;

create trigger khata_allocations_guard before update or delete on public.khata_allocations
  for each row execute function public.guard_khata_allocations();

-- A linked payer's number must not already be a customer's own number (that
-- number already finds that customer), and the customer must be in the business.
create or replace function public.guard_customer_linked_payers()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_owner text;
begin
  if not exists (select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id) then
    raise exception 'Customer does not belong to this business';
  end if;
  select c.name into v_owner from public.customers c where c.business_id = new.business_id and c.phone = new.phone;
  if found then
    raise exception 'This number is already the number of customer %', v_owner;
  end if;
  if (select count(*) from public.customer_linked_payers p where p.customer_id = new.customer_id) >= 10 then
    raise exception 'A khata can have at most 10 linked numbers';
  end if;
  new.name := trim(new.name);
  return new;
end;
$$;

create trigger customer_linked_payers_guard before insert or update on public.customer_linked_payers
  for each row execute function public.guard_customer_linked_payers();

create or replace function public.guard_customer_khata()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (select 1 from public.customers c where c.id = new.customer_id and c.business_id = new.business_id) then
    raise exception 'Customer does not belong to this business';
  end if;
  new.updated_at := now();
  return new;
end;
$$;

create trigger customer_khata_guard before insert or update on public.customer_khata
  for each row execute function public.guard_customer_khata();

revoke execute on function public.guard_khata_entries() from public, anon, authenticated;
revoke execute on function public.guard_customer_receipts() from public, anon, authenticated;
revoke execute on function public.guard_khata_allocations() from public, anon, authenticated;
revoke execute on function public.guard_customer_linked_payers() from public, anon, authenticated;
revoke execute on function public.guard_customer_khata() from public, anon, authenticated;

-- ── Row Level Security and privileges ───────────────────────────────────────

alter table public.khata_settings          enable row level security;
alter table public.customer_khata          enable row level security;
alter table public.customer_linked_payers  enable row level security;
alter table public.khata_entries           enable row level security;
alter table public.khata_receipt_counters  enable row level security; -- no policies: server only
alter table public.customer_receipts       enable row level security;
alter table public.khata_allocations       enable row level security;

create policy khata_settings_select on public.khata_settings for select to authenticated
  using (public.is_member(business_id));
create policy customer_khata_select on public.customer_khata for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));
create policy customer_linked_payers_select on public.customer_linked_payers for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));
create policy customer_linked_payers_insert on public.customer_linked_payers for insert to authenticated
  with check (public.has_perm(business_id, 'customers.manage'));
create policy customer_linked_payers_delete on public.customer_linked_payers for delete to authenticated
  using (public.has_perm(business_id, 'customers.manage'));
create policy khata_entries_select on public.khata_entries for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));
create policy customer_receipts_select on public.customer_receipts for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));
create policy khata_allocations_select on public.khata_allocations for select to authenticated
  using (public.has_perm(business_id, 'customers.view'));

-- Supabase grants ALL on new tables by default (and TRUNCATE ignores RLS): start from nothing.
revoke all on public.khata_settings, public.customer_khata, public.customer_linked_payers, public.khata_entries,
              public.khata_receipt_counters, public.customer_receipts, public.khata_allocations
  from public, anon, authenticated;
grant select on public.khata_settings, public.customer_khata, public.customer_linked_payers, public.khata_entries,
                public.customer_receipts, public.khata_allocations to authenticated;
grant insert, delete on public.customer_linked_payers to authenticated;
grant all on public.khata_settings, public.customer_khata, public.customer_linked_payers, public.khata_entries,
             public.khata_receipt_counters, public.customer_receipts, public.khata_allocations to service_role;

-- ── Internal helpers (not callable through the API) ─────────────────────────

-- What the customer owes now. Below zero: they have an advance with you.
create or replace function public.khata_balance_of(p_customer_id uuid)
returns bigint
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce((select sum(e.amount_due_paise) from public.khata_entries e
                   where e.customer_id = p_customer_id and e.kind in ('opening', 'debit') and e.amount_due_paise > 0), 0)::bigint
       + coalesce((select sum(i.amount_due_paise) from public.sales_invoices i
                   where i.customer_id = p_customer_id and i.status = 'posted' and i.amount_due_paise > 0), 0)::bigint
       - coalesce((select sum(r.unapplied_paise) from public.customer_receipts r
                   where r.customer_id = p_customer_id and r.unapplied_paise > 0), 0)::bigint;
$$;

-- Unpaid items of a customer in the order a payment settles them: oldest date
-- first, the opening balance first on its day.
create or replace function public.khata_open_items(p_customer_id uuid)
returns table (kind text, id uuid, item_date date, label text, amount_paise bigint, due_paise bigint, created_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $$
  select x.kind, x.id, x.item_date, x.label, x.amount_paise, x.due_paise, x.created_at
  from (
    select e.kind, e.id, e.entry_date as item_date,
           case when e.kind = 'opening' then 'Opening balance' else coalesce(nullif(e.note, ''), 'Added to khata') end as label,
           e.amount_paise, e.amount_due_paise as due_paise, e.created_at
    from public.khata_entries e
    where e.customer_id = p_customer_id and e.kind in ('opening', 'debit') and e.amount_due_paise > 0
    union all
    select 'invoice', i.id, i.invoice_date, i.invoice_number, i.total_paise, i.amount_due_paise, i.created_at
    from public.sales_invoices i
    where i.customer_id = p_customer_id and i.status = 'posted' and i.amount_due_paise > 0
  ) x
  order by x.item_date, case when x.kind = 'opening' then 0 else 1 end, x.created_at, x.id;
$$;

-- Sets money from one receipt against one bill or opening/debit entry. The
-- caller has locked the receipt; the target is locked and re-read here.
-- Returns the amount actually set (0 when nothing is due).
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
begin
  if p_max_paise <= 0 then
    return 0;
  end if;
  if p_kind = 'invoice' then
    select * into v_inv from public.sales_invoices i
    where i.id = p_target_id and i.customer_id = p_receipt.customer_id and i.status = 'posted'
    for update;
    if not found then
      raise exception 'This bill is not on this customer''s khata';
    end if;
    v_amount := least(p_max_paise, v_inv.amount_due_paise);
    if v_amount <= 0 then
      return 0;
    end if;
    v_reference := 'Receipt ' || p_receipt.receipt_number
      || case when p_receipt.mode = 'cheque' then ' · cheque' || coalesce(' ' || p_receipt.reference, '')
              when p_receipt.reference is not null then ' · ' || p_receipt.reference
              else '' end;
    -- The same two writes as the per-bill "Record payment" (record_sale_collection).
    insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, is_collection, received_on, created_by)
    values (v_inv.id, v_inv.business_id, case when p_receipt.mode = 'cheque' then 'bank_transfer' else p_receipt.mode end,
            v_amount, left(v_reference, 120), true, p_receipt.receipt_date, p_actor)
    returning id into v_payment;
    update public.sales_invoices set amount_due_paise = amount_due_paise - v_amount where id = v_inv.id;
    insert into public.khata_allocations (business_id, customer_id, receipt_id, invoice_id, sales_payment_id, amount_paise, created_by)
    values (p_receipt.business_id, p_receipt.customer_id, p_receipt.id, v_inv.id, v_payment, v_amount, p_actor);
  elsif p_kind in ('opening', 'debit') then
    select * into v_entry from public.khata_entries e
    where e.id = p_target_id and e.customer_id = p_receipt.customer_id and e.kind in ('opening', 'debit')
    for update;
    if not found then
      raise exception 'This entry is not on this customer''s khata';
    end if;
    v_amount := least(p_max_paise, v_entry.amount_due_paise);
    if v_amount <= 0 then
      return 0;
    end if;
    update public.khata_entries set amount_due_paise = amount_due_paise - v_amount where id = v_entry.id;
    insert into public.khata_allocations (business_id, customer_id, receipt_id, entry_id, amount_paise, created_by)
    values (p_receipt.business_id, p_receipt.customer_id, p_receipt.id, v_entry.id, v_amount, p_actor);
  else
    raise exception 'Unknown khata item %', p_kind;
  end if;
  return v_amount;
end;
$$;

-- Sets what is left of a receipt against unpaid items: first the picked ones
-- (p_picks: [{kind, id, amount_paise?}] in the order given), then the oldest.
create or replace function public.khata_allocate_receipt(p_receipt_id uuid, p_actor uuid, p_picks jsonb default null)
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
  v_left := v_receipt.unapplied_paise;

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

  for v_item in select * from public.khata_open_items(v_receipt.customer_id) loop
    exit when v_left <= 0;
    v_left := v_left - public.khata_settle_one(v_receipt, v_item.kind, v_item.id, v_left, p_actor);
  end loop;

  update public.customer_receipts set unapplied_paise = v_left where id = v_receipt.id;
end;
$$;

-- Uses the customer's advance (receipts not fully set yet, oldest first)
-- against their unpaid items. Called whenever something new becomes due.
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
    exit when not exists (select 1 from public.khata_open_items(p_customer_id));
    perform public.khata_allocate_receipt(v_receipt.id, p_actor, null);
  end loop;
end;
$$;

-- The seam for manager approval: may this bill go over the customer's credit
-- limit when the business blocks it? Today: only someone with khata.manage
-- (owner, manager). The approvals work can replace this function to also accept
-- a manager PIN approval recorded for the bill's client_uuid.
create or replace function public.khata_credit_override_ok(p_business_id uuid, p_customer_id uuid, p_actor uuid, p_client_uuid uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_perm_for(p_actor, p_business_id, 'khata.manage');
$$;

revoke execute on function public.khata_balance_of(uuid) from public, anon, authenticated;
revoke execute on function public.khata_open_items(uuid) from public, anon, authenticated;
revoke execute on function public.khata_settle_one(public.customer_receipts, text, uuid, bigint, uuid) from public, anon, authenticated;
revoke execute on function public.khata_allocate_receipt(uuid, uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.khata_apply_advance(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.khata_credit_override_ok(uuid, uuid, uuid, uuid) from public, anon, authenticated;

-- ── Bills: credit limit, advance, cancellation ──────────────────────────────

-- Before a khata bill is saved: when the business blocks bills over the limit,
-- refuse one that takes the customer over it (unless allowed). Offline bills
-- are never refused: the customer already left with the goods.
create or replace function public.khata_check_credit_limit()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_limit bigint;
  v_balance bigint;
begin
  if new.source = 'pos_offline'
     or not coalesce((select s.block_over_limit from public.khata_settings s where s.business_id = new.business_id), false) then
    return new;
  end if;
  select k.credit_limit_paise into v_limit from public.customer_khata k where k.customer_id = new.customer_id;
  if v_limit is null then
    return new;
  end if;
  v_balance := public.khata_balance_of(new.customer_id);
  if v_balance + new.amount_due_paise > v_limit
     and not public.khata_credit_override_ok(new.business_id, new.customer_id, new.created_by, new.client_uuid) then
    raise exception 'This bill takes the khata to ₹% (limit ₹%). Take more of it now, or ask the owner or a manager to make the bill.',
      to_char((v_balance + new.amount_due_paise) / 100.0, 'FM999999999990.00'), to_char(v_limit / 100.0, 'FM999999999990.00')
      using errcode = 'P0001', hint = 'credit_limit_exceeded';
  end if;
  return new;
end;
$$;

create trigger khata_check_credit_limit before insert on public.sales_invoices
  for each row when (new.amount_due_paise > 0 and new.customer_id is not null)
  execute function public.khata_check_credit_limit();

-- After a khata bill is saved: use the customer's advance against it.
create or replace function public.khata_on_invoice_posted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (select 1 from public.customer_receipts r where r.customer_id = new.customer_id and r.unapplied_paise > 0) then
    perform public.khata_apply_advance(new.customer_id, new.created_by);
  end if;
  return null;
end;
$$;

create trigger khata_invoice_posted after insert on public.sales_invoices
  for each row when (new.amount_due_paise > 0 and new.customer_id is not null and new.status = 'posted')
  execute function public.khata_on_invoice_posted();

-- A cancelled bill: money that receipts had set against it goes back to the
-- account (the bill's own payment rows stay, as every payment row does; the day
-- close already ignores payments of cancelled bills).
create or replace function public.khata_on_invoice_cancelled()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_alloc public.khata_allocations;
  v_customer uuid;
  v_total bigint := 0;
  v_actor uuid := coalesce(new.cancelled_by, auth.uid());
begin
  for v_alloc in
    select * from public.khata_allocations a
    where a.invoice_id = new.id and a.receipt_id is not null and a.reversed_at is null
    for update
  loop
    update public.khata_allocations set reversed_at = now() where id = v_alloc.id;
    update public.customer_receipts set unapplied_paise = unapplied_paise + v_alloc.amount_paise where id = v_alloc.receipt_id;
    v_customer := v_alloc.customer_id;
    v_total := v_total + v_alloc.amount_paise;
  end loop;
  if v_customer is not null then
    perform public.write_audit(new.business_id, v_actor, 'khata.bill_cancelled_money_returned', 'sales_invoices', new.id, null,
      jsonb_build_object('invoice_number', new.invoice_number, 'amount_paise', v_total));
    perform public.khata_apply_advance(v_customer, v_actor);
  end if;
  return null;
end;
$$;

create trigger khata_invoice_cancelled after update of status on public.sales_invoices
  for each row when (old.status = 'posted' and new.status = 'cancelled')
  execute function public.khata_on_invoice_cancelled();

revoke execute on function public.khata_check_credit_limit() from public, anon, authenticated;
revoke execute on function public.khata_on_invoice_posted() from public, anon, authenticated;
revoke execute on function public.khata_on_invoice_cancelled() from public, anon, authenticated;

-- ── Receive payment against the customer ────────────────────────────────────
-- p: { customer_id, outlet_id, amount_paise, mode, receipt_date?, reference?,
--      payer_name?, note?, client_uuid, picks?: [{kind, id, amount_paise?}] }
-- Returns { receipt_id, receipt_number, duplicate, unapplied_paise, balance_after_paise }.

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
  v_fy text;
  v_seq bigint;
  v_number text;
  v_id uuid := gen_random_uuid();
  v_unapplied bigint;
  v_balance bigint;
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
      'unapplied_paise', v_existing.unapplied_paise, 'balance_after_paise', v_existing.balance_after_paise);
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

  -- One payment at a time per customer, so two counters never settle the same bill twice.
  perform 1 from public.customers where id = v_customer.id for update;

  v_fy := public.financial_year(v_date);
  insert into public.khata_receipt_counters as c (business_id, financial_year, last_value)
  values (v_customer.business_id, v_fy, 1)
  on conflict (business_id, financial_year) do update set last_value = c.last_value + 1
  returning last_value into v_seq;
  v_number := 'RCPT/' || v_fy || '/' || lpad(v_seq::text, greatest(5, length(v_seq::text)), '0');

  insert into public.customer_receipts (id, business_id, outlet_id, customer_id, receipt_number, financial_year, receipt_date,
                                        mode, amount_paise, unapplied_paise, reference, payer_name, note, client_uuid, created_by)
  values (v_id, v_customer.business_id, v_outlet, v_customer.id, v_number, v_fy, v_date, v_mode, v_amount, v_amount,
          nullif(trim(coalesce(p ->> 'reference', '')), ''), nullif(trim(coalesce(p ->> 'payer_name', '')), ''),
          nullif(trim(coalesce(p ->> 'note', '')), ''), v_client, v_actor);

  perform public.khata_allocate_receipt(v_id, v_actor, p -> 'picks');

  select r.unapplied_paise into v_unapplied from public.customer_receipts r where r.id = v_id;
  v_balance := public.khata_balance_of(v_customer.id);
  update public.customer_receipts set balance_after_paise = v_balance where id = v_id;

  perform public.write_audit(v_customer.business_id, v_actor, 'khata.payment_received', 'customer_receipts', v_id, null,
    jsonb_build_object('receipt_number', v_number, 'customer', v_customer.name, 'amount_paise', v_amount, 'mode', v_mode,
                       'receipt_date', v_date, 'advance_paise', v_unapplied, 'balance_after_paise', v_balance));

  return jsonb_build_object('receipt_id', v_id, 'receipt_number', v_number, 'duplicate', false,
    'unapplied_paise', v_unapplied, 'balance_after_paise', v_balance);
end;
$$;

-- ── Opening balance, corrections, credit limit, block setting ───────────────

create or replace function public.set_khata_opening_balance(p_customer_id uuid, p_amount_paise bigint, p_date date, p_note text default null)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_customer public.customers;
  v_existing public.khata_entries;
  v_id uuid;
begin
  select * into v_customer from public.customers where id = p_customer_id;
  if not found or not public.has_perm(v_customer.business_id, 'khata.manage') then
    raise exception 'Only the owner or a manager can set an opening balance' using errcode = '42501';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then
    raise exception 'Opening balance must be more than zero';
  end if;
  if p_amount_paise > 100000000000 then
    raise exception 'Amount is too large';
  end if;
  if p_date is null or p_date > public.ist_today() then
    raise exception 'Pick the date of the old balance (today or earlier)';
  end if;
  perform 1 from public.customers where id = p_customer_id for update;
  select * into v_existing from public.khata_entries where customer_id = p_customer_id and kind = 'opening';
  if found then
    raise exception 'The opening balance is already set (₹% on %). Add a correction to change it.',
      to_char(v_existing.amount_paise / 100.0, 'FM999999999990.00'), to_char(v_existing.entry_date, 'DD Mon YYYY');
  end if;

  insert into public.khata_entries (business_id, customer_id, kind, entry_date, amount_paise, amount_due_paise, note, created_by)
  values (v_customer.business_id, p_customer_id, 'opening', p_date, p_amount_paise, p_amount_paise,
          nullif(trim(coalesce(p_note, '')), ''), v_actor)
  returning id into v_id;

  perform public.khata_apply_advance(p_customer_id, v_actor);
  perform public.write_audit(v_customer.business_id, v_actor, 'khata.opening_balance', 'khata_entries', v_id, null,
    jsonb_build_object('customer', v_customer.name, 'amount_paise', p_amount_paise, 'entry_date', p_date));
  return v_id;
end;
$$;

-- p_direction 'debit' adds to what the customer owes (a bounced cheque, an old
-- amount found later); 'credit' lowers the old balance or earlier debit
-- corrections (a bill is lowered with a return / credit note instead).
create or replace function public.add_khata_adjustment(
  p_customer_id uuid,
  p_direction text,
  p_amount_paise bigint,
  p_date date,
  p_note text
)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_customer public.customers;
  v_id uuid := gen_random_uuid();
  v_open bigint;
  v_left bigint;
  v_entry record;
  v_take bigint;
begin
  select * into v_customer from public.customers where id = p_customer_id;
  if not found or not public.has_perm(v_customer.business_id, 'khata.manage') then
    raise exception 'Only the owner or a manager can correct a khata' using errcode = '42501';
  end if;
  if p_direction is null or p_direction not in ('debit', 'credit') then
    raise exception 'Choose whether to add to or take off the khata';
  end if;
  if p_amount_paise is null or p_amount_paise <= 0 then
    raise exception 'Amount must be more than zero';
  end if;
  if p_amount_paise > 100000000000 then
    raise exception 'Amount is too large';
  end if;
  if p_date is null or p_date > public.ist_today() then
    raise exception 'The date cannot be in the future';
  end if;
  if length(trim(coalesce(p_note, ''))) < 3 then
    raise exception 'Write a reason for the correction';
  end if;
  perform 1 from public.customers where id = p_customer_id for update;

  if p_direction = 'debit' then
    insert into public.khata_entries (id, business_id, customer_id, kind, entry_date, amount_paise, amount_due_paise, note, created_by)
    values (v_id, v_customer.business_id, p_customer_id, 'debit', p_date, p_amount_paise, p_amount_paise, trim(p_note), v_actor);
    perform public.khata_apply_advance(p_customer_id, v_actor);
  else
    select coalesce(sum(e.amount_due_paise), 0) into v_open from public.khata_entries e
    where e.customer_id = p_customer_id and e.kind in ('opening', 'debit') and e.amount_due_paise > 0;
    if p_amount_paise > v_open then
      raise exception '%', case when v_open = 0
        then 'There is no old balance to lower. To lower a bill, make a return (credit note) on that bill.'
        else format('You can take off up to ₹%s of the old balance. To lower a bill, make a return (credit note) on that bill.',
                    to_char(v_open / 100.0, 'FM999999999990.00')) end;
    end if;
    insert into public.khata_entries (id, business_id, customer_id, kind, entry_date, amount_paise, amount_due_paise, note, created_by)
    values (v_id, v_customer.business_id, p_customer_id, 'credit', p_date, p_amount_paise, 0, trim(p_note), v_actor);
    v_left := p_amount_paise;
    for v_entry in
      select e.id, e.amount_due_paise from public.khata_entries e
      where e.customer_id = p_customer_id and e.kind in ('opening', 'debit') and e.amount_due_paise > 0
      order by e.entry_date, case when e.kind = 'opening' then 0 else 1 end, e.created_at, e.id
      for update
    loop
      exit when v_left <= 0;
      v_take := least(v_left, v_entry.amount_due_paise);
      update public.khata_entries set amount_due_paise = amount_due_paise - v_take where id = v_entry.id;
      insert into public.khata_allocations (business_id, customer_id, credit_entry_id, entry_id, amount_paise, created_by)
      values (v_customer.business_id, p_customer_id, v_id, v_entry.id, v_take, v_actor);
      v_left := v_left - v_take;
    end loop;
  end if;

  perform public.write_audit(v_customer.business_id, v_actor, 'khata.adjustment', 'khata_entries', v_id, null,
    jsonb_build_object('customer', v_customer.name, 'direction', p_direction, 'amount_paise', p_amount_paise,
                       'entry_date', p_date, 'note', trim(p_note)));
  return v_id;
end;
$$;

create or replace function public.set_khata_credit_limit(p_customer_id uuid, p_limit_paise bigint)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_customer public.customers;
  v_before bigint;
begin
  select * into v_customer from public.customers where id = p_customer_id;
  if not found or not public.has_perm(v_customer.business_id, 'khata.manage') then
    raise exception 'Only the owner or a manager can set a credit limit' using errcode = '42501';
  end if;
  if p_limit_paise is not null and (p_limit_paise < 0 or p_limit_paise > 100000000000) then
    raise exception 'Enter a credit limit of zero or more';
  end if;
  select k.credit_limit_paise into v_before from public.customer_khata k where k.customer_id = p_customer_id;
  insert into public.customer_khata (customer_id, business_id, credit_limit_paise, updated_by)
  values (p_customer_id, v_customer.business_id, p_limit_paise, auth.uid())
  on conflict (customer_id) do update set credit_limit_paise = excluded.credit_limit_paise, updated_by = excluded.updated_by;
  perform public.write_audit(v_customer.business_id, auth.uid(), 'khata.credit_limit', 'customers', p_customer_id,
    jsonb_build_object('credit_limit_paise', v_before), jsonb_build_object('credit_limit_paise', p_limit_paise, 'customer', v_customer.name));
end;
$$;

create or replace function public.set_khata_block_over_limit(p_business_id uuid, p_block boolean)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.has_perm(p_business_id, 'settings.manage') then
    raise exception 'Only the owner can change this' using errcode = '42501';
  end if;
  insert into public.khata_settings (business_id, block_over_limit, updated_by, updated_at)
  values (p_business_id, coalesce(p_block, false), auth.uid(), now())
  on conflict (business_id) do update
  set block_over_limit = excluded.block_over_limit, updated_by = excluded.updated_by, updated_at = now();
  perform public.write_audit(p_business_id, auth.uid(), 'khata.block_over_limit', 'businesses', p_business_id, null,
    jsonb_build_object('block_over_limit', coalesce(p_block, false)));
end;
$$;

revoke execute on function public.receive_customer_payment(jsonb) from public, anon, authenticated;
revoke execute on function public.set_khata_opening_balance(uuid, bigint, date, text) from public, anon, authenticated;
revoke execute on function public.add_khata_adjustment(uuid, text, bigint, date, text) from public, anon, authenticated;
revoke execute on function public.set_khata_credit_limit(uuid, bigint) from public, anon, authenticated;
revoke execute on function public.set_khata_block_over_limit(uuid, boolean) from public, anon, authenticated;

grant execute on function public.receive_customer_payment(jsonb) to authenticated;
grant execute on function public.set_khata_opening_balance(uuid, bigint, date, text) to authenticated;
grant execute on function public.add_khata_adjustment(uuid, text, bigint, date, text) to authenticated;
grant execute on function public.set_khata_credit_limit(uuid, bigint) to authenticated;
grant execute on function public.set_khata_block_over_limit(uuid, boolean) to authenticated;
