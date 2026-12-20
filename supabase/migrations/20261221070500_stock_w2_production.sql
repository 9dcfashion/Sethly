-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 stock 6/6 · Production with the wasted quantity on the same line
-- ════════════════════════════════════════════════════════════════════════════
-- D29: "146 good, 4 burnt" was "Made today 150" plus a separate wastage entry.
-- post_production (same signature) now takes items[i].wasted (and waste_reason:
-- burnt / spilled / over-prepared / other, default burnt): ingredients are used
-- for good + wasted, that many are made, and the wasted ones leave at once as
-- wastage of the same entry (cancelling the entry reverses everything, as
-- before). production_items.quantity is everything made; wasted_quantity the
-- part wasted. Without "wasted" nothing changes.
-- Additive: one defaulted column; post_production re-created with the same signature.

alter table public.production_items add column if not exists wasted_quantity numeric(12,3) not null default 0;
alter table public.production_items drop constraint if exists production_items_wasted_check;
alter table public.production_items add constraint production_items_wasted_check check (wasted_quantity >= 0 and wasted_quantity <= quantity);

create or replace function public.post_production(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_client uuid;
  v_entry public.production_entries;
  v_items jsonb;
  v_item jsonb;
  v_line integer := 0;
  v_product public.products;
  v_text text;
  v_qty numeric;
  v_no integer;
  v_note text;
  v_owner uuid;
  v_ids uuid[] := '{}';
  v_count integer;
  v_short jsonb;
  v_lines jsonb;
  v_waste numeric;
  v_waste_reason text;
  v_made numeric;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to save' using hint = 'invalid';
  end if;
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'inventory.adjust')
     or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('post_production:' || v_client::text, 0));
  select * into v_entry from public.production_entries where client_uuid = v_client;
  if found then
    if v_entry.business_id <> v_outlet.business_id or v_entry.outlet_id <> v_outlet.id then
      raise exception 'This request was already used. Refresh the page and try again.' using hint = 'invalid';
    end if;
    return jsonb_build_object('id', v_entry.id, 'entry_no', v_entry.entry_no, 'short', '[]'::jsonb);
  end if;

  v_items := p -> 'items';
  if v_items is null or jsonb_typeof(v_items) <> 'array' or jsonb_array_length(v_items) = 0 then
    raise exception 'Add at least one item you made' using hint = 'no_items';
  end if;
  if jsonb_array_length(v_items) > 200 then
    raise exception 'An entry can have at most 200 items' using hint = 'too_many_items';
  end if;
  v_note := nullif(trim(coalesce(p ->> 'note', '')), '');
  if v_note is not null and length(v_note) > 300 then
    raise exception 'Keep the note under 300 letters' using hint = 'invalid';
  end if;

  insert into public.production_counters as c (business_id, last_value)
  values (v_outlet.business_id, 1)
  on conflict (business_id) do update set last_value = c.last_value + 1
  returning c.last_value into v_no;

  insert into public.production_entries (business_id, outlet_id, entry_no, outlet_name, status, note, client_uuid, created_by)
  values (v_outlet.business_id, v_outlet.id, v_no, v_outlet.name, 'posted', v_note, v_client, v_user)
  returning * into v_entry;

  for v_item in select value from jsonb_array_elements(v_items) loop
    v_line := v_line + 1;
    if jsonb_typeof(v_item) <> 'object' then
      raise exception 'Line % is not valid', v_line using hint = 'invalid';
    end if;
    select * into v_product from public.products
    where id = nullif(v_item ->> 'product_id', '')::uuid and business_id = v_outlet.business_id;
    if not found then
      raise exception 'Line %: item not found', v_line using hint = 'invalid';
    end if;
    if not v_product.track_inventory then
      raise exception 'Stock is not tracked for "%". Turn on stock tracking for it first.', v_product.name
        using hint = 'not_tracked';
    end if;
    if v_product.id = any (v_ids) then
      raise exception '"%" is listed twice. Put the full quantity on one line.', v_product.name
        using hint = 'duplicate_item';
    end if;
    v_text := trim(coalesce(v_item ->> 'quantity', ''));
    v_qty := null;
    if v_text ~ '^[0-9]{1,9}(\.[0-9]{1,3})?$' then
      v_qty := v_text::numeric;
    end if;
    if v_qty is null or v_qty <= 0 then
      raise exception 'Enter how many "%" were made (more than zero, up to 3 decimals)', v_product.name
        using hint = 'invalid_quantity';
    end if;
    v_ids := v_ids || v_product.id;
    -- Good and wasted ("146 good, 4 burnt"): ingredients for all 150, 150 made, 4 straight to wastage.
    v_text := trim(coalesce(v_item ->> 'wasted', ''));
    v_waste := 0;
    if v_text <> '' then
      if v_text !~ '^[0-9]{1,9}(\.[0-9]{1,3})?$' then
        raise exception 'Enter how many "%" were wasted (0 or more, up to 3 decimals)', v_product.name
          using hint = 'invalid_quantity';
      end if;
      v_waste := v_text::numeric;
    end if;
    v_waste_reason := lower(trim(coalesce(v_item ->> 'waste_reason', 'burnt')));
    if v_waste_reason not in ('burnt', 'spilled', 'over-prepared', 'other') then
      v_waste_reason := 'burnt';
    end if;
    v_made := v_qty + v_waste;

    -- The recipe: the item's own, else its main item's.
    select case
             when exists (select 1 from public.recipe_items r where r.product_id = v_product.id) then v_product.id
             when v_product.variant_of is not null
                  and exists (select 1 from public.recipe_items r where r.product_id = v_product.variant_of)
               then v_product.variant_of
           end
    into v_owner;

    v_count := 0;
    if v_owner is not null then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      select v_outlet.business_id, v_outlet.id, x.ingredient_id, -x.qty, 'production_use',
             'production_entries', v_entry.id, format('Used to make %s %s · production #%s', trim_scale(v_made), v_product.name, v_no), v_user
      from (
        select r.ingredient_id,
               round(v_made * r.quantity * public.recipe_unit_factor(r.unit_code, i.unit_code), 3) as qty
        from public.recipe_items r
        join public.products i on i.id = r.ingredient_id
        where r.product_id = v_owner and r.business_id = v_outlet.business_id
          and i.business_id = v_outlet.business_id and i.track_inventory
      ) x
      where x.qty is not null and x.qty > 0
      order by x.ingredient_id;
      get diagnostics v_count = row_count;
    end if;

    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    values (v_outlet.business_id, v_outlet.id, v_product.id, v_made, 'production',
            'production_entries', v_entry.id, format('Production #%s', v_no), v_user);
    if v_waste > 0 then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      values (v_outlet.business_id, v_outlet.id, v_product.id, -v_waste, 'wastage',
              'production_entries', v_entry.id, v_waste_reason, format('Production #%s: wasted while making', v_no), v_user);
    end if;

    insert into public.production_items (entry_id, business_id, line_no, product_id, product_name, quantity, unit_code,
                                         ingredient_count, wasted_quantity)
    values (v_entry.id, v_entry.business_id, v_line, v_product.id, v_product.name, v_made, v_product.unit_code, v_count, v_waste);
  end loop;

  -- Ingredients used by this entry that are now below zero.
  select coalesce(jsonb_agg(jsonb_build_object('product_id', i.id, 'product', i.name, 'quantity', l.quantity,
                                               'unit', i.unit_code) order by i.name), '[]'::jsonb)
  into v_short
  from (select distinct m.product_id from public.stock_movements m
        where m.source_table = 'production_entries' and m.source_id = v_entry.id
          and m.movement_type = 'production_use') u
  join public.products i on i.id = u.product_id
  join public.stock_levels l on l.product_id = u.product_id and l.outlet_id = v_outlet.id
  where l.quantity < 0;

  select coalesce(jsonb_agg(jsonb_build_object('product', it.product_name, 'quantity', it.quantity, 'unit', it.unit_code)
                            order by it.line_no), '[]'::jsonb)
  into v_lines
  from public.production_items it where it.entry_id = v_entry.id;

  perform public.write_audit(v_entry.business_id, v_user, 'stock.production_posted', 'production_entries', v_entry.id, null,
    jsonb_build_object('entry_no', v_no, 'outlet_id', v_outlet.id, 'outlet', v_outlet.name, 'note', v_note, 'items', v_lines));

  return jsonb_build_object('id', v_entry.id, 'entry_no', v_no, 'short', v_short);
end;
$$;

revoke execute on function public.post_production(jsonb) from public, anon, authenticated;
grant execute on function public.post_production(jsonb) to authenticated;
