-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Café, wave 2: a table or counter order bills the price each dish was
-- ordered at (the price is locked on the KOT line)
-- ════════════════════════════════════════════════════════════════════════════
-- post_sales_invoice refuses a catalog line whose price differs from the menu
-- price unless the person settling may change prices, or channel_price_matches()
-- says the line is billed at the price it was ordered at. Until now that held
-- for app orders only, so a cashier could not settle a table where:
--   * the owner raised a dish's price after its KOT went to the kitchen (case
--     D03: KOT-1 paneer at ₹280, menu now ₹300) — the bill must stay ₹280;
--   * a dish was ordered in the happy hour (₹210 instead of ₹280);
--   * a shelf item was served at the table at its table price (Coke ₹60, MRP ₹40).
-- Order lines get their price only from the database (add_order_items, the
-- happy-hour trigger, set_shelf_served), never from the till, so a bill of the
-- order (its order_bills.client_uuid) may use any price on one of its own lines.
--
-- Same signature; the only change is that the order no longer has to be an app
-- order. MERGE NOTE (channels builder): if you re-create channel_price_matches,
-- keep it without the "o.sales_channel_id is not null" condition.

create or replace function public.channel_price_matches(p_business_id uuid, p_client_uuid uuid, p_product_id uuid, p_price bigint)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.order_bills b
    join public.order_items i on i.order_id = b.order_id
    where b.client_uuid = p_client_uuid and b.business_id = p_business_id
      and i.product_id = p_product_id and i.status <> 'void' and i.unit_price_paise = p_price
  );
$$;

revoke execute on function public.channel_price_matches(uuid, uuid, uuid, bigint) from public, anon, authenticated;
