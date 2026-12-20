-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 2 refunds: "hand over at outlet B" on a bill line
-- ════════════════════════════════════════════════════════════════════════════
-- D14: the customer exchanges at outlet A, but the new size is only at outlet B
-- and is collected there tomorrow. Before, billing at A took A to −1 while B
-- still showed 2.
--
-- A bill line may carry meta.handover_outlet_id (the line meta seam,
-- 20261221000000): the piece is handed over at that outlet of the same business.
-- As the line is saved (before post_sales_invoice takes it out of the bill's
-- outlet) it is moved from B to A (transfer_out at B, transfer_in at A, both
-- pointing at the bill), so the sale leaves A where it was and B one less: the
-- pair is no longer on B's shelf for anyone else. B's stock is checked like any
-- sale (assert_stock_available). Cancelling the bill puts it back at B.
--
-- The one-screen exchange sends it today; the POS can send the same key.
-- (Stock builder: if your "reserve / hand over at another outlet" uses its own
-- key, keep one of the two triggers.)
--
-- Additive: two triggers and their functions. Lines without the key are untouched.

create or replace function public.handover_line_stock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv public.sales_invoices;
  v_from public.outlets;
  v_to public.outlets;
  v_product public.products;
  v_qty numeric;
begin
  if jsonb_typeof(new.meta) <> 'object'
     or coalesce(new.meta ->> 'handover_outlet_id', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
     or new.product_id is null then
    return null;
  end if;
  select * into v_inv from public.sales_invoices where id = new.invoice_id;
  select * into v_from from public.outlets
  where id = (new.meta ->> 'handover_outlet_id')::uuid and business_id = new.business_id;
  if v_from.id is null then
    raise exception 'The outlet to hand over at is not one of yours' using hint = 'invalid';
  end if;
  if v_from.id = v_inv.outlet_id then
    return null;
  end if;
  if not v_from.is_active then
    raise exception '% is closed, so nothing can be handed over there', v_from.name using hint = 'invalid';
  end if;
  select * into v_product from public.products where id = new.product_id;
  if not coalesce(v_product.track_inventory, false) then
    return null;
  end if;
  select * into v_to from public.outlets where id = v_inv.outlet_id;
  v_qty := round(new.quantity * coalesce(nullif(new.unit_factor, 0), 1), 3);

  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  values (new.business_id, v_from.id, new.product_id, -v_qty, 'transfer_out', 'sales_invoices', v_inv.id,
          format('Handed over at %s for bill %s (%s)', v_from.name, v_inv.invoice_number, v_to.name), v_inv.created_by),
         (new.business_id, v_to.id, new.product_id, v_qty, 'transfer_in', 'sales_invoices', v_inv.id,
          format('Bill %s handed over at %s', v_inv.invoice_number, v_from.name), v_inv.created_by);
  perform public.assert_stock_available(new.business_id, v_from.id, new.product_id);
  return null;
end;
$$;

revoke execute on function public.handover_line_stock() from public, anon, authenticated;

drop trigger if exists sales_invoice_items_handover on public.sales_invoice_items;
create trigger sales_invoice_items_handover after insert on public.sales_invoice_items
  for each row when (new.meta is not null and new.meta ? 'handover_outlet_id')
  execute function public.handover_line_stock();

-- A cancelled bill: its sale comes back to A (sale_cancel); the hand-over goes back
-- the other way, so the piece is on B's shelf again.
create or replace function public.handover_cancel_stock()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  r record;
begin
  for r in
    select m.outlet_id, m.product_id, m.quantity_delta, m.movement_type
    from public.stock_movements m
    where m.source_table = 'sales_invoices' and m.source_id = new.id
      and m.movement_type in ('transfer_out', 'transfer_in')
      and m.note not like 'Cancelled%'
  loop
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    values (new.business_id, r.outlet_id, r.product_id, -r.quantity_delta,
            case when r.movement_type = 'transfer_out' then 'transfer_in' else 'transfer_out' end,
            'sales_invoices', new.id, 'Cancelled hand-over: bill ' || new.invoice_number || ' cancelled', new.cancelled_by);
  end loop;
  return null;
end;
$$;

revoke execute on function public.handover_cancel_stock() from public, anon, authenticated;

drop trigger if exists sales_invoices_handover_cancel on public.sales_invoices;
create trigger sales_invoices_handover_cancel after update of status on public.sales_invoices
  for each row when (new.status = 'cancelled' and old.status <> 'cancelled')
  execute function public.handover_cancel_stock();
