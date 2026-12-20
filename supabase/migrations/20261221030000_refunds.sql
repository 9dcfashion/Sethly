-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 2 refunds: a return paid back several ways, a refund that failed,
-- a cash-refund limit per role, "cannot be returned" items, returns by batch
-- ════════════════════════════════════════════════════════════════════════════
-- What the 30 hard cases found (D10, D13, D14, D11, D12, D09):
--   * a return gave everything back ONE way, so the ₹1,200 of store credit a bill
--     was partly paid with was either paid out as money or the whole refund became
--     store credit;
--   * a UPI / card refund the bank rejected left no record, and paying it in cash
--     instead was not in the drawer;
--   * any cashier could give back any amount in cash;
--   * a tinted tin or cut wire could be returned like anything else;
--   * a medicine came back with no check of the batch it was sold from.
--
-- Now:
--   1. post_exchange takes p.exchange.refunds = [{mode, amount_paise, reference}]:
--      store credit (restored first when the bill was paid with store credit) plus
--      ONE money mode (cash / UPI / card / bank transfer). Every way money went back
--      is a row of credit_note_refunds. Old callers (refund_mode only) work exactly
--      as before.
--   2. refund_failed(): a UPI / card refund marked failed (kept, with when / who /
--      why) and paid another way: cash (a "Refund" paid-out in the drawer), UPI
--      again, card, bank transfer, or store credit.
--   3. roles.max_cash_refund_paise (null = no limit; the Owner never has one). A
--      cash refund above the person's limit needs a manager's PIN (an approval of
--      the existing kind return_override for that bill, up to the amount). Checked
--      by a trigger on credit_notes, so every way of making a credit note obeys it.
--   4. products.no_return (+ no_return_reason): refused at return unless the person
--      has sales.return_override or a manager approved (return_override, the bill).
--      Checked by a trigger on credit_note_items (all credit note paths).
--   5. credit_note_items.batch_id and stock_movements.batch_id: the batch a returned
--      item goes back into, from the sold line's meta.batch_id (the stock builder's
--      batch pick). post_exchange refuses a strip whose batch number is not the one
--      sold on that bill.
--   6. post_exchange posts the new bill through post_sales_invoice_trade (serials,
--      old-item / finance / bank-offer tenders and line meta, like the POS) or, with
--      p.exchange.discount_approval_id, post_sales_invoice_approved (a discount above
--      the cashier's limit approved by a manager's PIN, like the POS).
--
-- Additive only: new nullable / defaulted columns, one new table, new functions;
-- post_exchange, exchange_result and return_bill keep their signatures and their
-- old answers for old callers. Every limit and flag starts off (null / false), so
-- nothing changes for a shop until the owner sets them.

-- ── 1. Settings and flags ───────────────────────────────────────────────────

alter table public.roles
  add column if not exists max_cash_refund_paise bigint
    check (max_cash_refund_paise is null or max_cash_refund_paise between 0 and 99999999999);
comment on column public.roles.max_cash_refund_paise is
  'Most cash this role may give back on one return without a manager''s PIN. Null = no limit. Ignored for the Owner.';

alter table public.products
  add column if not exists no_return boolean not null default false,
  add column if not exists no_return_reason text
    check (no_return_reason is null or length(trim(no_return_reason)) between 1 and 60);
comment on column public.products.no_return is
  'Cannot be returned (made to order, tinted, cut to length, hygiene). A manager can allow a return with their PIN.';

alter table public.credit_note_items
  add column if not exists batch_id uuid references public.stock_batches (id) on delete restrict;
create index if not exists credit_note_items_batch_idx on public.credit_note_items (batch_id) where batch_id is not null;

alter table public.stock_movements
  add column if not exists batch_id uuid references public.stock_batches (id) on delete restrict;
create index if not exists stock_movements_batch_idx on public.stock_movements (batch_id) where batch_id is not null;

-- Most cash p_user may give back on one return without a manager. Null = no limit
-- (the Owner, a role with no limit set, or no person: system-made notes).
create or replace function public.cash_refund_limit_for(p_user uuid, p_business_id uuid)
returns bigint
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select case when p_user is null then null else (
    select case when r.system_key = 'owner' then null else r.max_cash_refund_paise end
    from public.business_members m
    join public.roles r on r.id = m.role_id
    where m.business_id = p_business_id and m.user_id = p_user and m.is_active
    limit 1) end;
$$;

revoke execute on function public.cash_refund_limit_for(uuid, uuid) from public, anon, authenticated;

-- The manager approval (kind return_override, for this bill) that use_approval put in
-- this transaction, or null.
create or replace function public.return_approval_in_scope(p_business_id uuid, p_invoice_id uuid)
returns public.manager_approvals
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid := public.approval_in_scope(p_business_id, array['return_override'], p_invoice_id);
  v public.manager_approvals;
begin
  if v_id is null then
    return null;
  end if;
  select * into v from public.manager_approvals where id = v_id;
  return v;
end;
$$;

revoke execute on function public.return_approval_in_scope(uuid, uuid) from public, anon, authenticated;

-- Raises when p_actor may not give back p_cash in cash on a return against p_invoice:
-- above their limit it needs the approval in this transaction, for at least that
-- amount, from someone whose own limit covers it. Returns the approval used (or null).
create or replace function public.check_cash_refund(p_actor uuid, p_business_id uuid, p_invoice_id uuid, p_cash bigint)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_limit bigint;
  v public.manager_approvals;
  v_approver_limit bigint;
