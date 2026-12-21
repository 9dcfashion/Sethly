-- Run 3 · D04: a cashier settling a booking gives the advance left over back on
-- the same screen, with the manager's PIN (the case: "Manoj approves a cash
-- refund of ₹1,050"). Until now only someone with 'sales.credit_note' could
-- refund (refund_advance / refund_advance_after_failure), so the cashier's
-- one-tap settle billed the dinner + charge and left the refund for the
-- manager to do later from his own login.
--
-- Additive: one new function. refund_advance, record_advance_refund_failure,
-- refund_advance_after_failure and advance_refund_internal are NOT re-created,
-- so the live app (c673a5a) is unchanged.
--
-- refund_advance_approved(order, p) p: {amount_paise, mode, reference?, reason?,
--   client_uuid, approval_id, failed?: {mode, reason}}
--   * caller: 'sales.create' at the order's outlet;
--   * approval: a manager_approvals row asked by the caller, kind 'payment_mode',
--     not used, not expired, for at least the amount, approved by someone who may
--     refund ('sales.credit_note'); it is used once;
--   * failed: the first way that failed (UPI "account closed") is recorded as an
--     advance_refund_attempts row, resolved by this refund (same history and
--     audit words as refund_advance_after_failure);
--   * the refund voucher is made by advance_refund_internal (safe to retry with
--     the same client_uuid: a retry returns the same vouchers).

create or replace function public.refund_advance_approved(p_order_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.advance_orders;
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_mode text := p ->> 'mode';
  v_failed_mode text := p -> 'failed' ->> 'mode';
  v_failed_reason text := trim(coalesce(p -> 'failed' ->> 'reason', ''));
  v_amount bigint;
  v_approval public.manager_approvals;
  v_attempt public.advance_refund_attempts;
  v_out jsonb;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or not public.has_perm(v_order.business_id, 'sales.create') or not public.can_access_outlet(v_order.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('refund_advance_approved:' || v_client::text, 0));
  -- A retry of a refund that went through: the same vouchers, nothing used twice.
  if exists (select 1 from public.advance_vouchers where client_uuid = v_client) then
    return jsonb_build_object('vouchers', public.advance_refund_internal(v_order.id, 1, coalesce(v_mode, 'cash'), null, v_client, v_user, null), 'duplicate', true);
  end if;
  select * into v_order from public.advance_orders where id = p_order_id for update;
  if v_order.status = 'cancelled' then
    raise exception 'This order is cancelled' using hint = 'order_closed';
  end if;
  begin
    v_amount := (p ->> 'amount_paise')::bigint;
  exception when others then
    raise exception 'Enter the amount' using hint = 'invalid';
  end;
  if v_amount is null or v_amount <= 0 then
    raise exception 'Enter the amount' using hint = 'invalid';
  end if;
  if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
    raise exception 'Pick how the money goes back' using hint = 'invalid';
  end if;
  if v_failed_mode is not null then
    if v_failed_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
      raise exception 'Say how the refund was tried' using hint = 'invalid';
    end if;
    if v_failed_mode = v_mode then
      raise exception 'The refund by % failed. Pick another way to give it back.', replace(v_mode, '_', ' ') using hint = 'invalid';
    end if;
    if length(v_failed_reason) < 3 then
      raise exception 'Write why the refund failed (at least 3 letters)' using hint = 'invalid';
    end if;
  end if;
  if v_amount > public.advance_available(p_order_id) then
    raise exception 'Only % of the advance is left', public.advance_rupees(public.advance_available(p_order_id)) using hint = 'advance_short';
  end if;

  select * into v_approval from public.manager_approvals a
  where a.id = nullif(p ->> 'approval_id', '')::uuid and a.business_id = v_order.business_id
    and a.kind = 'payment_mode' and a.requested_by = v_user
  for update;
  if not found then
    raise exception 'A manager has to approve giving the advance back.' using hint = 'approval_invalid';
  end if;
  if v_approval.used_at is not null then
    raise exception 'This approval has already been used. Ask the manager again.' using hint = 'approval_used';
  end if;
  if v_approval.expires_at < now() then
    raise exception 'The manager''s approval has run out (10 minutes). Ask again.' using hint = 'approval_expired';
  end if;
  if v_approval.amount_paise is not null and v_approval.amount_paise < v_amount then
    raise exception 'The manager approved a smaller amount. Ask again.' using hint = 'approval_invalid';
  end if;
  if not public.has_perm_for(v_approval.approved_by, v_order.business_id, 'sales.credit_note') then
    raise exception 'The person who approved cannot give money back. Ask a manager who can.' using hint = 'approval_invalid';
  end if;
  update public.manager_approvals set used_at = now() where id = v_approval.id;

  if v_failed_mode is not null then
    insert into public.advance_refund_attempts (business_id, outlet_id, order_id, amount_paise, mode, failure_reason, client_uuid, created_by)
    values (v_order.business_id, v_order.outlet_id, v_order.id, v_amount, v_failed_mode, left(v_failed_reason, 300),
            md5(v_client::text || ':failed')::uuid, v_user)
    returning * into v_attempt;
    perform public.advance_log(v_order, v_user,
      format('Refund of %s by %s failed: %s. The money is still with you.', public.advance_rupees(v_amount),
             replace(v_failed_mode, '_', ' '), v_failed_reason));
    perform public.write_audit(v_order.business_id, v_user, 'advance.refund_failed', 'advance_refund_attempts', v_attempt.id, null,
      jsonb_build_object('order_no', v_order.order_no, 'amount_paise', v_amount, 'mode', v_failed_mode, 'reason', v_failed_reason));
  end if;

  v_out := public.advance_refund_internal(v_order.id, v_amount, v_mode, p ->> 'reference', v_client, v_user,
                                          case when v_failed_mode is not null
                                            then format('%s refund failed (%s); given back by %s', upper(replace(v_failed_mode, '_', ' ')),
                                                        v_failed_reason, replace(v_mode, '_', ' '))
                                            else p ->> 'reason' end);
  if v_attempt.id is not null then
    update public.advance_refund_attempts
    set resolved_at = now(), resolved_by = v_user, resolved_mode = v_mode, resolved_vouchers = v_out, approved_by = v_approval.approved_by
    where id = v_attempt.id;
  end if;
  perform public.advance_log(v_order, v_user,
    format('Refunded %s by %s%s, approved by %s (%s)', public.advance_rupees(v_amount), replace(v_mode, '_', ' '),
           case when v_failed_mode is not null then format(' after the %s refund failed', case v_failed_mode when 'upi' then 'UPI' else replace(v_failed_mode, '_', ' ') end) else '' end,
           public.controls_person(v_approval.approved_by),
           (select string_agg(x ->> 'voucher_number', ', ') from jsonb_array_elements(v_out) x)));
  perform public.write_audit(v_order.business_id, v_user, 'advance.refunded', 'advance_orders', v_order.id, null,
    jsonb_build_object('order_no', v_order.order_no, 'amount_paise', v_amount, 'mode', v_mode, 'vouchers', v_out,
                       'failed_mode', v_failed_mode, 'approved_by', v_approval.approved_by, 'approval_id', v_approval.id));
  return jsonb_build_object('vouchers', v_out, 'duplicate', false);
end;
$$;
revoke execute on function public.refund_advance_approved(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.refund_advance_approved(uuid, jsonb) to authenticated;
