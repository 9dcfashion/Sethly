-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Return or exchange on one screen, and store credit
-- ════════════════════════════════════════════════════════════════════════════
-- Before: an exchange took six steps on three screens (bill → credit note →
-- refund → POS → new bill → payment) and the credit note could not pay for the
-- new bill. Now one call does it all, in one transaction:
--
--   post_exchange(actor, p)
--     1. a GST credit note against the original bill, valued at what the
--        customer actually paid for each line (bill discounts and offers are
--        already spread over the lines when the bill is posted), reason and
--        "back to stock / damaged" per line;
--     2. the credit first reduces what the customer still owes on that bill
--        (khata), as before;
--     3. the rest pays for the new items: a normal invoice (post_sales_invoice)
--        with a 'store_credit' payment "Credit note CN-xx ₹A" plus cash/UPI for
--        the difference;
--     4. whatever is still left is either paid back (cash, UPI, card, bank) or
--        kept as store credit on the customer / on the credit note number.
--
-- Store credit can then pay for any later bill (POS or table settle): a
-- sales_payments row with mode 'store_credit' and the credit's code as its
-- reference takes the amount off the balance (trigger below). Cancelling that
-- bill gives the credit back. The balance never goes below zero.
--
-- Return window: businesses.return_window_days (default 7) applies to shops and
-- "both" outlets; restaurants have no window unless the owner turns it on
-- (return_window_on). A return after the window needs sales.return_override
-- (or a manager's approval, see `approved_by`) and a reason, and is audited.
--
-- Additive only: new columns are nullable or have defaults, new tables,
-- new functions. create_credit_note and the existing credit note screen are
-- unchanged.

-- ── Settings ────────────────────────────────────────────────────────────────

alter table public.businesses
  add column if not exists return_window_days integer not null default 7
    check (return_window_days between 0 and 365),
  -- Null: the default for the kind of business (on for shops and "both", off for restaurants).
  add column if not exists return_window_on boolean;

-- Days a return is accepted for, or null when any age is accepted.
create or replace function public.return_window_of(b public.businesses)
returns integer
language sql
immutable
set search_path = public, pg_temp
as $$
  select case when coalesce(b.return_window_on, b.business_type <> 'restaurant') then b.return_window_days end;
$$;

revoke execute on function public.return_window_of(public.businesses) from public, anon, authenticated;

-- ── Per-line return details on credit note lines ────────────────────────────

alter table public.credit_note_items
  add column if not exists return_reason text
    check (return_reason is null or return_reason in ('size', 'defect', 'changed_mind', 'wrong_item', 'other')),
  -- True: went back into stock. False: damaged, kept out of sellable stock. Null: older notes (see credit_notes.restock).
  add column if not exists restocked boolean;

-- ── Permissions ─────────────────────────────────────────────────────────────

insert into public.permissions (key, group_name, label, sort_order) values
  ('sales.exchange',        'Sales', 'Take returns and exchanges at the counter', 27),
  ('sales.return_override', 'Sales', 'Accept a return after the return window',   28)
on conflict (key) do nothing;

-- New businesses: the Owner and Manager get every permission when their roles
-- are seeded. The Cashier's list is fixed in seed_system_roles, so a trigger adds
-- returns/exchanges to the Cashier role as it is created (the shop's cashier is
-- the one who takes an exchange at the counter).
create or replace function public.grant_exchange_to_cashier()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_seeding text := coalesce(current_setting('ekdum.seeding', true), '0');
begin
  if new.system_key = 'cashier' then
    perform set_config('ekdum.seeding', '1', true);
    insert into public.role_permissions (role_id, permission) values (new.id, 'sales.exchange')
    on conflict do nothing;
    perform set_config('ekdum.seeding', v_seeding, true);
  end if;
  return null;
end;
$$;

revoke execute on function public.grant_exchange_to_cashier() from public, anon, authenticated;

create trigger roles_grant_exchange_to_cashier after insert on public.roles
  for each row when (new.system_key = 'cashier') execute function public.grant_exchange_to_cashier();

-- Existing businesses. Safe to run more than once.
do $$
begin
  perform set_config('ekdum.seeding', '1', true);
  insert into public.role_permissions (role_id, permission)
  select r.id, k from public.roles r cross join unnest(array['sales.exchange', 'sales.return_override']) k
  where r.system_key in ('owner', 'manager')
  on conflict do nothing;
  insert into public.role_permissions (role_id, permission)
  select r.id, 'sales.exchange' from public.roles r where r.system_key = 'cashier'
  on conflict do nothing;
  perform set_config('ekdum.seeding', '0', true);
end;
$$;

-- ── Store credit ────────────────────────────────────────────────────────────
-- One row per credit note whose value was kept to pay for bills. `code` is what
-- the cashier types or scans at the till: the credit note number.

create table public.store_credits (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  outlet_id       uuid not null references public.outlets (id) on delete restrict,
  credit_note_id  uuid not null unique references public.credit_notes (id) on delete restrict,
  customer_id     uuid references public.customers (id) on delete set null,
  customer_name   text,
  customer_phone  text,
  code            text not null check (length(trim(code)) between 1 and 40),
  original_paise  bigint not null check (original_paise > 0),
  balance_paise   bigint not null,
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  constraint store_credits_balance_range check (balance_paise >= 0 and balance_paise <= original_paise)
);

create unique index store_credits_code_uniq on public.store_credits (business_id, upper(code));
create index store_credits_customer_idx on public.store_credits (customer_id) where balance_paise > 0;
create index store_credits_phone_idx on public.store_credits (business_id, customer_phone) where balance_paise > 0;
create index store_credits_outlet_idx on public.store_credits (outlet_id);
create trigger store_credits_set_updated_at before update on public.store_credits
  for each row execute function public.set_updated_at();

-- Only the balance moves (and the customer link, when a customer is deleted).
create or replace function public.guard_store_credits()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_mutable text[] := array['balance_paise', 'updated_at', 'customer_id'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Store credit cannot be deleted';
    end if;
    return old;
  end if;
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception 'Only the balance of a store credit can change';
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_store_credits() from public, anon, authenticated;

create trigger store_credits_guard before update or delete on public.store_credits
  for each row execute function public.guard_store_credits();

-- Every change to a balance, signed: + adds to it, − takes from it.
create table public.store_credit_entries (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  store_credit_id   uuid not null references public.store_credits (id) on delete cascade,
  kind              text not null check (kind in ('issued', 'used', 'restored')),
  amount_paise      bigint not null check (amount_paise <> 0),
  invoice_id        uuid references public.sales_invoices (id) on delete restrict,
  sales_payment_id  uuid references public.sales_payments (id) on delete restrict,
  note              text,
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  constraint store_credit_entries_sign check (
    (kind = 'used' and amount_paise < 0) or (kind in ('issued', 'restored') and amount_paise > 0)
  )
);

create index store_credit_entries_credit_idx on public.store_credit_entries (store_credit_id, created_at);
create index store_credit_entries_invoice_idx on public.store_credit_entries (invoice_id) where invoice_id is not null;
create index store_credit_entries_payment_idx on public.store_credit_entries (sales_payment_id) where sales_payment_id is not null;
create index store_credit_entries_business_idx on public.store_credit_entries (business_id);
create trigger store_credit_entries_immutable before update or delete on public.store_credit_entries
  for each row execute function public.forbid_change();

-- ── Exchanges ───────────────────────────────────────────────────────────────
-- What happened at the counter, in the cashier's terms. Links the original
-- bill, the credit note and the new bill.

create table public.exchanges (
  id                     uuid primary key default gen_random_uuid(),
  business_id            uuid not null references public.businesses (id) on delete cascade,
  outlet_id              uuid not null references public.outlets (id) on delete restrict,
  -- Idempotency key from the screen; also the new bill's client_uuid.
  client_uuid            uuid not null unique,
  original_invoice_id    uuid not null references public.sales_invoices (id) on delete restrict,
  credit_note_id         uuid not null unique references public.credit_notes (id) on delete restrict,
  new_invoice_id         uuid unique references public.sales_invoices (id) on delete restrict,
  return_paise           bigint not null check (return_paise >= 0),
  set_against_due_paise  bigint not null default 0 check (set_against_due_paise >= 0),
  applied_paise          bigint not null default 0 check (applied_paise >= 0),
  new_bill_paise         bigint not null default 0 check (new_bill_paise >= 0),
  customer_pays_paise    bigint not null default 0 check (customer_pays_paise >= 0),
  refund_paise           bigint not null default 0 check (refund_paise >= 0),
  refund_mode            text check (refund_mode is null or refund_mode in ('cash', 'upi', 'card', 'bank_transfer')),
  kept_paise             bigint not null default 0 check (kept_paise >= 0),
  days_since_sale        integer not null,
  window_days            integer,
  outside_window         boolean not null default false,
  override_reason        text,
  approved_by            uuid references auth.users (id) on delete set null,
  created_by             uuid references auth.users (id) on delete set null,
  created_at             timestamptz not null default now(),
  constraint exchanges_settlement_adds_up check (
    return_paise = set_against_due_paise + applied_paise + refund_paise + kept_paise
    and new_bill_paise = applied_paise + customer_pays_paise
  ),
  constraint exchanges_override_reason check (not outside_window or length(trim(coalesce(override_reason, ''))) >= 3)
);

create index exchanges_business_date_idx on public.exchanges (business_id, created_at desc);
create index exchanges_original_idx on public.exchanges (original_invoice_id);
create index exchanges_approved_by_idx on public.exchanges (approved_by) where approved_by is not null;
create index exchanges_outlet_idx on public.exchanges (outlet_id);
create trigger exchanges_immutable before update or delete on public.exchanges
  for each row execute function public.forbid_change();

-- ── Row Level Security and privileges ───────────────────────────────────────

alter table public.store_credits         enable row level security;
alter table public.store_credit_entries  enable row level security;
alter table public.exchanges             enable row level security;

-- A store credit is used at any outlet of the business, so anyone who bills (or
-- takes returns) can look it up by its code.
create policy store_credits_select on public.store_credits for select to authenticated
  using (
    public.is_member(business_id)
    and (public.has_perm(business_id, 'sales.create') or public.has_perm(business_id, 'sales.view_all')
         or public.has_perm(business_id, 'sales.exchange') or public.has_perm(business_id, 'sales.credit_note'))
  );
create policy store_credit_entries_select on public.store_credit_entries for select to authenticated
  using (exists (select 1 from public.store_credits c where c.id = store_credit_id));

-- Same rule as bills: view_all, or the exchanges you made yourself.
create policy exchanges_select on public.exchanges for select to authenticated
  using (
    public.can_access_outlet(outlet_id)
    and (
      public.has_perm(business_id, 'sales.view_all')
      or (public.has_perm(business_id, 'sales.view_own') and created_by = (select auth.uid()))
    )
  );

-- Supabase grants ALL on new tables by default (and TRUNCATE ignores RLS): start from nothing.
revoke all on public.store_credits, public.store_credit_entries, public.exchanges from public, anon, authenticated;
grant select on public.store_credits, public.store_credit_entries, public.exchanges to authenticated;
grant all on public.store_credits, public.store_credit_entries, public.exchanges to service_role;

-- ── Store credit as a payment ───────────────────────────────────────────────
-- Runs for every 'store_credit' payment, whichever screen made the bill (POS,
-- table settle, exchange). The bill is refused when the code is unknown or the
-- balance is short, so the balance never goes below zero.

create or replace function public.redeem_store_credit()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_credit public.store_credits;
  v_code text := upper(trim(coalesce(new.reference, '')));
begin
  if v_code = '' then
    raise exception 'Enter the credit note number to pay with store credit' using hint = 'store_credit_invalid';
  end if;
  select * into v_credit from public.store_credits
  where business_id = new.business_id and upper(code) = v_code
  for update;
  if not found then
    raise exception 'No store credit found for credit note %', trim(new.reference) using hint = 'store_credit_invalid';
  end if;
  if v_credit.balance_paise < new.amount_paise then
    raise exception '%', format('Credit note %s has only ₹%s of store credit left', v_credit.code,
                                to_char(v_credit.balance_paise / 100.0, 'FM999999999990.00'))
      using hint = 'store_credit_short';
  end if;

  update public.store_credits set balance_paise = balance_paise - new.amount_paise where id = v_credit.id;
  insert into public.store_credit_entries (business_id, store_credit_id, kind, amount_paise, invoice_id,
                                           sales_payment_id, created_by)
  values (new.business_id, v_credit.id, 'used', -new.amount_paise, new.invoice_id, new.id, new.created_by);
  return null;
end;
$$;

revoke execute on function public.redeem_store_credit() from public, anon, authenticated;

create trigger sales_payments_redeem_store_credit after insert on public.sales_payments
  for each row when (new.mode = 'store_credit') execute function public.redeem_store_credit();

-- A cancelled bill gives back the store credit it used.
create or replace function public.restore_store_credit_on_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
begin
  for r in
    select e.store_credit_id, -sum(e.amount_paise) as used_paise
    from public.store_credit_entries e
    where e.invoice_id = new.id and e.kind in ('used', 'restored')
    group by e.store_credit_id
    having sum(e.amount_paise) < 0
  loop
    update public.store_credits set balance_paise = balance_paise + r.used_paise where id = r.store_credit_id;
    insert into public.store_credit_entries (business_id, store_credit_id, kind, amount_paise, invoice_id, note, created_by)
    values (new.business_id, r.store_credit_id, 'restored', r.used_paise, new.id,
            'Bill ' || new.invoice_number || ' cancelled', new.cancelled_by);
  end loop;
  return null;
end;
$$;

revoke execute on function public.restore_store_credit_on_cancel() from public, anon, authenticated;

create trigger sales_invoices_restore_store_credit after update of status on public.sales_invoices
  for each row when (new.status = 'cancelled' and old.status <> 'cancelled')
  execute function public.restore_store_credit_on_cancel();

-- ── Finding the bill (any bill of an outlet the user works at) ─────────────
-- A cashier who may only see their own bills must still find the customer's
-- bill to take a return, so this returns a short summary of any bill at the
-- outlets they can access, to anyone allowed to take returns.

create or replace function public.find_bills_for_return(p_business_id uuid, p_query text default null)
returns table (
  id uuid, invoice_number text, invoice_date date, customer_name text, customer_phone text,
  total_paise bigint, outlet_id uuid, status text, item_count integer, fully_returned boolean
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_q text := nullif(trim(coalesce(p_query, '')), '');
  v_digits text := regexp_replace(coalesce(p_query, ''), '\D', '', 'g');
  v_phone text;
  v_like text;
begin
  if not (public.has_perm(p_business_id, 'sales.exchange') or public.has_perm(p_business_id, 'sales.credit_note')) then
    raise exception 'You are not allowed to take returns' using errcode = '42501';
  end if;
  if length(v_digits) >= 10 then
    v_phone := '+91' || right(v_digits, 10);
  end if;
  v_like := '%' || replace(replace(replace(coalesce(v_q, ''), '\', '\\'), '%', '\%'), '_', '\_') || '%';

  return query
  select i.id, i.invoice_number, i.invoice_date, i.customer_name, i.customer_phone, i.total_paise, i.outlet_id, i.status,
         (select count(*)::int from public.sales_invoice_items it where it.invoice_id = i.id),
         not exists (
           select 1 from public.sales_invoice_items it
           where it.invoice_id = i.id
             and it.quantity > coalesce((select sum(c.quantity) from public.credit_note_items c where c.invoice_item_id = it.id), 0)
         )
  from public.sales_invoices i
  where i.business_id = p_business_id
    and public.can_access_outlet(i.outlet_id)
    and (
      v_q is null
      or (v_phone is not null and i.customer_phone = v_phone)
      or upper(i.invoice_number) = upper(v_q)
      or (length(v_q) >= 2 and v_phone is null
          and (i.invoice_number ilike v_like or i.customer_name ilike v_like))
    )
  order by (v_q is not null and upper(i.invoice_number) = upper(v_q)) desc, i.invoice_date desc, i.created_at desc
  limit 20;
end;
$$;

revoke execute on function public.find_bills_for_return(uuid, text) from public, anon, authenticated;
grant execute on function public.find_bills_for_return(uuid, text) to authenticated;

-- Everything the return screen needs about one bill: its lines, what was
-- already returned (quantities and amounts, so the screen works out the exact
-- credit the same way post_exchange does), its age and the return window.
create or replace function public.return_bill(p_invoice_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv public.sales_invoices;
  v_business public.businesses;
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id;
  if not found
     or not (public.has_perm(v_inv.business_id, 'sales.exchange') or public.has_perm(v_inv.business_id, 'sales.credit_note'))
     or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'Bill not found' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = v_inv.business_id;

  return jsonb_build_object(
    'invoice', jsonb_build_object(
      'id', v_inv.id, 'invoice_number', v_inv.invoice_number, 'invoice_date', v_inv.invoice_date,
      'outlet_id', v_inv.outlet_id, 'status', v_inv.status, 'document_type', v_inv.document_type,
      'supply_type', v_inv.supply_type, 'is_inter_state', v_inv.is_inter_state,
      'customer_id', v_inv.customer_id, 'customer_name', v_inv.customer_name, 'customer_phone', v_inv.customer_phone,
      'customer_email', v_inv.customer_email, 'customer_gstin', v_inv.customer_gstin,
      'customer_address', v_inv.customer_address, 'customer_pincode', v_inv.customer_pincode,
      'customer_state_code', v_inv.customer_state_code,
      'total_paise', v_inv.total_paise, 'round_off_paise', v_inv.round_off_paise,
      'amount_due_paise', v_inv.amount_due_paise),
    'days_since_sale', public.ist_today() - v_inv.invoice_date,
    'window_days', public.return_window_of(v_business),
    'returned_round_off_paise',
      coalesce((select sum(c.round_off_paise) from public.credit_notes c where c.invoice_id = v_inv.id), 0),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', it.id, 'line_no', it.line_no, 'product_id', it.product_id, 'description', it.description,
               'hsn_code', it.hsn_code, 'quantity', it.quantity, 'unit_code', it.unit_code,
               'unit_price_paise', it.unit_price_paise, 'discount_paise', it.discount_paise,
               'gst_rate', it.gst_rate, 'taxable_paise', it.taxable_paise, 'cgst_paise', it.cgst_paise,
               'sgst_paise', it.sgst_paise, 'igst_paise', it.igst_paise, 'cess_paise', it.cess_paise,
               'total_paise', it.total_paise, 'track_inventory', coalesce(pr.track_inventory, false),
               'returned', jsonb_build_object(
                 'quantity', coalesce(r.qty, 0), 'taxable_paise', coalesce(r.taxable, 0),
                 'cgst_paise', coalesce(r.cgst, 0), 'sgst_paise', coalesce(r.sgst, 0),
                 'igst_paise', coalesce(r.igst, 0), 'cess_paise', coalesce(r.cess, 0)))
             order by it.line_no)
      from public.sales_invoice_items it
      left join public.products pr on pr.id = it.product_id
      left join lateral (
        select sum(c.quantity) as qty, sum(c.taxable_paise) as taxable, sum(c.cgst_paise) as cgst,
               sum(c.sgst_paise) as sgst, sum(c.igst_paise) as igst, sum(c.cess_paise) as cess
        from public.credit_note_items c where c.invoice_item_id = it.id
      ) r on true
      where it.invoice_id = v_inv.id
    ), '[]'::jsonb),
    'credit_notes', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'credit_note_number', c.credit_note_number,
                                          'credit_note_date', c.credit_note_date, 'total_paise', c.total_paise)
                       order by c.created_at)
      from public.credit_notes c where c.invoice_id = v_inv.id
    ), '[]'::jsonb)
  );
