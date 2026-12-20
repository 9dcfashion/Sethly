-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · 30-case run, group d (stock): a made item gets its cost from its recipe (D29)
-- ════════════════════════════════════════════════════════════════════════════
--   A bakery's croissants, dough and almond cream are never bought, so they had
--   no purchase price: their burnt trays, transit breakage, staff meals and count
--   differences were all valued at ₹0, and Food cost showed "₹0.00 a portion"
--   because the croissant's ingredient (the dough) had no price either.
--   Now each "Made today" line sets the item's cost (product_costs, the same
--   field a purchase sets) to what its recipe costs per unit at the latest
--   prices: 1 kg croissant dough ₹166.60 → one croissant (80 g dough) ₹13.33.
--   A sub-recipe made earlier in the same entry (dough before croissants) is
--   priced first, so two levels roll up.
--   Only when every ingredient has a price; otherwise the cost is left as it is.
--   Only items made through "Made today" are touched; a purchase still sets the
--   cost of what is bought. Additive: one trigger on production_items.

create or replace function public.set_made_item_cost()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_owner uuid;
  v_cost numeric;
  v_missing boolean;
  v_user uuid;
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

  select sum(r.quantity * public.recipe_unit_factor(r.unit_code, i.unit_code) * coalesce(pc.purchase_price_paise, 0)),
         bool_or(pc.product_id is null or pc.purchase_price_paise = 0
                 or public.recipe_unit_factor(r.unit_code, i.unit_code) is null)
  into v_cost, v_missing
  from public.recipe_items r
  join public.products i on i.id = r.ingredient_id
  left join public.product_costs pc on pc.product_id = r.ingredient_id
  where r.product_id = v_owner and r.business_id = new.business_id and i.business_id = new.business_id;

  if v_missing or v_cost is null or v_cost <= 0 then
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

create trigger production_items_set_cost after insert on public.production_items
  for each row execute function public.set_made_item_cost();

revoke execute on function public.set_made_item_cost() from public, anon, authenticated;