begin
  if coalesce(p_cash, 0) <= 0 then
    return null;
  end if;
  v_limit := public.cash_refund_limit_for(p_actor, p_business_id);
  if v_limit is null or p_cash <= v_limit then
    return null;
  end if;
  v := public.return_approval_in_scope(p_business_id, p_invoice_id);
  if v.id is null or coalesce(v.amount_paise, -1) < p_cash then
    raise exception '%', format('Cash refunds above ₹%s need a manager. Ask the owner or a manager to approve ₹%s with their PIN.',
                                to_char(v_limit / 100.0, 'FM999999999990.00'), to_char(p_cash / 100.0, 'FM999999999990.00'))
      using hint = 'cash_refund_limit';
  end if;
  v_approver_limit := public.cash_refund_limit_for(v.approved_by, p_business_id);
  if v_approver_limit is not null and v_approver_limit < p_cash then
    raise exception '%', format('%s may approve cash refunds up to ₹%s. Ask the owner.', public.controls_person(v.approved_by),
                                to_char(v_approver_limit / 100.0, 'FM999999999990.00'))
      using hint = 'cash_refund_limit';
  end if;
  return v.id;
end;
$$;

revoke execute on function public.check_cash_refund(uuid, uuid, uuid, bigint) from public, anon, authenticated;

-- ── 2. Every credit note: the cash limit ────────────────────────────────────
-- A credit note that gives money back in cash (create_credit_note, post_exchange,
-- a serial taken back, ...) above the maker's limit needs the approval.
create or replace function public.guard_credit_note_cash_refund()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_approval uuid;
begin
  if new.refund_mode = 'cash' and new.refund_paise > 0 then
    v_approval := public.check_cash_refund(new.created_by, new.business_id, new.invoice_id, new.refund_paise);
    if v_approval is not null then
      perform public.write_audit(new.business_id, new.created_by, 'sale.cash_refund_approved', 'credit_notes', new.id, null,
        jsonb_build_object('credit_note_number', new.credit_note_number, 'cash_paise', new.refund_paise,
                           'limit_paise', public.cash_refund_limit_for(new.created_by, new.business_id),
                           'approval_id', v_approval,
                           'approved_by', (select approved_by from public.manager_approvals where id = v_approval)));
    end if;
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_credit_note_cash_refund() from public, anon, authenticated;

drop trigger if exists credit_notes_cash_refund_limit on public.credit_notes;
create trigger credit_notes_cash_refund_limit before insert on public.credit_notes
  for each row execute function public.guard_credit_note_cash_refund();

-- ── 3. Every credit note line: "cannot be returned" and the batch ───────────
-- A product marked no_return is refused unless the note's maker has
-- sales.return_override or a manager approved this bill (logged either way).
-- A value-only credit note (no goods back, e.g. a price drop) may set
-- `sethly.allow_no_return = on` for its transaction to skip this.
-- The batch the item goes back into is the one the bill sold (meta.batch_id).
create or replace function public.guard_credit_note_item_return()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_note public.credit_notes;
  v_product public.products;
  v_meta jsonb;
  v_batch uuid;
  v_approval public.manager_approvals;
begin
  if new.batch_id is null then
    select si.meta into v_meta from public.sales_invoice_items si where si.id = new.invoice_item_id;
    if jsonb_typeof(v_meta) = 'object'
       and coalesce(v_meta ->> 'batch_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      select b.id into v_batch from public.stock_batches b
      where b.id = (v_meta ->> 'batch_id')::uuid and b.business_id = new.business_id and b.product_id = new.product_id;
      new.batch_id := v_batch;
    end if;
  end if;

  if new.product_id is null or coalesce(current_setting('sethly.allow_no_return', true), '') = 'on' then
    return new;
  end if;
  select * into v_product from public.products where id = new.product_id;
  if not coalesce(v_product.no_return, false) then
    return new;
  end if;
  select * into v_note from public.credit_notes where id = new.credit_note_id;
  if v_note.created_by is not null and public.has_perm_for(v_note.created_by, new.business_id, 'sales.return_override') then
    perform public.write_audit(new.business_id, v_note.created_by, 'sale.no_return_override', 'credit_notes', new.credit_note_id, null,
      jsonb_build_object('credit_note_number', v_note.credit_note_number, 'product', v_product.name,
                         'reason', v_product.no_return_reason, 'quantity', new.quantity));
    return new;
  end if;
  v_approval := public.return_approval_in_scope(new.business_id, v_note.invoice_id);
  if v_approval.id is not null then
    perform public.write_audit(new.business_id, v_note.created_by, 'sale.no_return_override', 'credit_notes', new.credit_note_id, null,
      jsonb_build_object('credit_note_number', v_note.credit_note_number, 'product', v_product.name,
                         'reason', v_product.no_return_reason, 'quantity', new.quantity,
                         'approval_id', v_approval.id, 'approved_by', v_approval.approved_by));
    return new;
  end if;
  raise exception '%', format('"%s" cannot be returned%s. Ask the owner or a manager to allow it with their PIN.',
                              v_product.name, coalesce(' (' || lower(v_product.no_return_reason) || ')', ''))
    using hint = 'no_return';
end;
$$;

revoke execute on function public.guard_credit_note_item_return() from public, anon, authenticated;

drop trigger if exists credit_note_items_return_rules on public.credit_note_items;
create trigger credit_note_items_return_rules before insert on public.credit_note_items
  for each row execute function public.guard_credit_note_item_return();

-- The stock a return puts back carries the line's batch (create_credit_note writes
-- the movement right after the line; post_exchange sets it itself).
create or replace function public.stock_movement_return_batch()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.batch_id is null then
    select c.batch_id into new.batch_id
    from public.credit_note_items c
    where c.credit_note_id = new.source_id and c.product_id = new.product_id and c.batch_id is not null
    order by c.line_no desc
    limit 1;
  end if;
  return new;
end;
$$;

revoke execute on function public.stock_movement_return_batch() from public, anon, authenticated;

drop trigger if exists stock_movements_return_batch on public.stock_movements;
create trigger stock_movements_return_batch before insert on public.stock_movements
  for each row when (new.source_table = 'credit_notes' and new.movement_type in ('sale_return', 'adjustment'))
  execute function public.stock_movement_return_batch();

