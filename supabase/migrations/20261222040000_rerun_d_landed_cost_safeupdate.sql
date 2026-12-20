-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · 30-case re-run, group d · "Courier / freight" works on the live database
-- ════════════════════════════════════════════════════════════════════════════
-- Found in the re-run (D27): Purchases → bill → "Courier / freight" → Add to cost
-- failed on the live project with "DELETE requires a WHERE clause". Supabase
-- runs pg-safeupdate, which refuses a DELETE or UPDATE with no WHERE clause even
-- on a temporary table; PGlite does not, so the tests passed.
--
-- add_landed_cost (20261221070000) is re-created with the same signature and the
-- same body; the only change is "where true" on its two statements that work on
-- its own temporary table. Nothing else changes: no table, no grant, no data.

create or replace function public.add_landed_cost(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_bill public.purchase_bills;
  v_client uuid;
  v_cost public.purchase_landed_costs;
  v_amount bigint;
  v_desc text;
  v_source public.purchase_bill_items;
  v_source_bill uuid;
  v_used bigint;
  v_base bigint;
  v_lines jsonb;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to add' using hint = 'invalid';
  end if;
  select * into v_bill from public.purchase_bills where id = nullif(p ->> 'purchase_bill_id', '')::uuid;
  if not found or not public.has_perm(v_bill.business_id, 'purchases.post')
     or not public.can_access_outlet(v_bill.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('add_landed_cost:' || v_client::text, 0));
  select * into v_cost from public.purchase_landed_costs where client_uuid = v_client;
  if found then
    return jsonb_build_object('id', v_cost.id, 'lines', (
      select coalesce(jsonb_agg(jsonb_build_object('purchase_bill_item_id', l.purchase_bill_item_id, 'share_paise', l.share_paise)), '[]'::jsonb)
      from public.purchase_landed_cost_lines l where l.landed_cost_id = v_cost.id));
  end if;
  select * into v_bill from public.purchase_bills where id = v_bill.id for update;
  if v_bill.status <> 'posted' then
    raise exception 'Courier or freight can only be added to a posted bill' using hint = 'not_posted';
  end if;
  v_amount := nullif(p ->> 'amount_paise', '')::bigint;
  if v_amount is null or v_amount <= 0 or v_amount > 99999999999 then
    raise exception 'Enter the courier or freight amount (before GST)' using hint = 'invalid_amount';
  end if;
  v_desc := coalesce(nullif(trim(coalesce(p ->> 'description', '')), ''), 'Courier / freight');
  if length(v_desc) > 120 then
    raise exception 'Keep the description under 120 letters' using hint = 'invalid';
  end if;

  if nullif(p ->> 'source_item_id', '') is not null then
    select i.* into v_source from public.purchase_bill_items i
    join public.purchase_bills b on b.id = i.purchase_bill_id
    where i.id = (p ->> 'source_item_id')::uuid and i.business_id = v_bill.business_id and b.status = 'posted';
    if not found then
      raise exception 'That courier bill line was not found' using hint = 'invalid';
    end if;
    if v_source.product_id is not null then
      raise exception '"%" is goods, not a courier or freight charge', v_source.description using hint = 'invalid';
    end if;
    if v_source.purchase_bill_id = v_bill.id then
      v_source_bill := v_bill.id;
    else
      v_source_bill := v_source.purchase_bill_id;
    end if;
    select coalesce(sum(lc.amount_paise), 0) into v_used from public.purchase_landed_costs lc
    where lc.source_item_id = v_source.id and lc.status = 'posted';
    if v_used + v_amount > v_source.taxable_paise then
      raise exception 'Only % of that charge is left to spread', to_char((v_source.taxable_paise - v_used) / 100.0, 'FM999999999990.00')
        using hint = 'too_much';
    end if;
  end if;

  -- The goods still kept on each line, valued (after short supply and returns so far).
  create temporary table if not exists pg_temp.landed_split (item_id uuid, line_no int, base bigint, share bigint, frac numeric) on commit drop;
  delete from pg_temp.landed_split where true;
  insert into pg_temp.landed_split (item_id, line_no, base)
  select i.id, i.line_no,
         greatest(i.taxable_paise - round(i.taxable_paise * i.short_quantity / i.quantity)::bigint
                  - coalesce((select sum(ri.taxable_paise) from public.purchase_return_items ri
                              join public.purchase_returns r on r.id = ri.return_id
                              where ri.purchase_bill_item_id = i.id and r.status = 'posted' and r.kind = 'return'), 0), 0)
  from public.purchase_bill_items i
  where i.purchase_bill_id = v_bill.id and i.product_id is not null;
  delete from pg_temp.landed_split where base <= 0;
  select coalesce(sum(base), 0) into v_base from pg_temp.landed_split;
  if v_base <= 0 then
    raise exception 'This bill has no goods left to spread the charge over' using hint = 'no_goods';
  end if;
  update pg_temp.landed_split set share = floor(v_amount::numeric * base / v_base)::bigint,
                                  frac = (v_amount::numeric * base / v_base) - floor(v_amount::numeric * base / v_base)
  where true;
  -- Largest remainder: the paise left go to the lines with the biggest fractions.
  select v_amount - coalesce(sum(share), 0) into v_used from pg_temp.landed_split;
  update pg_temp.landed_split s set share = s.share + 1
  from (select item_id from pg_temp.landed_split order by frac desc, base desc, line_no limit v_used) x
  where s.item_id = x.item_id;

  insert into public.purchase_landed_costs (business_id, purchase_bill_id, source_bill_id, source_item_id, description,
                                            amount_paise, client_uuid, created_by)
  values (v_bill.business_id, v_bill.id, v_source_bill, v_source.id, v_desc, v_amount, v_client, v_user)
  returning * into v_cost;
  insert into public.purchase_landed_cost_lines (landed_cost_id, business_id, purchase_bill_item_id, share_paise)
  select v_cost.id, v_bill.business_id, s.item_id, s.share from pg_temp.landed_split s;

  perform public.refresh_purchase_costs(v_bill.id, v_user, false);

  select coalesce(jsonb_agg(jsonb_build_object('purchase_bill_item_id', s.item_id, 'share_paise', s.share) order by s.line_no), '[]'::jsonb)
  into v_lines from pg_temp.landed_split s;
  perform public.write_audit(v_bill.business_id, v_user, 'purchase.landed_cost_added', 'purchase_landed_costs', v_cost.id, null,
    jsonb_build_object('purchase_bill_id', v_bill.id, 'vendor_invoice_number', v_bill.vendor_invoice_number,
                       'description', v_desc, 'amount_paise', v_amount, 'lines', v_lines));
  return jsonb_build_object('id', v_cost.id, 'lines', v_lines);
end;
$$;

revoke execute on function public.add_landed_cost(jsonb) from public, anon, authenticated;
grant execute on function public.add_landed_cost(jsonb) to authenticated;
