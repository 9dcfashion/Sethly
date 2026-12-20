-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 stock 4/6 · Other outlets' stock at billing; kept at the other
-- outlet and handed over there
-- ════════════════════════════════════════════════════════════════════════════
-- D14. At outlet A the POS showed the shoe "Out of stock" while outlet B had 2,
-- and billing it at A took A to −1.
--
-- 1. outlet_stock_elsewhere(business, product_ids): stock of these products at
--    every active outlet of the business (and how much of it is set aside for
--    customers billed elsewhere, already out of that stock), for anyone who can
--    bill or see stock — a cashier at A may not work at B but must be able to
--    say "B has 2". Only quantities and outlet names.
-- 2. A bill line may say the goods are handed over at another outlet:
--    items[i].meta.handover_outlet_id = B — the SAME key and trigger name
--    (sales_invoice_items_handover, sales_invoices_handover_cancel) as the
--    refunds builder's exchange screen (20261221030100_handover_outlet.sql), so
--    after merging there is one trigger: this one (it runs later and replaces it,
--    with the same stock effect). As the line is saved:
--      * the piece moves B → A (transfer_out at B, transfer_in at A), before the
--        sale takes it out of A: A never goes negative and B has one less, so
--        nobody else at B can sell it. B's stock is checked like a sale
--        (assert_stock_available: refused when the shop blocks negative stock);
--      * it is noted as KEPT at B for this customer (stock_reservations): B sees
--        it under "Kept here for customers billed at another outlet" and taps
--        "Handed over" when the customer collects (hand_over_reservation: no
--        stock change, the record of who handed it over and when).
--    A manager can release a kept piece (given at A after all: it goes back to
--    B's shelf, A gives its own). Cancelling the bill puts it back on B's shelf.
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
-- Key and trigger name shared with the refunds builder's exchange screen
-- (20261221030100_handover_outlet.sql): this replaces that trigger, same stock effect.
create or replace function public.reserve_on_sale()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_raw text := coalesce(new.meta ->> 'handover_outlet_id', '');
  v_inv record;
  v_at public.outlets;
  v_billed public.outlets;
  v_product public.products;
  v_qty numeric;
  v_res uuid;
begin
  if jsonb_typeof(new.meta) <> 'object' or v_raw = '' or new.product_id is null then
    return null;
  end if;
  if v_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Line %: the outlet to hand over at is not valid', new.line_no using hint = 'invalid';
  end if;
  select s.id, s.business_id, s.outlet_id, s.invoice_number, s.status, s.source, s.created_by, s.customer_name, s.customer_phone
  into v_inv from public.sales_invoices s where s.id = new.invoice_id;
  if not found or v_inv.status <> 'posted' or (v_raw::uuid) = v_inv.outlet_id then
    return null;
  end if;
  select * into v_at from public.outlets where id = v_raw::uuid and business_id = new.business_id;
  if not found then
    raise exception 'The outlet to hand over at is not one of yours' using hint = 'invalid';
  end if;
  if not v_at.is_active then
    raise exception '% is closed, so nothing can be handed over there', v_at.name using hint = 'invalid';
  end if;
  select * into v_product from public.products where id = new.product_id;
  if not found or not coalesce(v_product.track_inventory, false) then
    return null;
  end if;
  select * into v_billed from public.outlets where id = v_inv.outlet_id;
  v_qty := round(new.quantity * coalesce(nullif(new.unit_factor, 0), 1), 3);

  insert into public.stock_reservations (business_id, product_id, outlet_id, billed_outlet_id, product_name, outlet_name,
                                         billed_outlet_name, quantity, unit_code, sales_invoice_id, sales_invoice_item_id,
                                         invoice_number, customer_name, customer_phone, created_by)
  values (new.business_id, v_product.id, v_at.id, v_billed.id, v_product.name, v_at.name, v_billed.name, v_qty,
          v_product.unit_code, v_inv.id, new.id, v_inv.invoice_number, v_inv.customer_name, v_inv.customer_phone, v_inv.created_by)
  returning id into v_res;

  -- B → A before the sale takes it out of A: A stays where it was, B has one less.
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  values (new.business_id, v_at.id, v_product.id, -v_qty, 'transfer_out', 'stock_reservations', v_res,
          left(format('Kept for bill %s (%s): hand over here', v_inv.invoice_number, v_billed.name), 300), v_inv.created_by),
         (new.business_id, v_billed.id, v_product.id, v_qty, 'transfer_in', 'stock_reservations', v_res,
          left(format('Bill %s: handed over at %s', v_inv.invoice_number, v_at.name), 300), v_inv.created_by);
  -- An offline bill is already printed and handed over: never refused at sync.
  if v_inv.source is distinct from 'pos_offline' then
    perform public.assert_stock_available(new.business_id, v_at.id, v_product.id);
  end if;
  return null;
end;
$$;
revoke execute on function public.reserve_on_sale() from public, anon, authenticated;
drop trigger if exists sales_invoice_items_handover on public.sales_invoice_items;
create trigger sales_invoice_items_handover after insert on public.sales_invoice_items
  for each row when (new.meta is not null and new.meta ? 'handover_outlet_id')
  execute function public.reserve_on_sale();

-- Handed over to the customer at the outlet that kept it: the record of who and when
-- (the stock already left that outlet when the bill was made).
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

-- Release a kept item: the customer takes it at the billing outlet after all
-- (back on B's shelf, A gives its own), or it is not wanted. Only by a manager.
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
  values (v_res.business_id, v_res.outlet_id, v_res.product_id, v_res.quantity, 'transfer_in', 'stock_reservations', v_res.id,
          left(format('No longer kept for bill %s (%s)', coalesce(v_res.invoice_number, ''), v_reason), 300), v_user),
         (v_res.business_id, v_res.billed_outlet_id, v_res.product_id, -v_res.quantity, 'transfer_out', 'stock_reservations',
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

-- A cancelled bill: its sale comes back to A (sale_cancel); the piece moves back to B's
-- shelf, and what was still kept is released.
create or replace function public.reservations_on_invoice_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_res public.stock_reservations;
begin
  for v_res in select * from public.stock_reservations
               where sales_invoice_id = new.id and status in ('kept', 'handed_over') for update loop
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    values (v_res.business_id, v_res.billed_outlet_id, v_res.product_id, -v_res.quantity, 'transfer_out', 'stock_reservations',
            v_res.id, left(format('Cancelled %s: back to %s', coalesce(new.invoice_number, ''), v_res.outlet_name), 300), new.cancelled_by),
           (v_res.business_id, v_res.outlet_id, v_res.product_id, v_res.quantity, 'transfer_in', 'stock_reservations',
            v_res.id, left(format('Cancelled %s: back on the shelf', coalesce(new.invoice_number, '')), 300), new.cancelled_by);
    if v_res.status = 'kept' then
      update public.stock_reservations
      set status = 'released', released_at = now(), released_by = new.cancelled_by, release_reason = 'Bill cancelled'
      where id = v_res.id;
    end if;
  end loop;
  return null;
end;
$$;
revoke execute on function public.reservations_on_invoice_cancel() from public, anon, authenticated;
drop trigger if exists sales_invoices_handover_cancel on public.sales_invoices;
create trigger sales_invoices_handover_cancel after update of status on public.sales_invoices
  for each row when (old.status = 'posted' and new.status = 'cancelled')
  execute function public.reservations_on_invoice_cancel();