-- ── 4. How the money went back ──────────────────────────────────────────────
-- One row per way a credit note's money went back: store credit, cash, UPI, card,
-- bank transfer. A UPI / card / bank refund the bank rejected becomes 'failed'
-- (once, never deleted) and the row that paid it instead points at it.
create table public.credit_note_refunds (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  -- Where the money was given back (the outlet that paid a failed refund in cash).
  outlet_id         uuid not null references public.outlets (id) on delete restrict,
  credit_note_id    uuid not null references public.credit_notes (id) on delete restrict,
  exchange_id       uuid references public.exchanges (id) on delete restrict,
  mode              text not null check (mode in ('store_credit', 'cash', 'upi', 'card', 'bank_transfer')),
  amount_paise      bigint not null check (amount_paise > 0 and amount_paise <= 99999999999),
  status            text not null default 'paid' check (status in ('paid', 'failed')),
  reference         text check (reference is null or length(reference) <= 100),
  store_credit_id   uuid references public.store_credits (id) on delete restrict,
  cash_movement_id  uuid references public.cash_movements (id) on delete restrict,
  replaces_id       uuid unique references public.credit_note_refunds (id) on delete restrict,
  approval_id       uuid references public.manager_approvals (id) on delete set null,
  note              text check (note is null or length(note) <= 200),
  failed_at         timestamptz,
  failed_by         uuid references auth.users (id) on delete set null,
  failure_note      text check (failure_note is null or length(failure_note) <= 200),
  -- Idempotency key of the screen that paid a failed refund another way.
  client_uuid       uuid unique,
  created_by        uuid references auth.users (id) on delete set null,
  created_at        timestamptz not null default now(),
  constraint credit_note_refunds_store_credit check ((mode = 'store_credit') = (store_credit_id is not null) or status = 'failed'),
  constraint credit_note_refunds_failed check ((status = 'failed') = (failed_at is not null)),
  constraint credit_note_refunds_failable check (status = 'paid' or mode in ('upi', 'card', 'bank_transfer'))
);

create index credit_note_refunds_note_idx on public.credit_note_refunds (credit_note_id, created_at);
create index credit_note_refunds_business_idx on public.credit_note_refunds (business_id, created_at desc);
create index credit_note_refunds_outlet_idx on public.credit_note_refunds (outlet_id);
create index credit_note_refunds_exchange_idx on public.credit_note_refunds (exchange_id) where exchange_id is not null;
create index credit_note_refunds_store_credit_idx on public.credit_note_refunds (store_credit_id) where store_credit_id is not null;
create index credit_note_refunds_cash_idx on public.credit_note_refunds (cash_movement_id) where cash_movement_id is not null;
create index credit_note_refunds_approval_idx on public.credit_note_refunds (approval_id) where approval_id is not null;
create index credit_note_refunds_created_by_idx on public.credit_note_refunds (created_by);
create index credit_note_refunds_failed_by_idx on public.credit_note_refunds (failed_by);

-- A record: only "it failed" can be filled in, once (and a person's name cleared
-- when their account goes). Never deleted.
create or replace function public.guard_credit_note_refunds()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_people text[] := array['created_by', 'failed_by', 'approval_id'];
  v_fail text[] := array['status', 'failed_at', 'failed_by', 'failure_note'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'Refund records cannot be deleted';
    end if;
    return old;
  end if;
  if (to_jsonb(new) - v_people) = (to_jsonb(old) - v_people)
     and not exists (select 1 from unnest(v_people) k where to_jsonb(new) ->> k is not null and to_jsonb(new) ->> k is distinct from to_jsonb(old) ->> k) then
    return new;
  end if;
  if old.status = 'paid' and new.status = 'failed' and (to_jsonb(new) - v_fail) = (to_jsonb(old) - v_fail) then
    return new;
  end if;
  raise exception 'Refund records cannot be changed';
end;
$$;

revoke execute on function public.guard_credit_note_refunds() from public, anon, authenticated;

create trigger credit_note_refunds_guard before update or delete on public.credit_note_refunds
  for each row execute function public.guard_credit_note_refunds();

alter table public.credit_note_refunds enable row level security;
-- Whoever may see the credit note sees how its money went back.
create policy credit_note_refunds_select on public.credit_note_refunds for select to authenticated
  using (exists (select 1 from public.credit_notes c where c.id = credit_note_id));

revoke all on public.credit_note_refunds from public, anon, authenticated;
grant select on public.credit_note_refunds to authenticated;
grant all on public.credit_note_refunds to service_role;

-- The ways money went back on a note, for screens.
create or replace function public.credit_note_refund_list(p_credit_note_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', r.id, 'mode', r.mode, 'amount_paise', r.amount_paise, 'status', r.status, 'reference', r.reference,
           'store_credit_code', sc.code, 'replaces_id', r.replaces_id, 'note', r.note,
           'failed_at', r.failed_at, 'failure_note', r.failure_note, 'failed_by_name', public.controls_person(r.failed_by),
           'approved_by_name', (select public.controls_person(a.approved_by) from public.manager_approvals a where a.id = r.approval_id),
           'created_at', r.created_at, 'created_by_name', public.controls_person(r.created_by))
         order by r.created_at, (r.mode <> 'store_credit'), r.id), '[]'::jsonb)
  from public.credit_note_refunds r
  left join public.store_credits sc on sc.id = r.store_credit_id
  where r.credit_note_id = p_credit_note_id;
$$;

revoke execute on function public.credit_note_refund_list(uuid) from public, anon, authenticated;

