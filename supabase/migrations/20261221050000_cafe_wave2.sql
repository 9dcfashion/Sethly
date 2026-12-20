-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Café, wave 2: happy hour by KOT time, wastage from dishes cancelled
-- after cooking, tips split by waiter, table handover, "kitchen can't make
-- this", shelf goods served at the table, and offline orders + KOTs
-- ════════════════════════════════════════════════════════════════════════════
-- Additive only: new columns (nullable or with a default), new tables, new
-- triggers and new functions. No existing function is re-created here except
-- report_tips (same signature and columns; tips are now split by waiter). The
-- live app keeps working before the new code is deployed:
--   * every new order_items column has a default and nothing old reads them;
--   * the happy-hour trigger does nothing until an owner adds a happy hour;
--   * the shelf "served at the table" default is off until an owner turns it on;
--   * dishes cancelled after the kitchen started now also log wastage (stock of
--     their ingredients goes out). Nothing is refused because of it: a failure
--     only skips the wastage entry.
--
-- 1. Happy hour (price_rules): "25 % off starters 16:00–19:00, Mon–Fri". The
--    price is decided by the time the KOT is sent (send_kot, or the device's
--    KOT time for an offline KOT), then locked on the line:
--      order_items.list_price_paise  the menu price before the happy hour
--      order_items.price_rule_id     the happy hour that priced it
--    unit_price_paise is the happy-hour price, so the invoice line reads
--    "2 × ₹210" and the posting price check accepts it through the order-line
--    price lock (20261221050100).
-- 2. Dish wastage (dish_wastage): a dish cancelled after the kitchen started it
--    (preparing / ready / served) is logged with its reason, who cancelled it,
--    the manager who approved it, its menu value and its recipe cost, and its
--    ingredients leave stock as 'wastage'. A dish the kitchen had not marked
--    started is logged when the waiter says it was made (record_void_wastage).
-- 3. Who served a line (order_items.served_by): the order's waiter (captain)
--    when the line was added, else whoever added it. The settle screen puts it
--    on each invoice line as meta.served_by; a tip is split between waiters by
--    the value of the lines each one served (bill_tip_shares, report_tips).
-- 4. Table handover (hand_over_tables): one tap moves a waiter's running tables
--    to another waiter; logged in order_waiter_changes and the audit log.
-- 5. "Can't make this" (kitchen_cannot_make): the kitchen strikes a sent dish
--    (or part of it) it cannot make. It comes off the bill at once (no manager
--    PIN: nothing was made), the waiter's screens show an alert until a waiter
--    taps OK (ack_kitchen_issues), and the dish can be marked sold out.
-- 6. Shelf goods served at the table (order_items.restaurant_service): a can of
--    Coke from the shelf drunk at a table is restaurant service. One tap on the
--    line (set_shelf_served), on by default for dine-in when the outlet says so
--    (outlets.shelf_served_default). It bills at the product's table price
--    (products.served_price_paise, e.g. ₹60 instead of the ₹40 MRP) and its
--    stock comes from the same product. The settle screen sends
--    items[i].meta.restaurant_service = true (the gst builder taxes it).
-- 7. Offline café (sync_offline_order): a tablet that lost the internet keeps
--    taking orders and printing KOTs with its own numbers ("T1-3"). When it is
--    back, each queued KOT becomes one order + KOT in one transaction, safe to
--    retry. Conflicts (table taken by another device, order already paid, a
--    dish no longer on the menu) are answered as notes, never lost.

-- ── Columns ─────────────────────────────────────────────────────────────────

alter table public.order_items add column if not exists list_price_paise bigint;
alter table public.order_items add column if not exists price_rule_id uuid;
alter table public.order_items add column if not exists served_by uuid references auth.users (id) on delete set null;
alter table public.order_items add column if not exists restaurant_service boolean not null default false;
alter table public.order_items add column if not exists void_approval_id uuid;
alter table public.order_items add column if not exists kitchen_issue text;
alter table public.order_items add column if not exists kitchen_issue_at timestamptz;
alter table public.order_items add column if not exists kitchen_issue_seen_at timestamptz;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'order_items_list_price_check') then
    alter table public.order_items add constraint order_items_list_price_check
      check (list_price_paise is null or list_price_paise >= 0);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'order_items_kitchen_issue_check') then
    alter table public.order_items add constraint order_items_kitchen_issue_check
      check (kitchen_issue is null or length(kitchen_issue) <= 200);
  end if;
end;
$$;

create index if not exists order_items_served_by_idx on public.order_items (served_by) where served_by is not null;
-- The waiters' alert: dishes the kitchen could not make that no waiter has seen yet.
create index if not exists order_items_kitchen_issues_idx on public.order_items (outlet_id, kitchen_issue_at)
  where kitchen_issue_at is not null and kitchen_issue_seen_at is null;

alter table public.kots add column if not exists client_uuid uuid;
alter table public.kots add column if not exists offline_label text;
create unique index if not exists kots_client_uuid_key on public.kots (client_uuid) where client_uuid is not null;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'kots_offline_label_check') then
    alter table public.kots add constraint kots_offline_label_check
      check (offline_label is null or length(offline_label) between 1 and 40);
  end if;
end;
$$;

alter table public.orders add column if not exists offline_ref text;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'orders_offline_ref_check') then
    alter table public.orders add constraint orders_offline_ref_check
      check (offline_ref is null or length(offline_ref) between 1 and 40);
  end if;
end;
$$;

alter table public.outlets add column if not exists shelf_served_default boolean not null default false;

alter table public.products add column if not exists served_price_paise bigint;
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'products_served_price_check') then
    alter table public.products add constraint products_served_price_check
      check (served_price_paise is null or served_price_paise between 0 and 99999999999);
  end if;
end;
$$;

-- ── 1. Happy hour ───────────────────────────────────────────────────────────

create table if not exists public.price_rules (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  -- Null = every outlet.
  outlet_id     uuid references public.outlets (id) on delete cascade,
  name          text not null check (length(trim(name)) between 1 and 60),
  percent_off   numeric(5,2) not null check (percent_off > 0 and percent_off <= 90),
  -- India time of day. ends_at before starts_at = the window runs past midnight (22:00–01:00).
  starts_at     time not null,
  ends_at       time not null,
  -- ISO days of the week (1 = Monday … 7 = Sunday) on which the window STARTS.
  days          smallint[] not null default '{1,2,3,4,5,6,7}',
  product_ids   uuid[] not null default '{}',
  category_ids  uuid[] not null default '{}',
  is_active     boolean not null default true,
  created_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint price_rules_window check (ends_at <> starts_at),
  constraint price_rules_days check (cardinality(days) between 1 and 7 and days <@ '{1,2,3,4,5,6,7}'::smallint[]),
  constraint price_rules_has_items check (cardinality(product_ids) + cardinality(category_ids) > 0),
  constraint price_rules_size check (cardinality(product_ids) <= 500 and cardinality(category_ids) <= 100)
);

create index if not exists price_rules_business_idx on public.price_rules (business_id) where is_active;
create index if not exists price_rules_outlet_idx on public.price_rules (outlet_id);
drop trigger if exists price_rules_set_updated_at on public.price_rules;
create trigger price_rules_set_updated_at before update on public.price_rules
  for each row execute function public.set_updated_at();

create or replace function public.guard_price_rules()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.outlet_id is not null and not exists (
    select 1 from public.outlets o where o.id = new.outlet_id and o.business_id = new.business_id
  ) then
    raise exception 'Outlet does not belong to this business';
  end if;
  if tg_op = 'UPDATE' and new.business_id <> old.business_id then
    raise exception 'A happy hour cannot move to another business';
  end if;
  return new;
end;
$$;

drop trigger if exists price_rules_guard on public.price_rules;
create trigger price_rules_guard before insert or update on public.price_rules
  for each row execute function public.guard_price_rules();
