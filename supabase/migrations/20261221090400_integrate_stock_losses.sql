-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 integration (5/5): stock losses reach the Damaged bin and GSTR-3B once
-- ════════════════════════════════════════════════════════════════════════════
--   * Channels: an app return that came back damaged wrote no stock movement, so it never
--     reached the stock builder's Damaged bin. refund_channel_bill now writes the return and
--     its write-off at once (sale_return + 'adjustment' / 'damage' from the credit note, so
--     sellable stock is unchanged), like the refunds screens: the bin trigger
--     (stock_movements_damaged_return_bin) files it in the Damaged bin.
--   * Month-end ITC: GSTR-3B reads gst's itc_split (one source). stock_write_off_itc is
--     the list on the write-offs page, not added to 3B. itc_split_items now counts as
--     written off every loss that list shows: damage / theft / recount adjustments from
--     any screen (not only counts) and goods lost on the way on a challan, so each lost
--     piece's ITC is reversed once.
-- Re-created, same signatures: refund_channel_bill (20261221080100), itc_split_items
-- (20261221010200).

-- ── 1. refund_channel_bill ──────────────────────────────────────────────────
create or replace function public.refund_channel_bill(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_inv public.sales_invoices;
  v_condition text := coalesce(nullif(p ->> 'condition', ''), 'not_returned');
  v_reason text;
  v_items jsonb;
  v_claim bigint := coalesce(nullif(p ->> 'claim_paise', '')::bigint, 0);
  v_note uuid;
  v_note_row public.credit_notes;
  v_id uuid;
begin
  select * into v_inv from public.sales_invoices where id = nullif(p ->> 'invoice_id', '')::uuid;
  if not found or not public.has_perm(v_inv.business_id, 'sales.credit_note') or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_inv.sales_channel_id is null then
    raise exception 'This bill did not come through an app or a marketplace' using hint = 'invalid';
  end if;
  if v_inv.status <> 'posted' then
    raise exception 'This bill is cancelled' using hint = 'invalid';
  end if;
  if v_condition not in ('restocked', 'damaged', 'not_returned') then
    raise exception 'Say what came back' using hint = 'invalid';
  end if;
  if v_claim < 0 or v_claim > 10000000000 then
    raise exception 'Enter the claim in rupees' using hint = 'invalid';
  end if;
  v_reason := left(coalesce(nullif(trim(p ->> 'reason'), ''),
                            format('Refunded by %s to the customer', coalesce(v_inv.channel_name, 'the app'))), 200);
  if length(v_reason) < 3 then
    raise exception 'Give a reason (at least 3 letters)' using hint = 'invalid';
  end if;

  if jsonb_typeof(p -> 'items') = 'array' and jsonb_array_length(p -> 'items') > 0 then
    v_items := p -> 'items';
  else
    select coalesce(jsonb_agg(jsonb_build_object('invoice_item_id', i.id, 'quantity', i.quantity - coalesce(r.qty, 0)) order by i.line_no), '[]'::jsonb)
    into v_items
    from public.sales_invoice_items i
    left join lateral (select sum(c.quantity) as qty from public.credit_note_items c where c.invoice_item_id = i.id) r on true
    where i.invoice_id = v_inv.id and i.quantity - coalesce(r.qty, 0) > 0;
    if jsonb_array_length(v_items) = 0 then
      raise exception 'Everything on this bill has already been returned' using hint = 'invalid';
    end if;
  end if;

  -- create_credit_note checks the permission again, numbers the note, puts goods
  -- back only when asked, and refuses more than is left on each line.
  perform set_config('sethly.channel_refund', v_inv.id::text, true);
  v_note := public.create_credit_note(v_inv.id, v_items, v_reason, v_condition = 'restocked', 'bank_transfer');
  perform set_config('sethly.channel_refund', '', true);
  select * into v_note_row from public.credit_notes where id = v_note;
  -- wave 2 (integrate): a damaged return comes back and is written off at once (sellable stock
  -- unchanged), like the refunds screens, so it lands in the Damaged bin for the claim.
  if v_condition = 'damaged' then
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    select v_inv.business_id, v_inv.outlet_id, ci.product_id, ci.quantity, 'sale_return', 'credit_notes', v_note,
           left('Return ' || v_note_row.credit_note_number || ' against ' || v_inv.invoice_number, 300), v_user
    from public.credit_note_items ci
    join public.products pr on pr.id = ci.product_id
    where ci.credit_note_id = v_note and pr.track_inventory
    order by ci.line_no;
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, reason, note, created_by)
    select v_inv.business_id, v_inv.outlet_id, ci.product_id, -ci.quantity, 'adjustment', 'credit_notes', v_note, 'damage',
           left('Damaged app return ' || v_note_row.credit_note_number, 300), v_user
    from public.credit_note_items ci
    join public.products pr on pr.id = ci.product_id
    where ci.credit_note_id = v_note and pr.track_inventory
    order by ci.line_no;
  end if;

  insert into public.channel_refunds (business_id, channel_id, invoice_id, credit_note_id, condition, claim_paise,
                                      claim_status, created_by)
  values (v_inv.business_id, v_inv.sales_channel_id, v_inv.id, v_note, v_condition, v_claim,
          case when v_claim > 0 then 'open' else 'none' end, v_user)
  returning id into v_id;

  perform public.write_audit(v_inv.business_id, v_user, 'channel.refunded_by_app', 'channel_refunds', v_id, null,
    jsonb_build_object('invoice_number', v_inv.invoice_number, 'channel', v_inv.channel_name,
                       'channel_order_ref', v_inv.channel_order_ref, 'credit_note_number', v_note_row.credit_note_number,
                       'total_paise', v_note_row.total_paise, 'condition', v_condition, 'claim_paise', v_claim));
  return jsonb_build_object('credit_note_id', v_note, 'credit_note_number', v_note_row.credit_note_number,
                            'refund_id', v_id, 'total_paise', v_note_row.total_paise);
