-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 3 orders (D12): coils on sales orders, and the owner's credit
-- allowance for one order
-- ════════════════════════════════════════════════════════════════════════════
-- Built on 20261221060100_advances_wave2.sql and 20261221090100 (the latest
-- advance_order_line_billed). Additive for the live app (c673a5a):
--
--   * Coils and boxes on sales orders. The app saves "125 m of wire" with a
--     90 m coil as two order lines (1 coil at the coil price + 35 m), exactly
--     like the POS, and a line in metres is billed with full coils first. A
--     bill line's delivery is now counted in the ORDER LINE's unit: 1 coil
--     (90 m) billed against a line in metres delivers 90 m, 1 box of 12
--     against a line in pieces delivers 12. A bill line in the same unit as
--     its order line counts exactly as before (old callers unchanged).
--
--   * The owner's credit allowance for one order ("this sales order may take
--     the account up to ₹90,000"). Someone who may approve khata over the
--     limit (approval_can_decide 'credit_limit': approvals.grant + khata.manage)
--     sets it, from the order page or with their answer to a cashier's phone
--     request (approval_requests.document_ref = 'sales_order:<order id>').
--     Every bill made from that order (bill meta {sales_order_id}) whose khata
--     total stays within the allowance then goes through for the person billing:
--     a BEFORE INSERT trigger on sales_invoices that runs just before
--     khata_check_credit_limit adds a one-bill manager approval (kind
--     credit_limit, document 'cart' = this bill, approved_by = whoever set the
--     allowance), which khata_credit_override_ok then uses up, unchanged. Over
--     the allowance, another customer, a bill not made from the order, or an
--     allowance taken back: refused exactly as before. Each allowance is a
--     record (never changed or deleted); a newer one replaces it, 0 takes it
--     back. Logged on the order's history and the audit log (who, when, how
--     much, which order).

-- ── 1. Deliveries counted in the order line's unit ──────────────────────────

