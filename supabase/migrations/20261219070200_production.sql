-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Stock operations 3/7 · Production entry ("made 40 croissants")
-- ════════════════════════════════════════════════════════════════════════════
--   * One entry lists what was made at an outlet. Each finished item goes INTO
--     stock (movement 'production') and its recipe's ingredients go OUT of stock
--     (movement 'production_use'), in the same transaction.
--   * The recipe is the one the recipes screen keeps (recipe_items): the item's
--     own, or its main item's for a size without one. Quantities convert from
--     g / ml to kg / litre exactly as sales do (recipe_unit_factor), rounded to
--     the ledger's 3 decimals.
--   * Like recipe use on a sale, missing ingredient stock never blocks a
--     production entry (flour is rarely counted to the gram); the function
--     returns the ingredients that are now below zero so the screen can say so.
--   * The finished item must track stock. An item with no recipe simply goes
--     into stock (bought-in or not yet costed).
--   * A wrong entry is cancelled: the opposite movements are written with a
--     reason, the entry keeps its number.

create table public.production_entries (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  outlet_id     uuid not null references public.outlets (id) on delete restrict,
  entry_no      integer not null check (entry_no > 0),
  outlet_name   text not null,
  status        text not null default 'posted' check (status in ('posted', 'cancelled')),
  note          text check (note is null or length(note) <= 300),
  client_uuid   uuid not null unique,
  created_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  cancelled_at  timestamptz,
  cancelled_by  uuid references auth.users (id) on delete set null,
  cancel_reason text check (cancel_reason is null or length(cancel_reason) <= 200),
  updated_at    timestamptz not null default now(),
  unique (business_id, entry_no),
  constraint production_entries_cancel_shape check ((status = 'cancelled') = (cancelled_at is not null))
);

create index production_entries_business_created_idx on public.production_entries (business_id, created_at desc);
create index production_entries_outlet_idx on public.production_entries (outlet_id, created_at desc);
create trigger production_entries_set_updated_at before update on public.production_entries
  for each row execute function public.set_updated_at();

create table public.production_items (
  id            uuid primary key default gen_random_uuid(),
  entry_id      uuid not null references public.production_entries (id) on delete cascade,
  business_id   uuid not null references public.businesses (id) on delete cascade,
  line_no       smallint not null check (line_no between 1 and 200),
  product_id    uuid not null references public.products (id) on delete restrict,
  product_name  text not null,
  quantity      numeric(12,3) not null check (quantity > 0),
  unit_code     text not null references public.units (code),
  -- How many ingredients the recipe took out (0 = no recipe).
  ingredient_count smallint not null default 0,
  created_at    timestamptz not null default now(),
  unique (entry_id, line_no),
  unique (entry_id, product_id)
);

create index production_items_business_idx on public.production_items (business_id);
create index production_items_product_idx on public.production_items (product_id);

create table public.production_counters (
  business_id  uuid primary key references public.businesses (id) on delete cascade,
  last_value   integer not null default 0 check (last_value >= 0)
);

