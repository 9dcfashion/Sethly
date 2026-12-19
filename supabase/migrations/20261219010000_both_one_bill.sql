-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Both counter: one bill for table food and shelf goods, and
-- cancelled dishes that reach the kitchen
-- ════════════════════════════════════════════════════════════════════════════
-- Additive only: two new columns on order_items and five new functions. No
-- existing function, policy, constraint or row is changed (the backfill below
-- only fills the new column of rows cancelled before it existed).
--
-- Shelf goods on a café order (order_items.is_shelf):
--   * Packed bread, a can of cola, 0.750 kg of kaju katli: products with stock
--     that a guest takes from the shelf at the counter. They go on the same
--     order as the table's food, so the guest gets one bill and pays once.
--   * They never go to the kitchen: a shelf line is added as already handed
--     over (status 'served', no KOT, no station), so send_kot (which sends
--     'new' lines only), the kitchen screen and the pickup screen never see it.
--   * Each line keeps the product's own HSN, GST rate, price and unit (a
--     weighed item takes kg with up to 3 decimals). The price is the product's,
--     never the client's, exactly like a dish.
--   * Stock leaves once, when the bill is paid: the settle screen posts the
--     order through post_sales_invoice like any sale, and that writes the
--     'sale' stock movement for every product line that tracks stock.
--   * Shelf lines are changed with update_shelf_item / remove_shelf_item
--     (orders.take): nothing was cooked, and nothing has left the stock yet.
--
-- Cancelled dishes (order_items.void_seen_at):
--   * A dish the kitchen already has and that is cancelled (void_order_item,
--     void_order_item_part, or the whole order cancelled) stays on the kitchen
--     screen, struck through with the reason, until the kitchen taps "Seen"
--     (ack_kitchen_cancels). Dishes already served when cancelled are left out.
--   * void_order_item_part cancels part of a line ("1 of 2 cappuccinos"): the
--     line keeps the rest, and the cancelled part becomes its own void line on
--     the same KOT, so the kitchen sees "Cappuccino x1 CANCELLED".

-- ── Columns ─────────────────────────────────────────────────────────────────

alter table public.order_items
  -- Taken from the shelf at the counter (or rung up at the POS): handed over, never on a KOT.
  add column is_shelf boolean not null default false,
  -- The kitchen saw that this cancelled dish is cancelled. Null on a cancelled dish = still shown.
  add column void_seen_at timestamptz;

-- Dishes cancelled before this column existed were never shown as cancelled: do not show them now.
update public.order_items set void_seen_at = coalesce(voided_at, now())
where status = 'void' and void_seen_at is null;

-- The kitchen screen: cancelled dishes it has not seen yet.
create index order_items_kitchen_cancels_idx on public.order_items (outlet_id, voided_at)
  where status = 'void' and kot_id is not null and served_at is null and void_seen_at is null;

-- ── Shelf goods ─────────────────────────────────────────────────────────────