-- The same, for the signed-in person who may see the credit note.
create or replace function public.credit_note_refunds_of(p_credit_note_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_note public.credit_notes;
begin
  select * into v_note from public.credit_notes where id = p_credit_note_id;
  if not found or not public.can_access_outlet(v_note.outlet_id)
     or not (public.has_perm(v_note.business_id, 'sales.view_all')
             or public.has_perm(v_note.business_id, 'sales.exchange')
             or public.has_perm(v_note.business_id, 'sales.credit_note')
             or (public.has_perm(v_note.business_id, 'sales.view_own') and v_note.created_by = auth.uid())) then
    raise exception 'Credit note not found' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'refunds', public.credit_note_refund_list(v_note.id),
    -- A note made before this table (or on the older credit note screen) has no rows:
    -- its own refund columns say how the money went back.
    'note_refund_paise', v_note.refund_paise,
    'note_refund_mode', v_note.refund_mode,
    'has_store_credit', exists (select 1 from public.store_credits s where s.credit_note_id = v_note.id));
end;
$$;

revoke execute on function public.credit_note_refunds_of(uuid) from public, anon, authenticated;
grant execute on function public.credit_note_refunds_of(uuid) to authenticated;

-- ── 5. Stock of a product at the business's other outlets ──────────────────
-- For billing and the exchange screen: "0 here · 2 at B Vesu". A cashier who works
-- at one outlet still sees how many the others have (counts only).
create or replace function public.outlet_stock_for(p_business_id uuid, p_product_ids uuid[])
returns table (outlet_id uuid, outlet_name text, product_id uuid, quantity numeric)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.is_member(p_business_id)
     or not (public.has_perm(p_business_id, 'sales.create') or public.has_perm(p_business_id, 'inventory.view')
             or public.has_perm(p_business_id, 'sales.exchange')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return query
  select o.id, o.name, sl.product_id, sl.quantity
  from public.stock_levels sl
  join public.outlets o on o.id = sl.outlet_id
  where sl.business_id = p_business_id and o.business_id = p_business_id and o.is_active
    and sl.product_id = any(coalesce(p_product_ids, '{}'::uuid[]))
    and cardinality(coalesce(p_product_ids, '{}'::uuid[])) <= 300
  order by sl.product_id, sl.quantity desc, o.name;
end;
$$;

revoke execute on function public.outlet_stock_for(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.outlet_stock_for(uuid, uuid[]) to authenticated;

-- ── 6. The bill on the return screen ────────────────────────────────────────
-- Same as 20261219030100, plus: how the bill was paid (by mode), the store credit
-- it used and how much of that was already given back, and per line the
-- "cannot be returned" flag and the batch it was sold from.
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
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object('mode', x.mode, 'amount_paise', x.amount) order by x.amount desc)
      from (select sp.mode, sum(sp.amount_paise)::bigint as amount from public.sales_payments sp
            where sp.invoice_id = v_inv.id and not sp.is_collection group by sp.mode) x
    ), '[]'::jsonb),
    'store_credit_paid_paise',
      coalesce((select sum(sp.amount_paise) from public.sales_payments sp
                where sp.invoice_id = v_inv.id and sp.mode = 'store_credit' and not sp.is_collection), 0),
    'store_credit_back_paise',
      coalesce((select sum(x.applied_paise + x.kept_paise) from public.exchanges x where x.original_invoice_id = v_inv.id), 0),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', it.id, 'line_no', it.line_no, 'product_id', it.product_id, 'description', it.description,
               'hsn_code', it.hsn_code, 'quantity', it.quantity, 'unit_code', it.unit_code,
               'unit_price_paise', it.unit_price_paise, 'discount_paise', it.discount_paise,
               'gst_rate', it.gst_rate, 'taxable_paise', it.taxable_paise, 'cgst_paise', it.cgst_paise,
               'sgst_paise', it.sgst_paise, 'igst_paise', it.igst_paise, 'cess_paise', it.cess_paise,
               'total_paise', it.total_paise, 'track_inventory', coalesce(pr.track_inventory, false),
               'no_return', coalesce(pr.no_return, false), 'no_return_reason', pr.no_return_reason,
               'batch', case when sb.id is null then null
                             else jsonb_build_object('id', sb.id, 'batch_no', sb.batch_no, 'expiry_date', sb.expiry_date) end,
               'returned', jsonb_build_object(
                 'quantity', coalesce(r.qty, 0), 'taxable_paise', coalesce(r.taxable, 0),
                 'cgst_paise', coalesce(r.cgst, 0), 'sgst_paise', coalesce(r.sgst, 0),
                 'igst_paise', coalesce(r.igst, 0), 'cess_paise', coalesce(r.cess, 0)))
             order by it.line_no)
      from public.sales_invoice_items it
      left join public.products pr on pr.id = it.product_id
      left join public.stock_batches sb
        on sb.id = case when jsonb_typeof(it.meta) = 'object'
                             and coalesce(it.meta ->> 'batch_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                        then (it.meta ->> 'batch_id')::uuid end
       and sb.business_id = it.business_id and sb.product_id = it.product_id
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

-- ── 7. The result of an exchange: plus how the money went back ─────────────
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
    'warnings', coalesce(p_warnings, '[]'::jsonb),
    'refunds', public.credit_note_refund_list(e.credit_note_id)
  )
  from public.exchanges e
  join public.credit_notes c on c.id = e.credit_note_id
  left join public.sales_invoices i on i.id = e.new_invoice_id
  left join public.store_credits s on s.credit_note_id = e.credit_note_id
  where e.id = p_exchange_id;
$$;

revoke execute on function public.exchange_result(uuid, boolean, jsonb) from public, anon, authenticated;

