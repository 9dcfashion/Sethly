-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 3 controls (3/3): cancelling a pre-order that is already being made (D23 16:05)
-- ════════════════════════════════════════════════════════════════════════════
-- "A customer cancels a ₹1,100 message cake whose order went to the decorating table at
-- 15:40; Sethi approves with his PIN." Expected: a cancel slip for the decorating table,
-- logged with Sethi's approval, and an exception for the owner ("1 cancellation after the
-- order was sent (Sethi)"); a plain base already made goes into display stock.
--
-- cancel_advance_order_controlled(order, p, approval): the app's cancel for an order that is
-- being made or is ready (status in_production / ready):
--   * someone who cannot approve cancelling (approvals.grant + orders.void) needs a manager's
--     approval 'cancel_order' for this order (document_ref = the order id), PIN or phone;
--   * then the ordinary cancel_advance_order does the work (refunds, kept advance, its own
--     permission checks: unchanged, owned by the advances area);
--   * the cancellation is logged as an 'order_cancelled' control event (Day close exceptions)
--     with the items, who cancelled and who approved; the app then offers the cancel slip.
-- An order not started yet cancels exactly as before. Nothing existing is changed: the live
-- app keeps calling cancel_advance_order directly.
create or replace function public.cancel_advance_order_controlled(p_order_id uuid, p jsonb, p_approval_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.advance_orders;
  v_approval public.manager_approvals;
  v_started boolean;
  v_result jsonb;
  v_items text;
  v_approved_by text;
begin
  select * into v_order from public.advance_orders where id = p_order_id;
  if not found or v_user is null or not public.is_member(v_order.business_id) or not public.can_access_outlet(v_order.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_started := v_order.status in ('in_production', 'ready');

  if v_started and p_approval_id is not null then
    v_approval := public.use_approval(p_approval_id, array['cancel_order'], v_order.business_id, v_user, null, false);
    if v_approval.document_ref is distinct from v_order.id::text then
      raise exception 'This approval is for another order. Ask the manager again.' using hint = 'approval_invalid';
    end if;
    v_approved_by := public.controls_person(v_approval.approved_by);
  elsif v_started and not public.approval_can_decide(v_user, v_order.business_id, v_order.outlet_id, 'cancel_order', null) then
    raise exception 'This order is already being made. A manager approves cancelling it.' using hint = 'approval_required';
  end if;

  v_result := public.cancel_advance_order(p_order_id, p);

  if v_started then
    select string_agg(trim(to_char(i.quantity, 'FM999990.###')) || ' ' || i.unit_code || ' ' || i.description
                      || coalesce(' (' || i.note || ')', ''), '; ' order by i.line_no)
    into v_items
    from public.advance_order_items i where i.order_id = v_order.id;
    perform public.advance_log(v_order, v_user,
      'Cancelled after it went for making' || coalesce(', approved by ' || v_approved_by, ''));
    perform public.controls_log_event(v_order.business_id, v_order.outlet_id, 'order_cancelled', v_user, jsonb_build_object(
      'action', 'cancel_order', 'approval_id', v_approval.id, 'document_type', 'preorder', 'document_id', v_order.id,
      'document_label', 'Order #' || v_order.order_no,
      'detail', jsonb_build_object('order_no', v_order.order_no, 'status_before', v_order.status, 'items', left(v_items, 500),
                                   'customer', v_order.customer_name, 'due_at', v_order.due_at,
                                   'estimate_paise', v_order.estimate_paise, 'reason', left(p ->> 'reason', 300),
                                   'approved_by', coalesce(v_approved_by, public.controls_person(v_user)),
                                   'approved_via', case when v_approval.id is not null then v_approval.via else 'own' end)));
  end if;
  return v_result || jsonb_build_object('started', v_started, 'approved_by', v_approved_by);
end;
$$;

revoke execute on function public.cancel_advance_order_controlled(uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.cancel_advance_order_controlled(uuid, jsonb, uuid) to authenticated;
