-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · 30-case re-run, group d · a made item is costed even when its
-- sub-recipe is listed after it (D29)
-- ════════════════════════════════════════════════════════════════════════════
-- Found in the re-run: "Made today" sends its lines in the screen's order
-- (by name), so "Butter Croissant" came before "Croissant Dough". The cost
-- trigger (20261220014100) priced the croissant from the dough's stored cost,
-- which did not exist yet, and left the croissant without a cost; the almond
-- croissant (made from croissants) the next day had none either. Burnt trays,
-- the staff meal and the missing croissant were all valued at ₹0.
--
-- Now an ingredient with no price that has its own recipe is priced from that
-- recipe (up to 4 levels deep), so the order of the lines does not matter.
-- Same rule otherwise: only when every ingredient can be priced; a purchase
-- still sets the cost of what is bought. set_made_item_cost is re-created with
-- the same trigger; the helper is internal (no grants). No data changes.

create or replace function public.made_item_recipe_cost(p_product uuid, p_business uuid, p_depth int default 0)
returns numeric
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_total numeric := 0;
  v_rows int := 0;
  v_factor numeric;
  v_unit numeric;
  r record;
begin
  if p_depth > 4 then
    return null;
  end if;
  select case
           when exists (select 1 from public.recipe_items ri where ri.product_id = p_product) then p_product
           else (select p.variant_of from public.products p
                 where p.id = p_product and p.variant_of is not null
                   and exists (select 1 from public.recipe_items ri where ri.product_id = p.variant_of))
         end
  into v_owner;
  if v_owner is null then
    return null;
  end if;
  for r in
    select ri.quantity, ri.unit_code, ri.ingredient_id, i.unit_code as stock_unit, pc.purchase_price_paise
    from public.recipe_items ri
    join public.products i on i.id = ri.ingredient_id
    left join public.product_costs pc on pc.product_id = ri.ingredient_id
    where ri.product_id = v_owner and ri.business_id = p_business and i.business_id = p_business
  loop
    v_rows := v_rows + 1;
    v_factor := public.recipe_unit_factor(r.unit_code, r.stock_unit);
    if v_factor is null then
      return null;
    end if;
    v_unit := nullif(r.purchase_price_paise, 0);
    if v_unit is null then
      -- A sub-recipe not priced yet (dough listed after the croissant): price it from its own recipe.
      v_unit := public.made_item_recipe_cost(r.ingredient_id, p_business, p_depth + 1);
      if v_unit is null or v_unit <= 0 then
        return null;
      end if;
    end if;
    v_total := v_total + r.quantity * v_factor * v_unit;
  end loop;
  if v_rows = 0 then
    return null;
  end if;
  return v_total;
end;
$$;

revoke execute on function public.made_item_recipe_cost(uuid, uuid, int) from public, anon, authenticated;

create or replace function public.set_made_item_cost()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_cost numeric;
  v_user uuid;
begin
  v_cost := public.made_item_recipe_cost(new.product_id, new.business_id);
  if v_cost is null or v_cost <= 0 then
    return new;
  end if;

  select created_by into v_user from public.production_entries where id = new.entry_id;
  insert into public.product_costs as pc (product_id, business_id, purchase_price_paise, updated_by)
  values (new.product_id, new.business_id, round(v_cost)::bigint, v_user)
  on conflict (product_id) do update
    set purchase_price_paise = excluded.purchase_price_paise, updated_by = excluded.updated_by;
  return new;
end;
$$;

revoke execute on function public.set_made_item_cost() from public, anon, authenticated;