-- ── 8. The exchange ─────────────────────────────────────────────────────────
-- Same as 20261219030100, plus (all optional, old callers unchanged):
-- p.exchange.refunds   [{mode: store_credit|cash|upi|card|bank_transfer, amount_paise, reference?}]
--                      how what is left goes back: at most one store credit entry and
--                      one money entry, adding up to it. When the bill was paid with
--                      store credit, that much (less what earlier returns gave back
--                      as credit) must come back as store credit first, unless the
--                      person may override returns or a manager approved.
-- p.exchange.lines[i].batch_no   the batch printed on the returned item: refused when
--                      the bill sold another batch of it.
-- p.exchange.discount_approval_id  a manager's discount approval (kind discount, for
--                      this cart: document_ref = client_uuid) for the new items.
-- override_reason      also needed for an item that cannot be returned.
-- The new bill goes through post_sales_invoice_trade (or post_sales_invoice_approved).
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
  v_split boolean := jsonb_typeof(v_ex -> 'refunds') = 'array';
  v_discount_approval uuid := nullif(v_ex ->> 'discount_approval_id', '')::uuid;
  v_existing public.exchanges;
  v_inv public.sales_invoices;
  v_business public.businesses;
  v_series public.invoice_series;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_days integer;
  v_window integer;
  v_outside boolean := false;
  v_approval public.manager_approvals;
  v_can_override boolean;
  v_override_used boolean := false;
  v_req jsonb;
  v_item public.sales_invoice_items;
  v_product public.products;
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
  -- refunds
  v_ref jsonb;
  v_ref_mode text;
  v_ref_amount bigint;
  v_sc_req bigint := 0;
  v_sc_count integer := 0;
  v_money bigint := 0;
  v_money_count integer := 0;
  v_money_ref text;
  v_sc_paid bigint;
  v_sc_back bigint;
  v_min_kept bigint;
  v_both boolean;
  v_no_return text := null;
  v_batch_id uuid;
  v_batch_no text;
  v_meta jsonb;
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

  -- How the money goes back (new callers): one store credit entry, one money entry.
  if v_split then
    for v_ref in select * from jsonb_array_elements(v_ex -> 'refunds') loop
      v_ref_mode := v_ref ->> 'mode';
      if coalesce(v_ref ->> 'amount_paise', '') !~ '^[0-9]{1,13}$' then
        raise exception 'Enter a valid amount to give back';
      end if;
      v_ref_amount := (v_ref ->> 'amount_paise')::bigint;
      if v_ref_amount = 0 then
        continue;
      end if;
      if v_ref_mode = 'store_credit' then
        v_sc_req := v_sc_req + v_ref_amount;
        v_sc_count := v_sc_count + 1;
      elsif v_ref_mode in ('cash', 'upi', 'card', 'bank_transfer') then
        v_money := v_money + v_ref_amount;
        v_money_count := v_money_count + 1;
        v_refund_mode := v_ref_mode;
        v_money_ref := nullif(left(trim(coalesce(v_ref ->> 'reference', '')), 100), '');
      else
        raise exception 'Unknown refund mode';
      end if;
    end loop;
    if v_sc_count > 1 or v_money_count > 1 then
      raise exception 'Give the money back as store credit plus one other way (cash, UPI, card or bank transfer)';
    end if;
    if v_money = 0 then
      v_refund_mode := null;
    end if;
  end if;

  -- A manager's approval for this bill (post_exchange_approved checked and used it).
  v_approval := public.return_approval_in_scope(v_business_id, v_inv.id);
  if v_approval.id is not null then
    v_approved_by := v_approval.approved_by;
  end if;
  v_can_override := public.has_perm_for(p_actor, v_business_id, 'sales.return_override')
                    or (v_approved_by is not null and public.has_perm_for(v_approved_by, v_business_id, 'sales.return_override'));

  -- 3. Return window.
  v_days := v_today - v_inv.invoice_date;
  v_window := public.return_window_of(v_business);
  v_outside := v_window is not null and v_days > v_window;
  if v_outside then
    if not v_can_override then
      raise exception '%', format('This bill is %s days old and returns are accepted within %s days. Ask the owner or a manager to allow it.',
                                  v_days, v_window)
        using hint = 'return_window';
    end if;
    if v_override is null or length(v_override) < 3 then
      raise exception 'Give a reason for taking this return after the return window' using hint = 'return_window';
    end if;
    v_override_used := true;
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

    -- "Cannot be returned" (made to order, tinted, cut to length).
    v_product := null;
    if v_item.product_id is not null then
      select * into v_product from public.products where id = v_item.product_id;
      if coalesce(v_product.no_return, false) then
        v_no_return := coalesce(v_no_return || ', ', '') || '"' || v_item.description || '"';
      end if;
    end if;

    -- The batch it was sold from (stock builder: meta.batch_id), checked against the strip.
    v_batch_id := null;
    v_batch_no := null;
    v_meta := v_item.meta;
    if jsonb_typeof(v_meta) = 'object'
       and coalesce(v_meta ->> 'batch_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      select b.id, b.batch_no into v_batch_id, v_batch_no from public.stock_batches b
      where b.id = (v_meta ->> 'batch_id')::uuid and b.business_id = v_business_id and b.product_id = v_item.product_id;
    end if;
    if nullif(trim(coalesce(v_req ->> 'batch_no', '')), '') is not null and v_batch_no is not null
       and upper(trim(v_req ->> 'batch_no')) <> upper(trim(v_batch_no)) then
      raise exception '%', format('This "%s" is from batch %s, but bill %s sold batch %s. It cannot be returned against this bill.',
                                  v_item.description, upper(trim(v_req ->> 'batch_no')), v_inv.invoice_number, v_batch_no)
        using hint = 'batch_mismatch';
    end if;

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
      'reason', v_reason_code, 'restock', v_restock, 'batch_id', v_batch_id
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

  if v_no_return is not null then
    if not v_can_override then
      raise exception '%', format('%s cannot be returned. Ask the owner or a manager to allow it with their PIN.', v_no_return)
        using hint = 'no_return';
    end if;
    if v_override is null or length(v_override) < 3 then
      raise exception '%', format('%s cannot normally be returned. Give a reason for taking it back.', v_no_return)
        using hint = 'no_return';
    end if;
    v_override_used := true;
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
  if v_split then
    if v_sc_req + v_money <> v_left then
      raise exception '%', format('Give back ₹%s in all, not ₹%s. Check the amounts and try again.',
                                  to_char(v_left / 100.0, 'FM999999999990.00'), to_char((v_sc_req + v_money) / 100.0, 'FM999999999990.00'))
        using hint = 'amount_changed';
    end if;
    v_kept := v_sc_req;
    v_refund := v_money;
    -- Store credit the bill was paid with comes back as store credit first.
    if v_refund > 0 then
      select coalesce(sum(sp.amount_paise), 0) into v_sc_paid
      from public.sales_payments sp where sp.invoice_id = v_inv.id and sp.mode = 'store_credit' and not sp.is_collection;
      select coalesce(sum(x.applied_paise + x.kept_paise), 0) into v_sc_back
      from public.exchanges x where x.original_invoice_id = v_inv.id;
      v_min_kept := greatest(least(greatest(v_sc_paid - v_sc_back, 0), v_avail) - v_applied, 0);
      if v_kept < v_min_kept then
        if not v_can_override then
          raise exception '%', format('₹%s of this bill was paid with store credit. Give at least that much back as store credit, the rest by cash, UPI or card.',
                                      to_char(v_min_kept / 100.0, 'FM999999999990.00'))
            using hint = 'store_credit_first';
        end if;
        v_override_used := true;
      end if;
    end if;
  elsif v_refund_mode is null then
    v_kept := v_left;
  else
    v_refund := v_left;
  end if;
  -- Store credit AND money back: the credit note's refund columns say only the money
  -- (so the cash drawer counts exactly the cash); the store credit is set off on it.
  v_both := v_kept > 0 and v_refund > 0;

  -- A cash refund above the person's limit: only with the approval in this transaction
  -- (also checked by the credit_notes trigger, for every way of making a credit note).
  if v_refund_mode = 'cash' and v_refund > 0
     and public.cash_refund_limit_for(p_actor, v_business_id) is not null
     and v_refund > public.cash_refund_limit_for(p_actor, v_business_id) then
    perform public.check_cash_refund(p_actor, v_business_id, v_inv.id, v_refund);
    v_override_used := true;
  end if;

  if not v_override_used then
    v_approved_by := null;
    v_override := null;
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
    -- Set off against bills: what was owed on the old one plus what pays for the new one
    -- (plus the store credit given back, when money goes back too).
    v_due_adjust + v_applied + case when v_both then v_kept else 0 end,
    -- The rest: refund_mode says how it was paid back; null = kept as store credit.
    case when v_both then v_refund else v_left end,
    case when v_both then v_refund_mode when v_left > 0 then v_refund_mode end,
    p_actor
  );

  for v_row in select * from jsonb_array_elements(v_rows) loop
    insert into public.credit_note_items (
      credit_note_id, business_id, invoice_item_id, line_no, product_id, description, hsn_code, quantity,
      unit_code, unit_price_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise, return_reason, restocked, batch_id
    ) values (
      v_note_id, v_inv.business_id, (v_row ->> 'invoice_item_id')::uuid, (v_row ->> 'line_no')::integer,
      nullif(v_row ->> 'product_id', '')::uuid, v_row ->> 'description', v_row ->> 'hsn_code',
      (v_row ->> 'quantity')::numeric, v_row ->> 'unit_code', (v_row ->> 'unit_price_paise')::bigint,
      (v_row ->> 'taxable_paise')::bigint, (v_row ->> 'gst_rate')::numeric, (v_row ->> 'cess_rate')::numeric,
      (v_row ->> 'cgst_paise')::bigint, (v_row ->> 'sgst_paise')::bigint, (v_row ->> 'igst_paise')::bigint,
      (v_row ->> 'cess_paise')::bigint,
      (v_row ->> 'taxable_paise')::bigint + (v_row ->> 'cgst_paise')::bigint + (v_row ->> 'sgst_paise')::bigint
        + (v_row ->> 'igst_paise')::bigint + (v_row ->> 'cess_paise')::bigint,
      nullif(v_row ->> 'reason', ''), (v_row ->> 'restock')::boolean, nullif(v_row ->> 'batch_id', '')::uuid
    );

    -- Stock: the item comes back (into the batch it was sold from); a damaged one is
    -- written off straight away (shown in the stock history as "Adjustment · Damage").
    if nullif(v_row ->> 'product_id', '') is not null
       and coalesce((select track_inventory from public.products where id = (v_row ->> 'product_id')::uuid), false) then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by, batch_id)
      values (v_inv.business_id, v_inv.outlet_id, (v_row ->> 'product_id')::uuid, (v_row ->> 'quantity')::numeric,
              'sale_return', 'credit_notes', v_note_id, 'Return ' || v_number || ' against ' || v_inv.invoice_number, p_actor,
              nullif(v_row ->> 'batch_id', '')::uuid);
      if not (v_row ->> 'restock')::boolean then
        insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                            source_table, source_id, reason, note, created_by, batch_id)
        values (v_inv.business_id, v_inv.outlet_id, (v_row ->> 'product_id')::uuid, -((v_row ->> 'quantity')::numeric),
                'adjustment', 'credit_notes', v_note_id, 'damage', 'Damaged return ' || v_number, p_actor,
                nullif(v_row ->> 'batch_id', '')::uuid);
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
  --    takes it off the store credit), then by what the customer pays now. Like a POS
  --    bill: through the trade wrapper (serials, old item / finance / bank offer,
  --    line meta), or with a manager's discount approval.
  if v_has_bill then
    v_payload := p - 'exchange';
    if v_applied > 0 then
      v_payload := jsonb_set(v_payload, '{payments}',
        jsonb_build_array(jsonb_build_object('mode', 'store_credit', 'amount_paise', v_applied, 'reference', v_code))
        || coalesce(p -> 'payments', '[]'::jsonb));
    end if;
    if v_discount_approval is not null then
      v_result := public.post_sales_invoice_approved(p_actor, v_payload, v_discount_approval);
    else
      v_result := public.post_sales_invoice_trade(p_actor, v_payload);
    end if;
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

  -- How the money went back, one row per way.
  if v_kept > 0 then
    insert into public.credit_note_refunds (business_id, outlet_id, credit_note_id, exchange_id, mode, amount_paise,
                                            store_credit_id, note, approval_id, created_by)
    values (v_business_id, coalesce(nullif(p ->> 'outlet_id', '')::uuid, v_inv.outlet_id), v_note_id, v_exchange_id,
            'store_credit', v_kept, v_credit_id, 'Kept as store credit ' || v_code, v_approval.id, p_actor);
  end if;
  if v_refund > 0 then
    insert into public.credit_note_refunds (business_id, outlet_id, credit_note_id, exchange_id, mode, amount_paise,
                                            reference, approval_id, created_by)
    values (v_business_id, coalesce(nullif(p ->> 'outlet_id', '')::uuid, v_inv.outlet_id), v_note_id, v_exchange_id,
            v_refund_mode, v_refund, v_money_ref, v_approval.id, p_actor);
  end if;

  perform public.write_audit(v_business_id, p_actor, case when v_has_bill then 'sale.exchange' else 'sale.return' end,
    'exchanges', v_exchange_id, null,
    jsonb_build_object('invoice_number', v_inv.invoice_number, 'credit_note_number', v_number,
                       'new_invoice_number', v_new_number, 'return_paise', v_total, 'new_bill_paise', v_new_total,
                       'customer_pays_paise', v_pays, 'refund_paise', v_refund, 'refund_mode', v_refund_mode,
                       'kept_paise', v_kept, 'days_since_sale', v_days, 'approved_by', v_approved_by));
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