create or replace function public.guard_production_entries()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_mutable text[] := array['status', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'updated_at'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'A production entry cannot be deleted. Cancel it instead.';
    end if;
    return old;
  end if;
  if old.status = 'cancelled' then
    raise exception 'A cancelled production entry cannot be changed';
  end if;
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception 'A production entry cannot be edited. Cancel it and enter it again.';
  end if;
  return new;
end;
$$;

create trigger production_entries_guard before update or delete on public.production_entries
  for each row execute function public.guard_production_entries();
create trigger production_items_immutable before update or delete on public.production_items
  for each row execute function public.forbid_change();

revoke execute on function public.guard_production_entries() from public, anon, authenticated;

alter table public.production_entries   enable row level security;
alter table public.production_items     enable row level security;
alter table public.production_counters  enable row level security; -- no policies: server only

create policy production_entries_select on public.production_entries for select to authenticated
  using (public.has_perm(business_id, 'inventory.view') and public.can_access_outlet(outlet_id));
create policy production_items_select on public.production_items for select to authenticated
  using (exists (select 1 from public.production_entries e where e.id = entry_id));

revoke all on public.production_entries, public.production_items, public.production_counters
  from public, anon, authenticated;
grant select on public.production_entries, public.production_items to authenticated;
grant all on public.production_entries, public.production_items, public.production_counters to service_role;

-- ── Post ────────────────────────────────────────────────────────────────────
-- p: {client_uuid, outlet_id, note?, items: [{product_id, quantity}]}
-- Returns {id, entry_no, short: [{product, quantity, unit}]} where short lists
-- ingredients that are now below zero at the outlet.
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
             'production_entries', v_entry.id, format('Used to make %s %s · production #%s', trim_scale(v_qty), v_product.name, v_no), v_user
      from (
        select r.ingredient_id,
               round(v_qty * r.quantity * public.recipe_unit_factor(r.unit_code, i.unit_code), 3) as qty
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
    values (v_outlet.business_id, v_outlet.id, v_product.id, v_qty, 'production',
            'production_entries', v_entry.id, format('Production #%s', v_no), v_user);

    insert into public.production_items (entry_id, business_id, line_no, product_id, product_name, quantity, unit_code,
                                         ingredient_count)
    values (v_entry.id, v_entry.business_id, v_line, v_product.id, v_product.name, v_qty, v_product.unit_code, v_count);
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

-- ── Cancel ──────────────────────────────────────────────────────────────────
-- Finished goods out again, ingredients back. Blocked when the finished goods
-- were already sold and the business does not allow negative stock.
create or replace function public.cancel_production(p_entry_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_entry public.production_entries;
  v_reason text := trim(coalesce(p_reason, ''));
  v_row record;
begin
  select * into v_entry from public.production_entries where id = p_entry_id;
  if not found or not public.has_perm(v_entry.business_id, 'inventory.adjust')
     or not public.can_access_outlet(v_entry.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_entry from public.production_entries where id = p_entry_id for update;
  if v_entry.status = 'cancelled' then
    raise exception 'This production entry is already cancelled' using hint = 'already_cancelled';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Give a reason (at least 3 letters)' using hint = 'reason_required';
  end if;
  if length(v_reason) > 200 then
    raise exception 'Keep the reason under 200 letters' using hint = 'invalid';
  end if;

  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  select v_entry.business_id, m.outlet_id, m.product_id, -sum(m.quantity_delta), m.movement_type,
         'production_entries', v_entry.id, format('Cancelled production #%s: %s', v_entry.entry_no, v_reason), v_user
  from public.stock_movements m
  where m.source_table = 'production_entries' and m.source_id = v_entry.id
  group by m.outlet_id, m.product_id, m.movement_type
  having sum(m.quantity_delta) <> 0
  order by m.product_id;

  for v_row in
    select i.product_id from public.production_items i where i.entry_id = v_entry.id order by i.line_no
  loop
    perform public.assert_stock_available(v_entry.business_id, v_entry.outlet_id, v_row.product_id);
  end loop;

  update public.production_entries
  set status = 'cancelled', cancelled_at = now(), cancelled_by = v_user, cancel_reason = v_reason
  where id = v_entry.id;

  perform public.write_audit(v_entry.business_id, v_user, 'stock.production_cancelled', 'production_entries', v_entry.id,
    jsonb_build_object('status', 'posted', 'entry_no', v_entry.entry_no),
    jsonb_build_object('status', 'cancelled', 'entry_no', v_entry.entry_no, 'reason', v_reason));
end;
$$;

revoke execute on function public.post_production(jsonb) from public, anon, authenticated;
revoke execute on function public.cancel_production(uuid, text) from public, anon, authenticated;
grant execute on function public.post_production(jsonb) to authenticated;
grant execute on function public.cancel_production(uuid, text) to authenticated;