-- Same as 20261221090100 section 4, plus the unit conversion of the delivery.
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
  v_reissue text := coalesce(current_setting('sethly.reissue', true), '');
  v_qty numeric;
  v_base_unit text;
  v_line_factor numeric;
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
  -- wave 2 (integrate): Change buyer by credit note: the old bill keeps its delivery.
  if v_reissue like 'credit_note:%' then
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
    -- wave 3 (orders): a coil / box billed against a line kept in another unit of the same product
    -- counts in the order line's unit (1 coil of 90 m = 90 m; 90 m against a line in coils = 1 coil).
    v_qty := new.quantity;
    if new.product_id is not null and new.product_id = v_item.product_id and new.unit_code is distinct from v_item.unit_code then
      select p.unit_code into v_base_unit from public.products p where p.id = new.product_id;
      if v_item.unit_code = v_base_unit then
        v_line_factor := 1;
      else
        select u.factor into v_line_factor from public.product_units u where u.product_id = new.product_id and u.unit_code = v_item.unit_code;
      end if;
      if coalesce(v_line_factor, 0) > 0 then
        v_qty := greatest(round(new.quantity * coalesce(nullif(new.unit_factor, 0), 1) / v_line_factor, 3), 0.001);
      end if;
    end if;
    insert into public.sales_order_deliveries (business_id, order_id, line_no, invoice_id, invoice_item_id, product_id, quantity)
    values (new.business_id, v_order.id, v_item.line_no, new.invoice_id, new.id, new.product_id, v_qty);
  end if;

  -- (A reissued bill's cancellation charge was approved and logged when it was first billed.)
  if new.meta ->> 'kind' = 'cancellation_charge' and v_reissue = '' then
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

revoke execute on function public.advance_order_line_billed() from public, anon, authenticated;

-- ── 2. The owner's credit allowance for one order ───────────────────────────

create table if not exists public.sales_order_credit_caps (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses (id) on delete cascade,
  order_id     uuid not null references public.advance_orders (id) on delete cascade,
  -- The order's customer when it was allowed: only that khata may use it.
  customer_id  uuid not null references public.customers (id) on delete cascade,
  -- The khata may go up to this much with this order's bills. 0 = taken back.
  cap_paise    bigint not null check (cap_paise between 0 and 99999999999),
  approved_by  uuid references auth.users (id) on delete set null,
  -- The cashier's phone request it was given with (if any).
  request_id   uuid references public.approval_requests (id) on delete set null,
  note         text check (note is null or length(note) <= 200),
  created_at   timestamptz not null default now()
);

create index if not exists sales_order_credit_caps_order_idx on public.sales_order_credit_caps (order_id, created_at desc);
create index if not exists sales_order_credit_caps_business_idx on public.sales_order_credit_caps (business_id);
create index if not exists sales_order_credit_caps_customer_idx on public.sales_order_credit_caps (customer_id);
create index if not exists sales_order_credit_caps_approved_idx on public.sales_order_credit_caps (approved_by);
create index if not exists sales_order_credit_caps_request_idx on public.sales_order_credit_caps (request_id);

drop trigger if exists sales_order_credit_caps_immutable on public.sales_order_credit_caps;
create trigger sales_order_credit_caps_immutable before update or delete on public.sales_order_credit_caps
  for each row when (pg_trigger_depth() = 0) execute function public.forbid_change();

alter table public.sales_order_credit_caps enable row level security;
drop policy if exists sales_order_credit_caps_select on public.sales_order_credit_caps;
create policy sales_order_credit_caps_select on public.sales_order_credit_caps for select to authenticated
  using (exists (select 1 from public.advance_orders o where o.id = order_id));
revoke all on public.sales_order_credit_caps from public, anon, authenticated;
grant select on public.sales_order_credit_caps to authenticated;
grant all on public.sales_order_credit_caps to service_role;

-- The allowance now in force on an order (null: none or taken back).
create or replace function public.sales_order_credit_cap_row(p_order_id uuid)
returns public.sales_order_credit_caps
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select c.* from public.sales_order_credit_caps c
  where c.order_id = p_order_id
  order by c.created_at desc, c.id desc
  limit 1;
$$;
revoke execute on function public.sales_order_credit_cap_row(uuid) from public, anon, authenticated;

-- Allow (or take back, p_cap_paise = 0) more credit for one order.
create or replace function public.set_order_credit_cap(p_order_id uuid, p_cap_paise bigint, p_request_id uuid default null, p_note text default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.advance_orders;
  v_req public.approval_requests;
  v_limit bigint;
  v_id uuid;
  v_note text := left(nullif(trim(coalesce(p_note, '')), ''), 200);
  v_name text;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or v_user is null or not public.is_member(v_order.business_id) or not public.can_access_outlet(v_order.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not public.approval_can_decide(v_user, v_order.business_id, v_order.outlet_id, 'credit_limit', null) then
    raise exception 'Only the owner or a manager who approves khata over the limit can allow more credit.'
      using errcode = '42501', hint = 'not_allowed';
  end if;
  if v_order.status in ('cancelled', 'delivered') then
    raise exception 'Order #% is closed.', v_order.order_no using hint = 'order_closed';
  end if;
  if v_order.customer_id is null then
    raise exception 'Save the customer''s mobile number on the order first: credit goes on their khata.' using hint = 'invalid';
  end if;
  if p_cap_paise is null or p_cap_paise < 0 or p_cap_paise > 99999999999 then
    raise exception 'Enter the amount the khata may go up to.' using hint = 'invalid';
  end if;
  select k.credit_limit_paise into v_limit from public.customer_khata k where k.customer_id = v_order.customer_id;
  if p_cap_paise > 0 and v_limit is not null and p_cap_paise <= v_limit then
    raise exception 'The khata limit is already %. Enter more than that.', public.khata_rupees(v_limit) using hint = 'invalid';
  end if;
  if p_request_id is not null then
    select * into v_req from public.approval_requests r where r.id = p_request_id and r.business_id = v_order.business_id;
    if not found or v_req.kind <> 'credit_limit' or v_req.document_ref is distinct from 'sales_order:' || v_order.id::text then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
  end if;

  insert into public.sales_order_credit_caps (business_id, order_id, customer_id, cap_paise, approved_by, request_id, note)
  values (v_order.business_id, v_order.id, v_order.customer_id, p_cap_paise, v_user, p_request_id, v_note)
  returning id into v_id;

  v_name := coalesce(public.controls_person(v_user), 'The owner');
  perform public.advance_log(v_order, v_user,
    case when p_cap_paise = 0 then format('Extra credit for this order taken back by %s', v_name)
         else format('Khata may go up to %s with this order''s bills (allowed by %s%s)', public.khata_rupees(p_cap_paise), v_name,
                     case when p_request_id is not null then ' from their phone' else '' end) end);
  perform public.write_audit(v_order.business_id, v_user, 'advance.order_credit_allowed', 'advance_orders', v_order.id, null,
    jsonb_build_object('order_no', v_order.order_no, 'customer_id', v_order.customer_id, 'customer', v_order.customer_name,
                       'cap_paise', p_cap_paise, 'limit_paise', v_limit, 'request_id', p_request_id, 'note', v_note));
  return jsonb_build_object('id', v_id, 'cap_paise', p_cap_paise, 'approved_by_name', v_name, 'created_at', now(),
                            'via_phone', p_request_id is not null);
end;
$$;

revoke execute on function public.set_order_credit_cap(uuid, bigint, uuid, text) from public, anon, authenticated;
grant execute on function public.set_order_credit_cap(uuid, bigint, uuid, text) to authenticated;

-- What the order page and its bill screen show: the allowance in force.
create or replace function public.order_credit_cap(p_order_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.advance_orders;
  v_cap public.sales_order_credit_caps;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or not public.can_see_advances(v_order.business_id, v_order.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_cap := public.sales_order_credit_cap_row(p_order_id);
  if v_cap.id is null or v_cap.cap_paise = 0 then
    return null;
  end if;
  return jsonb_build_object('cap_paise', v_cap.cap_paise, 'approved_by_name', public.controls_person(v_cap.approved_by),
                            'created_at', v_cap.created_at, 'via_phone', v_cap.request_id is not null,
                            'customer_id', v_cap.customer_id);
end;
$$;

revoke execute on function public.order_credit_cap(uuid) from public, anon, authenticated;
grant execute on function public.order_credit_cap(uuid) to authenticated;

-- The approver's phone: the order a cashier's "khata over the limit" request is for.
create or replace function public.order_credit_request(p_request_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_req public.approval_requests;
  v_order public.advance_orders;
  v_limit bigint;
  v_cap public.sales_order_credit_caps;
begin
  select * into v_req from public.approval_requests r where r.id = p_request_id;
  if not found or not public.is_member(v_req.business_id) or not public.has_perm(v_req.business_id, 'approvals.grant') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_req.kind <> 'credit_limit' or coalesce(v_req.document_ref, '') !~ '^sales_order:[0-9a-f-]{36}$' then
    return null;
  end if;
  select * into v_order from public.advance_orders o
  where o.id = substr(v_req.document_ref, 13)::uuid and o.business_id = v_req.business_id;
  if not found or v_order.status in ('cancelled', 'delivered') or v_order.customer_id is null then
    return null;
  end if;
  select k.credit_limit_paise into v_limit from public.customer_khata k where k.customer_id = v_order.customer_id;
  v_cap := public.sales_order_credit_cap_row(v_order.id);
  return jsonb_build_object('order_id', v_order.id, 'order_no', v_order.order_no, 'customer_name', v_order.customer_name,
                            'limit_paise', v_limit, 'estimate_paise', v_order.estimate_paise,
                            'cap_paise', case when v_cap.cap_paise > 0 then v_cap.cap_paise end);
end;
$$;

revoke execute on function public.order_credit_request(uuid) from public, anon, authenticated;
grant execute on function public.order_credit_request(uuid) to authenticated;

-- A bill made from an order with an allowance: when it takes the khata over the
-- limit but not over the allowance, give the person billing a one-bill approval
-- just before khata_check_credit_limit runs (triggers fire in name order:
-- khata_a_… before khata_check_…). The bill's meta is read the way
-- apply_invoice_meta reads it (it is copied onto the row only after this).
create or replace function public.sales_order_credit_cap_apply()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_meta jsonb;
  v_order_id uuid;
  v_order public.advance_orders;
  v_cap public.sales_order_credit_caps;
  v_limit bigint;
  v_after bigint;
begin
  if new.customer_id is null or coalesce(new.amount_due_paise, 0) <= 0 or new.source = 'pos_offline' or new.client_uuid is null
     or new.client_uuid::text <> coalesce(current_setting('sethly.meta_client', true), '')
     or coalesce(current_setting('sethly.meta_bill', true), '') = '' then
    return new;
  end if;
  begin
    v_meta := current_setting('sethly.meta_bill', true)::jsonb;
    v_order_id := nullif(v_meta ->> 'sales_order_id', '')::uuid;
  exception when others then
    return new;
  end;
  if v_order_id is null then
    return new;
  end if;
  select * into v_order from public.advance_orders where id = v_order_id and business_id = new.business_id;
  if not found or v_order.status = 'cancelled' then
    return new;
  end if;
  v_cap := public.sales_order_credit_cap_row(v_order.id);
  if v_cap.id is null or v_cap.cap_paise = 0 or v_cap.customer_id <> new.customer_id then
    return new;
  end if;
  if not coalesce((select s.block_over_limit from public.khata_settings s where s.business_id = new.business_id), false)
     or public.has_perm_for(new.created_by, new.business_id, 'khata.manage') then
    return new;
  end if;
  select k.credit_limit_paise into v_limit from public.customer_khata k where k.customer_id = new.customer_id;
  if v_limit is null then
    return new;
  end if;
  v_after := public.khata_balance_of(new.customer_id) + new.amount_due_paise;
  if v_after <= v_limit or v_after > v_cap.cap_paise then
    return new;
  end if;
  -- Already approved for this bill (a manager's PIN, the phone answer): nothing to add.
  if exists (
    select 1 from public.manager_approvals a
    where a.business_id = new.business_id and a.kind = 'credit_limit' and a.requested_by = new.created_by
      and ((a.document_type = 'customer' and a.document_id = new.customer_id)
           or (a.document_type = 'cart' and a.document_ref = new.client_uuid::text))
      and a.used_at is null and a.expires_at >= now() and v_after <= coalesce(a.amount_paise, -1)
  ) then
    return new;
  end if;
  insert into public.manager_approvals (business_id, outlet_id, kind, requested_by, approved_by, amount_paise, reason,
                                        document_type, document_ref, document_label, expires_at, via)
  values (new.business_id, new.outlet_id, 'credit_limit', new.created_by, v_cap.approved_by, v_cap.cap_paise,
          left(format('Order #%s: the khata may go up to %s', v_order.order_no, public.khata_rupees(v_cap.cap_paise)), 300),
          'cart', new.client_uuid::text, left(format('Order #%s · %s', v_order.order_no, v_order.customer_name), 200),
          now() + interval '10 minutes', case when v_cap.request_id is not null then 'remote' else 'pin' end);
  perform public.advance_log(v_order, new.created_by,
    format('Bill on khata %s: allowed by %s''s allowance for this order (up to %s)',
           public.khata_rupees(new.amount_due_paise), coalesce(public.controls_person(v_cap.approved_by), 'the owner'),
           public.khata_rupees(v_cap.cap_paise)));
  return new;
end;
$$;

revoke execute on function public.sales_order_credit_cap_apply() from public, anon, authenticated;

drop trigger if exists khata_a_sales_order_credit_cap on public.sales_invoices;
create trigger khata_a_sales_order_credit_cap before insert on public.sales_invoices
  for each row execute function public.sales_order_credit_cap_apply();