end;
$$;

revoke execute on function public.return_bill(uuid) from public, anon, authenticated;
grant execute on function public.return_bill(uuid) to authenticated;

-- ── The exchange ────────────────────────────────────────────────────────────

create or replace function public.exchange_result(p_exchange_id uuid, p_duplicate boolean, p_warnings jsonb)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object(
    'exchange_id', e.id,
    'credit_note_id', e.credit_note_id,
    'credit_note_number', c.credit_note_number,
    'return_paise', e.return_paise,
    'invoice_id', e.new_invoice_id,
    'invoice_number', i.invoice_number,
    'public_token', i.public_token,
    'set_against_due_paise', e.set_against_due_paise,
    'applied_paise', e.applied_paise,
    'new_bill_paise', e.new_bill_paise,
    'customer_pays_paise', e.customer_pays_paise,
    'refund_paise', e.refund_paise,
    'refund_mode', e.refund_mode,
    'kept_paise', e.kept_paise,
    'store_credit_code', s.code,
    'outside_window', e.outside_window,
    'duplicate', p_duplicate,
    'warnings', coalesce(p_warnings, '[]'::jsonb)
  )
  from public.exchanges e
  join public.credit_notes c on c.id = e.credit_note_id
  left join public.sales_invoices i on i.id = e.new_invoice_id
  left join public.store_credits s on s.credit_note_id = e.credit_note_id
  where e.id = p_exchange_id;