-- ── 9. A refund that failed, paid another way ───────────────────────────────
-- p: {credit_note_id, refund_id?, mode: cash|upi|card|bank_transfer|store_credit,
--     reference?, note?, approval_id?, outlet_id?, client_uuid}
-- The UPI / card / bank refund (refund_id, or the note's only one) is marked failed
-- and the same amount is paid another way:
--   cash          a "Refund" paid-out from this counter's drawer (above the person's
--                 cash limit only with a manager's approval for the bill);
--   upi/card/bank paid again (the reference of the new attempt);
--   store_credit  store credit on the credit note's number (when it has none yet).
-- A note from before this table (or the older credit note screen) has no refund rows:
-- its own refund columns stand for the refund that failed.
-- Server only (service role), like post_exchange. Safe to retry (client_uuid).
create or replace function public.refund_failed(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_mode text := p ->> 'mode';
  v_reference text := nullif(left(trim(coalesce(p ->> 'reference', '')), 100), '');
  v_why text := nullif(left(trim(coalesce(p ->> 'note', '')), 200), '');
  v_note public.credit_notes;
  v_inv public.sales_invoices;
  v_old public.credit_note_refunds;
  v_existing public.credit_note_refunds;
  v_outlet uuid;
  v_approval public.manager_approvals;
  v_cash_id uuid;
  v_shift uuid;
  v_credit_id uuid;
  v_code text;
  v_new_id uuid;
  v_labels jsonb := '{"cash": "Cash", "upi": "UPI", "card": "Card", "bank_transfer": "Bank transfer", "store_credit": "Store credit"}';
begin
  if v_client is null then
    raise exception 'Missing request id';
  end if;
  select * into v_existing from public.credit_note_refunds where client_uuid = v_client;
  if found then
    return jsonb_build_object('refund_id', v_existing.id, 'failed_id', v_existing.replaces_id, 'mode', v_existing.mode,
                              'amount_paise', v_existing.amount_paise, 'duplicate', true,
                              'store_credit_code', (select code from public.store_credits where id = v_existing.store_credit_id),
                              'refunds', public.credit_note_refund_list(v_existing.credit_note_id));
  end if;
  if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer', 'store_credit') then
    raise exception 'Choose how to give the money back' using hint = 'invalid';
  end if;

  select * into v_note from public.credit_notes where id = nullif(p ->> 'credit_note_id', '')::uuid for update;
  if not found
     or not (public.has_perm_for(p_actor, v_note.business_id, 'sales.exchange')
             or public.has_perm_for(p_actor, v_note.business_id, 'sales.credit_note')) then
    raise exception 'Credit note not found' using errcode = '42501';
  end if;
  v_outlet := coalesce(nullif(p ->> 'outlet_id', '')::uuid, v_note.outlet_id);
  if not exists (select 1 from public.outlets o where o.id = v_outlet and o.business_id = v_note.business_id)
     or not public.can_access_outlet_for(p_actor, v_outlet) then
    raise exception 'You do not have access to this outlet' using errcode = '42501';
  end if;
  select * into v_inv from public.sales_invoices where id = v_note.invoice_id;

  -- The refund that failed.
  if nullif(p ->> 'refund_id', '') is not null then
    select * into v_old from public.credit_note_refunds
    where id = (p ->> 'refund_id')::uuid and credit_note_id = v_note.id for update;
  else
    select * into v_old from public.credit_note_refunds
    where credit_note_id = v_note.id and status = 'paid' and mode in ('upi', 'card', 'bank_transfer')
      and not exists (select 1 from public.credit_note_refunds n where n.replaces_id = credit_note_refunds.id)
    order by created_at desc
    limit 1
    for update;
    if not found and not exists (select 1 from public.credit_note_refunds where credit_note_id = v_note.id)
       and v_note.refund_mode in ('upi', 'card', 'bank_transfer') and v_note.refund_paise > 0 then
      insert into public.credit_note_refunds (business_id, outlet_id, credit_note_id, mode, amount_paise, note,
                                              created_by, created_at)
      values (v_note.business_id, v_note.outlet_id, v_note.id, v_note.refund_mode, v_note.refund_paise,
              'As on the credit note', v_note.created_by, v_note.created_at)
      returning * into v_old;
    end if;
  end if;
  if v_old.id is null then
    raise exception 'There is no UPI, card or bank refund on this credit note to mark as failed' using hint = 'invalid';
  end if;
  if v_old.status <> 'paid' or v_old.mode not in ('upi', 'card', 'bank_transfer') then
    raise exception 'Only a UPI, card or bank refund that went through can be marked as failed' using hint = 'invalid';
  end if;
  if exists (select 1 from public.credit_note_refunds n where n.replaces_id = v_old.id) then
    raise exception 'This refund was already paid another way' using hint = 'invalid';
  end if;

  if nullif(p ->> 'approval_id', '') is not null then
    v_approval := public.use_approval((p ->> 'approval_id')::uuid, array['return_override'], v_note.business_id,
                                      p_actor, v_note.invoice_id, false);
  end if;

  if v_mode = 'cash' then
    perform public.check_cash_refund(p_actor, v_note.business_id, v_note.invoice_id, v_old.amount_paise);
    if exists (select 1 from public.day_closes where outlet_id = v_outlet and close_date = public.ist_today()) then
      raise exception 'Today has been closed at this outlet, so cash cannot be paid out now. Give it by UPI or card, or as store credit.'
        using hint = 'day_closed';
    end if;
    select id into v_shift from public.cash_shifts where outlet_id = v_outlet and status = 'open';
    insert into public.cash_movements (business_id, outlet_id, shift_id, movement_date, kind, amount_paise, category, note,
                                       approval_id, created_by)
    values (v_note.business_id, v_outlet, v_shift, public.ist_today(), 'paid_out', v_old.amount_paise, 'Refund',
            left(format('Refund on %s (%s failed)', v_note.credit_note_number, v_labels ->> v_old.mode), 200),
            v_approval.id, p_actor)
    returning id into v_cash_id;
  elsif v_mode = 'store_credit' then
    if exists (select 1 from public.store_credits where credit_note_id = v_note.id) then
      raise exception 'This credit note already has store credit. Give the money back by cash, UPI or card.' using hint = 'invalid';
    end if;
    v_code := v_note.credit_note_number;
    if exists (select 1 from public.store_credits where business_id = v_note.business_id and upper(code) = upper(v_code)) then
      v_code := v_note.credit_note_number || '-' || upper(left(replace(v_note.id::text, '-', ''), 4));
    end if;
    insert into public.store_credits (business_id, outlet_id, credit_note_id, customer_id, customer_name, customer_phone,
                                      code, original_paise, balance_paise, created_by)
    values (v_note.business_id, v_note.outlet_id, v_note.id, v_inv.customer_id, v_inv.customer_name, v_inv.customer_phone,
            v_code, v_old.amount_paise, v_old.amount_paise, p_actor)
    returning id into v_credit_id;
    insert into public.store_credit_entries (business_id, store_credit_id, kind, amount_paise, note, created_by)
    values (v_note.business_id, v_credit_id, 'issued', v_old.amount_paise,
            format('Credit note %s (%s refund failed)', v_note.credit_note_number, v_labels ->> v_old.mode), p_actor);
  end if;

  update public.credit_note_refunds
  set status = 'failed', failed_at = now(), failed_by = p_actor, failure_note = coalesce(v_why, 'Refund failed')
  where id = v_old.id;

  insert into public.credit_note_refunds (business_id, outlet_id, credit_note_id, exchange_id, mode, amount_paise, reference,
                                          store_credit_id, cash_movement_id, replaces_id, approval_id, note, client_uuid,
                                          created_by)
  values (v_note.business_id, v_outlet, v_note.id, v_old.exchange_id, v_mode, v_old.amount_paise, v_reference,
          v_credit_id, v_cash_id, v_old.id, v_approval.id,
          left(format('Instead of the %s refund that failed', v_labels ->> v_old.mode), 200), v_client, p_actor)
  returning id into v_new_id;

  if v_cash_id is not null and v_approval.id is not null then
    update public.manager_approvals set used_document_id = coalesce(used_document_id, v_note.invoice_id) where id = v_approval.id;
  end if;

  perform public.write_audit(v_note.business_id, p_actor, 'sale.refund_failed', 'credit_notes', v_note.id, null,
    jsonb_build_object('credit_note_number', v_note.credit_note_number, 'invoice_number', v_inv.invoice_number,
                       'failed_mode', v_old.mode, 'amount_paise', v_old.amount_paise, 'paid_by', v_mode,
                       'reason', coalesce(v_why, 'Refund failed'), 'approval_id', v_approval.id,
                       'approved_by', v_approval.approved_by));

  return jsonb_build_object('refund_id', v_new_id, 'failed_id', v_old.id, 'mode', v_mode, 'amount_paise', v_old.amount_paise,
                            'duplicate', false, 'store_credit_code', v_code,
                            'refunds', public.credit_note_refund_list(v_note.id));
end;
$$;

revoke execute on function public.refund_failed(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.refund_failed(uuid, jsonb) to service_role;

-- ── 10. The older credit note screen with a manager's PIN ──────────────────
-- create_credit_note for a cashier whose return needs a manager: a cash refund
-- above their limit, or an item that cannot be returned. The approval (kind
-- return_override, for this bill, asked by the caller) is used in the same
-- transaction; the triggers above accept it.
create or replace function public.create_credit_note_approved(
  p_invoice_id uuid,
  p_items jsonb,
  p_reason text,
  p_restock boolean,
  p_refund_mode text,
  p_approval_id uuid
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.sales_invoices where id = p_invoice_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Bill not found' using errcode = '42501';
  end if;
  perform public.use_approval(p_approval_id, array['return_override'], v_business, auth.uid(), p_invoice_id, false);
  return public.create_credit_note(p_invoice_id, p_items, p_reason, p_restock, p_refund_mode);
end;
$$;

revoke execute on function public.create_credit_note_approved(uuid, jsonb, text, boolean, text, uuid) from public, anon, authenticated;
grant execute on function public.create_credit_note_approved(uuid, jsonb, text, boolean, text, uuid) to authenticated;
