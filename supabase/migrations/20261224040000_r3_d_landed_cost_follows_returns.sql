-- Run 3, group d (D27): courier / freight spread on a bill stays on the goods that are kept.
--
-- add_landed_cost spreads the charge over the goods kept at that moment. When a line is sent back in
-- full afterwards (the short-expiry Calcium, entered after the courier), its share left with it and
-- the kept goods were under-costed (Dolo ₹21.45 instead of ₹21.62). Now, when the product costs of a
-- bill are worked out, the share of a line with nothing kept moves to the kept lines of the same
-- charge, in proportion to their own shares (= their value when it was spread). A line partly sent
-- back keeps its whole share on what is left (the 4 leaking bottles: ₹127.30 for the 8 kept), as before.
--
-- Same function, same signature; only the "net" of each line changes. purchase_landed_cost_lines is
-- not touched (it stays immutable), so cancelling the return puts everything back by itself.

create or replace function public.refresh_purchase_costs(p_bill_id uuid, p_actor uuid, p_force boolean)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_bill public.purchase_bills;
  v_line record;
begin
  select * into v_bill from public.purchase_bills where id = p_bill_id;
  if not found or v_bill.status <> 'posted' then
    return;
  end if;
  for v_line in
    with lines as (
      select i.id, i.product_id, i.line_no,
             i.taxable_paise * (i.quantity - i.short_quantity) / i.quantity
               - coalesce((select sum(ri.taxable_paise) from public.purchase_return_items ri
                           join public.purchase_returns r on r.id = ri.return_id
                           where ri.purchase_bill_item_id = i.id and r.status = 'posted' and r.kind in ('return', 'rate')), 0) as goods,
             (i.quantity - i.short_quantity + i.free_quantity
               - coalesce((select sum(ri.quantity) from public.purchase_return_items ri
                           join public.purchase_returns r on r.id = ri.return_id
                           where ri.purchase_bill_item_id = i.id and r.status = 'posted' and r.kind = 'return'), 0))
               * coalesce(i.unit_factor, 1) as units
      from public.purchase_bill_items i
      where i.purchase_bill_id = p_bill_id and i.product_id is not null
    ),
    shares as (
      select ll.landed_cost_id, ll.purchase_bill_item_id as item_id, ll.share_paise::numeric as share, l.units
      from public.purchase_landed_cost_lines ll
      join public.purchase_landed_costs lc on lc.id = ll.landed_cost_id and lc.status = 'posted'
      join lines l on l.id = ll.purchase_bill_item_id
    ),
    per_cost as (
      select landed_cost_id,
             coalesce(sum(share) filter (where units <= 0), 0) as orphan,
             coalesce(sum(share) filter (where units > 0), 0) as kept
      from shares
      group by landed_cost_id
    ),
    landed as (
      select s.item_id,
             sum(s.share + case when s.units > 0 and pc.kept > 0 then pc.orphan * s.share / pc.kept else 0 end) as landed
      from shares s
      join per_cost pc on pc.landed_cost_id = s.landed_cost_id
      group by s.item_id
    )
    select l.id, l.product_id, l.goods + coalesce(ld.landed, 0) as net, l.units
    from lines l
    left join landed ld on ld.item_id = l.id
    order by l.line_no
  loop
    if v_line.units <= 0 or v_line.net < 0 then
      continue;
    end if;
    if not p_force and exists (
      select 1 from public.purchase_bill_items i2
      join public.purchase_bills b2 on b2.id = i2.purchase_bill_id
      where i2.product_id = v_line.product_id and b2.status = 'posted' and b2.id <> v_bill.id
        and b2.posted_at > v_bill.posted_at
    ) then
      continue;
    end if;
    insert into public.product_costs as pc (product_id, business_id, purchase_price_paise, updated_by)
    values (v_line.product_id, v_bill.business_id, round(v_line.net / v_line.units)::bigint, p_actor)
    on conflict (product_id) do update
      set purchase_price_paise = excluded.purchase_price_paise, updated_by = excluded.updated_by;
  end loop;
end;
$$;
revoke execute on function public.refresh_purchase_costs(uuid, uuid, boolean) from public, anon, authenticated;