revoke execute on function public.guard_price_rules() from public, anon, authenticated;

alter table public.price_rules enable row level security;

drop policy if exists price_rules_select on public.price_rules;
create policy price_rules_select on public.price_rules for select to authenticated
  using (public.is_member(business_id));
drop policy if exists price_rules_insert on public.price_rules;
create policy price_rules_insert on public.price_rules for insert to authenticated
  with check (public.has_perm(business_id, 'menu.manage'));
drop policy if exists price_rules_update on public.price_rules;
create policy price_rules_update on public.price_rules for update to authenticated
  using (public.has_perm(business_id, 'menu.manage')) with check (public.has_perm(business_id, 'menu.manage'));
drop policy if exists price_rules_delete on public.price_rules;
create policy price_rules_delete on public.price_rules for delete to authenticated
  using (public.has_perm(business_id, 'menu.manage'));

revoke all on public.price_rules from public, anon, authenticated;
grant select, insert, update, delete on public.price_rules to authenticated;
grant all on public.price_rules to service_role;

-- Is a happy hour on at p_at (India time)? A window past midnight belongs to the
-- day it started: "Fri 22:00–01:00" is on at 00:30 on Saturday.
create or replace function public.price_rule_active(p_rule public.price_rules, p_at timestamptz)
returns boolean
language sql
stable
set search_path = public, pg_temp
as $$
  with t as (
    select (p_at at time zone 'Asia/Kolkata')::time as tod,
           extract(isodow from (p_at at time zone 'Asia/Kolkata'))::smallint as dow,
           extract(isodow from ((p_at at time zone 'Asia/Kolkata') - interval '1 day'))::smallint as prev_dow
  )
  select p_rule.is_active and case
    when p_rule.ends_at > p_rule.starts_at then
      t.tod >= p_rule.starts_at and t.tod < p_rule.ends_at and t.dow = any (p_rule.days)
    else
      (t.tod >= p_rule.starts_at and t.dow = any (p_rule.days))
      or (t.tod < p_rule.ends_at and t.prev_dow = any (p_rule.days))
  end
  from t;
$$;

-- The happy hour that prices a dish at p_at (the biggest one when several cover
-- it), or null. A size is covered by a rule on its main dish or its category.
create or replace function public.happy_hour_for(p_business_id uuid, p_outlet_id uuid, p_product_id uuid, p_at timestamptz)
returns public.price_rules
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select r.*
  from public.products p
  left join public.products parent on parent.id = p.variant_of
  join public.price_rules r
    on r.business_id = p_business_id and r.is_active
   and (r.outlet_id is null or r.outlet_id = p_outlet_id)
   and (p.id = any (r.product_ids) or p.variant_of = any (r.product_ids)
        or p.category_id = any (r.category_ids) or parent.category_id = any (r.category_ids))
  where p.id = p_product_id and p.business_id = p_business_id
    and public.price_rule_active(r, p_at)
  order by r.percent_off desc, r.created_at, r.id
  limit 1;
$$;

