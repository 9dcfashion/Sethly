-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 stock 4/6 · Other outlets' stock at billing; kept at the other
-- outlet and handed over there
-- ════════════════════════════════════════════════════════════════════════════
-- D14. At outlet A the POS showed the shoe "Out of stock" while outlet B had 2,
-- and billing it at A took A to −1.
--
-- 1. outlet_stock_elsewhere(business, product_ids): stock of these products at
--    every active outlet of the business (with what is already kept for bills),
--    for anyone who can bill or see stock — a cashier at A may not work at B
--    but must be able to say "B has 2". Only quantities and outlet names.
--    FOR THE REFUNDS BUILDER (exchange screen): call this the same way.
-- 2. A bill line may say the goods are handed over at another outlet:
--    items[i].meta.fulfil_outlet_id = B. An AFTER INSERT trigger on
--    sales_invoice_items then
--      * puts the quantity back at A at once (the sale took it from A), so A
--        never goes negative, and
--      * keeps it at B (stock_reservations, 'kept'): B's stock does not change
--        yet, but the POS at B shows it as kept, not free to sell.
--    hand_over_reservation() at B (one tap when the customer collects) takes it
--    out of B's stock. Cancelling the bill releases what is still kept.
--    Movements use transfer_out / transfer_in with source 'stock_reservations',
--    so the day sheet shows them as transfers and the ledger adds up.
-- Additive: one table, functions and triggers.

create table public.stock_reservations (
  id                     uuid primary key default gen_random_uuid(),
  business_id            uuid not null references public.businesses (id) on delete cascade,
  product_id             uuid not null references public.products (id) on delete restrict,
  -- Where the goods are (B) and where the bill was made (A).
  outlet_id              uuid not null references public.outlets (id) on delete restrict,
  billed_outlet_id       uuid not null references public.outlets (id) on delete restrict,
  product_name           text not null,
  outlet_name            text not null,
  billed_outlet_name     text not null,
  -- In the product's own unit.
  quantity               numeric(12,3) not null check (quantity > 0),
  unit_code              text not null,
  sales_invoice_id       uuid references public.sales_invoices (id) on delete restrict,
  sales_invoice_item_id  uuid unique references public.sales_invoice_items (id) on delete restrict,
  invoice_number         text,
  customer_name          text,
  customer_phone         text,
  status                 text not null default 'kept' check (status in ('kept', 'handed_over', 'released')),
  handed_over_at         timestamptz,
  handed_over_by         uuid references auth.users (id) on delete set null,
  released_at            timestamptz,
  released_by            uuid references auth.users (id) on delete set null,
  release_reason         text check (release_reason is null or length(release_reason) <= 200),
  created_by             uuid references auth.users (id) on delete set null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now(),
  constraint stock_reservations_two_outlets check (outlet_id <> billed_outlet_id)
);
create index stock_reservations_outlet_idx on public.stock_reservations (outlet_id, status);
create index stock_reservations_billed_idx on public.stock_reservations (billed_outlet_id);
create index stock_reservations_business_idx on public.stock_reservations (business_id, created_at desc);
create index stock_reservations_product_idx on public.stock_reservations (product_id) where status = 'kept';
create index stock_reservations_invoice_idx on public.stock_reservations (sales_invoice_id);
create index stock_reservations_handed_over_by_idx on public.stock_reservations (handed_over_by);
create index stock_reservations_released_by_idx on public.stock_reservations (released_by);
create trigger stock_reservations_set_updated_at before update on public.stock_reservations
  for each row execute function public.set_updated_at();

