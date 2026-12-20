-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · 30-case run, group d (stock): two stock fixes found running the cases
-- ════════════════════════════════════════════════════════════════════════════
-- 1. Made items lost their ingredients twice (D08 re-pack, D29 bakery).
--    "Made today" (post_production) takes a stock item's recipe ingredients out
--    when it is made. The old sale trigger took them out AGAIN on every bill, so
--    10 kg of rice re-packed into 10 pouches cost 12 kg once 2 pouches were sold,
--    and the counters selling croissants lost flour they never had.
--    Now a sale skips the recipe for an item that tracks its own stock AND is
--    made through "Made today" (a posted production entry in this business).
--    Shops that never used "Made today" for an item are unchanged: dishes, and
--    stock items they never produce, still use their recipe on sale.
-- 2. Counting while the shop sells (D25). A count line may carry counted_at,
--    the moment the row was typed. The difference is then worked out against
--    the stock AT THAT MOMENT (live stock less every movement since), so sales
--    and deliveries after the count are kept instead of being overwritten.
--    Without counted_at (old screens, retries) it works as before: against the
--    stock at saving. counted_at older than 18 h (the screen's draft life) or in
--    the future is ignored.
-- Additive only: one nullable column, two functions re-created with the same
-- signatures. post_sales_invoice is NOT touched.

-- ── 1. Recipe on sale ───────────────────────────────────────────────────────

create or replace function public.consume_recipe_on_sale()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_inv record;
begin
  select case
           when exists (select 1 from public.recipe_items r where r.product_id = new.product_id) then new.product_id
           else (select p.variant_of from public.products p
                 where p.id = new.product_id and p.variant_of is not null
                   and exists (select 1 from public.recipe_items r where r.product_id = p.variant_of))
         end
  into v_owner;
  if v_owner is null then
    return new;
  end if;

  select s.id, s.business_id, s.outlet_id, s.invoice_number, s.status, s.created_by into v_inv
  from public.sales_invoices s where s.id = new.invoice_id;
  if not found or v_inv.status <> 'posted' then
    return new;
  end if;

  -- Made through "Made today": its ingredients already left stock when it was made.
  if exists (select 1 from public.products p where p.id = new.product_id and p.track_inventory)
     and exists (select 1 from public.production_items pi
                 join public.production_entries pe on pe.id = pi.entry_id
                 where pi.product_id in (new.product_id, v_owner)
                   and pe.business_id = v_inv.business_id and pe.status = 'posted') then
    return new;
  end if;

  begin
    -- In ingredient order, so two bills at once lock stock_levels rows in the same order.
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    select v_inv.business_id, v_inv.outlet_id, x.ingredient_id, -x.qty, 'consumption',
           'sales_invoices', v_inv.id, format('Used in %s · %s', new.description, v_inv.invoice_number), v_inv.created_by
    from (
      select r.ingredient_id,
             round(new.quantity * r.quantity * public.recipe_unit_factor(r.unit_code, i.unit_code), 3) as qty
      from public.recipe_items r
      join public.products i on i.id = r.ingredient_id
      where r.product_id = v_owner and r.business_id = v_inv.business_id
        and i.business_id = v_inv.business_id and i.track_inventory
    ) x
    where x.qty is not null and x.qty > 0
    order by x.ingredient_id;
  exception when others then
    raise warning 'Recipe stock was not updated for bill % (%): %', v_inv.invoice_number, new.description, sqlerrm;
  end;
  return new;
end;
$$;

revoke execute on function public.consume_recipe_on_sale() from public, anon, authenticated;

-- ── 2. Count against the stock at the moment of counting ────────────────────

alter table public.stock_count_items add column counted_at timestamptz;
comment on column public.stock_count_items.counted_at is
  'When the row was typed on the count screen. system_qty is the stock at that moment (null = at saving).';

-- Returns {id, count_no, lines, changed}. Safe to retry with the same client_uuid.
create or replace function public.post_stock_count(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_client uuid;
  v_count public.stock_counts;
  v_items jsonb;
  v_item jsonb;
  v_line integer := 0;
  v_changed integer := 0;
  v_product public.products;
  v_text text;
  v_counted numeric;
  v_reason text;
  v_system numeric;
  v_variance numeric;
  v_no integer;
  v_note text;
  v_movement uuid;
  v_type text;
  v_move_reason text;
  v_ids uuid[] := '{}';
  v_lines jsonb;
  v_at timestamptz;
  v_after numeric;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to save' using hint = 'invalid';
  end if;

  -- 1. Who. Unknown and forbidden look the same.
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'inventory.adjust')
     or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  -- 2. Idempotency.
  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('post_stock_count:' || v_client::text, 0));
  select * into v_count from public.stock_counts where client_uuid = v_client;
  if found then
    if v_count.business_id <> v_outlet.business_id or v_count.outlet_id <> v_outlet.id then
      raise exception 'This request was already used. Refresh the page and try again.' using hint = 'invalid';
    end if;
    return jsonb_build_object('id', v_count.id, 'count_no', v_count.count_no, 'lines', v_count.line_count,
                              'changed', (select count(*) from public.stock_count_items i
                                          where i.count_id = v_count.id and i.variance <> 0));
  end if;

  v_items := p -> 'items';
  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Type the counted quantity for at least one item' using hint = 'no_items';
  end if;
  if jsonb_array_length(v_items) > 1000 then
    raise exception 'A count can have at most 1000 items. Save this part first.' using hint = 'too_many_items';
  end if;
  v_note := nullif(trim(coalesce(p ->> 'note', '')), '');
  if v_note is not null and length(v_note) > 300 then
    raise exception 'Keep the note under 300 letters' using hint = 'invalid';
  end if;

  -- 3. Check every line before writing anything.
  for v_item in select value from jsonb_array_elements(v_items) loop
    v_line := v_line + 1;
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'Line % is not valid', v_line using hint = 'invalid';
    end if;
    select * into v_product from public.products
    where id = nullif(v_item ->> 'product_id', '')::uuid and business_id = v_outlet.business_id;
    if not found then
      raise exception 'Line %: product not found', v_line using hint = 'invalid';
    end if;
    if not v_product.track_inventory then
      raise exception 'Stock is not tracked for "%"', v_product.name using hint = 'not_tracked';
    end if;
    if v_product.id = any (v_ids) then
      raise exception '"%" is listed twice', v_product.name using hint = 'duplicate_item';
    end if;
    v_text := trim(coalesce(v_item ->> 'counted', ''));
    if v_text !~ '^[0-9]{1,10}(\.[0-9]{1,3})?$' then
      raise exception 'Enter the counted quantity for "%" (0 or more, up to 3 decimals)', v_product.name
        using hint = 'invalid_quantity';
    end if;
    v_reason := coalesce(nullif(trim(coalesce(v_item ->> 'reason', '')), ''), 'recount');
    if v_reason not in ('recount', 'wasted', 'expired', 'staff_meal', 'damage', 'theft') then
      raise exception 'Pick a reason for "%"', v_product.name using hint = 'invalid_reason';
    end if;
    v_ids := v_ids || v_product.id;
  end loop;

  -- 4. The document.
  insert into public.stock_count_counters as c (business_id, last_value)
  values (v_outlet.business_id, 1)
  on conflict (business_id) do update set last_value = c.last_value + 1
  returning c.last_value into v_no;

  insert into public.stock_counts (business_id, outlet_id, count_no, outlet_name, note, line_count, client_uuid, created_by)
  values (v_outlet.business_id, v_outlet.id, v_no, v_outlet.name, v_note, jsonb_array_length(v_items), v_client, v_user)
  returning * into v_count;

  -- 5. Lines in product order (the same lock order as other stock writers), each
  --    against the live stock level, locked so a sale waits for the count.
  v_line := 0;
  for v_item in
    select value from jsonb_array_elements(v_items) order by (value ->> 'product_id')
  loop
    v_line := v_line + 1;
    select * into v_product from public.products where id = (v_item ->> 'product_id')::uuid;
    v_counted := round(trim(v_item ->> 'counted')::numeric, 3);
    v_reason := coalesce(nullif(trim(coalesce(v_item ->> 'reason', '')), ''), 'recount');

    select quantity into v_system from public.stock_levels
    where product_id = v_product.id and outlet_id = v_outlet.id
    for update;
    v_system := coalesce(v_system, 0);
    -- Counted while the shop kept selling: the stock then = now less what moved since.
    v_at := null;
    begin
      v_at := nullif(trim(coalesce(v_item ->> 'counted_at', '')), '')::timestamptz;
    exception when others then
      v_at := null;
    end;
    if v_at is not null and (v_at >= now() or v_at < now() - interval '18 hours') then
      v_at := null;
    end if;
    if v_at is not null then
      select coalesce(sum(m.quantity_delta), 0) into v_after from public.stock_movements m
      where m.product_id = v_product.id and m.outlet_id = v_outlet.id and m.created_at > v_at;
      v_system := v_system - v_after;
    end if;
    v_variance := v_counted - v_system;
    if v_variance >= 0 then
      v_reason := 'recount';
    end if;

    v_movement := null;
    if v_variance <> 0 then
      v_type := case v_reason
                  when 'wasted' then 'wastage'
                  when 'expired' then 'wastage'
                  when 'staff_meal' then 'staff_meal'
                  else 'adjustment' end;
      v_move_reason := case v_reason
                         when 'wasted' then 'over-prepared'
                         when 'expired' then 'expired'
                         when 'staff_meal' then 'staff_meal'
                         else v_reason end;
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      values (v_outlet.business_id, v_outlet.id, v_product.id, v_variance, v_type,
              'stock_counts', v_count.id, v_move_reason, format('Stock count #%s', v_no), v_user)
      returning id into v_movement;
      v_changed := v_changed + 1;
    end if;

    insert into public.stock_count_items (count_id, business_id, line_no, product_id, product_name, unit_code,
                                          system_qty, counted_qty, variance, reason, movement_id, counted_at)
    values (v_count.id, v_count.business_id, v_line, v_product.id, v_product.name, v_product.unit_code,
            v_system, v_counted, v_variance, v_reason, v_movement, v_at);
  end loop;

  select coalesce(jsonb_agg(jsonb_build_object('product', i.product_name, 'system', i.system_qty,
                                               'counted', i.counted_qty, 'reason', i.reason) order by i.line_no), '[]'::jsonb)
  into v_lines
  from public.stock_count_items i where i.count_id = v_count.id and i.variance <> 0;

  perform public.write_audit(v_count.business_id, v_user, 'stock.counted', 'stock_counts', v_count.id, null,
    jsonb_build_object('count_no', v_no, 'outlet_id', v_outlet.id, 'outlet', v_outlet.name, 'lines', v_line,
                       'changed', v_changed, 'note', v_note, 'differences', v_lines));

  return jsonb_build_object('id', v_count.id, 'count_no', v_no, 'lines', v_line, 'changed', v_changed);
end;
$$;

revoke execute on function public.post_stock_count(jsonb) from public, anon, authenticated;
grant execute on function public.post_stock_count(jsonb) to authenticated;