revoke execute on function public.price_rule_active(public.price_rules, timestamptz) from public, anon;
revoke execute on function public.happy_hour_for(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;

-- The happy-hour price of a menu price: rounded to the paisa.
create or replace function public.happy_hour_price(p_list bigint, p_percent numeric)
returns bigint
language sql
immutable
set search_path = public, pg_temp
as $$
  select round(p_list * (100 - p_percent) / 100.0)::bigint;
$$;

-- Prices a dish line by the time its KOT goes to the kitchen:
--   * a dish added (status new / pending) shows the price of now;
--   * when it is sent (new → sent) it is priced again at sent_at and stays so;
--   * a line written already sent (an offline KOT) is priced at its sent_at.
-- Shelf goods, open items and split copies (they carry their price) are left alone.
create or replace function public.price_order_item_by_kot_time()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_list bigint;
  v_at timestamptz;
  v_rule public.price_rules;
begin
  if new.product_id is null or new.is_shelf then
    return new;
  end if;
  if tg_op = 'INSERT' then
    if new.split_from is not null or new.list_price_paise is not null
       or new.status not in ('new', 'pending', 'sent') then
      return new;
    end if;
    v_list := new.unit_price_paise;
    v_at := case when new.status = 'sent' then coalesce(new.sent_at, now()) else now() end;
  else
    if not (old.status in ('new', 'pending') and new.status = 'sent') then
      return new;
    end if;
    v_list := coalesce(old.list_price_paise, old.unit_price_paise);
    v_at := coalesce(new.sent_at, now());
  end if;
  -- App orders (Swiggy, Zomato …) are billed at the app's price.
  if exists (select 1 from public.orders o where o.id = new.order_id and o.sales_channel_id is not null) then
    return new;
  end if;
  -- No happy hour at all: nothing to look up per dish.
  if not exists (select 1 from public.price_rules r where r.business_id = new.business_id and r.is_active) then
    if tg_op = 'UPDATE' and old.list_price_paise is not null then
      new.unit_price_paise := old.list_price_paise;
      new.list_price_paise := null;
      new.price_rule_id := null;
    end if;
    return new;
  end if;

  v_rule := public.happy_hour_for(new.business_id, new.outlet_id, new.product_id, v_at);
  if v_rule.id is not null then
    new.list_price_paise := v_list;
    new.unit_price_paise := public.happy_hour_price(v_list, v_rule.percent_off);
    new.price_rule_id := v_rule.id;
  elsif tg_op = 'UPDATE' and old.list_price_paise is not null then
    -- Added during the happy hour, sent after it: the menu price.
    new.unit_price_paise := old.list_price_paise;
    new.list_price_paise := null;
    new.price_rule_id := null;
  end if;
  return new;
end;
$$;

drop trigger if exists order_items_happy_hour on public.order_items;
create trigger order_items_happy_hour before insert or update of status on public.order_items
  for each row execute function public.price_order_item_by_kot_time();
revoke execute on function public.price_order_item_by_kot_time() from public, anon, authenticated;

-- ── 3. Who served a line ────────────────────────────────────────────────────
-- And 6. the shelf "served at the table" default, and the approval of a cancel.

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
    -- Shelf goods on a dine-in order are served at the table when the outlet says so.
    if new.is_shelf and not new.restaurant_service and new.status = 'served' and new.split_from is null then
      if v_order.id is null then
        select * into v_order from public.orders where id = new.order_id;
      end if;
      select o.shelf_served_default into v_served from public.outlets o where o.id = new.outlet_id;
      if v_order.order_type = 'dine_in' and coalesce(v_served, false) then
        new.restaurant_service := true;
        select p.served_price_paise into v_price
        from public.products p where p.id = new.product_id and p.unit_code = new.unit_code;
        if v_price is not null then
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

drop trigger if exists order_items_cafe_stamp on public.order_items;
create trigger order_items_cafe_stamp before insert or update of status on public.order_items
  for each row execute function public.stamp_order_item_cafe();
revoke execute on function public.stamp_order_item_cafe() from public, anon, authenticated;

-- ── 2. Dish wastage ─────────────────────────────────────────────────────────

create table if not exists public.dish_wastage (
  id                uuid primary key default gen_random_uuid(),
  business_id       uuid not null references public.businesses (id) on delete cascade,
  outlet_id         uuid not null references public.outlets (id) on delete restrict,
  order_id          uuid references public.orders (id) on delete set null,
  -- The cancelled line (one wastage entry per line).
  order_item_id     uuid not null unique,
  product_id        uuid references public.products (id) on delete set null,
  name              text not null,
  quantity          numeric(12,3) not null check (quantity > 0),
  reason            text,
  -- The menu price × quantity (before any happy hour) …
  menu_value_paise  bigint not null default 0,
  -- … and the price it was ordered at × quantity (the happy-hour price, D03: ₹320 / ₹240).
  ordered_value_paise bigint not null default 0,
  -- Recipe cost at today's purchase prices (null when unknown).
  cost_paise        bigint,
  voided_by         uuid references auth.users (id) on delete set null,
  approved_by       uuid references auth.users (id) on delete set null,
  -- 'auto': the kitchen had started it; 'waiter': the waiter said it was made.
  source            text not null default 'auto' check (source in ('auto', 'waiter')),
  created_at        timestamptz not null default now()
);

create index if not exists dish_wastage_business_idx on public.dish_wastage (business_id, created_at desc);
create index if not exists dish_wastage_outlet_idx on public.dish_wastage (outlet_id, created_at desc);
create index if not exists dish_wastage_order_idx on public.dish_wastage (order_id) where order_id is not null;
create index if not exists dish_wastage_product_idx on public.dish_wastage (product_id);
create index if not exists dish_wastage_voided_by_idx on public.dish_wastage (voided_by);
create index if not exists dish_wastage_approved_by_idx on public.dish_wastage (approved_by);

alter table public.dish_wastage enable row level security;
drop policy if exists dish_wastage_select on public.dish_wastage;
create policy dish_wastage_select on public.dish_wastage for select to authenticated
  using (public.is_member(business_id) and public.can_access_outlet(outlet_id)
         and (public.has_perm(business_id, 'inventory.view') or public.has_perm(business_id, 'reports.view')));
revoke all on public.dish_wastage from public, anon, authenticated;
grant select on public.dish_wastage to authenticated;
grant all on public.dish_wastage to service_role;

-- Log a cancelled dish as wastage and take its ingredients out of stock (the
-- dish itself when it is a stock item without a recipe). Never raises: a
-- failure only skips the entry. Returns the wastage id, or null.
create or replace function public.log_dish_wastage(p_item public.order_items, p_source text)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_owner uuid;
  v_product public.products;
  v_cost numeric;
  v_approver uuid;
  v_table text;
  v_note text;
begin
  if p_item.product_id is null or p_item.status <> 'void' or p_item.is_shelf or p_item.kitchen_issue_at is not null then
    return null;
  end if;
  begin
    select * into v_product from public.products where id = p_item.product_id;
    select case
             when exists (select 1 from public.recipe_items r where r.product_id = p_item.product_id) then p_item.product_id
             when v_product.variant_of is not null
                  and exists (select 1 from public.recipe_items r where r.product_id = v_product.variant_of) then v_product.variant_of
           end
    into v_owner;

    if v_owner is not null then
      select sum(p_item.quantity * r.quantity * public.recipe_unit_factor(r.unit_code, i.unit_code) * c.purchase_price_paise)
      into v_cost
      from public.recipe_items r
      join public.products i on i.id = r.ingredient_id
      left join public.product_costs c on c.product_id = i.id
      where r.product_id = v_owner and r.business_id = p_item.business_id;
    elsif v_product.track_inventory then
      select p_item.quantity * c.purchase_price_paise into v_cost from public.product_costs c where c.product_id = v_product.id;
    end if;

    if p_item.void_approval_id is not null then
      select a.approved_by into v_approver from public.manager_approvals a
      where a.id = p_item.void_approval_id and a.business_id = p_item.business_id;
    end if;

    insert into public.dish_wastage (business_id, outlet_id, order_id, order_item_id, product_id, name, quantity, reason,
                                     menu_value_paise, ordered_value_paise, cost_paise, voided_by, approved_by, source)
    values (p_item.business_id, p_item.outlet_id, p_item.order_id, p_item.id, p_item.product_id,
            left(p_item.name || coalesce(' ' || nullif(p_item.variant_label, ''), ''), 200),
            p_item.quantity, p_item.void_reason,
            round(p_item.quantity * coalesce(p_item.list_price_paise, p_item.unit_price_paise, 0))::bigint,
            round(p_item.quantity * coalesce(p_item.unit_price_paise, 0))::bigint,
            case when v_cost is null then null else round(v_cost)::bigint end,
            p_item.voided_by, v_approver, p_source)
    on conflict (order_item_id) do nothing
    returning id into v_id;
    if v_id is null then
      return null;
    end if;

    select t.name into v_table from public.orders o join public.dining_tables t on t.id = o.table_id where o.id = p_item.order_id;
    v_note := left(format('%s cancelled after cooking%s: %s', p_item.name, coalesce(' · ' || v_table, ''),
                          coalesce(p_item.void_reason, 'no reason')), 200);

    -- In ingredient order, so two at once lock stock_levels rows in the same order.
    if v_owner is not null then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      select p_item.business_id, p_item.outlet_id, x.ingredient_id, -x.qty, 'wastage',
             'dish_wastage', v_id, 'other', v_note, p_item.voided_by
      from (
        select r.ingredient_id,
               round(p_item.quantity * r.quantity * public.recipe_unit_factor(r.unit_code, i.unit_code), 3) as qty
        from public.recipe_items r
        join public.products i on i.id = r.ingredient_id
        where r.product_id = v_owner and r.business_id = p_item.business_id
          and i.business_id = p_item.business_id and i.track_inventory
      ) x
      where x.qty is not null and x.qty > 0
      order by x.ingredient_id;
    elsif v_product.track_inventory then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, reason, note, created_by)
      values (p_item.business_id, p_item.outlet_id, v_product.id, -round(p_item.quantity, 3), 'wastage',
              'dish_wastage', v_id, 'other', v_note, p_item.voided_by);
    end if;

    perform public.write_audit(p_item.business_id, p_item.voided_by, 'order.dish_wasted', 'order_items', p_item.id, null,
      jsonb_build_object('wastage_id', v_id, 'name', p_item.name, 'quantity', p_item.quantity, 'reason', p_item.void_reason,
                         'order_id', p_item.order_id, 'approved_by', v_approver, 'source', p_source));
    return v_id;
  exception when others then
    raise warning 'Wastage was not logged for cancelled dish % (%): %', p_item.id, p_item.name, sqlerrm;
    return null;
  end;
end;
$$;

revoke execute on function public.log_dish_wastage(public.order_items, text) from public, anon, authenticated;

