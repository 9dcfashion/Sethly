-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Stock operations 2/7 · Stock count on one screen
-- ════════════════════════════════════════════════════════════════════════════
-- A night count of 30 items is one document, saved at once:
--
--   * The shop types what it counted for the rows it touched. For each row the
--     difference from the live stock (counted − stock right now) goes into the
--     stock ledger with a reason. Rows not touched are not in the document.
--   * The reason says where a shortfall went:
--       recount     count difference (also every surplus)  → 'adjustment' / recount
--       wasted      thrown away, e.g. unsold fresh items    → 'wastage' / over-prepared
--       expired     past its date                            → 'wastage' / expired
--       staff_meal  eaten by staff                           → 'staff_meal'
--       damage      broken or spoilt                         → 'adjustment' / damage
--       theft       theft or loss                            → 'adjustment' / theft
--     A surplus (counted more than the stock) is always a recount.
--   * The difference is worked out from the stock level at the moment of
--     saving, not from what the screen showed, so sales made while counting are
--     not counted twice.
--   * Counts are never edited or cancelled: a wrong count is corrected by the
--     next count. No money is stored here; the screens value the difference
--     from product_costs, which only users with products.view_cost can read.
--   * Writes go through post_stock_count() (inventory.adjust + outlet access).

create table public.stock_counts (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  outlet_id     uuid not null references public.outlets (id) on delete restrict,
  -- Counts from 1 per business.
  count_no      integer not null check (count_no > 0),
  outlet_name   text not null,
  note          text check (note is null or length(note) <= 300),
  line_count    integer not null check (line_count > 0),
  -- Idempotency key: a retried save returns the count already saved.
  client_uuid   uuid not null unique,
  created_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  unique (business_id, count_no)
);

create index stock_counts_business_created_idx on public.stock_counts (business_id, created_at desc);
create index stock_counts_outlet_idx on public.stock_counts (outlet_id, created_at desc);

create table public.stock_count_items (
  id            uuid primary key default gen_random_uuid(),
  count_id      uuid not null references public.stock_counts (id) on delete cascade,
  business_id   uuid not null references public.businesses (id) on delete cascade,
  line_no       smallint not null check (line_no between 1 and 1000),
  product_id    uuid not null references public.products (id) on delete restrict,
  product_name  text not null,
  unit_code     text not null references public.units (code),
  -- Stock just before the count was saved, what was counted, and counted − stock.
  system_qty    numeric(14,3) not null,
  counted_qty   numeric(14,3) not null check (counted_qty >= 0),
  variance      numeric(14,3) not null,
  reason        text not null check (reason in ('recount', 'wasted', 'expired', 'staff_meal', 'damage', 'theft')),
  movement_id   uuid references public.stock_movements (id) on delete set null,
  created_at    timestamptz not null default now(),
  unique (count_id, line_no),
  unique (count_id, product_id),
  constraint stock_count_items_variance check (variance = counted_qty - system_qty)
);

create index stock_count_items_business_idx on public.stock_count_items (business_id);
create index stock_count_items_product_idx on public.stock_count_items (product_id);
create index stock_count_items_movement_idx on public.stock_count_items (movement_id);

create table public.stock_count_counters (
  business_id  uuid primary key references public.businesses (id) on delete cascade,
  last_value   integer not null default 0 check (last_value >= 0)
);

-- Counts and their lines never change (deleting the whole business cascades).
create trigger stock_counts_immutable before update or delete on public.stock_counts
  for each row execute function public.forbid_change();
create trigger stock_count_items_immutable before update or delete on public.stock_count_items
  for each row execute function public.forbid_change();

alter table public.stock_counts          enable row level security;
alter table public.stock_count_items     enable row level security;
alter table public.stock_count_counters  enable row level security; -- no policies: server only

create policy stock_counts_select on public.stock_counts for select to authenticated
  using (public.has_perm(business_id, 'inventory.view') and public.can_access_outlet(outlet_id));
create policy stock_count_items_select on public.stock_count_items for select to authenticated
  using (exists (select 1 from public.stock_counts c where c.id = count_id));

revoke all on public.stock_counts, public.stock_count_items, public.stock_count_counters
  from public, anon, authenticated;
grant select on public.stock_counts, public.stock_count_items to authenticated;
grant all on public.stock_counts, public.stock_count_items, public.stock_count_counters to service_role;

-- ── Save a count ────────────────────────────────────────────────────────────
-- p: {client_uuid, outlet_id, note?, items: [{product_id, counted, reason?}]}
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
                                          system_qty, counted_qty, variance, reason, movement_id)
    values (v_count.id, v_count.business_id, v_line, v_product.id, v_product.name, v_product.unit_code,
            v_system, v_counted, v_variance, v_reason, v_movement);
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
