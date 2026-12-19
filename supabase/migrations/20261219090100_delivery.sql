-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Own delivery: riders, the delivery board, refused at the door and
-- the rider's cash at the end of the shift
-- ════════════════════════════════════════════════════════════════════════════
-- Additive only: two new tables, new columns on orders and outlets, new
-- functions and one trigger. No existing function, policy or constraint changes.
--
--   * riders: per outlet, with the change float they usually carry.
--   * An own delivery order (order_type 'delivery', no app) gets the outlet's
--     delivery charge and "cash on delivery" by default; staff pick a rider in
--     one tap, print or share the rider slip (address, phone, amount to
--     collect, change for the note the guest pays with), then mark it out for
--     delivery (dispatched_at) and delivered (delivered_at).
--   * orders.collect_mode says how the money comes in: 'cash' (the rider
--     collects cash), 'rider_upi' (the guest pays to the rider's own UPI),
--     'upi' / 'card' (paid to the restaurant at the door), 'prepaid' (paid
--     before it left).
--   * Refused at the door (refuse_delivery): the order is cancelled with the
--     reason, a bill already posted is cancelled, the cooked dishes are written
--     off as wastage (no stock comes back for them) and packed shelf goods go
--     back to stock (they only leave stock when a bill is posted).
--   * Rider hand-over (record_rider_handover): at the end of the shift the
--     rider's delivered orders are paid (the app posts their bills first, with
--     the mode each one was paid in) and the hand-over is recorded.
--
-- CASH FOR THE SHIFT REPORT (controls builder): rider_handovers is the moment
-- the rider's money reaches the drawer. Columns: outlet_id, rider_id,
-- created_at, cash_paise (all cash the rider put in the drawer, INCLUDING the
-- float he returns), float_paise (the float part), rider_upi_paise (sent from
-- the rider's own UPI to the restaurant), expected_* and short_paise
-- (expected − received; negative = excess). The bills of these orders are
-- posted with payment mode 'cash' (collect_mode cash) or 'upi' with reference
-- "Rider UPI · <name>" (collect_mode rider_upi), normally at the hand-over, so
-- the sales cash of a hand-over = cash_paise − float_paise and is ALSO in
-- sales_payments: count one or the other, not both. Cash of an order with
-- collect_mode 'cash' whose bill was posted earlier is with the rider until
-- the hand-over. The float given to a rider at the start is not recorded here
-- (gap: a paid-out in the shift module).
--
-- Permissions (no new ones): orders.take assigns riders and moves orders
-- along the board; orders.void refuses an order whose food was cooked (like
-- cancel_order); day.close manages riders and takes the hand-over (the
-- counter staff who count cash); menu.manage sets the delivery charge.

-- ── Outlet setting ──────────────────────────────────────────────────────────

alter table public.outlets
  -- Added to every own delivery order of this outlet (restaurant service, taxed like the food).
  add column delivery_charge_paise bigint not null default 0 check (delivery_charge_paise between 0 and 1000000);

-- ── Riders ──────────────────────────────────────────────────────────────────

create table public.riders (
  id           uuid primary key default gen_random_uuid(),
  business_id  uuid not null references public.businesses (id) on delete cascade,
  outlet_id    uuid not null references public.outlets (id) on delete restrict,
  name         text not null check (length(trim(name)) between 1 and 60),
  phone        text check (phone is null or phone ~ '^\+91[6-9][0-9]{9}$'),
  -- Change he usually carries out (returned at the hand-over).
  float_paise  bigint not null default 0 check (float_paise between 0 and 10000000),
  is_active    boolean not null default true,
  created_by   uuid references auth.users (id) on delete set null,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create unique index riders_name_uniq on public.riders (outlet_id, lower(name));
create index riders_business_idx on public.riders (business_id);
create trigger riders_set_updated_at before update on public.riders
  for each row execute function public.set_updated_at();

create or replace function public.guard_riders()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' and (new.business_id <> old.business_id or new.outlet_id <> old.outlet_id) then
    raise exception 'A rider cannot move to another business or outlet';
  end if;
  if not exists (select 1 from public.outlets o where o.id = new.outlet_id and o.business_id = new.business_id) then
    raise exception 'Outlet does not belong to this business';
  end if;
  return new;
end;
$$;

create trigger riders_guard before insert or update on public.riders
  for each row execute function public.guard_riders();

-- ── Hand-overs ──────────────────────────────────────────────────────────────

create table public.rider_handovers (
  id                        uuid primary key default gen_random_uuid(),
  business_id               uuid not null references public.businesses (id) on delete cascade,
  outlet_id                 uuid not null references public.outlets (id) on delete restrict,
  rider_id                  uuid not null references public.riders (id) on delete restrict,
  order_count               integer not null check (order_count >= 0),
  -- Value of the bills of these orders.
  orders_total_paise        bigint not null default 0 check (orders_total_paise >= 0),
  -- Paid to the restaurant (before it left, or by UPI / card at the door): nothing due from the rider.
  prepaid_paise             bigint not null default 0 check (prepaid_paise >= 0),
  expected_cash_paise       bigint not null default 0 check (expected_cash_paise >= 0),
  expected_rider_upi_paise  bigint not null default 0 check (expected_rider_upi_paise >= 0),
  -- All cash the rider put in the drawer, including the float he returned.
  cash_paise                bigint not null default 0 check (cash_paise >= 0),
  float_paise               bigint not null default 0 check (float_paise >= 0),
  rider_upi_paise           bigint not null default 0 check (rider_upi_paise >= 0),
  -- (expected cash + float + expected rider UPI) − (cash + rider UPI). Negative = more than expected.
  short_paise               bigint not null,
  note                      text check (note is null or length(note) <= 300),
  client_uuid               uuid not null unique,
  created_by                uuid references auth.users (id) on delete set null,
  created_at                timestamptz not null default now()
);

create index rider_handovers_outlet_idx on public.rider_handovers (outlet_id, created_at desc);
create index rider_handovers_rider_idx on public.rider_handovers (rider_id, created_at desc);
create index rider_handovers_business_idx on public.rider_handovers (business_id, created_at desc);
-- A hand-over is a record of money: never edited or deleted.
create trigger rider_handovers_immutable before update or delete on public.rider_handovers
  for each row execute function public.forbid_change();

-- ── Orders ──────────────────────────────────────────────────────────────────

alter table public.orders
  add column rider_id           uuid references public.riders (id) on delete set null,
  add column collect_mode       text check (collect_mode is null or collect_mode in ('cash', 'rider_upi', 'upi', 'card', 'prepaid')),
  -- "Pays with a ₹2,000 note": the rider carries the change.
  add column pay_with_paise     bigint check (pay_with_paise is null or pay_with_paise between 1 and 10000000),
  add column dispatched_at      timestamptz,
  add column delivered_at       timestamptz,
  add column refused_at         timestamptz,
  add column rider_handover_id  uuid references public.rider_handovers (id) on delete restrict;

create index orders_rider_idx on public.orders (rider_id, order_date desc) where rider_id is not null;
create index orders_handover_idx on public.orders (rider_handover_id) where rider_handover_id is not null;
create index orders_delivery_board_idx on public.orders (outlet_id, order_date)
  where order_type = 'delivery' and rider_handover_id is null;

-- An own delivery order gets the outlet's delivery charge and "cash on delivery";
-- an app order (its rider is the app's) has neither.
create or replace function public.delivery_order_defaults()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.rider_id is not null and not exists (
    select 1 from public.riders r where r.id = new.rider_id and r.outlet_id = new.outlet_id
  ) then
    raise exception 'Rider does not belong to this outlet';
  end if;
  if new.order_type <> 'delivery' then
    return new;
  end if;
  if new.sales_channel_id is not null then
    if tg_op = 'INSERT' or old.sales_channel_id is null then
      new.collect_mode := null;
      new.delivery_charge_paise := 0;
    end if;
    return new;
  end if;
  new.collect_mode := coalesce(new.collect_mode, 'cash');
  if tg_op = 'INSERT' and new.delivery_charge_paise = 0 then
    select o.delivery_charge_paise into new.delivery_charge_paise from public.outlets o where o.id = new.outlet_id;
    new.delivery_charge_paise := coalesce(new.delivery_charge_paise, 0);
  end if;
  return new;
end;
$$;

create trigger orders_delivery_defaults before insert or update of order_type, sales_channel_id, rider_id on public.orders
  for each row execute function public.delivery_order_defaults();

revoke execute on function public.guard_riders() from public, anon, authenticated;
revoke execute on function public.delivery_order_defaults() from public, anon, authenticated;

-- ── Functions ───────────────────────────────────────────────────────────────

-- The delivery charge of an outlet (menu.manage, like prices).
create or replace function public.set_delivery_charge(p_outlet_id uuid, p_paise bigint)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found or not public.has_perm(v_outlet.business_id, 'menu.manage') or not public.can_access_outlet(p_outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_paise is null or p_paise not between 0 and 1000000 then
    raise exception 'Enter a delivery charge between ₹0 and ₹10,000' using hint = 'invalid';
  end if;
  update public.outlets set delivery_charge_paise = p_paise where id = p_outlet_id;
  perform public.write_audit(v_outlet.business_id, auth.uid(), 'menu.delivery_charge', 'outlets', p_outlet_id,
    jsonb_build_object('delivery_charge_paise', v_outlet.delivery_charge_paise), jsonb_build_object('delivery_charge_paise', p_paise));
end;
$$;

-- Rider, how the money comes in, and the note the guest pays with.
-- p = {rider_id?, collect_mode?, pay_with_paise?}: only the keys sent change (null clears).
create or replace function public.update_order_delivery(p_order_id uuid, p jsonb)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
  v_rider public.riders;
  v_rider_id uuid;
  v_mode text;
  v_pay numeric;
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.order_type <> 'delivery' then
    raise exception 'Only a delivery has a rider' using hint = 'invalid';
  end if;
  if v_order.status = 'cancelled' then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if v_order.rider_handover_id is not null then
    raise exception 'The rider has already handed over the money for this order' using hint = 'handed_over';
  end if;

  if p ? 'rider_id' then
    v_rider_id := nullif(p ->> 'rider_id', '')::uuid;
    if v_rider_id is not null then
      select * into v_rider from public.riders where id = v_rider_id;
      if not found or v_rider.outlet_id <> v_order.outlet_id or not v_rider.is_active then
        raise exception 'This rider is not available at this outlet' using hint = 'invalid';
      end if;
    end if;
    update public.orders set rider_id = v_rider_id where id = v_order.id;
  end if;
  if p ? 'collect_mode' then
    v_mode := nullif(p ->> 'collect_mode', '');
    if v_mode is not null and v_mode not in ('cash', 'rider_upi', 'upi', 'card', 'prepaid') then
      raise exception 'Pick how the guest pays' using hint = 'invalid';
    end if;
    if v_order.sales_channel_id is not null and v_mode is not null then
      raise exception 'The app collects the money for this order' using hint = 'invalid';
    end if;
    update public.orders set collect_mode = v_mode where id = v_order.id;
  end if;
  if p ? 'pay_with_paise' then
    v_pay := nullif(p ->> 'pay_with_paise', '')::numeric;
    if v_pay is not null and (v_pay < 1 or v_pay > 10000000 or v_pay <> trunc(v_pay)) then
      raise exception 'Enter the note the guest pays with, in rupees' using hint = 'invalid';
    end if;
    update public.orders set pay_with_paise = v_pay::bigint where id = v_order.id;
  end if;
end;
$$;

-- The food left the restaurant: dishes still on the kitchen screen are served,
-- the pickup screen drops the token. An own delivery needs a rider.
create or replace function public.dispatch_order(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.order_type <> 'delivery' then
    raise exception 'Only a delivery goes out with a rider' using hint = 'invalid';
  end if;
  if v_order.status = 'pending' then
    raise exception 'Accept the order first' using hint = 'order_pending';
  end if;
  if v_order.status = 'cancelled' then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if v_order.dispatched_at is not null then
    return;
  end if;
  if v_order.sales_channel_id is null and v_order.rider_id is null then
    raise exception 'Pick the rider first' using hint = 'rider_required';
  end if;
  if exists (select 1 from public.order_items where order_id = v_order.id and status = 'new') then
    raise exception 'Send the new items to the kitchen first' using hint = 'unsent_items';
  end if;

  update public.order_items
  set status = 'served', served_at = now(), ready_at = coalesce(ready_at, now())
  where order_id = v_order.id and status in ('sent', 'preparing', 'ready');
  update public.orders set dispatched_at = now(), handed_over_at = coalesce(handed_over_at, now()) where id = v_order.id;
  perform public.refresh_restaurant_order_ready(v_order.id);
end;
$$;

-- The guest has the food (marks it out for delivery too, when that was skipped).
create or replace function public.mark_delivered(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.orders;
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.order_type <> 'delivery' then
    raise exception 'Only a delivery can be delivered' using hint = 'invalid';
  end if;
  if v_order.status = 'cancelled' then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if v_order.delivered_at is not null then
    return;
  end if;
  if v_order.dispatched_at is null then
    perform public.dispatch_order(v_order.id);
  end if;
  update public.orders set delivered_at = now() where id = v_order.id;
end;
$$;

-- Refused at the door: cancelled with the reason, the cooked food written off,
-- packed goods back to stock. Food that was cooked needs orders.void (like
-- cancel_order); a bill already posted needs sales.cancel.
create or replace function public.refuse_delivery(p_order_id uuid, p_reason text)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_order public.orders;
  v_reason text;
  v_cooked integer;
  v_value bigint;
begin
  v_order := public.lock_restaurant_order(p_order_id, array['orders.take']);
  if v_order.order_type <> 'delivery' then
    raise exception 'Only a delivery can be refused at the door' using hint = 'invalid';
  end if;
  if v_order.refused_at is not null then
    return jsonb_build_object('written_off_paise', coalesce(v_order.written_off_paise, 0));
  end if;
  if v_order.status = 'cancelled' then
    raise exception 'This order is closed' using hint = 'order_closed';
  end if;
  if v_order.rider_handover_id is not null then
    raise exception 'The rider has already handed over the money for this order' using hint = 'handed_over';
  end if;
  select count(*) into v_cooked from public.order_items
  where order_id = v_order.id and status in ('sent', 'preparing', 'ready', 'served') and not is_shelf;
  if v_cooked > 0 and not public.has_perm(v_order.business_id, 'orders.void') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_reason := public.restaurant_reason(p_reason);

  v_value := public.close_order_cancelled(
    v_order.id, 'Refused at door: ' || v_reason, true,
    format('Refused at door · Order #%s: %s', v_order.order_no, v_reason), false);
  update public.orders
  set refused_at = now(), dispatched_at = coalesce(dispatched_at, now())
  where id = v_order.id;

  perform public.write_audit(v_order.business_id, v_user, 'order.refused_at_door', 'orders', v_order.id,
    jsonb_build_object('status', v_order.status),
    jsonb_build_object('order_no', v_order.order_no, 'reason', v_reason, 'rider_id', v_order.rider_id,
                       'written_off_paise', v_value));
  return jsonb_build_object('written_off_paise', v_value);
end;
$$;

-- The rider hands over the money for his orders. Every order must be his, at
-- this outlet, delivered and paid (or refused at the door), and not handed
-- over before. Expected money comes from each order's bill and collect_mode.
-- p = {client_uuid, outlet_id, rider_id, order_ids: [uuid], cash_paise, rider_upi_paise, float_paise, note?}
create or replace function public.record_rider_handover(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_outlet public.outlets;
  v_rider public.riders;
  v_existing public.rider_handovers;
  v_ids uuid[];
  v_id uuid;
  v_order public.orders;
  v_total bigint;
  v_orders_total bigint := 0;
  v_prepaid bigint := 0;
  v_cash_due bigint := 0;
  v_upi_due bigint := 0;
  v_cash numeric := nullif(p ->> 'cash_paise', '')::numeric;
  v_upi numeric := coalesce(nullif(p ->> 'rider_upi_paise', '')::numeric, 0);
  v_float numeric := coalesce(nullif(p ->> 'float_paise', '')::numeric, 0);
  v_short bigint;
  v_handover uuid;
begin
  select * into v_outlet from public.outlets where id = nullif(p ->> 'outlet_id', '')::uuid;
  if not found or not public.has_perm(v_outlet.business_id, 'day.close') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('rider_handover:' || v_client::text, 0));
  select * into v_existing from public.rider_handovers where client_uuid = v_client;
  if found then
    if v_existing.outlet_id <> v_outlet.id then
      raise exception 'Duplicate request id' using hint = 'invalid';
    end if;
    return to_jsonb(v_existing) || jsonb_build_object('duplicate', true);
  end if;

  select * into v_rider from public.riders where id = nullif(p ->> 'rider_id', '')::uuid;
  if not found or v_rider.outlet_id <> v_outlet.id then
    raise exception 'Rider not found at this outlet' using hint = 'invalid';
  end if;
  if v_cash is null or v_cash < 0 or v_cash <> trunc(v_cash) or v_cash > 10000000000
     or v_upi < 0 or v_upi <> trunc(v_upi) or v_upi > 10000000000
     or v_float < 0 or v_float <> trunc(v_float) or v_float > 10000000 then
    raise exception 'Enter the cash and UPI received in rupees' using hint = 'invalid';
  end if;
  if jsonb_typeof(p -> 'order_ids') is distinct from 'array' or jsonb_array_length(p -> 'order_ids') > 200 then
    raise exception 'Pick the orders he delivered' using hint = 'invalid';
  end if;
  select coalesce(array_agg(distinct x::uuid order by x::uuid), '{}') into v_ids
  from jsonb_array_elements_text(p -> 'order_ids') x;
  if cardinality(v_ids) = 0 and v_cash = 0 and v_upi = 0 and v_float = 0 then
    raise exception 'Nothing to hand over' using hint = 'invalid';
  end if;

  -- Locked in id order, so two tills never deadlock.
  foreach v_id in array v_ids loop
    select o.* into v_order from public.orders o where o.id = v_id for update;
    if not found or v_order.outlet_id <> v_outlet.id or v_order.rider_id is distinct from v_rider.id
       or v_order.order_type <> 'delivery' then
      raise exception 'An order is not one of % deliveries here', v_rider.name using hint = 'invalid';
    end if;
    if v_order.rider_handover_id is not null then
      raise exception 'Order #% has already been handed over', v_order.order_no using hint = 'handed_over';
    end if;
    if v_order.refused_at is null and (v_order.status <> 'settled' or v_order.dispatched_at is null) then
      raise exception 'Order #% is not delivered and paid yet', v_order.order_no using hint = 'not_paid';
    end if;
    select coalesce(sum(s.total_paise), 0) into v_total
    from public.order_bills b join public.sales_invoices s on s.id = b.invoice_id
    where b.order_id = v_order.id and s.status = 'posted';
    v_orders_total := v_orders_total + v_total;
    if coalesce(v_order.collect_mode, 'cash') = 'cash' then
      v_cash_due := v_cash_due + v_total;
    elsif v_order.collect_mode = 'rider_upi' then
      v_upi_due := v_upi_due + v_total;
    else
      v_prepaid := v_prepaid + v_total;
    end if;
  end loop;

  v_short := (v_cash_due + v_float::bigint + v_upi_due) - (v_cash::bigint + v_upi::bigint);
  insert into public.rider_handovers (
    business_id, outlet_id, rider_id, order_count, orders_total_paise, prepaid_paise,
    expected_cash_paise, expected_rider_upi_paise, cash_paise, float_paise, rider_upi_paise, short_paise,
    note, client_uuid, created_by
  ) values (
    v_outlet.business_id, v_outlet.id, v_rider.id, cardinality(v_ids), v_orders_total, v_prepaid,
    v_cash_due, v_upi_due, v_cash::bigint, v_float::bigint, v_upi::bigint, v_short,
    nullif(trim(coalesce(p ->> 'note', '')), ''), v_client, v_user
  ) returning id into v_handover;

  update public.orders set rider_handover_id = v_handover where id = any (v_ids);

  perform public.write_audit(v_outlet.business_id, v_user, 'day.rider_handover', 'rider_handovers', v_handover, null,
    jsonb_build_object('rider', v_rider.name, 'orders', cardinality(v_ids), 'expected_cash_paise', v_cash_due,
                       'expected_rider_upi_paise', v_upi_due, 'cash_paise', v_cash::bigint,
                       'rider_upi_paise', v_upi::bigint, 'float_paise', v_float::bigint, 'short_paise', v_short));
  return (select to_jsonb(h) from public.rider_handovers h where h.id = v_handover) || jsonb_build_object('duplicate', false);
end;
$$;

revoke execute on function public.set_delivery_charge(uuid, bigint) from public, anon, authenticated;
revoke execute on function public.update_order_delivery(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.dispatch_order(uuid) from public, anon, authenticated;
revoke execute on function public.mark_delivered(uuid) from public, anon, authenticated;
revoke execute on function public.refuse_delivery(uuid, text) from public, anon, authenticated;
revoke execute on function public.record_rider_handover(jsonb) from public, anon, authenticated;
grant execute on function public.set_delivery_charge(uuid, bigint) to authenticated;
grant execute on function public.update_order_delivery(uuid, jsonb) to authenticated;
grant execute on function public.dispatch_order(uuid) to authenticated;
grant execute on function public.mark_delivered(uuid) to authenticated;
grant execute on function public.refuse_delivery(uuid, text) to authenticated;
grant execute on function public.record_rider_handover(jsonb) to authenticated;

-- ── Row Level Security and privileges ───────────────────────────────────────

alter table public.riders          enable row level security;
alter table public.rider_handovers enable row level security;

-- Riders: members of the outlet read them (to assign one); day.close adds and changes them.
create policy riders_select on public.riders for select to authenticated
  using (public.is_member(business_id) and public.can_access_outlet(outlet_id));
create policy riders_insert on public.riders for insert to authenticated
  with check (public.has_perm(business_id, 'day.close') and public.can_access_outlet(outlet_id));
create policy riders_update on public.riders for update to authenticated
  using (public.has_perm(business_id, 'day.close') and public.can_access_outlet(outlet_id))
  with check (public.has_perm(business_id, 'day.close') and public.can_access_outlet(outlet_id));

-- Hand-overs: read by whoever counts cash or reads reports, at their outlets; written only by record_rider_handover.
create policy rider_handovers_select on public.rider_handovers for select to authenticated
  using ((public.has_perm(business_id, 'day.close') or public.has_perm(business_id, 'reports.view'))
         and public.can_access_outlet(outlet_id));

revoke all on public.riders, public.rider_handovers from public, anon, authenticated;
grant select, insert, update on public.riders to authenticated;
grant select on public.rider_handovers to authenticated;
grant all on public.riders, public.rider_handovers to service_role;
