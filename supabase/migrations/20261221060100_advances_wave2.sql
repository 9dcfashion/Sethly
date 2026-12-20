-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Advances wave 2: settle a booking, failed refunds, sales orders with
-- part deliveries and several ship-to places
-- ════════════════════════════════════════════════════════════════════════════
-- Built on 20261219050100_advances.sql. Additive for the live app.
--
--   * A refund voucher names the person on the receipt voucher it pays back
--     (Rule 51), even when the order or the bill was later put in another name.
--   * Settle a booking / order: a cancellation charge is a line on a tax
--     invoice paid by the advance (taxed like the supply itself: a cancellation
--     charge is consideration for the original supply). The line carries
--     meta {sales_order_id, kind: 'cancellation_charge', approval_id}; unless the
--     person billing may approve, a manager's PIN approval (kind 'other', at
--     least that amount, asked by that person) is checked and used with the bill.
--   * A refund that failed (UPI "beneficiary account closed") is recorded
--     (advance_refund_attempts) and paid another way later; switching the way
--     needs a manager's approval (kind 'payment_mode') unless the person may
--     approve. Nothing is marked refunded until a refund voucher exists.
--   * Sales orders = pre-orders that are delivered in parts. Each bill line made
--     from the order carries meta {sales_order_id, sales_order_line_id}; an
--     AFTER INSERT trigger records the delivery. What is not delivered stays
--     open on the order; the order is "billed" when nothing is left (or the rest
--     is closed). Each line may have its own ship-to customer (a branch's GSTIN)
--     and state, so one order makes several invoices, each with its own place of
--     supply. A cancelled bill puts its quantities back on the order.
--   * An advance can be used on any bill of its order (any outlet with the same
--     GSTIN, any name on the bill), as before.

-- ── 1. Columns and tables ────────────────────────────────────────────────────

alter table public.advance_order_items
  add column if not exists ship_to_customer_id uuid references public.customers (id) on delete set null,
  add column if not exists ship_to_state text
    constraint advance_order_items_ship_to_state_check check (ship_to_state is null or ship_to_state ~ '^[0-9]{2}$');

alter table public.advance_orders
  add column if not exists rest_closed_at timestamptz,
  add column if not exists rest_closed_by uuid references auth.users (id) on delete set null,
  add column if not exists rest_closed_reason text
    constraint advance_orders_rest_closed_reason_check check (rest_closed_reason is null or length(rest_closed_reason) <= 300);

create table public.sales_order_deliveries (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  order_id         uuid not null references public.advance_orders (id),
  line_no          smallint not null,
  invoice_id       uuid not null references public.sales_invoices (id),
  invoice_item_id  uuid not null unique references public.sales_invoice_items (id),
  product_id       uuid references public.products (id) on delete set null,
  quantity         numeric(12,3) not null check (quantity > 0),
  created_at       timestamptz not null default now()
);
create index sales_order_deliveries_order_idx on public.sales_order_deliveries (order_id, line_no);
create index sales_order_deliveries_invoice_idx on public.sales_order_deliveries (invoice_id);
create index sales_order_deliveries_business_idx on public.sales_order_deliveries (business_id);

create table public.advance_refund_attempts (
  id               uuid primary key default gen_random_uuid(),
  business_id      uuid not null references public.businesses (id) on delete cascade,
  outlet_id        uuid not null references public.outlets (id) on delete restrict,
  order_id         uuid not null references public.advance_orders (id),
  amount_paise     bigint not null check (amount_paise > 0 and amount_paise <= 99999999999),
  mode             text not null check (mode in ('cash', 'upi', 'card', 'bank_transfer')),
  reference        text check (reference is null or length(reference) <= 100),
  failure_reason   text not null check (length(trim(failure_reason)) between 3 and 300),
  -- Paid another way: the refund voucher(s) and how.
  resolved_at      timestamptz,
  resolved_by      uuid references auth.users (id) on delete set null,
  resolved_mode    text check (resolved_mode is null or resolved_mode in ('cash', 'upi', 'card', 'bank_transfer')),
  resolved_vouchers jsonb,
  approved_by      uuid references auth.users (id) on delete set null,
  client_uuid      uuid not null unique,
  created_by       uuid references auth.users (id) on delete set null,
  created_at       timestamptz not null default now(),
  constraint advance_refund_attempts_resolved_shape check ((resolved_at is null) = (resolved_mode is null))
);
create index advance_refund_attempts_order_idx on public.advance_refund_attempts (order_id, created_at);
create index advance_refund_attempts_business_idx on public.advance_refund_attempts (business_id);

-- Every foreign key has an index (00_migrations checks it).
create index advance_order_items_ship_to_idx on public.advance_order_items (ship_to_customer_id) where ship_to_customer_id is not null;
create index advance_orders_rest_closed_by_idx on public.advance_orders (rest_closed_by) where rest_closed_by is not null;
create index advance_refund_attempts_outlet_idx on public.advance_refund_attempts (outlet_id);
create index advance_refund_attempts_resolved_by_idx on public.advance_refund_attempts (resolved_by);
create index advance_refund_attempts_approved_by_idx on public.advance_refund_attempts (approved_by);
create index sales_order_deliveries_product_idx on public.sales_order_deliveries (product_id);

create trigger sales_order_deliveries_immutable before update or delete on public.sales_order_deliveries
  for each row execute function public.forbid_change();

create or replace function public.guard_advance_refund_attempts()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'A failed refund cannot be deleted';
    end if;
    return old;
  end if;
  if old.resolved_at is not null
     or (to_jsonb(new) - array['resolved_at', 'resolved_by', 'resolved_mode', 'resolved_vouchers', 'approved_by'])
        is distinct from (to_jsonb(old) - array['resolved_at', 'resolved_by', 'resolved_mode', 'resolved_vouchers', 'approved_by']) then
    raise exception 'A failed refund can only be marked paid, once';
  end if;
  return new;
end;
$$;
create trigger advance_refund_attempts_guard before update or delete on public.advance_refund_attempts
  for each row execute function public.guard_advance_refund_attempts();
revoke execute on function public.guard_advance_refund_attempts() from public, anon, authenticated;

alter table public.sales_order_deliveries enable row level security;
alter table public.advance_refund_attempts enable row level security;
create policy sales_order_deliveries_select on public.sales_order_deliveries for select to authenticated
  using (exists (select 1 from public.advance_orders o where o.id = order_id));
create policy advance_refund_attempts_select on public.advance_refund_attempts for select to authenticated
  using (public.can_see_advances(business_id, outlet_id));
revoke all on public.sales_order_deliveries, public.advance_refund_attempts from public, anon, authenticated;
grant select on public.sales_order_deliveries, public.advance_refund_attempts to authenticated;
grant all on public.sales_order_deliveries, public.advance_refund_attempts to service_role;

-- ── 2. Refund voucher in the receipt voucher's name ──────────────────────────

-- Same as 20261219050100, except that a refund voucher copies the customer
-- from the receipt voucher it refers to.
create or replace function public.advance_insert_voucher(
  p_order_id uuid, p_kind text, p_amount bigint,
  p_taxable bigint, p_cgst bigint, p_sgst bigint, p_igst bigint, p_rate numeric,
  p_pos_state text, p_inter boolean,
  p_mode text, p_reference text, p_client_uuid uuid, p_actor uuid, p_against uuid, p_note text
)
returns public.advance_vouchers
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.advance_orders;
  v_business public.businesses;
  v_outlet public.outlets;
  v_existing public.advance_vouchers;
  v_against public.advance_vouchers;
  v_voucher public.advance_vouchers;
  v_seller_gstin text;
  v_seller_state text;
  v_fy text := public.financial_year(public.ist_today());
  v_what text;
  v_description text;
begin
  select * into v_existing from public.advance_vouchers where client_uuid = p_client_uuid;
  if found then
    if v_existing.order_id <> p_order_id or v_existing.kind <> p_kind then
      raise exception 'This request was already used for another voucher. Refresh the page and try again.'
        using hint = 'invalid';
    end if;
    return v_existing;
  end if;

  select * into v_order from public.advance_orders where id = p_order_id;
  select * into v_business from public.businesses where id = v_order.business_id;
  select * into v_outlet from public.outlets where id = v_order.outlet_id;
  if p_against is not null then
    select * into v_against from public.advance_vouchers where id = p_against;
  end if;

  v_seller_gstin := case when v_business.gst_scheme = 'unregistered' then null
                         else coalesce(v_outlet.gstin, v_business.gstin) end;
  v_seller_state := coalesce(left(v_seller_gstin, 2), v_outlet.state_code);

  if p_mode is null or p_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
    raise exception 'Pick how the money was paid' using hint = 'invalid';
  end if;
  if p_amount is null or p_amount <= 0 then
    raise exception 'Enter an amount more than zero' using hint = 'invalid';
  end if;

  if v_order.kind = 'booking' then
    v_what := format('table booking #%s on %s', v_order.order_no,
                     to_char(v_order.due_at at time zone 'Asia/Kolkata', 'DD Mon YYYY HH12:MI AM'))
              || coalesce(format(', %s guests', v_order.party_size), '');
  else
    v_what := format('order #%s', v_order.order_no)
              || coalesce(': ' || (select string_agg(i.description, ', ' order by i.line_no)
                                   from public.advance_order_items i where i.order_id = v_order.id), '');
  end if;
  v_description := left(case when p_kind = 'receipt' then 'Advance for ' else 'Refund of advance for ' end || v_what, 300);

  insert into public.advance_vouchers (
    business_id, outlet_id, order_id, kind, voucher_number, financial_year, voucher_date,
    seller_gstin, seller_state_code, place_of_supply_state, is_inter_state, supply_kind,
    customer_name, customer_phone, customer_gstin, customer_address, description,
    mode, reference, amount_paise, gst_rate, taxable_paise, cgst_paise, sgst_paise, igst_paise,
    against_voucher_id, note, client_uuid, created_by
  ) values (
    v_order.business_id, v_order.outlet_id, v_order.id, p_kind,
    public.advance_next_voucher_number(v_order.business_id, coalesce(v_seller_gstin, ''), p_kind, v_fy),
    v_fy, public.ist_today(),
    v_seller_gstin, v_seller_state, coalesce(p_pos_state, v_seller_state), coalesce(p_inter, false), v_order.supply_kind,
    case when v_against.id is not null then v_against.customer_name else v_order.customer_name end,
    case when v_against.id is not null then v_against.customer_phone else v_order.customer_phone end,
    case when v_against.id is not null then v_against.customer_gstin else v_order.customer_gstin end,
    case when v_against.id is not null then v_against.customer_address
         else coalesce(v_order.customer_address, v_order.delivery_address) end,
    v_description,
    p_mode, nullif(trim(coalesce(p_reference, '')), ''), p_amount, coalesce(p_rate, 0),
    p_taxable, p_cgst, p_sgst, p_igst,
    p_against, nullif(trim(coalesce(p_note, '')), ''), p_client_uuid, p_actor
  ) returning * into v_voucher;
  return v_voucher;
end;
$$;

revoke execute on function public.advance_insert_voucher(uuid, text, bigint, bigint, bigint, bigint, bigint, numeric, text, boolean, text, text, uuid, uuid, uuid, text)
  from public, anon, authenticated;

-- ── 3. Failed refunds ────────────────────────────────────────────────────────

-- p: {amount_paise, mode, reference?, reason, client_uuid}. Nothing is refunded:
-- the money is still on the order, with the failed try on record.
create or replace function public.record_advance_refund_failure(p_order_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.advance_orders;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_amount bigint;
  v_mode text := p ->> 'mode';
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_row public.advance_refund_attempts;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or not public.has_perm(v_order.business_id, 'sales.credit_note') or not public.can_access_outlet(v_order.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  select * into v_row from public.advance_refund_attempts where client_uuid = v_client;
  if found then
    return jsonb_build_object('id', v_row.id, 'duplicate', true);
  end if;
  begin
    v_amount := (p ->> 'amount_paise')::bigint;
  exception when others then
    raise exception 'Enter the amount' using hint = 'invalid';
  end;
  if v_amount is null or v_amount <= 0 then
    raise exception 'Enter the amount' using hint = 'invalid';
  end if;
  if v_mode is null or v_mode not in ('upi', 'card', 'bank_transfer', 'cash') then
    raise exception 'Say how the refund was tried' using hint = 'invalid';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Write why the refund failed (at least 3 letters)' using hint = 'invalid';
  end if;
  perform 1 from public.advance_orders where id = p_order_id for update;
  if v_amount > public.advance_available(p_order_id) then
    raise exception 'Only % of the advance is left', public.advance_rupees(public.advance_available(p_order_id)) using hint = 'advance_short';
  end if;
  insert into public.advance_refund_attempts (business_id, outlet_id, order_id, amount_paise, mode, reference, failure_reason,
                                              client_uuid, created_by)
  values (v_order.business_id, v_order.outlet_id, v_order.id, v_amount, v_mode,
          nullif(left(trim(coalesce(p ->> 'reference', '')), 100), ''), v_reason, v_client, v_user)
  returning * into v_row;
  perform public.advance_log(v_order, v_user,
    format('Refund of %s by %s failed: %s. The money is still with you.', public.advance_rupees(v_amount),
           replace(v_mode, '_', ' '), v_reason));
  perform public.write_audit(v_order.business_id, v_user, 'advance.refund_failed', 'advance_refund_attempts', v_row.id, null,
    jsonb_build_object('order_no', v_order.order_no, 'amount_paise', v_amount, 'mode', v_mode, 'reason', v_reason));
  return jsonb_build_object('id', v_row.id, 'duplicate', false);
end;
$$;

-- Give a failed refund back another way. p: {mode, reference?, approval_id?, client_uuid}.
-- A cashier needs a manager's approval (kind 'payment_mode') for the new way.
-- Returns {vouchers}.
create or replace function public.refund_advance_after_failure(p_attempt_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_attempt public.advance_refund_attempts;
  v_order public.advance_orders;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_mode text := p ->> 'mode';
  v_approval public.manager_approvals;
  v_out jsonb;
begin
  select * into v_attempt from public.advance_refund_attempts where id = p_attempt_id;
  if not found or not public.has_perm(v_attempt.business_id, 'sales.credit_note') or not public.can_access_outlet(v_attempt.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('refund_advance_after_failure:' || p_attempt_id::text, 0));
  select * into v_attempt from public.advance_refund_attempts where id = p_attempt_id for update;
  if v_attempt.resolved_at is not null then
    return jsonb_build_object('vouchers', coalesce(v_attempt.resolved_vouchers, '[]'::jsonb), 'duplicate', true);
  end if;
  if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
    raise exception 'Pick how the money goes back' using hint = 'invalid';
  end if;
  if v_mode = v_attempt.mode then
    raise exception 'The refund by % failed. Pick another way to give it back.', replace(v_mode, '_', ' ') using hint = 'invalid';
  end if;
  select * into v_order from public.advance_orders where id = v_attempt.order_id for update;

  if not public.has_perm(v_attempt.business_id, 'approvals.grant') then
    select * into v_approval from public.manager_approvals a
    where a.id = nullif(p ->> 'approval_id', '')::uuid and a.business_id = v_attempt.business_id
      and a.kind = 'payment_mode' and a.requested_by = v_user
    for update;
    if not found then
      raise exception 'A manager has to approve giving it back by %.', replace(v_mode, '_', ' ') using hint = 'approval_invalid';
    end if;
    if v_approval.used_at is not null then
      raise exception 'This approval has already been used. Ask the manager again.' using hint = 'approval_used';
    end if;
    if v_approval.expires_at < now() then
      raise exception 'The manager''s approval has run out (10 minutes). Ask again.' using hint = 'approval_expired';
    end if;
    if v_approval.amount_paise is not null and v_approval.amount_paise < v_attempt.amount_paise then
      raise exception 'The manager approved a smaller amount. Ask again.' using hint = 'approval_invalid';
    end if;
    update public.manager_approvals set used_at = now() where id = v_approval.id;
  end if;

  v_out := public.advance_refund_internal(v_order.id, v_attempt.amount_paise, v_mode, p ->> 'reference', v_client, v_user,
                                          format('%s refund failed (%s); given back by %s', upper(replace(v_attempt.mode, '_', ' ')),
                                                 v_attempt.failure_reason, replace(v_mode, '_', ' ')));
  update public.advance_refund_attempts
  set resolved_at = now(), resolved_by = v_user, resolved_mode = v_mode, resolved_vouchers = v_out,
      approved_by = coalesce(v_approval.approved_by, v_user)
  where id = v_attempt.id;
  perform public.advance_log(v_order, v_user,
    format('Refunded %s by %s after the %s refund failed (%s)', public.advance_rupees(v_attempt.amount_paise),
           replace(v_mode, '_', ' '), replace(v_attempt.mode, '_', ' '),
           (select string_agg(x ->> 'voucher_number', ', ') from jsonb_array_elements(v_out) x)));
  perform public.write_audit(v_order.business_id, v_user, 'advance.refunded_after_failure', 'advance_refund_attempts', v_attempt.id, null,
    jsonb_build_object('order_no', v_order.order_no, 'amount_paise', v_attempt.amount_paise, 'failed_mode', v_attempt.mode,
                       'mode', v_mode, 'vouchers', v_out, 'approved_by', v_approval.approved_by));
  return jsonb_build_object('vouchers', v_out, 'duplicate', false);
end;
$$;

revoke execute on function public.record_advance_refund_failure(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.refund_advance_after_failure(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.record_advance_refund_failure(uuid, jsonb) to authenticated;
grant execute on function public.refund_advance_after_failure(uuid, jsonb) to authenticated;

-- ── 4. Sales orders: what is left to deliver ─────────────────────────────────

create or replace function public.advance_order_remaining(p_order_id uuid)
returns table (
  line_no smallint, item_id uuid, product_id uuid, description text, unit_code text,
  ordered numeric, delivered numeric, remaining numeric, ship_to_customer_id uuid, ship_to_state text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select i.line_no, i.id, i.product_id, i.description, i.unit_code, i.quantity,
         coalesce(sum(d.quantity) filter (where inv.status = 'posted'), 0),
         greatest(i.quantity - coalesce(sum(d.quantity) filter (where inv.status = 'posted'), 0), 0),
         i.ship_to_customer_id, i.ship_to_state
  from public.advance_order_items i
  left join public.sales_order_deliveries d on d.order_id = i.order_id and d.line_no = i.line_no
  left join public.sales_invoices inv on inv.id = d.invoice_id
  where i.order_id = p_order_id
  group by i.id
  order by i.line_no;
$$;

-- An order delivered in parts is "billed" (delivered) once nothing is left to
-- deliver or the rest was closed; a cancelled part bill opens it again.
create or replace function public.advance_order_refresh(p_order_id uuid, p_actor uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.advance_orders;
  v_left boolean;
  v_last uuid;
begin
  select * into v_order from public.advance_orders where id = p_order_id for update;
  if not found or v_order.status = 'cancelled'
     or not exists (select 1 from public.sales_order_deliveries d where d.order_id = p_order_id) then
    return;
  end if;
  select exists (select 1 from public.advance_order_remaining(p_order_id) r where r.remaining > 0) into v_left;
  select d.invoice_id into v_last
  from public.sales_order_deliveries d
  join public.sales_invoices i on i.id = d.invoice_id and i.status = 'posted'
  where d.order_id = p_order_id
  order by d.created_at desc
  limit 1;
  if not v_left or v_order.rest_closed_at is not null then
    if v_order.status <> 'delivered' or v_order.invoice_id is distinct from coalesce(v_last, v_order.invoice_id) then
      update public.advance_orders
      set status = 'delivered', invoice_id = coalesce(v_last, invoice_id), delivered_at = coalesce(delivered_at, now()),
          updated_by = coalesce(p_actor, updated_by)
      where id = p_order_id;
    end if;
  elsif v_order.status = 'delivered' then
    update public.advance_orders set status = 'ready', delivered_at = null, invoice_id = v_last, updated_by = coalesce(p_actor, updated_by)
    where id = p_order_id;
  elsif v_order.invoice_id is distinct from v_last then
    update public.advance_orders set invoice_id = v_last, updated_by = coalesce(p_actor, updated_by) where id = p_order_id;
  end if;
end;
$$;

-- A bill line made from an order: record the delivery (and check a
-- cancellation charge's approval). Runs as each line is inserted.
create or replace function public.advance_order_line_billed()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order_id uuid;
  v_line_id uuid;
  v_approval_id uuid;
  v_order public.advance_orders;
  v_inv public.sales_invoices;
  v_item public.advance_order_items;
  v_approval public.manager_approvals;
begin
  begin
    v_order_id := nullif(new.meta ->> 'sales_order_id', '')::uuid;
    v_line_id := nullif(new.meta ->> 'sales_order_line_id', '')::uuid;
    v_approval_id := nullif(new.meta ->> 'approval_id', '')::uuid;
  exception when others then
    raise exception 'Line %: the order on this line is not valid', new.line_no using hint = 'invalid';
  end;
  if v_order_id is null then
    return null;
  end if;
  select * into v_order from public.advance_orders where id = v_order_id and business_id = new.business_id;
  if not found then
    raise exception 'Line %: the order on this line was not found', new.line_no using hint = 'invalid';
  end if;
  if v_order.status = 'cancelled' then
    raise exception 'Order #% is cancelled', v_order.order_no using hint = 'order_closed';
  end if;
  select * into v_inv from public.sales_invoices where id = new.invoice_id;

  if v_line_id is not null then
    select * into v_item from public.advance_order_items where id = v_line_id and order_id = v_order.id;
    if not found then
      raise exception 'Line %: this line is not on order #% any more. Reload the order.', new.line_no, v_order.order_no
        using hint = 'invalid';
    end if;
    insert into public.sales_order_deliveries (business_id, order_id, line_no, invoice_id, invoice_item_id, product_id, quantity)
    values (new.business_id, v_order.id, v_item.line_no, new.invoice_id, new.id, new.product_id, new.quantity);
  end if;

  if new.meta ->> 'kind' = 'cancellation_charge' then
    if not public.has_perm_for(v_inv.created_by, new.business_id, 'approvals.grant') then
      select * into v_approval from public.manager_approvals a
      where a.id = v_approval_id and a.business_id = new.business_id and a.kind = 'other' and a.requested_by = v_inv.created_by
      for update;
      if not found then
        raise exception 'A manager has to approve the cancellation charge.' using hint = 'approval_invalid';
      end if;
      if v_approval.used_at is not null then
        raise exception 'This approval has already been used. Ask the manager again.' using hint = 'approval_used';
      end if;
      if v_approval.expires_at < now() then
        raise exception 'The manager''s approval has run out (10 minutes). Ask again.' using hint = 'approval_expired';
      end if;
      if coalesce(v_approval.amount_paise, -1) < new.total_paise then
        raise exception 'The manager approved a smaller charge (%). Ask again.', public.advance_rupees(v_approval.amount_paise)
          using hint = 'approval_invalid';
      end if;
      update public.manager_approvals set used_at = now(), used_document_id = new.invoice_id where id = v_approval.id;
    end if;
    perform public.advance_log(v_order, v_inv.created_by,
      format('Cancellation charge %s on bill %s%s', public.advance_rupees(new.total_paise), v_inv.invoice_number,
             case when v_approval.id is not null then format(' (approved by %s)', public.controls_person(v_approval.approved_by)) else '' end));
    perform public.write_audit(new.business_id, v_inv.created_by, 'advance.cancellation_charge', 'sales_invoices', new.invoice_id, null,
      jsonb_build_object('order_no', v_order.order_no, 'invoice_number', v_inv.invoice_number, 'amount_paise', new.total_paise,
                         'approved_by', v_approval.approved_by, 'approval_id', v_approval.id));
  end if;
  return null;
end;
$$;

create trigger sales_invoice_items_advance_order after insert on public.sales_invoice_items
  for each row when (new.meta is not null and new.meta ? 'sales_order_id')
  execute function public.advance_order_line_billed();

-- At the end of the bill's transaction (every line and payment is in): the
-- order's status follows what is left to deliver.
create or replace function public.sales_order_delivery_settle()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.advance_order_refresh(new.order_id, (select i.created_by from public.sales_invoices i where i.id = new.invoice_id));
  return null;
end;
$$;

create constraint trigger sales_order_deliveries_settle after insert on public.sales_order_deliveries
  deferrable initially deferred
  for each row execute function public.sales_order_delivery_settle();

-- A delivered line stays on the order: changing the order cannot drop it or
-- swap its product (deliveries are counted by line number).
create or replace function public.advance_order_keep_delivered()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order uuid;
  v_bad record;
begin
  if tg_op = 'DELETE' then
    v_order := old.order_id;
  else
    v_order := new.order_id;
  end if;
  select d.line_no, sum(d.quantity) as delivered, max(d.product_id::text) as product
  into v_bad
  from public.sales_order_deliveries d
  join public.sales_invoices inv on inv.id = d.invoice_id and inv.status = 'posted'
  where d.order_id = v_order
    and not exists (select 1 from public.advance_order_items i
                    where i.order_id = d.order_id and i.line_no = d.line_no and i.product_id is not distinct from d.product_id)
  group by d.line_no
  order by d.line_no
  limit 1;
  if found then
    raise exception 'Line % was already delivered (% so far). Keep it on the order.', v_bad.line_no, trim_scale(v_bad.delivered)
      using hint = 'invalid';
  end if;
  return null;
end;
$$;

create constraint trigger advance_order_items_keep_delivered after insert or delete on public.advance_order_items
  deferrable initially deferred
  for each row execute function public.advance_order_keep_delivered();

-- The advance as a payment on a bill: same as 20261219050100, except that a
-- bill made from an order delivered in parts leaves the order's status to
-- advance_order_refresh (it is billed only when nothing is left).
create or replace function public.apply_advance_payment()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv public.sales_invoices;
  v_voucher public.advance_vouchers;
  v_order public.advance_orders;
  v_left bigint := new.amount_paise;
  v_r record;
  v_part bigint;
  v_tax record;
begin
  if new.mode <> 'advance' then
    return new;
  end if;
  if new.is_collection then
    raise exception 'An advance cannot be collected against an old bill' using hint = 'advance_invalid';
  end if;
  select * into v_inv from public.sales_invoices where id = new.invoice_id;
  select * into v_voucher from public.advance_vouchers v
  where v.business_id = new.business_id and v.kind = 'receipt'
    and v.voucher_number = upper(trim(coalesce(new.reference, '')))
    and coalesce(v.seller_gstin, '') = coalesce(v_inv.seller_gstin, '')
  order by v.created_at desc
  limit 1;
  if not found then
    raise exception 'Advance % was not found. Check the receipt number.', coalesce(new.reference, '(none)')
      using hint = 'advance_invalid';
  end if;

  select * into v_order from public.advance_orders where id = v_voucher.order_id for update;
  if v_order.status = 'cancelled' then
    raise exception 'The order of advance % is cancelled', v_voucher.voucher_number using hint = 'advance_invalid';
  end if;

  for v_r in select * from public.advance_receipts_left(v_order.id) l where l.left_paise > 0 loop
    exit when v_left <= 0;
    v_part := least(v_left, v_r.left_paise);
    select * into v_tax from public.advance_tax_portion(v_r.left_paise, v_r.taxable_paise, v_r.cgst_paise,
                                                        v_r.sgst_paise, v_r.igst_paise, v_part);
    insert into public.advance_adjustments (business_id, outlet_id, order_id, voucher_id, kind, invoice_id, payment_id,
                                            amount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise,
                                            adjusted_on, created_by)
    values (v_order.business_id, v_inv.outlet_id, v_order.id, v_r.voucher_id, 'invoice', new.invoice_id, new.id,
            v_part, v_tax.taxable_paise, v_tax.cgst_paise, v_tax.sgst_paise, v_tax.igst_paise,
            coalesce(v_inv.invoice_date, new.received_on), new.created_by);
    v_left := v_left - v_part;
  end loop;
  if v_left > 0 then
    raise exception 'Only % of advance % is left to use', public.advance_rupees(new.amount_paise - v_left),
      v_voucher.voucher_number using hint = 'advance_short';
  end if;

  if not exists (select 1 from public.sales_order_deliveries d where d.invoice_id = new.invoice_id and d.order_id = v_order.id) then
    update public.advance_orders
    set status = 'delivered', invoice_id = new.invoice_id, delivered_at = now(), updated_by = new.created_by
    where id = v_order.id;
  end if;
  perform public.advance_log(v_order, new.created_by,
    format('Billed on %s; advance %s used', v_inv.invoice_number, public.advance_rupees(new.amount_paise)));
  return new;
end;
$$;

-- A cancelled bill of an order delivered in parts: its quantities are open again.
create or replace function public.sales_order_on_invoice_cancelled()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.advance_orders;
begin
  for v_order in
    select o.* from public.advance_orders o
    where o.id in (select d.order_id from public.sales_order_deliveries d where d.invoice_id = new.id)
  loop
    perform public.advance_order_refresh(v_order.id, new.cancelled_by);
    perform public.advance_log(v_order, new.cancelled_by,
      format('Bill %s cancelled; what it delivered is open on the order again', new.invoice_number));
  end loop;
  return null;
end;
$$;

create trigger sales_invoices_zz_sales_order_cancel after update of status on public.sales_invoices
  for each row when (old.status = 'posted' and new.status = 'cancelled')
  execute function public.sales_order_on_invoice_cancelled();

revoke execute on function public.advance_order_remaining(uuid) from public, anon, authenticated;
revoke execute on function public.advance_order_refresh(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.advance_order_line_billed() from public, anon, authenticated;
revoke execute on function public.sales_order_delivery_settle() from public, anon, authenticated;
revoke execute on function public.advance_order_keep_delivered() from public, anon, authenticated;
revoke execute on function public.apply_advance_payment() from public, anon, authenticated;
revoke execute on function public.sales_order_on_invoice_cancelled() from public, anon, authenticated;

-- ── 5. Save with ship-to per line; close the rest ────────────────────────────

-- save_advance_order (unchanged, for old callers) plus each line's ship-to:
-- p.items[i].ship_to_customer_id (a customer of the business, e.g. a branch)
-- and p.items[i].ship_to_state (2-digit state code).
create or replace function public.save_advance_order_v2(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_result jsonb;
  v_order public.advance_orders;
  v_item jsonb;
  v_n integer;
  v_ship_customer uuid;
  v_ship_state text;
begin
  v_result := public.save_advance_order(p);
  select * into v_order from public.advance_orders where id = (v_result ->> 'id')::uuid;
  for v_item, v_n in select x.value, x.ordinality from jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) with ordinality x loop
    begin
      v_ship_customer := nullif(v_item ->> 'ship_to_customer_id', '')::uuid;
    exception when others then
      raise exception 'Item %: the ship-to customer is not valid', v_n using hint = 'invalid';
    end;
    v_ship_state := nullif(v_item ->> 'ship_to_state', '');
    if v_ship_customer is not null and not exists (
      select 1 from public.customers c where c.id = v_ship_customer and c.business_id = v_order.business_id
    ) then
      raise exception 'Item %: the ship-to customer was not found', v_n using hint = 'invalid';
    end if;
    if v_ship_state is not null and v_ship_state !~ '^[0-9]{2}$' then
      raise exception 'Item %: pick the state it goes to', v_n using hint = 'invalid';
    end if;
    if v_ship_customer is not null or v_ship_state is not null then
      update public.advance_order_items
      set ship_to_customer_id = v_ship_customer, ship_to_state = v_ship_state
      where order_id = v_order.id and line_no = v_n;
    end if;
  end loop;
  return v_result;
end;
$$;

-- Nothing more will be delivered on this order (the customer cut it): the
-- order counts as billed with what was delivered.
create or replace function public.close_advance_order_rest(p_order_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.advance_orders;
  v_reason text := trim(coalesce(p_reason, ''));
  v_left text;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or not public.has_perm(v_order.business_id, 'sales.create') or not public.can_access_outlet(v_order.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 300 then
    raise exception 'Give a reason (at least 3 letters)' using hint = 'invalid';
  end if;
  select * into v_order from public.advance_orders where id = p_order_id for update;
  if v_order.status in ('delivered', 'cancelled') then
    raise exception 'This order is already %', case v_order.status when 'delivered' then 'billed' else 'cancelled' end
      using hint = 'order_closed';
  end if;
  if not exists (select 1 from public.sales_order_deliveries d join public.sales_invoices i on i.id = d.invoice_id and i.status = 'posted'
                 where d.order_id = p_order_id) then
    raise exception 'Nothing on this order has been billed yet. Cancel the order instead.' using hint = 'invalid';
  end if;
  select string_agg(format('%s %s', trim_scale(r.remaining), r.description), ', ' order by r.line_no) into v_left
  from public.advance_order_remaining(p_order_id) r where r.remaining > 0;
  update public.advance_orders set rest_closed_at = now(), rest_closed_by = v_user, rest_closed_reason = v_reason, updated_by = v_user
  where id = p_order_id;
  perform public.advance_order_refresh(p_order_id, v_user);
  perform public.advance_log(v_order, v_user, format('Rest of the order closed (%s): %s', coalesce(v_left, 'nothing left'), v_reason));
  perform public.write_audit(v_order.business_id, v_user, 'advance.order_rest_closed', 'advance_orders', v_order.id, null,
    jsonb_build_object('order_no', v_order.order_no, 'left', v_left, 'reason', v_reason));
end;
$$;

-- What is left to deliver, for the order page and the bill screen.
create or replace function public.advance_order_lines_left(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.advance_orders;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or not public.can_see_advances(v_order.business_id, v_order.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'lines', coalesce((select jsonb_agg(jsonb_build_object('line_no', r.line_no, 'item_id', r.item_id, 'ordered', r.ordered,
                                                          'delivered', r.delivered, 'remaining', r.remaining,
                                                          'ship_to_customer_id', r.ship_to_customer_id, 'ship_to_state', r.ship_to_state)
                                       order by r.line_no)
                       from public.advance_order_remaining(p_order_id) r), '[]'::jsonb),
    'bills', coalesce((select jsonb_agg(jsonb_build_object('invoice_id', i.id, 'invoice_number', i.invoice_number,
                                                          'invoice_date', i.invoice_date, 'status', i.status,
                                                          'total_paise', i.total_paise, 'customer_name', i.customer_name,
                                                          'place_of_supply_state', i.place_of_supply_state)
                                       order by i.created_at)
                       from public.sales_invoices i
                       where i.id in (select d.invoice_id from public.sales_order_deliveries d where d.order_id = p_order_id
                                      union select a.invoice_id from public.advance_adjustments a
                                            where a.order_id = p_order_id and a.invoice_id is not null)), '[]'::jsonb),
    'refund_attempts', coalesce((select jsonb_agg(jsonb_build_object('id', t.id, 'amount_paise', t.amount_paise, 'mode', t.mode,
                                                                    'reason', t.failure_reason, 'created_at', t.created_at,
                                                                    'resolved_at', t.resolved_at, 'resolved_mode', t.resolved_mode)
                                                 order by t.created_at)
                                 from public.advance_refund_attempts t where t.order_id = p_order_id), '[]'::jsonb),
    'rest_closed_at', v_order.rest_closed_at,
    'rest_closed_reason', v_order.rest_closed_reason);
end;
$$;

revoke execute on function public.save_advance_order_v2(jsonb) from public, anon, authenticated;
revoke execute on function public.close_advance_order_rest(uuid, text) from public, anon, authenticated;
revoke execute on function public.advance_order_lines_left(uuid) from public, anon, authenticated;
grant execute on function public.save_advance_order_v2(jsonb) to authenticated;
grant execute on function public.close_advance_order_rest(uuid, text) to authenticated;
grant execute on function public.advance_order_lines_left(uuid) to authenticated;