-- Only the status moves on, once: kept → handed_over or released.
create or replace function public.guard_stock_reservations()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_mutable text[] := array['status', 'handed_over_at', 'handed_over_by', 'released_at', 'released_by', 'release_reason', 'updated_at'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'A kept item cannot be deleted';
    end if;
    return old;
  end if;
  if old.status <> 'kept' then
    raise exception 'This item was already handed over or released';
  end if;
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception 'A kept item cannot be edited';
  end if;
  return new;
end;
$$;
create trigger stock_reservations_guard before update or delete on public.stock_reservations
  for each row execute function public.guard_stock_reservations();
revoke execute on function public.guard_stock_reservations() from public, anon, authenticated;

alter table public.stock_reservations enable row level security;
-- Seen at either outlet by anyone who bills or sees stock there.
create policy stock_reservations_select on public.stock_reservations for select to authenticated
  using ((public.has_perm(business_id, 'inventory.view') or public.has_perm(business_id, 'sales.create'))
         and (public.can_access_outlet(outlet_id) or public.can_access_outlet(billed_outlet_id)));
revoke all on public.stock_reservations from public, anon, authenticated;
grant select on public.stock_reservations to authenticated;
grant all on public.stock_reservations to service_role;

-- ── Stock at the other outlets ──────────────────────────────────────────────
create or replace function public.outlet_stock_elsewhere(p_business_id uuid, p_product_ids uuid[])
returns table (product_id uuid, outlet_id uuid, outlet_name text, quantity numeric, kept numeric)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not (public.has_perm(p_business_id, 'sales.create') or public.has_perm(p_business_id, 'inventory.view')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_product_ids is null or cardinality(p_product_ids) = 0 then
    return;
  end if;
  if cardinality(p_product_ids) > 500 then
    raise exception 'Ask for at most 500 items at a time' using hint = 'invalid';
  end if;
  return query
  select sl.product_id, o.id, o.name, sl.quantity,
         coalesce((select sum(r.quantity) from public.stock_reservations r
                   where r.outlet_id = o.id and r.product_id = sl.product_id and r.status = 'kept'), 0)::numeric
  from public.stock_levels sl
  join public.outlets o on o.id = sl.outlet_id
  join public.products p on p.id = sl.product_id
  where sl.business_id = p_business_id and o.business_id = p_business_id and o.is_active
    and p.business_id = p_business_id and p.track_inventory
    and sl.product_id = any (p_product_ids)
  order by sl.product_id, o.name;
end;
$$;
revoke execute on function public.outlet_stock_elsewhere(uuid, uuid[]) from public, anon, authenticated;
grant execute on function public.outlet_stock_elsewhere(uuid, uuid[]) to authenticated;

-- ── A bill line handed over at another outlet ───────────────────────────────
create or replace function public.reserve_on_sale()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_raw text := coalesce(new.meta ->> 'fulfil_outlet_id', '');
  v_inv record;
  v_at public.outlets;
  v_billed public.outlets;
  v_product public.products;
  v_qty numeric;
  v_res uuid;
begin
  if v_raw = '' then
    return new;
  end if;
  if v_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Line %: the outlet to hand over at is not valid', new.line_no using hint = 'invalid';
  end if;
  select s.id, s.business_id, s.outlet_id, s.invoice_number, s.status, s.created_by, s.customer_name, s.customer_phone
  into v_inv from public.sales_invoices s where s.id = new.invoice_id;
  if not found or v_inv.status <> 'posted' then
    return new;
  end if;
  if (v_raw::uuid) = v_inv.outlet_id then
    return new;
  end if;
  select * into v_at from public.outlets where id = v_raw::uuid;
  if not found or v_at.business_id <> new.business_id or not v_at.is_active then
    raise exception 'Line % (%): that outlet is not one of yours', new.line_no, new.description using hint = 'invalid';
  end if;
  select * into v_product from public.products where id = new.product_id;
  if not found or not v_product.track_inventory then
    raise exception '"%" has no stock to keep at %', new.description, v_at.name using hint = 'not_tracked';
  end if;
  select * into v_billed from public.outlets where id = v_inv.outlet_id;
  v_qty := round(new.quantity * coalesce(new.unit_factor, 1), 3);

  insert into public.stock_reservations (business_id, product_id, outlet_id, billed_outlet_id, product_name, outlet_name,
                                         billed_outlet_name, quantity, unit_code, sales_invoice_id, sales_invoice_item_id,
                                         invoice_number, customer_name, customer_phone, created_by)
  values (new.business_id, v_product.id, v_at.id, v_billed.id, v_product.name, v_at.name, v_billed.name, v_qty,
          v_product.unit_code, v_inv.id, new.id, v_inv.invoice_number, v_inv.customer_name, v_inv.customer_phone, v_inv.created_by)
  returning id into v_res;

  -- The sale took it from A; it will leave B instead.
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  values (new.business_id, v_billed.id, v_product.id, v_qty, 'transfer_in', 'stock_reservations', v_res,
          left(format('Bill %s: handed over at %s', v_inv.invoice_number, v_at.name), 300), v_inv.created_by);
  return new;
end;
$$;
revoke execute on function public.reserve_on_sale() from public, anon, authenticated;
create trigger sales_invoice_items_reserve after insert on public.sales_invoice_items
  for each row when (new.meta is not null and new.product_id is not null) execute function public.reserve_on_sale();

-- Handed over to the customer at the outlet that kept it.
create or replace function public.hand_over_reservation(p_reservation_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_res public.stock_reservations;
begin
  select * into v_res from public.stock_reservations where id = p_reservation_id;
  if not found or not public.can_access_outlet(v_res.outlet_id)
     or not (public.has_perm(v_res.business_id, 'sales.create') or public.has_perm(v_res.business_id, 'inventory.adjust')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_res from public.stock_reservations where id = p_reservation_id for update;
  if v_res.status <> 'kept' then
    raise exception 'This was already handed over or released' using hint = 'not_kept';
  end if;
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  values (v_res.business_id, v_res.outlet_id, v_res.product_id, -v_res.quantity, 'transfer_out', 'stock_reservations', v_res.id,
          left(format('Handed over for bill %s (%s)', coalesce(v_res.invoice_number, ''), v_res.billed_outlet_name), 300), v_user);
  perform public.transfer_stock_check(v_res.business_id, v_res.outlet_id, v_res.product_id, v_res.quantity);
  update public.stock_reservations set status = 'handed_over', handed_over_at = now(), handed_over_by = v_user
  where id = v_res.id;
  perform public.write_audit(v_res.business_id, v_user, 'stock.reservation_handed_over', 'stock_reservations', v_res.id,
    jsonb_build_object('status', 'kept'),
    jsonb_build_object('status', 'handed_over', 'product', v_res.product_name, 'quantity', v_res.quantity,
                       'outlet', v_res.outlet_name, 'invoice_number', v_res.invoice_number));
end;
$$;
revoke execute on function public.hand_over_reservation(uuid) from public, anon, authenticated;
grant execute on function public.hand_over_reservation(uuid) to authenticated;

-- Release a kept item: the customer will take it at the billing outlet after all
-- (A gives it from its own stock), or it is not wanted. Only by a manager.
create or replace function public.release_reservation(p_reservation_id uuid, p_reason text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_res public.stock_reservations;
  v_reason text := trim(coalesce(p_reason, ''));
begin
  select * into v_res from public.stock_reservations where id = p_reservation_id;
  if not found or not public.has_perm(v_res.business_id, 'inventory.adjust')
     or not (public.can_access_outlet(v_res.outlet_id) or public.can_access_outlet(v_res.billed_outlet_id)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_res from public.stock_reservations where id = p_reservation_id for update;
  if v_res.status <> 'kept' then
    raise exception 'This was already handed over or released' using hint = 'not_kept';
  end if;
  if length(v_reason) < 3 or length(v_reason) > 200 then
    raise exception 'Give a reason (3 to 200 letters)' using hint = 'reason_required';
  end if;
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  values (v_res.business_id, v_res.billed_outlet_id, v_res.product_id, -v_res.quantity, 'transfer_out', 'stock_reservations',
          v_res.id, left(format('Bill %s: given at %s after all (%s)', coalesce(v_res.invoice_number, ''), v_res.billed_outlet_name, v_reason), 300),
          v_user);
  update public.stock_reservations set status = 'released', released_at = now(), released_by = v_user, release_reason = v_reason
  where id = v_res.id;
  perform public.write_audit(v_res.business_id, v_user, 'stock.reservation_released', 'stock_reservations', v_res.id,
    jsonb_build_object('status', 'kept'),
    jsonb_build_object('status', 'released', 'reason', v_reason, 'product', v_res.product_name, 'quantity', v_res.quantity));
end;
$$;
revoke execute on function public.release_reservation(uuid, text) from public, anon, authenticated;
grant execute on function public.release_reservation(uuid, text) to authenticated;

-- A cancelled bill releases what is still kept for it (the cancel already put the sale back at A).
create or replace function public.reservations_on_invoice_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_res public.stock_reservations;
begin
  for v_res in select * from public.stock_reservations where sales_invoice_id = new.id and status = 'kept' for update loop
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    values (v_res.business_id, v_res.billed_outlet_id, v_res.product_id, -v_res.quantity, 'transfer_out', 'stock_reservations',
            v_res.id, left(format('Cancelled %s: no longer kept at %s', coalesce(new.invoice_number, ''), v_res.outlet_name), 300),
            new.cancelled_by);
    update public.stock_reservations
    set status = 'released', released_at = now(), released_by = new.cancelled_by, release_reason = 'Bill cancelled'
    where id = v_res.id;
  end loop;
  return new;
end;
$$;
revoke execute on function public.reservations_on_invoice_cancel() from public, anon, authenticated;
create trigger sales_invoices_reservations_cancel after update of status on public.sales_invoices
  for each row when (old.status = 'posted' and new.status = 'cancelled')
  execute function public.reservations_on_invoice_cancel();
