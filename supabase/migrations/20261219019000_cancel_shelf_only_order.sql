-- A cashier may cancel an order that holds only shelf goods: those lines never
-- went to the kitchen, so they no longer count as "sent" when deciding whether
-- cancelling needs the orders.void permission. Same function otherwise.

create or replace function public.cancel_order(p_order_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_reason text;
  v_sent integer;
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.status = 'cancelled' then
    return;
  end if;
  if v_order.status = 'settled' then
    raise exception 'This order has been paid. Cancel its bill from Sales instead.' using hint = 'order_closed';
  end if;

  select count(*) into v_sent from public.order_items
  where order_id = v_order.id and status in ('sent', 'preparing', 'ready', 'served') and not is_shelf;
  if v_sent > 0 and not public.has_perm(v_order.business_id, 'orders.void') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_reason := public.restaurant_reason(p_reason);
  if public.restaurant_bill_paid(v_order.id, null) then
    raise exception 'A bill of this order has been paid. Finish settling the order instead.' using hint = 'order_part_paid';
  end if;

  -- Nothing more is made: the kitchen screen drops the items.
  update public.order_items
  set status = 'void', void_reason = 'Order cancelled: ' || v_reason, voided_by = v_user, voided_at = now()
  where order_id = v_order.id and status in ('pending', 'new', 'sent', 'preparing', 'ready');

  update public.orders
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_user, cancel_reason = v_reason, ready_at = null
  where id = v_order.id;

  perform public.write_audit(v_order.business_id, v_user, 'order.cancelled', 'orders', v_order.id,
    jsonb_build_object('status', v_order.status),
    jsonb_build_object('order_no', v_order.order_no, 'order_date', v_order.order_date, 'reason', v_reason,
                       'items_sent', v_sent));
end;
$$;
