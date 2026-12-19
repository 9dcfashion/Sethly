-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Stock operations 1/7 · New kinds of stock movement
-- ════════════════════════════════════════════════════════════════════════════
-- Adds four movement types to stock_movements:
--   production       finished goods made in the shop ("made 40 croissants")
--   production_use   ingredients used by that production (by recipe)
--   purchase_return  goods sent back to a supplier on a debit note
--   staff_meal       stock eaten by staff (not a sale, not wastage)
--
-- The check constraint is rebuilt from the values it already has plus these,
-- instead of a fixed list, so a migration from another branch that also widens
-- it keeps its values whichever of the two runs last. Widening only: every
-- existing row stays valid and no existing value is removed.

do $$
declare
  v_def text;
  v_values text[];
begin
  select pg_get_constraintdef(c.oid) into v_def
  from pg_constraint c
  where c.conrelid = 'public.stock_movements'::regclass
    and c.conname = 'stock_movements_movement_type_check';

  select coalesce(array_agg(m[1]), '{}') into v_values
  from regexp_matches(coalesce(v_def, ''), '''([a-z_]+)''', 'g') as m;

  v_values := array(
    select distinct x
    from unnest(v_values || array['production', 'production_use', 'purchase_return', 'staff_meal']) as x
    order by x
  );

  alter table public.stock_movements drop constraint if exists stock_movements_movement_type_check;
  -- Written as an IN list, which Postgres keeps as ARRAY['a'::text, ...]: the
  -- same shape as before, so the next migration can read the values back.
  execute format(
    'alter table public.stock_movements add constraint stock_movements_movement_type_check check (movement_type in (%s))',
    (select string_agg(quote_literal(x), ', ' order by x) from unnest(v_values) as x)
  );
end
$$;
