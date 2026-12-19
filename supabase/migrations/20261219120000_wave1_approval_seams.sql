-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 1 joins: the manager's PIN where the other features asked for it
-- ════════════════════════════════════════════════════════════════════════════
-- The approvals work (20261219060000) left seams for the features built next to
-- it. This connects them:
--
--   * return_override  a return or exchange after the return window, approved on
--                      the cashier's screen (post_exchange_approved). The
--                      approver needs sales.return_override.
--   * credit_limit     a khata bill over the customer's credit limit when the
--                      business refuses such bills. The approval is for that
--                      customer (document_type 'customer') or that bill's cart,
--                      up to the khata total the manager saw. The approver needs
--                      khata.manage. khata_credit_override_ok() accepts it.
--   * part cancel      "1 of 2 cappuccinos" by a waiter with a manager's PIN keeps
--                      the quantity (void_order_item_part_approved).
--   * bill discount    a discount on one split bill above the cashier's limit,
--                      approved for the order (set_bill_discount_approved).
--
-- manager_approvals is new in this wave (not live yet): its two check
-- constraints only gain values.

-- ── Kinds and documents ─────────────────────────────────────────────────────

alter table public.manager_approvals drop constraint if exists manager_approvals_kind_check;
alter table public.manager_approvals add constraint manager_approvals_kind_check check (kind in (
  'discount', 'void_item', 'comp_item', 'cancel_order', 'cancel_bill', 'reprint',
  'payment_mode', 'cash_pickup', 'cash_variance', 'day_unlock', 'other',
  'return_override', 'credit_limit')) not valid;
alter table public.manager_approvals validate constraint manager_approvals_kind_check;

alter table public.manager_approvals drop constraint if exists manager_approvals_document_type_check;
alter table public.manager_approvals add constraint manager_approvals_document_type_check check (document_type is null or document_type in (
  'bill', 'order', 'order_item', 'cart', 'payment', 'shift', 'cash_movement', 'day', 'customer')) not valid;
alter table public.manager_approvals validate constraint manager_approvals_document_type_check;

-- Same as 20261219060000, plus the two kinds and the 'customer' document.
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
                                      'payment_mode', 'cash_pickup', 'cash_variance', 'day_unlock', 'other',
                                      'return_override', 'credit_limit') then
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
  -- A khata limit is approved up to an amount, for a customer or a bill being made.
  if v_kind = 'credit_limit' and (v_amount is null or v_doc_type not in ('customer', 'cart')
                                  or (v_doc_type = 'customer' and v_doc_id is null)
                                  or (v_doc_type = 'cart' and v_doc_ref is null)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  -- A late return is approved for the bill it is taken against.
  if v_kind = 'return_override' and (v_doc_type is distinct from 'bill' or v_doc_id is null) then
    raise exception 'Not allowed' using errcode = '42501';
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
      when 'customer' then exists (select 1 from public.customers x where x.id = v_doc_id and x.business_id = v_business)
      else false end;
    if not v_ok then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
    if v_label is null and v_doc_type = 'bill' then
      select invoice_number into v_label from public.sales_invoices where id = v_doc_id;
    elsif v_label is null and v_doc_type = 'customer' then
      select name into v_label from public.customers where id = v_doc_id;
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
     or (v_kind = 'day_unlock' and not public.has_perm_for(v_approver, v_business, 'day.close'))
     or (v_kind = 'return_override' and not public.has_perm_for(v_approver, v_business, 'sales.return_override'))
     or (v_kind = 'credit_limit' and not public.has_perm_for(v_approver, v_business, 'khata.manage')) then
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

-- Same as 20261219060000, plus who may approve the two new kinds.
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
                when 'return_override' then public.has_perm_for(m.user_id, v_business, 'sales.return_override')
                when 'credit_limit' then public.has_perm_for(m.user_id, v_business, 'khata.manage')
                else true end) as can
      from public.business_members m
      join public.roles r on r.id = m.role_id
      where m.business_id = v_business and m.is_active and m.user_id <> auth.uid()
        and public.has_perm_for(m.user_id, v_business, 'approvals.grant')
        and public.can_access_outlet_for(m.user_id, p_outlet_id)
    ) x), '[]'::jsonb);
end;
$$;

-- ── Khata: over the credit limit with a manager's PIN ───────────────────────