-- Add shelf goods to an open order: p_items = [{product_id, quantity, bill_no?, client_uuid?}].
-- Retrying with the same client_uuid returns the line already added. A printed
-- check (billed) is reopened: the guest asked for more, so that check is out of date.
create or replace function public.add_order_shelf_items(p_order_id uuid, p_items jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_allow_negative boolean;
  v_item jsonb;
  v_product public.products;
  v_parent public.products;
  v_existing public.order_items;
  v_client uuid;
  v_qty numeric;
  v_bill integer;
  v_decimal boolean;
  v_on_order numeric;
  v_stock numeric;
  v_id uuid;
  v_ids uuid[] := '{}';
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.status = 'pending' then
    raise exception 'Accept the order first' using hint = 'order_pending';
  end if;
  if v_order.status in ('settled', 'cancelled') then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Add at least one item' using hint = 'invalid';
  end if;
  if jsonb_array_length(p_items) > 100 then
    raise exception 'Add at most 100 items at a time' using hint = 'invalid';
  end if;

  select b.allow_negative_stock into v_allow_negative from public.businesses b where b.id = v_order.business_id;

  for v_item in select * from jsonb_array_elements(p_items) loop
    v_client := nullif(v_item ->> 'client_uuid', '')::uuid;
    if v_client is not null then
      select * into v_existing from public.order_items where client_uuid = v_client;
      if found then
        if v_existing.order_id <> v_order.id then
          raise exception 'Duplicate request id' using hint = 'invalid';
        end if;
        v_ids := v_ids || v_existing.id;
        continue;
      end if;
    end if;

    v_qty := nullif(v_item ->> 'quantity', '')::numeric;
    if v_qty is null or v_qty <= 0 or v_qty > 9999 or v_qty <> round(v_qty, 3) then
      raise exception 'Enter a quantity between 0.001 and 9999' using hint = 'invalid';
    end if;
    v_bill := coalesce(nullif(v_item ->> 'bill_no', '')::integer, 1);
    if v_bill not between 1 and 20 then
      raise exception 'Bill number must be between 1 and 20' using hint = 'invalid';
    end if;
    if public.restaurant_bill_paid(v_order.id, v_bill) then
      raise exception 'Bill % of this order has already been paid', v_bill using hint = 'bill_paid';
    end if;

    select * into v_product from public.products
    where id = nullif(v_item ->> 'product_id', '')::uuid and business_id = v_order.business_id;
    if not found or not v_product.is_active then
      raise exception 'This item is no longer for sale' using hint = 'item_unavailable';
    end if;
    -- A main dish with sizes is only a menu card (also when its flag was left off).
    if v_product.has_variants
       or exists (select 1 from public.products c where c.variant_of = v_product.id and c.is_active) then
      raise exception 'Choose a size for "%"', v_product.name using hint = 'choose_variant';
    end if;
    v_parent := null;
    if v_product.variant_of is not null then
      select * into v_parent from public.products where id = v_product.variant_of;
    end if;

    select coalesce(bool_or(u.allow_decimal), false) into v_decimal from public.units u where u.code = v_product.unit_code;
    if not v_decimal and v_qty <> trunc(v_qty) then
      raise exception '"%" is sold in whole units only', v_product.name using hint = 'invalid';
    end if;

    -- Stock leaves when the bill is paid; until then the order holds it, so it is checked here too.
    if v_product.track_inventory and not coalesce(v_allow_negative, false) then
      select coalesce(sum(i.quantity), 0) into v_on_order
      from public.order_items i
      where i.order_id = v_order.id and i.product_id = v_product.id and i.is_shelf and i.status <> 'void';
      select coalesce((select s.quantity from public.stock_levels s
                       where s.product_id = v_product.id and s.outlet_id = v_order.outlet_id), 0)
      into v_stock;
      if v_on_order + v_qty > v_stock then
        raise exception '%', case when v_stock - v_on_order > 0
                                  then format('Only %s %s of "%s" in stock', trim_scale(v_stock - v_on_order), v_product.unit_code, v_product.name)
                                  else format('"%s" is out of stock', v_product.name) end
          using hint = 'insufficient_stock';
      end if;
    end if;

    insert into public.order_items (
      order_id, business_id, outlet_id, product_id, name, variant_label,
      unit_price_paise, price_includes_tax, gst_rate, cess_rate, hsn_code, unit_code,
      quantity, modifiers, note, station_id, status, served_at, is_shelf, bill_no, client_uuid, created_by
    ) values (
      v_order.id, v_order.business_id, v_order.outlet_id, v_product.id,
      coalesce(v_parent.name, v_product.name), v_product.variant_label,
      v_product.sale_price_paise, v_product.price_includes_tax, v_product.gst_rate, v_product.cess_rate,
      coalesce(v_product.hsn_code, v_parent.hsn_code), v_product.unit_code,
      v_qty, '[]'::jsonb, null, null, 'served', now(), true, v_bill, v_client, v_user
    ) returning id into v_id;
    v_ids := v_ids || v_id;
  end loop;

  if (select count(*) from public.order_items where order_id = v_order.id and status <> 'void') > 250 then
    raise exception 'An order can have at most 250 items. Start a new order.' using hint = 'too_many_items';
  end if;

  if v_order.status = 'billed' then
    update public.orders set status = 'open', billed_at = null where id = v_order.id;
  end if;

  return jsonb_build_object('item_ids', to_jsonb(v_ids), 'reopened', v_order.status = 'billed');
end;
$$;

-- Change the quantity of a shelf line (orders.take). Raising it checks the stock again.
create or replace function public.update_shelf_item(p_item_id uuid, p_quantity numeric)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_item public.order_items;
  v_order public.orders;
  v_product public.products;
  v_allow_negative boolean;
  v_decimal boolean;
  v_on_order numeric;
  v_stock numeric;
begin
  v_item := public.lock_restaurant_item(p_item_id, array['orders.take']);
  select * into v_order from public.orders where id = v_item.order_id;
  perform public.assert_restaurant_order_editable(v_order.status);
  if v_order.status = 'pending' then
    raise exception 'Accept the order first' using hint = 'order_pending';
  end if;
  if not v_item.is_shelf then
    raise exception 'Only shelf items can be changed this way' using hint = 'invalid';
  end if;
  if v_item.status = 'void' then
    raise exception 'This item is cancelled' using hint = 'item_void';
  end if;
  if public.restaurant_bill_paid(v_item.order_id, v_item.bill_no) then
    raise exception 'This item is on a bill that has been paid' using hint = 'bill_paid';
  end if;
  if p_quantity is null or p_quantity <= 0 or p_quantity > 9999 or p_quantity <> round(p_quantity, 3) then
    raise exception 'Enter a quantity between 0.001 and 9999' using hint = 'invalid';
  end if;
  select coalesce(bool_or(u.allow_decimal), false) into v_decimal from public.units u where u.code = v_item.unit_code;
  if not v_decimal and p_quantity <> trunc(p_quantity) then
    raise exception '"%" is sold in whole units only', v_item.name using hint = 'invalid';
  end if;

  if p_quantity > v_item.quantity and v_item.product_id is not null then
    select * into v_product from public.products where id = v_item.product_id;
    select b.allow_negative_stock into v_allow_negative from public.businesses b where b.id = v_order.business_id;
    if v_product.id is not null and v_product.track_inventory and not coalesce(v_allow_negative, false) then
      select coalesce(sum(i.quantity), 0) into v_on_order
      from public.order_items i
      where i.order_id = v_order.id and i.product_id = v_product.id and i.is_shelf and i.status <> 'void' and i.id <> v_item.id;
      select coalesce((select s.quantity from public.stock_levels s
                       where s.product_id = v_product.id and s.outlet_id = v_order.outlet_id), 0)
      into v_stock;
      if v_on_order + p_quantity > v_stock then
        raise exception '%', case when v_stock - v_on_order > 0
                                  then format('Only %s %s of "%s" in stock', trim_scale(v_stock - v_on_order), v_product.unit_code, v_product.name)
                                  else format('"%s" is out of stock', v_product.name) end
          using hint = 'insufficient_stock';
      end if;
    end if;
  end if;

  update public.order_items set quantity = p_quantity where id = v_item.id;
end;
$$;

-- Take a shelf line off the order before it is paid (orders.take): it goes back on the shelf.
create or replace function public.remove_shelf_item(p_item_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_item public.order_items;
  v_status text;
begin
  v_item := public.lock_restaurant_item(p_item_id, array['orders.take']);
  select status into v_status from public.orders where id = v_item.order_id;
  perform public.assert_restaurant_order_editable(v_status);
  if not v_item.is_shelf then
    raise exception 'Only shelf items can be removed this way' using hint = 'invalid';
  end if;
  if public.restaurant_bill_paid(v_item.order_id, v_item.bill_no) then
    raise exception 'This item is on a bill that has been paid' using hint = 'bill_paid';
  end if;
  delete from public.order_items where id = v_item.id;
  insert into public.order_item_removals (item_id, order_id) values (v_item.id, v_item.order_id)
  on conflict (item_id) do nothing;
  -- Realtime does not deliver deletes through the outlet filter: touching the order refreshes the other screens.
  update public.orders set updated_at = now() where id = v_item.order_id;
end;
$$;

-- ── Cancelling part of a dish the kitchen has ───────────────────────────────

-- Cancel p_quantity of a line already sent to the kitchen (orders.void, audited
-- like void_order_item). The whole quantity (or more) cancels the whole line.
-- Returns {void_item_id, part}: the line the kitchen sees struck through.
create or replace function public.void_order_item_part(p_item_id uuid, p_quantity numeric, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_item public.order_items;
  v_order public.orders;
  v_reason text;
  v_decimal boolean;
  v_part boolean;
  v_void_id uuid;
begin
  v_item := public.lock_restaurant_item(p_item_id, array['orders.void']);
  select * into v_order from public.orders where id = v_item.order_id;
  if v_order.status not in ('open', 'billed') then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if v_item.status = 'void' then
    raise exception 'This item is already cancelled' using hint = 'item_void';
  end if;
  if v_item.is_shelf then
    raise exception 'A shelf item is not cancelled: change its quantity or remove it' using hint = 'invalid';
  end if;
  if v_item.status not in ('sent', 'preparing', 'ready', 'served') then
    raise exception 'This item has not gone to the kitchen yet. Remove it instead.' using hint = 'item_not_sent';
  end if;
  if p_quantity is null or p_quantity <= 0 or p_quantity <> round(p_quantity, 3) then
    raise exception 'Enter how many to cancel' using hint = 'invalid';
  end if;
  select coalesce(bool_or(u.allow_decimal), false) into v_decimal from public.units u where u.code = v_item.unit_code;
  if not v_decimal and p_quantity <> trunc(p_quantity) then
    raise exception 'Cancel whole units of "%"', v_item.name using hint = 'invalid';
  end if;
  v_reason := public.restaurant_reason(p_reason);
  if public.restaurant_bill_paid(v_order.id, v_item.bill_no) then
    raise exception 'This item is on a bill that has been paid' using hint = 'bill_paid';
  end if;

  v_part := p_quantity < v_item.quantity;
  if v_part then
    update public.order_items set quantity = quantity - p_quantity where id = v_item.id;
    insert into public.order_items (
      order_id, business_id, outlet_id, product_id, name, variant_label,
      unit_price_paise, price_includes_tax, gst_rate, cess_rate, hsn_code, unit_code,
      quantity, modifiers, note, station_id, status, kot_id, bill_no, is_comp, comp_reason,
      void_reason, voided_by, voided_at, sent_at, ready_at, served_at, client_uuid, created_by, created_at
    ) values (
      v_item.order_id, v_item.business_id, v_item.outlet_id, v_item.product_id, v_item.name, v_item.variant_label,
      v_item.unit_price_paise, v_item.price_includes_tax, v_item.gst_rate, v_item.cess_rate, v_item.hsn_code, v_item.unit_code,
      p_quantity, v_item.modifiers, v_item.note, v_item.station_id, 'void', v_item.kot_id, v_item.bill_no, v_item.is_comp,
      v_item.comp_reason, v_reason, v_user, now(), v_item.sent_at, v_item.ready_at, v_item.served_at, null,
      v_item.created_by, v_item.created_at
    ) returning id into v_void_id;
  else
    update public.order_items
    set status = 'void', void_reason = v_reason, voided_by = v_user, voided_at = now()
    where id = v_item.id;
    v_void_id := v_item.id;
  end if;

  perform public.write_audit(v_order.business_id, v_user, 'order.item_voided', 'order_items', v_item.id,
    jsonb_build_object('status', v_item.status, 'quantity', v_item.quantity),
    jsonb_build_object('order_id', v_order.id, 'order_no', v_order.order_no, 'name', v_item.name,
                       'variant_label', v_item.variant_label, 'quantity', least(p_quantity, v_item.quantity),
                       'remaining', greatest(v_item.quantity - p_quantity, 0), 'part', v_part,
                       'void_item_id', v_void_id, 'unit_price_paise', v_item.unit_price_paise, 'reason', v_reason));

  perform public.refresh_restaurant_order_ready(v_order.id);
  return jsonb_build_object('void_item_id', v_void_id, 'part', v_part);
end;
$$;

-- ── The kitchen saw a cancellation ──────────────────────────────────────────

-- The kitchen tapped "Seen" on cancelled dishes: they leave the kitchen screen.
-- Returns how many were marked (a second screen tapping too marks none).
create or replace function public.ack_kitchen_cancels(p_item_ids uuid[])
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_orders uuid[];
  v_order_id uuid;
  v_count integer;
begin
  if p_item_ids is null or cardinality(p_item_ids) = 0 then
    return 0;
  end if;
  if cardinality(p_item_ids) > 200 then
    raise exception 'Too many items at once' using hint = 'invalid';
  end if;
  select array_agg(distinct order_id order by order_id) into v_orders
  from public.order_items where id = any (p_item_ids);
  if v_orders is null
     or (select count(*) from public.order_items where id = any (p_item_ids))
        <> (select count(distinct x) from unnest(p_item_ids) x) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  foreach v_order_id in array v_orders loop
    perform public.lock_restaurant_order(v_order_id, array['kitchen.use', 'orders.take']);
  end loop;

  update public.order_items set void_seen_at = now()
  where id = any (p_item_ids) and status = 'void' and void_seen_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- ── Privileges ──────────────────────────────────────────────────────────────

revoke execute on function public.add_order_shelf_items(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.update_shelf_item(uuid, numeric) from public, anon, authenticated;
revoke execute on function public.remove_shelf_item(uuid) from public, anon, authenticated;
revoke execute on function public.void_order_item_part(uuid, numeric, text) from public, anon, authenticated;
revoke execute on function public.ack_kitchen_cancels(uuid[]) from public, anon, authenticated;

grant execute on function public.add_order_shelf_items(uuid, jsonb) to authenticated;
grant execute on function public.update_shelf_item(uuid, numeric) to authenticated;
grant execute on function public.remove_shelf_item(uuid) to authenticated;
grant execute on function public.void_order_item_part(uuid, numeric, text) to authenticated;
grant execute on function public.ack_kitchen_cancels(uuid[]) to authenticated;