$$;

revoke execute on function public.exchange_result(uuid, boolean, jsonb) from public, anon, authenticated;

-- p: the new bill exactly as post_sales_invoice takes it (business_id, outlet_id,
--    client_uuid, items, totals, payments = what the customer pays now on top of
--    the credit note), or just business_id + client_uuid for a return with no new
--    items. Plus:
-- p.exchange: {
--   invoice_id      the bill being returned against,
--   lines           [{invoice_item_id, quantity, reason: size|defect|changed_mind|wrong_item|other, restock: bool}],
--   refund_mode     cash|upi|card|bank_transfer for money given back; null = keep it as store credit,
--   note            optional text for the credit note's reason,
--   override_reason required when the bill is older than the return window,
--   approved_by     SEAM for the manager PIN: the user who approved an over-window
--                   return. Set ONLY by the server after it has checked that
--                   person's PIN; they need sales.return_override.
-- }
-- Server only (service role): called from lib/exchange/actions.ts with the
-- signed-in user as p_actor, after postInvoice has re-checked the new bill.
create or replace function public.post_exchange(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ex jsonb := coalesce(p -> 'exchange', '{}'::jsonb);
  v_client_uuid uuid := (p ->> 'client_uuid')::uuid;
  v_business_id uuid := (p ->> 'business_id')::uuid;
  v_refund_mode text := nullif(v_ex ->> 'refund_mode', '');
  v_override text := nullif(trim(coalesce(v_ex ->> 'override_reason', '')), '');
  v_approved_by uuid := nullif(v_ex ->> 'approved_by', '')::uuid;
  v_note text := nullif(trim(coalesce(v_ex ->> 'note', '')), '');
  v_has_bill boolean := jsonb_array_length(coalesce(p -> 'items', '[]'::jsonb)) > 0;
  v_existing public.exchanges;
  v_inv public.sales_invoices;
  v_business public.businesses;
  v_series public.invoice_series;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_days integer;
  v_window integer;
  v_outside boolean := false;
  v_req jsonb;
  v_item public.sales_invoice_items;
  v_prev record;
  v_qty numeric;
  v_remaining numeric;
  v_reason_code text;
  v_restock boolean;
  v_line integer := 0;
  v_rows jsonb := '[]'::jsonb;
  v_row jsonb;
  v_total_share bigint;
  v_taxable bigint; v_cgst bigint; v_sgst bigint; v_igst bigint; v_cess bigint; v_gst bigint;
  v_sum bigint := 0;
  v_sum_taxable bigint := 0; v_sum_cgst bigint := 0; v_sum_sgst bigint := 0;
  v_sum_igst bigint := 0; v_sum_cess bigint := 0;
  v_fully_returned boolean;
  v_round_off bigint := 0;
  v_total bigint;
  v_due_adjust bigint;
  v_avail bigint;
  v_new_total bigint := 0;
  v_applied bigint := 0;
  v_left bigint;
  v_refund bigint := 0;
  v_kept bigint := 0;
  v_pays bigint := 0;
  v_rest bigint;
  v_number text;
  v_note_id uuid := gen_random_uuid();
  v_reason text;
  v_any_restock boolean := false;
  v_code text;
  v_credit_id uuid;
  v_payload jsonb;
  v_result jsonb;
  v_new_invoice_id uuid;
  v_new_number text;
  v_exchange_id uuid;
  v_labels text;
begin
  -- 1. A retried request returns what was already done.
  if v_client_uuid is null or v_business_id is null then
    raise exception 'Missing request id or business';
  end if;
  select * into v_existing from public.exchanges where client_uuid = v_client_uuid;
  if found then
    if v_existing.business_id <> v_business_id then
      raise exception 'Duplicate request id';
    end if;
    return public.exchange_result(v_existing.id, true, '[]'::jsonb);
  end if;

  -- 2. The bill being returned against, and who is asking.
  select * into v_inv from public.sales_invoices where id = nullif(v_ex ->> 'invoice_id', '')::uuid for update;
  if not found or v_inv.business_id <> v_business_id
     or not (public.has_perm_for(p_actor, v_business_id, 'sales.exchange')
             or public.has_perm_for(p_actor, v_business_id, 'sales.credit_note'))
     or not public.can_access_outlet_for(p_actor, v_inv.outlet_id) then
    raise exception 'You are not allowed to take returns on this bill' using errcode = '42501';
  end if;
  if v_inv.status = 'cancelled' then
    raise exception 'This bill is cancelled, so nothing can be returned against it';
  end if;
  if v_refund_mode is not null and v_refund_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
    raise exception 'Unknown refund mode';
  end if;
  if nullif(p ->> 'outlet_id', '') is not null
     and (not exists (select 1 from public.outlets o where o.id = (p ->> 'outlet_id')::uuid and o.business_id = v_business_id)
          or not public.can_access_outlet_for(p_actor, (p ->> 'outlet_id')::uuid)) then
    raise exception 'You do not have access to this outlet' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = v_business_id;

  -- 3. Return window.
  v_days := v_today - v_inv.invoice_date;
  v_window := public.return_window_of(v_business);
  v_outside := v_window is not null and v_days > v_window;
  if v_outside then
    if not (public.has_perm_for(p_actor, v_business_id, 'sales.return_override')
            or (v_approved_by is not null and public.has_perm_for(v_approved_by, v_business_id, 'sales.return_override'))) then
      raise exception '%', format('This bill is %s days old and returns are accepted within %s days. Ask the owner or a manager to allow it.',
                                  v_days, v_window)
        using hint = 'return_window';
    end if;
    if v_override is null or length(v_override) < 3 then
      raise exception 'Give a reason for taking this return after the return window' using hint = 'return_window';
    end if;
  else
    v_approved_by := null;
    v_override := null;
  end if;

  -- 4. The returned lines, valued at what the customer actually paid for them.
  --    A part of a line gets its share of the line total (so 1 of "3 for ₹1,598"
  --    is ₹532.67), split back into taxable value and tax; the last unit returned
  --    gets exactly what is left, so the shares always add up to the line.
  for v_req in select * from jsonb_array_elements(coalesce(v_ex -> 'lines', '[]'::jsonb)) loop
    v_qty := round((v_req ->> 'quantity')::numeric, 3);
    if v_qty is null or v_qty <= 0 then
      continue;
    end if;
    select * into v_item from public.sales_invoice_items
    where id = (v_req ->> 'invoice_item_id')::uuid and invoice_id = v_inv.id;
    if not found then
      raise exception 'Item does not belong to this bill';
    end if;
    if v_rows @> jsonb_build_array(jsonb_build_object('invoice_item_id', v_item.id)) then
      raise exception 'The same line was listed twice';
    end if;
    v_reason_code := nullif(v_req ->> 'reason', '');
    if v_reason_code is not null and v_reason_code not in ('size', 'defect', 'changed_mind', 'wrong_item', 'other') then
      raise exception 'Unknown return reason';
    end if;
    v_restock := coalesce((v_req ->> 'restock')::boolean, true);

    select coalesce(sum(quantity), 0) as qty, coalesce(sum(taxable_paise), 0) as taxable,
           coalesce(sum(cgst_paise), 0) as cgst, coalesce(sum(sgst_paise), 0) as sgst,
           coalesce(sum(igst_paise), 0) as igst, coalesce(sum(cess_paise), 0) as cess
    into v_prev from public.credit_note_items where invoice_item_id = v_item.id;

    v_remaining := v_item.quantity - v_prev.qty;
    if v_qty > v_remaining then
      raise exception 'Only % of "%" can still be returned',
        trim(trailing '.' from trim(trailing '0' from v_remaining::text)), v_item.description;
    end if;

    if v_qty = v_remaining then
      v_taxable := v_item.taxable_paise - v_prev.taxable;
      v_cgst := v_item.cgst_paise - v_prev.cgst;
      v_sgst := v_item.sgst_paise - v_prev.sgst;
      v_igst := v_item.igst_paise - v_prev.igst;
      v_cess := v_item.cess_paise - v_prev.cess;
    else
      v_total_share := round(v_item.total_paise * v_qty / v_item.quantity)::bigint;
      v_taxable := least(round(v_item.taxable_paise * v_qty / v_item.quantity)::bigint, v_item.taxable_paise - v_prev.taxable);
      v_cess := least(round(v_item.cess_paise * v_qty / v_item.quantity)::bigint, v_item.cess_paise - v_prev.cess);
      v_gst := greatest(v_total_share - v_taxable - v_cess, 0);
      if v_item.igst_paise > 0 then
        v_igst := least(v_gst, v_item.igst_paise - v_prev.igst);
        v_cgst := 0;
        v_sgst := 0;
      else
        v_igst := 0;
        v_cgst := least(v_gst / 2, v_item.cgst_paise - v_prev.cgst);
        v_sgst := least(v_gst - v_gst / 2, v_item.sgst_paise - v_prev.sgst);
      end if;
    end if;

    v_line := v_line + 1;
    v_any_restock := v_any_restock or v_restock;
    v_rows := v_rows || jsonb_build_object(
      'invoice_item_id', v_item.id, 'line_no', v_line, 'product_id', v_item.product_id,
      'description', v_item.description, 'hsn_code', v_item.hsn_code, 'quantity', v_qty,
      'unit_code', v_item.unit_code, 'unit_price_paise', v_item.unit_price_paise,
      'taxable_paise', v_taxable, 'gst_rate', v_item.gst_rate, 'cess_rate', v_item.cess_rate,
      'cgst_paise', v_cgst, 'sgst_paise', v_sgst, 'igst_paise', v_igst, 'cess_paise', v_cess,
      'reason', v_reason_code, 'restock', v_restock
    );
    v_sum_taxable := v_sum_taxable + v_taxable;
    v_sum_cgst := v_sum_cgst + v_cgst;
    v_sum_sgst := v_sum_sgst + v_sgst;
    v_sum_igst := v_sum_igst + v_igst;
    v_sum_cess := v_sum_cess + v_cess;
  end loop;

  if v_line = 0 then
    raise exception 'Pick at least one item that is coming back';
  end if;

  -- 5. Round-off. The last return of a bill gives back the bill's own round-off
  --    (so the customer gets exactly what they paid); any other return is
  --    rounded to the rupee like a bill, so no paise change hands at the counter.
  select not exists (
    select 1
    from public.sales_invoice_items i
    where i.invoice_id = v_inv.id
      and i.quantity
          - coalesce((select sum(c.quantity) from public.credit_note_items c where c.invoice_item_id = i.id), 0)
          - coalesce((select sum((r ->> 'quantity')::numeric) from jsonb_array_elements(v_rows) r
                      where (r ->> 'invoice_item_id')::uuid = i.id), 0) > 0
  ) into v_fully_returned;
  v_sum := v_sum_taxable + v_sum_cgst + v_sum_sgst + v_sum_igst + v_sum_cess;
  if v_fully_returned then
    v_round_off := v_inv.round_off_paise
      - coalesce((select sum(round_off_paise) from public.credit_notes where invoice_id = v_inv.id), 0);
  elsif v_business.round_off_enabled then
    v_round_off := (round(v_sum / 100.0) * 100)::bigint - v_sum;
  end if;
  v_total := v_sum + v_round_off;
  if v_total < 0 then
    v_round_off := v_round_off - v_total;
    v_total := 0;
  end if;

  -- 6. Where the credit goes: what the customer still owes on that bill first,
  --    then the new bill, then back to the customer or kept as store credit.
  v_due_adjust := least(v_inv.amount_due_paise, v_total);
  v_avail := v_total - v_due_adjust;
  if v_has_bill then
    v_new_total := (p ->> 'total_paise')::bigint;
    v_applied := least(v_avail, v_new_total);
    v_pays := v_new_total - v_applied;
    select coalesce(sum((x ->> 'amount_paise')::bigint), 0) into v_rest
    from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) x;
    if v_rest <> v_pays then
      raise exception '%', format('The customer pays ₹%s now, not ₹%s. Check the amounts and try again.',
                                  to_char(v_pays / 100.0, 'FM999999999990.00'), to_char(v_rest / 100.0, 'FM999999999990.00'))
        using hint = 'amount_changed';
    end if;
  end if;
  v_left := v_avail - v_applied;
  if v_refund_mode is null then
    v_kept := v_left;
  else
    v_refund := v_left;
  end if;

  -- 7. The credit note.
  select string_agg(distinct case r ->> 'reason'
                      when 'size' then 'wrong size' when 'defect' then 'defective'
                      when 'changed_mind' then 'changed mind' when 'wrong_item' then 'wrong item'
                      when 'other' then 'other' end, ', ')
  into v_labels from jsonb_array_elements(v_rows) r;
  v_reason := left(coalesce(v_note,
                            case when v_has_bill then 'Exchange' else 'Return' end
                            || coalesce(': ' || v_labels, '')), 300);

  v_series := public.lock_series(v_inv.business_id, v_inv.outlet_id, null, 'credit_note', v_fy);
  v_number := public.format_series_number(v_series.number_format, v_series.prefix, v_fy, v_series.next_number);
  update public.invoice_series set next_number = v_series.next_number + 1 where id = v_series.id;

  insert into public.credit_notes (
    id, business_id, outlet_id, invoice_id, series_id, credit_note_number, financial_year, credit_note_date,
    seller_gstin, reason, restock, is_inter_state,
    taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, round_off_paise, total_paise,
    adjusted_against_due_paise, refund_paise, refund_mode, created_by
  ) values (
    v_note_id, v_inv.business_id, v_inv.outlet_id, v_inv.id, v_series.id, v_number, v_fy, v_today,
    v_inv.seller_gstin, v_reason, v_any_restock, v_inv.is_inter_state,
    v_sum_taxable, v_sum_cgst, v_sum_sgst, v_sum_igst, v_sum_cess, v_round_off, v_total,
    -- Set off against bills: what was owed on the old one plus what pays for the new one.
    v_due_adjust + v_applied,
    -- The rest: refund_mode says how it was paid back; null = kept as store credit.
    v_left, case when v_left > 0 then v_refund_mode end,
    p_actor
  );

  for v_row in select * from jsonb_array_elements(v_rows) loop
    insert into public.credit_note_items (
      credit_note_id, business_id, invoice_item_id, line_no, product_id, description, hsn_code, quantity,
      unit_code, unit_price_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise, return_reason, restocked
    ) values (
      v_note_id, v_inv.business_id, (v_row ->> 'invoice_item_id')::uuid, (v_row ->> 'line_no')::integer,
      nullif(v_row ->> 'product_id', '')::uuid, v_row ->> 'description', v_row ->> 'hsn_code',
      (v_row ->> 'quantity')::numeric, v_row ->> 'unit_code', (v_row ->> 'unit_price_paise')::bigint,
      (v_row ->> 'taxable_paise')::bigint, (v_row ->> 'gst_rate')::numeric, (v_row ->> 'cess_rate')::numeric,
      (v_row ->> 'cgst_paise')::bigint, (v_row ->> 'sgst_paise')::bigint, (v_row ->> 'igst_paise')::bigint,
      (v_row ->> 'cess_paise')::bigint,
      (v_row ->> 'taxable_paise')::bigint + (v_row ->> 'cgst_paise')::bigint + (v_row ->> 'sgst_paise')::bigint
        + (v_row ->> 'igst_paise')::bigint + (v_row ->> 'cess_paise')::bigint,
      nullif(v_row ->> 'reason', ''), (v_row ->> 'restock')::boolean
    );

    -- Stock: the item comes back; a damaged one is written off straight away
    -- (shown in the stock history as "Adjustment · Damage").
    if nullif(v_row ->> 'product_id', '') is not null
       and coalesce((select track_inventory from public.products where id = (v_row ->> 'product_id')::uuid), false) then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_inv.business_id, v_inv.outlet_id, (v_row ->> 'product_id')::uuid, (v_row ->> 'quantity')::numeric,
              'sale_return', 'credit_notes', v_note_id, 'Return ' || v_number || ' against ' || v_inv.invoice_number, p_actor);
      if not (v_row ->> 'restock')::boolean then
        insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                            source_table, source_id, reason, note, created_by)
        values (v_inv.business_id, v_inv.outlet_id, (v_row ->> 'product_id')::uuid, -((v_row ->> 'quantity')::numeric),
                'adjustment', 'credit_notes', v_note_id, 'damage', 'Damaged return ' || v_number, p_actor);
      end if;
    end if;
  end loop;

  if v_due_adjust > 0 then
    update public.sales_invoices set amount_due_paise = amount_due_paise - v_due_adjust where id = v_inv.id;
  end if;

  perform public.write_audit(v_inv.business_id, p_actor, 'sale.credit_note', 'credit_notes', v_note_id, null,
    jsonb_build_object('credit_note_number', v_number, 'invoice_number', v_inv.invoice_number,
                       'total_paise', v_total, 'reason', v_reason, 'restock', v_any_restock, 'exchange', v_has_bill));

  -- 8. Store credit: what pays for the new bill now, plus what the customer keeps.
  if v_applied + v_kept > 0 then
    v_code := v_number;
    if exists (select 1 from public.store_credits where business_id = v_business_id and upper(code) = upper(v_code)) then
      v_code := v_number || '-' || upper(left(replace(v_note_id::text, '-', ''), 4));
    end if;
    insert into public.store_credits (business_id, outlet_id, credit_note_id, customer_id, customer_name, customer_phone,
                                      code, original_paise, balance_paise, created_by)
    values (v_business_id, v_inv.outlet_id, v_note_id,
            coalesce(v_inv.customer_id,
                     (select c.id from public.customers c
                      where c.id = nullif(p ->> 'customer_id', '')::uuid and c.business_id = v_business_id)),
            coalesce(v_inv.customer_name, nullif(trim(coalesce(p -> 'customer' ->> 'name', '')), '')),
            coalesce(v_inv.customer_phone, nullif(p -> 'customer' ->> 'phone', '')),
            v_code, v_applied + v_kept, v_applied + v_kept, p_actor)
    returning id into v_credit_id;
    insert into public.store_credit_entries (business_id, store_credit_id, kind, amount_paise, note, created_by)
    values (v_business_id, v_credit_id, 'issued', v_applied + v_kept, 'Credit note ' || v_number, p_actor);
  end if;

  -- 9. The new bill, paid first by the credit note (the trigger on sales_payments
  --    takes it off the store credit), then by what the customer pays now.
  if v_has_bill then
    v_payload := p - 'exchange';
    if v_applied > 0 then
      v_payload := jsonb_set(v_payload, '{payments}',
        jsonb_build_array(jsonb_build_object('mode', 'store_credit', 'amount_paise', v_applied, 'reference', v_code))
        || coalesce(p -> 'payments', '[]'::jsonb));
    end if;
    v_result := public.post_sales_invoice(p_actor, v_payload);
    if coalesce((v_result ->> 'duplicate')::boolean, false) then
      raise exception 'This bill was already saved. Open the sales list to check it.';
    end if;
    v_new_invoice_id := (v_result ->> 'invoice_id')::uuid;
    v_new_number := v_result ->> 'invoice_number';
  end if;

  -- 10. The record of what happened at the counter.
  insert into public.exchanges (
    business_id, outlet_id, client_uuid, original_invoice_id, credit_note_id, new_invoice_id,
    return_paise, set_against_due_paise, applied_paise, new_bill_paise, customer_pays_paise,
    refund_paise, refund_mode, kept_paise, days_since_sale, window_days, outside_window,
    override_reason, approved_by, created_by
  ) values (
    v_business_id, coalesce(nullif(p ->> 'outlet_id', '')::uuid, v_inv.outlet_id), v_client_uuid, v_inv.id, v_note_id,
    v_new_invoice_id, v_total, v_due_adjust, v_applied, v_new_total, v_pays,
    v_refund, case when v_refund > 0 then v_refund_mode end, v_kept, v_days, v_window, v_outside,
    v_override, v_approved_by, p_actor
  ) returning id into v_exchange_id;

  perform public.write_audit(v_business_id, p_actor, case when v_has_bill then 'sale.exchange' else 'sale.return' end,
    'exchanges', v_exchange_id, null,
    jsonb_build_object('invoice_number', v_inv.invoice_number, 'credit_note_number', v_number,
                       'new_invoice_number', v_new_number, 'return_paise', v_total, 'new_bill_paise', v_new_total,
                       'customer_pays_paise', v_pays, 'refund_paise', v_refund, 'refund_mode', v_refund_mode,
                       'kept_paise', v_kept, 'days_since_sale', v_days));
  if v_outside then
    perform public.write_audit(v_business_id, p_actor, 'sale.return_override', 'exchanges', v_exchange_id, null,
      jsonb_build_object('invoice_number', v_inv.invoice_number, 'days_since_sale', v_days, 'window_days', v_window,
                         'reason', v_override, 'approved_by', v_approved_by));
  end if;

  return public.exchange_result(v_exchange_id, false, coalesce(v_result -> 'warnings', '[]'::jsonb));
end;
$$;

revoke execute on function public.post_exchange(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.post_exchange(uuid, jsonb) to service_role;