-- May this bill take the customer's khata to p_after_paise when the business
-- refuses bills over the limit? Yes for someone with khata.manage, or when a
-- manager approved it on the spot (kind credit_limit) for this customer (or this
-- bill's cart), asked by the person billing, still valid, up to at least this
-- total. The approval is used up by the bill (rolled back with it if the bill fails).
create or replace function public.khata_credit_override_ok(
  p_business_id uuid, p_customer_id uuid, p_actor uuid, p_client_uuid uuid, p_after_paise bigint)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid;
begin
  if public.has_perm_for(p_actor, p_business_id, 'khata.manage') then
    return true;
  end if;
  if p_actor is null then
    return false;
  end if;
  select a.id into v_id
  from public.manager_approvals a
  where a.business_id = p_business_id and a.kind = 'credit_limit' and a.requested_by = p_actor
    and ((a.document_type = 'customer' and a.document_id = p_customer_id)
         or (a.document_type = 'cart' and p_client_uuid is not null and a.document_ref = p_client_uuid::text))
    and a.used_at is null and a.expires_at >= now()
    and (p_after_paise is null or p_after_paise <= coalesce(a.amount_paise, -1))
  order by a.created_at desc
  limit 1
  for update;
  if v_id is null then
    return false;
  end if;
  -- Not put in 'sethly.approval_id': a discount approval of the same bill may be there.
  update public.manager_approvals set used_at = now() where id = v_id;
  return true;
end;
$$;

-- The original signature (khata agent's seam) still answers, without an amount.
create or replace function public.khata_credit_override_ok(p_business_id uuid, p_customer_id uuid, p_actor uuid, p_client_uuid uuid)
returns boolean
language sql
security definer
set search_path = ''
as $$
  select public.khata_credit_override_ok(p_business_id, p_customer_id, p_actor, p_client_uuid, null::bigint);
$$;

revoke execute on function public.khata_credit_override_ok(uuid, uuid, uuid, uuid, bigint) from public, anon, authenticated;
revoke execute on function public.khata_credit_override_ok(uuid, uuid, uuid, uuid) from public, anon, authenticated;

-- Same as 20261219020000, but the approval is checked against the khata total.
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
     and not public.khata_credit_override_ok(new.business_id, new.customer_id, new.created_by, new.client_uuid,
                                             v_balance + new.amount_due_paise) then
    raise exception 'This bill takes the khata to ₹% (limit ₹%). Take more of it now, or ask the owner or a manager to approve it.',
      to_char((v_balance + new.amount_due_paise) / 100.0, 'FM999999999990.00'), to_char(v_limit / 100.0, 'FM999999999990.00')
      using errcode = 'P0001', hint = 'credit_limit_exceeded';
  end if;
  return new;
end;
$$;

revoke execute on function public.khata_check_credit_limit() from public, anon, authenticated;

-- ── Exchange: a return after the window with a manager's PIN ────────────────

-- post_exchange with p.exchange.approval_id: the approval (kind return_override,
-- for the bill being returned against, asked by p_actor) is checked and used in
-- the same transaction, and its approver becomes the exchange's approved_by.
-- A retry of an exchange already saved returns it without asking again.
-- Server only, like post_exchange.
create or replace function public.post_exchange_approved(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ex jsonb := coalesce(p -> 'exchange', '{}'::jsonb);
  v_business uuid := nullif(p ->> 'business_id', '')::uuid;
  v_invoice uuid := nullif(v_ex ->> 'invoice_id', '')::uuid;
  v_approval public.manager_approvals;
begin
  if nullif(p ->> 'client_uuid', '') is not null
     and exists (select 1 from public.exchanges e where e.client_uuid = (p ->> 'client_uuid')::uuid) then
    return public.post_exchange(p_actor, p);
  end if;
  v_approval := public.use_approval(nullif(v_ex ->> 'approval_id', '')::uuid, array['return_override'], v_business,
                                    p_actor, v_invoice, false);
  if v_approval.document_id is distinct from v_invoice then
    raise exception 'This approval is for another bill. Ask the manager again.' using hint = 'approval_invalid';
  end if;
  return public.post_exchange(p_actor,
    jsonb_set(p, '{exchange}', (v_ex - 'approval_id') || jsonb_build_object('approved_by', v_approval.approved_by)));
end;
$$;

revoke execute on function public.post_exchange_approved(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.post_exchange_approved(uuid, jsonb) to service_role;

-- ── Part of a dish cancelled with a manager's PIN ───────────────────────────

-- "1 of 2 cappuccinos" by a waiter without orders.void: the approval (kind
-- void_item, for that line) lets void_order_item_part through, so the rest of the
-- line stays and the kitchen sees the cancelled part (and its slip).
create or replace function public.void_order_item_part_approved(p_item_id uuid, p_quantity numeric, p_reason text, p_approval_id uuid)
returns jsonb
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
  return public.void_order_item_part(p_item_id, p_quantity, p_reason);
end;
$$;

revoke execute on function public.void_order_item_part_approved(uuid, numeric, text, uuid) from public, anon, authenticated;
grant execute on function public.void_order_item_part_approved(uuid, numeric, text, uuid) to authenticated;

-- ── A discount on one split bill with a manager's PIN ───────────────────────

-- Like update_order_approved, for one bill of the order: the approval (kind
-- discount, for the order) covers the bill's discount up to what was approved;
-- the order's bills can then be settled by any cashier.
create or replace function public.set_bill_discount_approved(p_order_id uuid, p_bill_no smallint, p_discount jsonb, p_approval_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
  v public.manager_approvals;
begin
  select business_id into v_business from public.orders where id = p_order_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v := public.use_approval(p_approval_id, array['discount'], v_business, auth.uid(), p_order_id, true);
  if v.document_type is distinct from 'order' or v.document_id is distinct from p_order_id then
    raise exception 'This approval is for something else. Ask the manager again.' using hint = 'approval_invalid';
  end if;
  if jsonb_typeof(p_discount) = 'object' and (
       (p_discount ->> 'kind' = 'percent' and (p_discount ->> 'percent')::numeric > coalesce(v.percent, 0))
    or (p_discount ->> 'kind' = 'amount' and (v.amount_paise is null or (p_discount ->> 'paise')::numeric > v.amount_paise))) then
    raise exception 'That is more than the manager approved. Ask again.' using hint = 'approval_invalid';
  end if;
  perform public.set_bill_discount(p_order_id, p_bill_no, p_discount);
end;
$$;

revoke execute on function public.set_bill_discount_approved(uuid, smallint, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.set_bill_discount_approved(uuid, smallint, jsonb, uuid) to authenticated;