end;
$$;

-- ── 2. itc_split_items ──────────────────────────────────────────────────────
create or replace function public.itc_split_items(
  p_business_id uuid, p_gstin text, p_outlets uuid[], p_from date, p_to date, p_carry boolean
)
returns table (
  product_id uuid, product_name text, unit_code text,
  purchased_qty numeric, itc_igst numeric, itc_cgst numeric, itc_sgst numeric, itc_cess numeric,
  opening_qty numeric, open_igst numeric, open_cgst numeric, open_sgst numeric, open_cess numeric,
  goods_qty numeric, restaurant_qty numeric, exempt_qty numeric, dishes_keep_qty numeric, dishes_reverse_qty numeric,
  made_goods_qty numeric, made_dishes_qty numeric, written_off_qty numeric, staff_meal_qty numeric,
  reverse_igst bigint, reverse_cgst bigint, reverse_sgst bigint, reverse_cess bigint,
  kept_paise bigint, written_off_paise bigint,
  held_qty numeric, held_igst numeric, held_cgst numeric, held_sgst numeric, held_cess numeric
)
language plpgsql
stable
security definer
set search_path = ''
as $$
#variable_conflict use_column
declare
  r record;
  v_u numeric; v_rev numeric; v_c0 numeric; v_c1 numeric; v_f numeric; v_w numeric;