-- A dish cancelled after the kitchen started it is wastage. A part cancel ("1 of
-- 2") is a new void line: the kitchen state is that of the line it was cut from.
create or replace function public.wastage_on_cooked_void()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_started boolean := false;
begin
  if new.status <> 'void' or new.kot_id is null or new.kitchen_issue_at is not null then
    return new;
  end if;
  -- An app order or delivery cancelled with its food written off (write_off_order_food) is counted once.
  if exists (select 1 from public.stock_movements m
             where m.source_table = 'orders' and m.source_id = new.order_id and m.movement_type = 'wastage') then
    return new;
  end if;
  if tg_op = 'UPDATE' then
    if old.status = 'void' then
      return new;
    end if;
    v_started := old.status in ('preparing', 'ready', 'served');
  else
    v_started := new.ready_at is not null or new.served_at is not null or exists (
      select 1 from public.order_items s
      where s.order_id = new.order_id and s.kot_id = new.kot_id and s.id <> new.id
        and s.product_id is not distinct from new.product_id and s.created_at = new.created_at
        and s.status in ('preparing', 'ready', 'served'));
  end if;
  if v_started then
    perform public.log_dish_wastage(new, 'auto');
  end if;
  return new;
end;
$$;

drop trigger if exists order_items_cooked_void_wastage on public.order_items;
create trigger order_items_cooked_void_wastage after insert or update of status on public.order_items
  for each row when (new.status = 'void') execute function public.wastage_on_cooked_void();
revoke execute on function public.wastage_on_cooked_void() from public, anon, authenticated;

-- The waiter says a dish cancelled from "sent" (the kitchen never tapped it) was
-- already made: log it as wastage. Only right after the cancel (2 hours), once.
create or replace function public.record_void_wastage(p_item_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_item public.order_items;
  v_id uuid;
begin
  select * into v_item from public.order_items where id = p_item_id;
  if not found or not public.can_access_outlet(v_item.outlet_id)
     or not (public.has_perm(v_item.business_id, 'orders.take') or public.has_perm(v_item.business_id, 'orders.void')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_item.status <> 'void' or v_item.kot_id is null then
    raise exception 'Only a dish cancelled after it went to the kitchen can be logged as wastage' using hint = 'invalid';
  end if;
  if v_item.kitchen_issue_at is not null then
    raise exception 'The kitchen could not make this dish: nothing was wasted' using hint = 'invalid';
  end if;
  select id into v_id from public.dish_wastage where order_item_id = v_item.id;
  if found then
    return jsonb_build_object('id', v_id, 'duplicate', true);
  end if;
  if v_item.voided_at is null or v_item.voided_at < now() - interval '2 hours' then
    raise exception 'Log older wastage on the Wastage page' using hint = 'invalid';
  end if;
  v_id := public.log_dish_wastage(v_item, 'waiter');
  return jsonb_build_object('id', v_id, 'duplicate', false);
end;
$$;

-- ── 3. Tips split by waiter ─────────────────────────────────────────────────

create table if not exists public.bill_tip_shares (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  tip_id        uuid not null references public.bill_tips (id) on delete cascade,
  staff_id      uuid references auth.users (id) on delete set null,
  -- Value of the bill lines this waiter served (what the split is in proportion to).
  value_paise   bigint not null default 0 check (value_paise >= 0),
  amount_paise  bigint not null check (amount_paise >= 0),
  created_at    timestamptz not null default now(),
  unique (tip_id, staff_id)
);

create index if not exists bill_tip_shares_business_idx on public.bill_tip_shares (business_id);
create index if not exists bill_tip_shares_staff_idx on public.bill_tip_shares (staff_id) where staff_id is not null;

alter table public.bill_tip_shares enable row level security;
drop policy if exists bill_tip_shares_select on public.bill_tip_shares;
create policy bill_tip_shares_select on public.bill_tip_shares for select to authenticated
  using (exists (select 1 from public.bill_tips t
                 where t.id = tip_id
                   and public.is_member(t.business_id) and public.can_access_outlet(t.outlet_id)
                   and (public.has_perm(t.business_id, 'sales.view_all') or public.has_perm(t.business_id, 'reports.view')
                        or (public.has_perm(t.business_id, 'sales.view_own') and t.created_by = (select auth.uid())))));
revoke all on public.bill_tip_shares from public, anon, authenticated;
grant select on public.bill_tip_shares to authenticated;
grant all on public.bill_tip_shares to service_role;

-- Split a tip between the waiters of its bill, in proportion to the value of the
-- lines each one served (invoice lines carry meta.served_by; lines without it,
-- like the service charge, follow the others). Largest remainder, so the shares
-- add up to the tip to the paisa. No served lines: the whole tip to the table's waiter.
create or replace function public.split_bill_tip()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rows integer := 0;
begin
  begin
    with served as (
      select (it.meta ->> 'served_by')::uuid as staff_id, greatest(it.total_paise, 0) as total
      from public.sales_invoice_items it
      where it.invoice_id = new.invoice_id
        and jsonb_typeof(it.meta) = 'object'
        and coalesce(it.meta ->> 'served_by', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ),
    by_invoice as (
      select s.staff_id, sum(s.total)::bigint as value_paise
      from served s
      where public.is_member_for(s.staff_id, new.business_id)
      group by s.staff_id
    ),
    -- Bills settled before lines carried meta: the order's lines on that bill.
    by_order as (
      select i.served_by as staff_id, sum(round(i.quantity * i.unit_price_paise))::bigint as value_paise
      from public.order_items i
      where new.order_id is not null and i.order_id = new.order_id and i.bill_no = coalesce(new.bill_no, 1)
        and i.status not in ('void', 'pending') and not i.is_comp and i.served_by is not null
        and public.is_member_for(i.served_by, new.business_id)
        and not exists (select 1 from by_invoice)
      group by i.served_by
    ),
    src as (
      select * from by_invoice
      union all
      select * from by_order
    ),
    calc as (
      select s.staff_id, s.value_paise,
             floor(new.amount_paise::numeric * s.value_paise / t.total)::bigint as base,
             new.amount_paise::numeric * s.value_paise / t.total
               - floor(new.amount_paise::numeric * s.value_paise / t.total) as frac
      from src s
      cross join (select sum(value_paise) as total from src) t
      where t.total > 0
    ),
    ranked as (
      select c.*,
             row_number() over (order by c.frac desc, c.value_paise desc, c.staff_id) as rn,
             new.amount_paise - sum(c.base) over () as left_over
      from calc c
    )
    insert into public.bill_tip_shares (business_id, tip_id, staff_id, value_paise, amount_paise)
    select new.business_id, new.id, r.staff_id, r.value_paise, r.base + case when r.rn <= r.left_over then 1 else 0 end
    from ranked r
    on conflict (tip_id, staff_id) do nothing;
    get diagnostics v_rows = row_count;

    -- No served lines to go by: the whole tip to the table's waiter.
    if v_rows = 0 then
      insert into public.bill_tip_shares (business_id, tip_id, staff_id, value_paise, amount_paise)
      values (new.business_id, new.id, new.staff_id, 0, new.amount_paise)
      on conflict (tip_id, staff_id) do nothing;
    end if;
  exception when others then
    raise warning 'Tip % was not split between waiters: %', new.id, sqlerrm;
  end;
  return new;
end;
$$;

drop trigger if exists bill_tips_split on public.bill_tips;
create trigger bill_tips_split after insert on public.bill_tips
  for each row execute function public.split_bill_tip();
revoke execute on function public.split_bill_tip() from public, anon, authenticated;

-- Tips per day, waiter and payment mode (bills cancelled later are left out).
-- Same columns as before; a tip shared by two waiters is a row for each.
create or replace function public.report_tips(p_business_id uuid, p_outlet_id uuid, p_from date, p_to date)
returns table (
  tip_date date, staff_name text, mode text, tip_count bigint, amount_paise bigint, outlet_name text
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.assert_can_report(p_business_id);
  return query
  with parts as (
    select t.tip_date, t.mode, t.outlet_id, t.id as tip_id,
           coalesce(s.staff_id, t.staff_id) as staff_id,
           coalesce(s.amount_paise, t.amount_paise) as amount
    from public.bill_tips t
    join public.sales_invoices i on i.id = t.invoice_id and i.status = 'posted'
    left join public.bill_tip_shares s on s.tip_id = t.id
    where t.business_id = p_business_id
      and t.outlet_id in (select public.report_outlets(p_business_id, p_outlet_id))
      and t.tip_date between p_from and p_to
  )
  select p.tip_date,
         coalesce(nullif(pr.full_name, ''), pr.email, 'Not known'),
         p.mode,
         count(distinct p.tip_id)::bigint,
         sum(p.amount)::bigint,
         o.name
  from parts p
  join public.outlets o on o.id = p.outlet_id
  left join public.profiles pr on pr.id = p.staff_id
  where p.amount > 0
  group by p.tip_date, coalesce(nullif(pr.full_name, ''), pr.email, 'Not known'), p.mode, o.name
  order by p.tip_date, 2, p.mode;
end;
$$;

-- ── 4. Table handover ───────────────────────────────────────────────────────

create table if not exists public.order_waiter_changes (
  id          uuid primary key default gen_random_uuid(),
  business_id uuid not null references public.businesses (id) on delete cascade,
  outlet_id   uuid not null references public.outlets (id) on delete cascade,
  order_id    uuid not null references public.orders (id) on delete cascade,
  from_user   uuid references auth.users (id) on delete set null,
  to_user     uuid references auth.users (id) on delete set null,
  changed_by  uuid references auth.users (id) on delete set null,
  created_at  timestamptz not null default now()
);

create index if not exists order_waiter_changes_order_idx on public.order_waiter_changes (order_id, created_at);
create index if not exists order_waiter_changes_business_idx on public.order_waiter_changes (business_id, created_at desc);
create index if not exists order_waiter_changes_outlet_idx on public.order_waiter_changes (outlet_id);
create index if not exists order_waiter_changes_from_idx on public.order_waiter_changes (from_user);
create index if not exists order_waiter_changes_to_idx on public.order_waiter_changes (to_user);
create index if not exists order_waiter_changes_by_idx on public.order_waiter_changes (changed_by);

alter table public.order_waiter_changes enable row level security;
drop policy if exists order_waiter_changes_select on public.order_waiter_changes;
create policy order_waiter_changes_select on public.order_waiter_changes for select to authenticated
  using (public.is_member(business_id) and public.can_access_outlet(outlet_id)
         and (public.has_perm(business_id, 'orders.take') or public.has_perm(business_id, 'reports.view')));
revoke all on public.order_waiter_changes from public, anon, authenticated;
grant select on public.order_waiter_changes to authenticated;
grant all on public.order_waiter_changes to service_role;

-- People who can take orders at an outlet (the handover list).
create or replace function public.outlet_waiters(p_outlet_id uuid)
returns table (user_id uuid, name text)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.outlets where id = p_outlet_id;
  if v_business is null or not public.has_perm(v_business, 'orders.take') or not public.can_access_outlet(p_outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return query
  select m.user_id, coalesce(nullif(trim(pr.full_name), ''), pr.email, 'Team member')
  from public.business_members m
  left join public.profiles pr on pr.id = m.user_id
  where m.business_id = v_business and m.is_active
    and public.has_perm_for(m.user_id, v_business, 'orders.take')
    and public.can_access_outlet_for(m.user_id, p_outlet_id)
  order by 2;
end;
$$;

-- Hand tables to another waiter: the given running orders, or (p_order_ids null)
-- every running order of the outlet that p_from_user looks after. Dishes already
-- on them keep the waiter who served them; new dishes are the new waiter's.
-- Returns how many tables moved.
create or replace function public.hand_over_tables(p_outlet_id uuid, p_order_ids uuid[], p_from_user uuid, p_to_user uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_order public.orders;
  v_from uuid;
  v_moved integer := 0;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found or not public.has_perm(v_outlet.business_id, 'orders.take') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_to_user is null or not public.has_perm_for(p_to_user, v_outlet.business_id, 'orders.take')
     or not public.can_access_outlet_for(p_to_user, v_outlet.id) then
    raise exception 'Pick someone who takes orders at this outlet' using hint = 'invalid';
  end if;
  if p_order_ids is null and p_from_user is null then
    raise exception 'Say whose tables to hand over' using hint = 'invalid';
  end if;
  if p_order_ids is not null and cardinality(p_order_ids) > 200 then
    raise exception 'Too many tables at once' using hint = 'invalid';
  end if;

  for v_order in
    select o.* from public.orders o
    where o.outlet_id = v_outlet.id and o.status in ('pending', 'open', 'billed')
      and (case when p_order_ids is not null then o.id = any (p_order_ids)
                else coalesce(o.captain_id, o.created_by) = p_from_user end)
    order by o.id
    for update
  loop
    v_from := coalesce(v_order.captain_id, v_order.created_by);
    continue when v_from is not distinct from p_to_user;
    update public.orders set captain_id = p_to_user where id = v_order.id;
    insert into public.order_waiter_changes (business_id, outlet_id, order_id, from_user, to_user, changed_by)
    values (v_order.business_id, v_order.outlet_id, v_order.id, v_from, p_to_user, v_user);
    perform public.write_audit(v_order.business_id, v_user, 'order.waiter_changed', 'orders', v_order.id,
      jsonb_build_object('waiter', v_from),
      jsonb_build_object('waiter', p_to_user, 'order_no', v_order.order_no, 'table_id', v_order.table_id));
    v_moved := v_moved + 1;
  end loop;
  return jsonb_build_object('moved', v_moved);
end;
$$;

-- ── 5. The kitchen cannot make a dish ───────────────────────────────────────

-- The kitchen strikes dishes it cannot make (out of stock, no gas …). One line
-- can be cut: p_quantity of it (one id only), or every part of a shared dish
-- (several ids, whole). The struck part comes off the bill at once, shows on
-- the kitchen screen until "Seen" and on the waiters' screens until a waiter
-- taps OK. p_sold_out also marks the dish sold out for today.
create or replace function public.kitchen_cannot_make(p_item_ids uuid[], p_quantity numeric, p_reason text, p_sold_out boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_orders uuid[];
  v_order_id uuid;
  v_order public.orders;
  v_item public.order_items;
  v_reason text;
  v_qty numeric;
  v_decimal boolean;
  v_void_id uuid;
  v_ids uuid[] := '{}';
  v_products uuid[] := '{}';
begin
  if p_item_ids is null or cardinality(p_item_ids) = 0 or cardinality(p_item_ids) > 20 then
    raise exception 'Pick the dish the kitchen cannot make' using hint = 'invalid';
  end if;
  if p_quantity is not null and cardinality(p_item_ids) > 1 then
    raise exception 'Part of a dish can be struck on one line only' using hint = 'invalid';
  end if;
  select array_agg(distinct order_id order by order_id) into v_orders from public.order_items where id = any (p_item_ids);
  if v_orders is null
     or (select count(*) from public.order_items where id = any (p_item_ids)) <> (select count(distinct x) from unnest(p_item_ids) x) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  foreach v_order_id in array v_orders loop
    perform public.lock_restaurant_order(v_order_id, array['kitchen.use', 'orders.take']);
  end loop;
  v_reason := public.restaurant_reason(p_reason);

  for v_item in select * from public.order_items where id = any (p_item_ids) order by id for update loop
    select * into v_order from public.orders where id = v_item.order_id;
    if v_order.status not in ('open', 'billed') then
      raise exception 'This order is closed' using hint = 'order_closed';
    end if;
    if v_item.is_shelf or v_item.status not in ('sent', 'preparing') then
      raise exception '"%" is % already: only dishes still being made can be struck', v_item.name,
        case v_item.status when 'void' then 'cancelled' when 'ready' then 'ready' when 'served' then 'served' else 'not in the kitchen' end
        using hint = 'status_invalid';
    end if;
    if public.restaurant_bill_paid(v_order.id, v_item.bill_no) then
      raise exception '"%" is on a bill that has been paid: give a refund on the bill instead', v_item.name using hint = 'bill_paid';
    end if;

    v_qty := coalesce(p_quantity, v_item.quantity);
    if v_qty <= 0 or v_qty <> round(v_qty, 3) then
      raise exception 'Enter how many cannot be made' using hint = 'invalid';
    end if;
    select coalesce(bool_or(u.allow_decimal), false) into v_decimal from public.units u where u.code = v_item.unit_code;
    if not v_decimal and v_qty <> trunc(v_qty) and v_qty < v_item.quantity then
      raise exception 'Strike whole units of "%"', v_item.name using hint = 'invalid';
    end if;

    if v_qty < v_item.quantity then
      update public.order_items set quantity = quantity - v_qty where id = v_item.id;
      v_item.id := gen_random_uuid();
      v_item.quantity := v_qty;
      v_item.client_uuid := null;
      v_item.status := 'void';
      v_item.void_reason := 'Kitchen can''t make it: ' || v_reason;
      v_item.voided_by := v_user;
      v_item.voided_at := now();
      v_item.void_seen_at := null;
      v_item.kitchen_issue := v_reason;
      v_item.kitchen_issue_at := now();
      v_item.kitchen_issue_seen_at := null;
      v_item.updated_at := now();
      insert into public.order_items select v_item.*;
      v_void_id := v_item.id;
    else
      update public.order_items
      set status = 'void', void_reason = 'Kitchen can''t make it: ' || v_reason, voided_by = v_user, voided_at = now(),
          kitchen_issue = v_reason, kitchen_issue_at = now(), kitchen_issue_seen_at = null
      where id = v_item.id;
      v_void_id := v_item.id;
    end if;
    v_ids := v_ids || v_void_id;
    if v_item.product_id is not null then
      v_products := v_products || v_item.product_id;
    end if;

    perform public.write_audit(v_order.business_id, v_user, 'order.kitchen_cannot_make', 'order_items', v_void_id, null,
      jsonb_build_object('order_id', v_order.id, 'order_no', v_order.order_no, 'name', v_item.name,
                         'quantity', v_qty, 'reason', v_reason, 'sold_out', coalesce(p_sold_out, false)));
  end loop;

  if coalesce(p_sold_out, false) and cardinality(v_products) > 0 then
    update public.products set sold_out_on = public.ist_today()
    where id = any (v_products) and business_id = v_order.business_id
      and (sold_out_on is null or sold_out_on <> public.ist_today());
  end if;

  foreach v_order_id in array v_orders loop
    perform public.refresh_restaurant_order_ready(v_order_id);
    -- The waiters' screens follow orders live: tell them.
    update public.orders set updated_at = now() where id = v_order_id;
  end loop;
  return jsonb_build_object('item_ids', to_jsonb(v_ids));
end;
$$;

-- A waiter saw the kitchen's "can't make" alert (OK, or after swapping the dish).
create or replace function public.ack_kitchen_issues(p_item_ids uuid[])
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
  select array_agg(distinct order_id order by order_id) into v_orders from public.order_items where id = any (p_item_ids);
  if v_orders is null
     or (select count(*) from public.order_items where id = any (p_item_ids)) <> (select count(distinct x) from unnest(p_item_ids) x) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  foreach v_order_id in array v_orders loop
    perform public.lock_restaurant_order(v_order_id, array['orders.take']);
  end loop;
  update public.order_items set kitchen_issue_seen_at = now()
  where id = any (p_item_ids) and kitchen_issue_at is not null and kitchen_issue_seen_at is null;
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;

-- ── 6. Shelf goods served at the table ──────────────────────────────────────

-- One tap on a shelf line: served at the table (restaurant service, the
-- product's table price) or taken away (goods, the shelf price). Not on a paid bill.
create or replace function public.set_shelf_served(p_item_id uuid, p_served boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_item public.order_items;
  v_order public.orders;
  v_product public.products;
  v_price bigint;
begin
  if p_served is null then
    raise exception 'Say whether it is served at the table' using hint = 'invalid';
  end if;
  v_item := public.lock_restaurant_item(p_item_id, array['orders.take']);
  select * into v_order from public.orders where id = v_item.order_id;
  if v_order.status in ('settled', 'cancelled') then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if not v_item.is_shelf or v_item.status = 'void' then
    raise exception 'Only shelf goods can be marked served at the table' using hint = 'invalid';
  end if;
  if public.restaurant_bill_paid(v_order.id, v_item.bill_no) then
    raise exception 'This item is on a bill that has been paid' using hint = 'bill_paid';
  end if;
  if v_item.restaurant_service = p_served then
    return jsonb_build_object('restaurant_service', p_served, 'unit_price_paise', v_item.unit_price_paise);
  end if;
  select * into v_product from public.products where id = v_item.product_id;
  v_price := v_item.unit_price_paise;
  if v_product.id is not null and v_product.unit_code = v_item.unit_code then
    v_price := case when p_served then coalesce(v_product.served_price_paise, v_product.sale_price_paise)
                    else v_product.sale_price_paise end;
  end if;
  update public.order_items set restaurant_service = p_served, unit_price_paise = v_price where id = v_item.id;
  -- A printed check is out of date now.
  if v_order.status = 'billed' then
    update public.orders set status = 'open', billed_at = null where id = v_order.id;
  end if;
  perform public.write_audit(v_order.business_id, v_user, 'order.shelf_served', 'order_items', v_item.id,
    jsonb_build_object('restaurant_service', v_item.restaurant_service, 'unit_price_paise', v_item.unit_price_paise),
    jsonb_build_object('restaurant_service', p_served, 'unit_price_paise', v_price, 'name', v_item.name,
                       'order_id', v_order.id, 'order_no', v_order.order_no));
  return jsonb_build_object('restaurant_service', p_served, 'unit_price_paise', v_price);
end;
$$;

-- The owner's café rules: the outlet's shelf default and the table price of shelf goods.
-- p = {outlet_id, shelf_served_default?, served_prices?: [{product_id, served_price_paise | null}]}
create or replace function public.save_cafe_rules(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_row jsonb;
  v_price numeric;
  v_changed integer := 0;
begin
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'menu.manage') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p ? 'shelf_served_default' and jsonb_typeof(p -> 'shelf_served_default') = 'boolean'
     and (p ->> 'shelf_served_default')::boolean <> v_outlet.shelf_served_default then
    update public.outlets set shelf_served_default = (p ->> 'shelf_served_default')::boolean where id = v_outlet.id;
    perform public.write_audit(v_outlet.business_id, v_user, 'settings.shelf_served_default', 'outlets', v_outlet.id,
      jsonb_build_object('shelf_served_default', v_outlet.shelf_served_default),
      jsonb_build_object('shelf_served_default', (p ->> 'shelf_served_default')::boolean));
  end if;
  if jsonb_typeof(p -> 'served_prices') = 'array' then
    if jsonb_array_length(p -> 'served_prices') > 500 then
      raise exception 'Too many items at once' using hint = 'invalid';
    end if;
    for v_row in select * from jsonb_array_elements(p -> 'served_prices') loop
      v_price := nullif(v_row ->> 'served_price_paise', '')::numeric;
      if v_price is not null and (v_price < 0 or v_price <> trunc(v_price) or v_price > 99999999999) then
        raise exception 'Enter a valid table price' using hint = 'invalid';
      end if;
      update public.products set served_price_paise = v_price::bigint
      where id = nullif(v_row ->> 'product_id', '')::uuid and business_id = v_outlet.business_id
        and served_price_paise is distinct from v_price::bigint;
      v_changed := v_changed + (case when found then 1 else 0 end);
    end loop;
    if v_changed > 0 then
      perform public.write_audit(v_outlet.business_id, v_user, 'product.served_prices', 'outlets', v_outlet.id, null,
        jsonb_build_object('changed', v_changed));
    end if;
  end if;
  return jsonb_build_object('changed', v_changed);
end;
$$;

-- ── 7. Offline orders and KOTs ──────────────────────────────────────────────

-- One KOT taken on a tablet with no internet, sent when it is back.
-- p = {client_uuid, outlet_id, order_type: dine_in|takeaway, order_id?, table_id?, guests?,
--      customer_name?, note?, offline_label ('T1-3'), taken_at, printed (bool),
--      items: [{product_id, quantity, modifier_ids?, note?, client_uuid}]}
-- Same client_uuid again: the KOT already made. The dishes were cooked from a
-- printed KOT, so a dish sold out since still goes on the order; a dish gone from
-- the menu is skipped and named in the notes.
-- Returns {order_id, order_no, kot_id, kot_no, item_count, notes: [text], duplicate}.
create or replace function public.sync_offline_order(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_outlet public.outlets;
  v_order public.orders;
  v_closed public.orders;
  v_kot public.kots;
  v_target uuid := nullif(p ->> 'order_id', '')::uuid;
  v_table uuid := nullif(p ->> 'table_id', '')::uuid;
  v_type text := coalesce(nullif(p ->> 'order_type', ''), 'takeaway');
  v_label text := nullif(left(trim(coalesce(p ->> 'offline_label', '')), 40), '');
  v_at timestamptz;
  v_notes text[] := '{}';
  v_item jsonb;
  v_product public.products;
  v_parent public.products;
  v_mod_ids uuid[];
  v_mods jsonb;
  v_qty numeric;
  v_note text;
  v_iclient uuid;
  v_count integer := 0;
  v_opened jsonb;
  v_kot_no integer;
  v_table_name text;
  v_dup_no integer;
begin
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'orders.take') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('offline_kot:' || v_client::text, 0));
  select * into v_kot from public.kots where client_uuid = v_client;
  if found then
    if v_kot.outlet_id <> v_outlet.id then
      raise exception 'Duplicate request id' using hint = 'invalid';
    end if;
    select * into v_order from public.orders where id = v_kot.order_id;
    return jsonb_build_object('order_id', v_order.id, 'order_no', v_order.order_no, 'kot_id', v_kot.id,
                              'kot_no', v_kot.kot_no, 'item_count',
                              (select count(*) from public.order_items where kot_id = v_kot.id),
                              'notes', '[]'::jsonb, 'duplicate', true);
  end if;

  if not v_outlet.is_active or v_outlet.kind <> 'restaurant' then
    raise exception 'This outlet does not take restaurant orders' using hint = 'not_restaurant';
  end if;
  if v_type not in ('dine_in', 'takeaway') then
    raise exception 'Choose dine-in or takeaway' using hint = 'invalid';
  end if;
  if jsonb_typeof(p -> 'items') <> 'array' or jsonb_array_length(p -> 'items') = 0 then
    raise exception 'Add at least one item' using hint = 'invalid';
  end if;
  if jsonb_array_length(p -> 'items') > 100 then
    raise exception 'Add at most 100 items at a time' using hint = 'invalid';
  end if;

  -- When the KOT was taken: the device's clock, never in the future, at most 2 days back.
  v_at := least(coalesce(nullif(p ->> 'taken_at', '')::timestamptz, now()), now());
  if v_at < now() - interval '2 days' then
    v_at := now();
  end if;

  -- Where the dishes go.
  if v_target is not null then
    select * into v_order from public.orders where id = v_target and outlet_id = v_outlet.id for update;
    if found and v_order.status not in ('open', 'billed') then
      v_closed := v_order;
      v_order := null;
      v_table := coalesce(v_table, v_closed.table_id);
    elsif not found then
      v_order := null;
    end if;
  end if;
  if v_order.id is null and v_table is not null then
    select * into v_order from public.orders
    where table_id = v_table and outlet_id = v_outlet.id and status in ('open', 'billed')
    for update;
    if found then
      select t.name into v_table_name from public.dining_tables t where t.id = v_table;
      if v_closed.id is not null then
        v_notes := v_notes || format('Order #%s was already paid or closed: these dishes went on the running order #%s of table %s.',
                                     v_closed.order_no, v_order.order_no, coalesce(v_table_name, ''));
      elsif v_target is null then
        v_notes := v_notes || format('Table %s had an order from another device (#%s): these dishes were added to it.',
                                     coalesce(v_table_name, ''), v_order.order_no);
      end if;
    end if;
  end if;
  if v_order.id is null then
    if v_table is not null and (
      not exists (select 1 from public.dining_tables t where t.id = v_table and t.outlet_id = v_outlet.id and t.is_active)
      or exists (select 1 from public.orders o where o.table_id = v_table and o.status = 'pending')
    ) then
      v_notes := v_notes || 'The table was not free, so this order has no table. Move it to a table from the order screen.'::text;
      v_table := null;
    end if;
    v_opened := public.open_order(jsonb_build_object(
      'client_uuid', v_client, 'outlet_id', v_outlet.id,
      'order_type', case when v_type = 'dine_in' then 'dine_in' else 'takeaway' end,
      'channel', 'counter', 'table_id', v_table, 'guests', nullif(p ->> 'guests', ''),
      'customer_name', nullif(left(trim(coalesce(p ->> 'customer_name', '')), 100), ''),
      'note', nullif(left(trim(coalesce(p ->> 'note', '')), 300), '')));
    select * into v_order from public.orders where id = (v_opened ->> 'id')::uuid for update;
    update public.orders set offline_ref = v_label where id = v_order.id and v_label is not null;
    if v_closed.id is not null then
      v_notes := v_notes || format('Order #%s was already paid or closed: these dishes went on a new order #%s.',
                                   v_closed.order_no, v_order.order_no);
    end if;
  end if;

  -- The KOT, as printed on the tablet.
  v_kot_no := public.next_restaurant_number(v_outlet.id, 'kot');
  insert into public.kots (business_id, outlet_id, order_id, kot_date, kot_no, created_by, created_at, printed_at,
                           client_uuid, offline_label)
  values (v_order.business_id, v_outlet.id, v_order.id, public.ist_today(), v_kot_no, v_user, v_at,
          case when coalesce((p ->> 'printed')::boolean, false) then v_at end, v_client, v_label)
  returning * into v_kot;

  for v_item in select * from jsonb_array_elements(p -> 'items') loop
    v_iclient := nullif(v_item ->> 'client_uuid', '')::uuid;
    if v_iclient is not null and exists (select 1 from public.order_items where client_uuid = v_iclient) then
      continue;
    end if;
    v_qty := nullif(v_item ->> 'quantity', '')::numeric;
    if v_qty is null or v_qty <= 0 or v_qty > 9999 or v_qty <> round(v_qty, 3) then
      raise exception 'Enter a quantity between 0.001 and 9999' using hint = 'invalid';
    end if;
    select * into v_product from public.products
    where id = nullif(v_item ->> 'product_id', '')::uuid and business_id = v_outlet.business_id;
    if not found or v_product.has_variants then
      v_notes := v_notes || format('A dish is no longer on the menu and was left out: %s × %s.',
                                   trim_scale(coalesce(v_qty, 0)), coalesce(nullif(v_item ->> 'name', ''), 'dish'));
      continue;
    end if;
    v_parent := null;
    if v_product.variant_of is not null then
      select * into v_parent from public.products where id = v_product.variant_of;
    end if;
    v_note := nullif(left(trim(coalesce(v_item ->> 'note', '')), 200), '');
    v_mod_ids := case when jsonb_typeof(v_item -> 'modifier_ids') = 'array'
                      then array(select x::uuid from jsonb_array_elements_text(v_item -> 'modifier_ids') x)
                      else '{}'::uuid[] end;
    select coalesce(jsonb_agg(jsonb_build_object('modifier_id', m.id, 'group_id', m.group_id, 'name', m.name, 'price_paise', m.price_paise)
                              order by g.sort_order, g.name, m.sort_order, m.name), '[]'::jsonb)
    into v_mods
    from public.modifiers m
    join public.modifier_groups g on g.id = m.group_id
    where m.id = any (v_mod_ids) and g.business_id = v_outlet.business_id;
    if jsonb_array_length(v_mods) < cardinality(v_mod_ids) then
      v_notes := v_notes || format('An add-on of %s no longer exists and was left out.', coalesce(v_parent.name, v_product.name));
    end if;

    insert into public.order_items (
      order_id, business_id, outlet_id, product_id, name, variant_label,
      unit_price_paise, price_includes_tax, gst_rate, cess_rate, hsn_code, unit_code,
      quantity, modifiers, note, station_id, status, kot_id, sent_at, bill_no, client_uuid, created_by, created_at
    ) values (
      v_order.id, v_order.business_id, v_order.outlet_id, v_product.id,
      coalesce(v_parent.name, v_product.name), v_product.variant_label,
      v_product.sale_price_paise, v_product.price_includes_tax, v_product.gst_rate, v_product.cess_rate,
      coalesce(v_product.hsn_code, v_parent.hsn_code), v_product.unit_code,
      v_qty, v_mods, v_note, coalesce(v_product.station_id, v_parent.station_id),
      'sent', v_kot.id, v_at,
      coalesce((select min(i.bill_no) from public.order_items i
                where i.order_id = v_order.id and i.status not in ('void', 'pending')
                  and not public.restaurant_bill_paid(v_order.id, i.bill_no)),
               (select coalesce(max(b.bill_no), 0) + 1 from public.order_bills b where b.order_id = v_order.id
                  and public.restaurant_bill_paid(v_order.id, b.bill_no)),
               1),
      v_iclient, v_user, v_at
    );
    v_count := v_count + 1;
  end loop;

  if v_count = 0 then
    raise exception 'None of these dishes are on the menu any more' using hint = 'offline_empty';
  end if;
  if (select count(*) from public.order_items where order_id = v_order.id and status <> 'void') > 250 then
    raise exception 'An order can have at most 250 items. Start a new order.' using hint = 'too_many_items';
  end if;

  -- The same order punched on two tablets (D20, token 58): a KOT with exactly these
  -- dishes taken within 3 minutes on another order. Flagged in the notes, never dropped.
  if v_opened is not null then
    select o.order_no into v_dup_no
    from public.kots k
    join public.orders o on o.id = k.order_id
    where k.outlet_id = v_outlet.id and k.id <> v_kot.id and k.order_id <> v_order.id
      and k.kot_date >= (v_at at time zone 'Asia/Kolkata')::date - 1
      and k.created_at between v_at - interval '3 minutes' and v_at + interval '3 minutes'
      and o.status <> 'cancelled'
      and (select jsonb_agg(jsonb_build_array(i.product_id, i.quantity) order by i.product_id, i.quantity)
           from public.order_items i where i.kot_id = k.id and i.status <> 'void')
        = (select jsonb_agg(jsonb_build_array(i.product_id, i.quantity) order by i.product_id, i.quantity)
           from public.order_items i where i.kot_id = v_kot.id)
    order by abs(extract(epoch from (k.created_at - v_at)))
    limit 1;
    if v_dup_no is not null then
      v_notes := v_notes || format('Order #%s has the same dishes, taken within 3 minutes: if it is the same guest, cancel one of the two orders.', v_dup_no);
    end if;
  end if;

  if v_order.status = 'billed' then
    update public.orders set status = 'open', billed_at = null where id = v_order.id;
  end if;
  update public.orders set handed_over_at = null where id = v_order.id and handed_over_at is not null;
  perform public.refresh_restaurant_order_ready(v_order.id);

  perform public.write_audit(v_order.business_id, v_user, 'order.offline_kot_synced', 'kots', v_kot.id, null,
    jsonb_build_object('order_id', v_order.id, 'order_no', v_order.order_no, 'kot_no', v_kot_no, 'offline_label', v_label,
                       'taken_at', v_at, 'items', v_count, 'notes', to_jsonb(v_notes)));

  return jsonb_build_object('order_id', v_order.id, 'order_no', v_order.order_no, 'kot_id', v_kot.id, 'kot_no', v_kot_no,
                            'item_count', v_count, 'notes', to_jsonb(v_notes), 'duplicate', false);
end;
$$;

-- ── Reports ─────────────────────────────────────────────────────────────────

-- Dishes cancelled after cooking (D03's "cancellations after cooking / quality
-- returns, approved by …"): one row per cancelled line.
create or replace function public.report_dish_wastage(p_business_id uuid, p_outlet_id uuid, p_from date, p_to date)
returns table (
  wasted_on date, dish text, quantity numeric, reason text, menu_value_paise bigint, ordered_value_paise bigint, cost_paise bigint,
  cancelled_by text, approved_by text, outlet_name text
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.assert_can_report(p_business_id);
  return query
  select (w.created_at at time zone 'Asia/Kolkata')::date,
         w.name, w.quantity, w.reason, w.menu_value_paise, w.ordered_value_paise, w.cost_paise,
         coalesce(nullif(pv.full_name, ''), pv.email),
         coalesce(nullif(pa.full_name, ''), pa.email),
         o.name
  from public.dish_wastage w
  join public.outlets o on o.id = w.outlet_id
  left join public.profiles pv on pv.id = w.voided_by
  left join public.profiles pa on pa.id = w.approved_by
  where w.business_id = p_business_id
    and w.outlet_id in (select public.report_outlets(p_business_id, p_outlet_id))
    and (w.created_at at time zone 'Asia/Kolkata')::date between p_from and p_to
  order by w.created_at;
end;
$$;

-- What happy hours gave away on paid bills: per day, happy hour and dish, the
-- menu value, what was billed and the difference (D03: ₹375).
create or replace function public.report_happy_hour(p_business_id uuid, p_outlet_id uuid, p_from date, p_to date)
returns table (
  sold_on date, happy_hour text, dish text, quantity numeric, menu_value_paise bigint, billed_paise bigint,
  discount_paise bigint, outlet_name text
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.assert_can_report(p_business_id);
  return query
  select s.invoice_date,
         coalesce(r.name, 'Happy hour'),
         i.name || coalesce(' ' || nullif(i.variant_label, ''), ''),
         sum(i.quantity),
         sum(round(i.quantity * i.list_price_paise))::bigint,
         sum(round(i.quantity * i.unit_price_paise))::bigint,
         sum(round(i.quantity * i.list_price_paise) - round(i.quantity * i.unit_price_paise))::bigint,
         o.name
  from public.order_items i
  join public.order_bills b on b.order_id = i.order_id and b.bill_no = i.bill_no and b.invoice_id is not null
  join public.sales_invoices s on s.id = b.invoice_id and s.status = 'posted'
  join public.outlets o on o.id = i.outlet_id
  left join public.price_rules r on r.id = i.price_rule_id
  where i.business_id = p_business_id
    and i.outlet_id in (select public.report_outlets(p_business_id, p_outlet_id))
    and i.list_price_paise is not null and i.status not in ('void', 'pending') and not i.is_comp
    and s.invoice_date between p_from and p_to
  group by s.invoice_date, coalesce(r.name, 'Happy hour'), i.name || coalesce(' ' || nullif(i.variant_label, ''), ''), o.name
  order by 1, 2, 3;
end;
$$;

-- ── Privileges ──────────────────────────────────────────────────────────────

revoke execute on function public.happy_hour_price(bigint, numeric) from public, anon;
revoke execute on function public.record_void_wastage(uuid) from public, anon, authenticated;
revoke execute on function public.outlet_waiters(uuid) from public, anon, authenticated;
revoke execute on function public.hand_over_tables(uuid, uuid[], uuid, uuid) from public, anon, authenticated;
revoke execute on function public.kitchen_cannot_make(uuid[], numeric, text, boolean) from public, anon, authenticated;
revoke execute on function public.ack_kitchen_issues(uuid[]) from public, anon, authenticated;
revoke execute on function public.set_shelf_served(uuid, boolean) from public, anon, authenticated;
revoke execute on function public.save_cafe_rules(jsonb) from public, anon, authenticated;
revoke execute on function public.sync_offline_order(jsonb) from public, anon, authenticated;
revoke execute on function public.report_dish_wastage(uuid, uuid, date, date) from public, anon, authenticated;
revoke execute on function public.report_happy_hour(uuid, uuid, date, date) from public, anon, authenticated;

grant execute on function public.record_void_wastage(uuid) to authenticated;
grant execute on function public.outlet_waiters(uuid) to authenticated;
grant execute on function public.hand_over_tables(uuid, uuid[], uuid, uuid) to authenticated;
grant execute on function public.kitchen_cannot_make(uuid[], numeric, text, boolean) to authenticated;
grant execute on function public.ack_kitchen_issues(uuid[]) to authenticated;
grant execute on function public.set_shelf_served(uuid, boolean) to authenticated;
grant execute on function public.save_cafe_rules(jsonb) to authenticated;
grant execute on function public.sync_offline_order(jsonb) to authenticated;
grant execute on function public.report_dish_wastage(uuid, uuid, date, date) to authenticated;
grant execute on function public.report_happy_hour(uuid, uuid, date, date) to authenticated;
