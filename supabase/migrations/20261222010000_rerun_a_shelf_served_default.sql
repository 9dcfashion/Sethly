-- Re-run group a (D01): on a dine-in order at an outlet with "Shelf items served at the
-- table" on, only shelf items the owner gave a table price start "At the table" (a Coke:
-- ₹60, restaurant service 5 %). Everything else starts as goods at its own GST, so the
-- bread, cookies and cake a guest brings to the counter to take home are not billed as
-- restaurant service (nil-rated bread taxed at 5 % was the case's must-not), and the
-- cashier no longer has to switch each of them back. Any line still switches with one tap
-- (set_shelf_served, unchanged). Outlets with the switch off (the default) are unchanged.
-- Same function as 20261221050000 (stamp_order_item_cafe) with that one condition.

create or replace function public.stamp_order_item_cafe()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
  v_served boolean;
  v_price bigint;
begin
  if tg_op = 'INSERT' then
    if new.served_by is null then
      if new.split_from is not null then
        select i.served_by into new.served_by from public.order_items i where i.id = new.split_from;
      end if;
      if new.served_by is null then
        select * into v_order from public.orders where id = new.order_id;
        new.served_by := coalesce(v_order.captain_id, new.created_by);
      end if;
    end if;
    -- Shelf goods on a dine-in order are served at the table when the outlet says so and
    -- the item has a table price.
    if new.is_shelf and not new.restaurant_service and new.status = 'served' and new.split_from is null then
      if v_order.id is null then
        select * into v_order from public.orders where id = new.order_id;
      end if;
      select o.shelf_served_default into v_served from public.outlets o where o.id = new.outlet_id;
      if v_order.order_type = 'dine_in' and coalesce(v_served, false) then
        select p.served_price_paise into v_price
        from public.products p where p.id = new.product_id and p.unit_code = new.unit_code;
        if v_price is not null then
          new.restaurant_service := true;
          new.unit_price_paise := v_price;
        end if;
      end if;
    end if;
  end if;
  -- The manager approval a cancel was made with (use_approval sets it for the transaction).
  if new.status = 'void' and (tg_op = 'INSERT' or old.status <> 'void') and new.void_approval_id is null then
    new.void_approval_id := nullif(current_setting('sethly.approval_id', true), '')::uuid;
  end if;
  return new;
end;
$$;

revoke execute on function public.stamp_order_item_cafe() from public, anon, authenticated;