begin
  for r in
    with bills as (
      select b.id
      from public.purchase_bills b
      join public.outlets o on o.id = b.outlet_id
      where b.business_id = p_business_id and b.status = 'posted'
        and b.vendor_invoice_date between p_from and p_to
        and coalesce(o.gstin, (select x.gstin from public.businesses x where x.id = p_business_id), '') = coalesce(p_gstin, '')
        and b.outlet_id = any (p_outlets)
    ),
    lines as (
      select pl.product_id, pl.purchase_bill_id, pl.quantity, coalesce(pl.free_quantity, 0) as free_qty,
             pl.igst_paise, pl.cgst_paise, pl.sgst_paise, pl.cess_paise
      from public.purchase_bill_items pl
      join bills b on b.id = pl.purchase_bill_id
      left join public.itc_line_tags t on t.purchase_bill_item_id = pl.id
      where pl.product_id is not null
        and coalesce((to_jsonb(pl) ->> 'itc_eligible')::boolean, true)
        and coalesce(t.tag, 'by_use') = 'by_use'
        and pl.igst_paise + pl.cgst_paise + pl.sgst_paise + pl.cess_paise > 0
    ),
    bought as (
      select l.product_id,
             sum(l.igst_paise)::numeric as igst, sum(l.cgst_paise)::numeric as cgst,
             sum(l.sgst_paise)::numeric as sgst, sum(l.cess_paise)::numeric as cess,
             -- Quantity in the product's own unit: what the bills put into stock, else the lines.
             coalesce((select sum(m.quantity_delta) from public.stock_movements m
                       where m.product_id = l.product_id and m.movement_type = 'purchase'
                         and m.source_table = 'purchase_bills'
                         and m.source_id in (select distinct l2.purchase_bill_id from lines l2 where l2.product_id = l.product_id)),
                      sum(l.quantity + l.free_qty)) as qty
      from lines l
      group by l.product_id
    ),
    carried as (
      select c.product_id, c.held_qty as qty, c.held_igst as igst, c.held_cgst as cgst, c.held_sgst as sgst, c.held_cess as cess
      from public.itc_split_items(p_business_id, p_gstin, p_outlets,
                                  (p_from - interval '1 month')::date, (p_from - interval '1 day')::date, false) c
      where p_carry and c.held_qty > 0
    ),
    prods as (
      select x.product_id from bought x
      union
      select c.product_id from carried c
    ),
    -- Sales of the product at the GSTIN's outlets, net of returns, by how each line was taxed.
    sold as (
      select i.product_id,
             case
               when (i.meta ->> 'restaurant_service') = 'true' or coalesce(i.hsn_code, '') like '99633%' then
                 case when i.gst_rate >= 12 then 'goods' else 'restaurant' end
               when i.gst_rate = 0 then 'exempt'
               else 'goods'
             end as use,
             i.quantity * coalesce(i.unit_factor, 1) as qty
      from public.sales_invoice_items i
      join public.sales_invoices s on s.id = i.invoice_id
      where s.business_id = p_business_id and s.status = 'posted'
        and s.invoice_date between p_from and p_to
        and coalesce(s.seller_gstin, '') = coalesce(p_gstin, '')
        and s.outlet_id = any (p_outlets)
        and i.product_id in (select product_id from prods)
      union all
      select i.product_id,
             case
               when (i.meta ->> 'restaurant_service') = 'true' or coalesce(i.hsn_code, '') like '99633%' then
                 case when i.gst_rate >= 12 then 'goods' else 'restaurant' end
               when i.gst_rate = 0 then 'exempt'
               else 'goods'
             end,
             -c.quantity * coalesce(i.unit_factor, 1)
      from public.credit_note_items c
      join public.credit_notes n on n.id = c.credit_note_id
      join public.sales_invoice_items i on i.id = c.invoice_item_id
      where n.business_id = p_business_id and n.credit_note_date between p_from and p_to
        and coalesce(n.seller_gstin, '') = coalesce(p_gstin, '')
        and n.outlet_id = any (p_outlets)
        and i.product_id in (select product_id from prods)
    ),
    -- Stock that left without being sold.
    moved as (
      select m.product_id,
             case
               when m.movement_type in ('consumption', 'consumption_reversal') then
                 -- Used in dishes: ITC stays only where the food is billed at 18 % (specified premises).
                 case when exists (select 1 from public.sales_invoice_items si
                                   where si.invoice_id = m.source_id and coalesce(si.hsn_code, '') like '99633%' and si.gst_rate >= 12)
                        or (select o.restaurant_gst_rate from public.outlets o where o.id = m.outlet_id) = 18
                      then 'dishes_keep' else 'dishes_reverse' end
               when m.movement_type = 'production_use' then
                 case when exists (select 1 from public.production_items pi
                                   join public.products pp on pp.id = pi.product_id
                                   where pi.entry_id = m.source_id and coalesce(pp.hsn_code, '') like '99633%')
                        and coalesce((select o.restaurant_gst_rate from public.outlets o where o.id = m.outlet_id), 5) <> 18
                      then 'made_dishes' else 'made_goods' end
               when m.movement_type = 'staff_meal' then 'staff_meal'
               else 'written_off'
             end as use,
             -m.quantity_delta as qty
      from public.stock_movements m
      where m.business_id = p_business_id
        and m.outlet_id = any (p_outlets)
        and (m.created_at at time zone 'Asia/Kolkata')::date between p_from and p_to
        and m.product_id in (select product_id from prods)
        and (m.movement_type in ('consumption', 'consumption_reversal', 'production_use', 'staff_meal',
                                 'wastage', 'expired', 'damaged', 'write_off')
             or (m.movement_type = 'adjustment' and m.source_table = 'stock_counts' and m.quantity_delta < 0)
             -- wave 2 (integrate): damaged, stolen or recounted stock from any screen (a damaged return too).
             or (m.movement_type = 'adjustment' and m.quantity_delta < 0 and m.reason in ('damage', 'theft', 'recount')))
      union all
      -- Goods lost on the way on a challan (same GSTIN): the sending outlet's loss.
      select tr.product_id, 'written_off', tr.damaged_qty
      from public.stock_transfer_receipts tr
      join public.stock_transfers tt on tt.id = tr.transfer_id
      where tr.business_id = p_business_id and tr.damaged_qty > 0 and tt.doc_kind in ('challan', 'move')
        and tt.from_outlet_id = any (p_outlets)
        and (tr.created_at at time zone 'Asia/Kolkata')::date between p_from and p_to
        and tr.product_id in (select product_id from prods)
    ),
    uses as (
      select u.product_id,
             sum(u.qty) filter (where u.use = 'goods') as goods,
             sum(u.qty) filter (where u.use = 'restaurant') as restaurant,
             sum(u.qty) filter (where u.use = 'exempt') as exempt,
             sum(u.qty) filter (where u.use = 'dishes_keep') as dishes_keep,
             sum(u.qty) filter (where u.use = 'dishes_reverse') as dishes_reverse,
             sum(u.qty) filter (where u.use = 'made_goods') as made_goods,
             sum(u.qty) filter (where u.use = 'made_dishes') as made_dishes,
             sum(u.qty) filter (where u.use = 'written_off') as written_off,
             sum(u.qty) filter (where u.use = 'staff_meal') as staff_meal
      from (select * from sold union all select * from moved) u
      group by u.product_id
    )
    select pr.product_id as pid, p.name, p.unit_code as unit,
           coalesce(b.qty, 0) as p_qty, coalesce(b.igst, 0) as p_igst, coalesce(b.cgst, 0) as p_cgst,
           coalesce(b.sgst, 0) as p_sgst, coalesce(b.cess, 0) as p_cess,
           coalesce(c.qty, 0) as h_qty, coalesce(c.igst, 0) as h_igst, coalesce(c.cgst, 0) as h_cgst,
           coalesce(c.sgst, 0) as h_sgst, coalesce(c.cess, 0) as h_cess,
           greatest(coalesce(u.goods, 0), 0) as goods, greatest(coalesce(u.restaurant, 0), 0) as restaurant,
           greatest(coalesce(u.exempt, 0), 0) as exempt, greatest(coalesce(u.dishes_keep, 0), 0) as dishes_keep,
           greatest(coalesce(u.dishes_reverse, 0), 0) as dishes_reverse, greatest(coalesce(u.made_goods, 0), 0) as made_goods,
           greatest(coalesce(u.made_dishes, 0), 0) as made_dishes, greatest(coalesce(u.written_off, 0), 0) as written_off,
           greatest(coalesce(u.staff_meal, 0), 0) as staff_meal
    from prods pr
    join public.products p on p.id = pr.product_id
    left join bought b on b.product_id = pr.product_id
    left join carried c on c.product_id = pr.product_id
    left join uses u on u.product_id = pr.product_id
  loop
    v_u := r.goods + r.restaurant + r.exempt + r.dishes_keep + r.dishes_reverse + r.made_goods + r.made_dishes
           + r.written_off + r.staff_meal;
    v_rev := r.restaurant + r.exempt + r.dishes_reverse + r.made_dishes + r.written_off + r.staff_meal;
    -- The credit held from last month is used first, then this month's purchase.
    v_c0 := least(v_u, r.h_qty);
    v_c1 := least(greatest(v_u - v_c0, 0), r.p_qty);
    v_f := case when v_u > 0 then v_rev / v_u else 0 end;
    v_w := case when v_u > 0 then r.written_off / v_u else 0 end;

    product_id := r.pid; product_name := r.name; unit_code := r.unit;
    purchased_qty := r.p_qty; itc_igst := r.p_igst; itc_cgst := r.p_cgst; itc_sgst := r.p_sgst; itc_cess := r.p_cess;
    opening_qty := r.h_qty; open_igst := r.h_igst; open_cgst := r.h_cgst; open_sgst := r.h_sgst; open_cess := r.h_cess;
    goods_qty := r.goods; restaurant_qty := r.restaurant; exempt_qty := r.exempt;
    dishes_keep_qty := r.dishes_keep; dishes_reverse_qty := r.dishes_reverse;
    made_goods_qty := r.made_goods; made_dishes_qty := r.made_dishes;
    written_off_qty := r.written_off; staff_meal_qty := r.staff_meal;

    reverse_igst := round(case when r.h_qty > 0 then r.h_igst * v_c0 * v_f / r.h_qty else 0 end
                          + case when r.p_qty > 0 then r.p_igst * v_c1 * v_f / r.p_qty else 0 end);
    reverse_cgst := round(case when r.h_qty > 0 then r.h_cgst * v_c0 * v_f / r.h_qty else 0 end
                          + case when r.p_qty > 0 then r.p_cgst * v_c1 * v_f / r.p_qty else 0 end);
    reverse_sgst := round(case when r.h_qty > 0 then r.h_sgst * v_c0 * v_f / r.h_qty else 0 end
                          + case when r.p_qty > 0 then r.p_sgst * v_c1 * v_f / r.p_qty else 0 end);
    reverse_cess := round(case when r.h_qty > 0 then r.h_cess * v_c0 * v_f / r.h_qty else 0 end
                          + case when r.p_qty > 0 then r.p_cess * v_c1 * v_f / r.p_qty else 0 end);
    kept_paise := round(case when r.p_qty > 0
                             then (r.p_igst + r.p_cgst + r.p_sgst + r.p_cess) * v_c1 * (1 - v_f) / r.p_qty else 0 end);
    written_off_paise := round(case when r.h_qty > 0 then (r.h_igst + r.h_cgst + r.h_sgst + r.h_cess) * v_c0 * v_w / r.h_qty else 0 end
                               + case when r.p_qty > 0 then (r.p_igst + r.p_cgst + r.p_sgst + r.p_cess) * v_c1 * v_w / r.p_qty else 0 end);
    held_qty := (r.h_qty - v_c0) + (r.p_qty - v_c1);
    held_igst := case when r.h_qty > 0 then r.h_igst * (r.h_qty - v_c0) / r.h_qty else 0 end
                 + case when r.p_qty > 0 then r.p_igst * (r.p_qty - v_c1) / r.p_qty else 0 end;
    held_cgst := case when r.h_qty > 0 then r.h_cgst * (r.h_qty - v_c0) / r.h_qty else 0 end
                 + case when r.p_qty > 0 then r.p_cgst * (r.p_qty - v_c1) / r.p_qty else 0 end;
    held_sgst := case when r.h_qty > 0 then r.h_sgst * (r.h_qty - v_c0) / r.h_qty else 0 end
                 + case when r.p_qty > 0 then r.p_sgst * (r.p_qty - v_c1) / r.p_qty else 0 end;
    held_cess := case when r.h_qty > 0 then r.h_cess * (r.h_qty - v_c0) / r.h_qty else 0 end
                 + case when r.p_qty > 0 then r.p_cess * (r.p_qty - v_c1) / r.p_qty else 0 end;
    return next;
  end loop;
end;
$$;
