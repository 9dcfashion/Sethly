-- Re-run group a (D01 / D30): nil-rated goods (bread at 0 %) were never counted as exempt
-- turnover in the month-end ITC split. The filter was `not (meta->>'restaurant_service' =
-- 'true' or hsn like '99633%')`, which is NULL (not true) for a line whose meta has no
-- restaurant_service key, so every ordinary 0 % line fell out and the Rule 42 share of
-- common credit (rent, software) given back was too small. Same function as
-- 20261221010200 (itc_split) with that one filter wrapped in coalesce(…, false).
-- itc_split_items (re-created in 20261221090400) is not touched: its CASE falls through
-- correctly.

create or replace function public.itc_split(p_business_id uuid, p_period date, p_gstin text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_from date;
  v_to date;
  v_business public.businesses;
  v_gstin text;
  v_outlets uuid[];
  v_turnover jsonb;
  v_total numeric;
  v_no_itc numeric;
  v_exempt numeric;
  v_share numeric;
  v_common jsonb;
  v_items jsonb;
  v_lines jsonb;
begin
  if not (public.has_perm(p_business_id, 'reports.view') and public.has_perm(p_business_id, 'purchases.view')) then
    raise exception 'You are not allowed to see the ITC split' using errcode = '42501';
  end if;
  if p_period is null then
    raise exception 'Choose a month';
  end if;
  v_from := date_trunc('month', p_period)::date;
  v_to := (v_from + interval '1 month - 1 day')::date;
  select * into v_business from public.businesses where id = p_business_id;
  v_gstin := coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), v_business.gstin);
  select coalesce(array_agg(o.id), '{}') into v_outlets
  from public.outlets o
  where o.business_id = p_business_id and public.can_access_outlet(o.id)
    and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '');

  -- Turnover of the month (bills minus credit notes), by whether it earns ITC.
  with lines as (
    select i.taxable_paise::numeric as value, i.hsn_code, i.gst_rate, i.meta
    from public.sales_invoice_items i
    join public.sales_invoices s on s.id = i.invoice_id
    where s.business_id = p_business_id and s.status = 'posted'
      and s.invoice_date between v_from and v_to
      and coalesce(s.seller_gstin, '') = coalesce(v_gstin, '')
      and s.outlet_id = any (v_outlets)
    union all
    select -c.taxable_paise::numeric, i.hsn_code, i.gst_rate, i.meta
    from public.credit_note_items c
    join public.credit_notes n on n.id = c.credit_note_id
    join public.sales_invoice_items i on i.id = c.invoice_item_id
    where n.business_id = p_business_id and n.credit_note_date between v_from and v_to
      and coalesce(n.seller_gstin, '') = coalesce(v_gstin, '')
      and n.outlet_id = any (v_outlets)
  )
  select coalesce(sum(value), 0),
         coalesce(sum(value) filter (where ((meta ->> 'restaurant_service') = 'true' or coalesce(hsn_code, '') like '99633%')
                                           and gst_rate < 12), 0),
         coalesce(sum(value) filter (where gst_rate = 0
                                           and not (coalesce((meta ->> 'restaurant_service') = 'true', false)
                                                    or coalesce(hsn_code, '') like '99633%')), 0)
  into v_total, v_no_itc, v_exempt
  from lines;
  v_share := case when v_total > 0 then least(greatest((v_no_itc + v_exempt) / v_total, 0), 1) else 0 end;
  v_turnover := jsonb_build_object('total_paise', round(v_total), 'no_itc_paise', round(v_no_itc),
                                   'exempt_paise', round(v_exempt), 'with_itc_paise', round(v_total - v_no_itc - v_exempt),
                                   'reverse_share', round(v_share, 6));

  -- Purchase lines of the month with ITC, and how each is counted.
  with lines as (
    select pl.id, pl.description, pl.product_id, b.vendor_invoice_number, b.vendor_invoice_date,
           v.name as vendor_name, pl.taxable_paise,
           pl.igst_paise, pl.cgst_paise, pl.sgst_paise, pl.cess_paise,
           coalesce((to_jsonb(pl) ->> 'itc_eligible')::boolean, true) as eligible,
           coalesce(t.tag, case when pl.product_id is null then 'common' else 'by_use' end) as tag,
           t.tag is not null as tagged
    from public.purchase_bill_items pl
    join public.purchase_bills b on b.id = pl.purchase_bill_id
    join public.outlets o on o.id = b.outlet_id
    left join public.vendors v on v.id = b.vendor_id
    left join public.itc_line_tags t on t.purchase_bill_item_id = pl.id
    where b.business_id = p_business_id and b.status = 'posted'
      and b.vendor_invoice_date between v_from and v_to
      and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '')
      and b.outlet_id = any (v_outlets)
      and pl.igst_paise + pl.cgst_paise + pl.sgst_paise + pl.cess_paise > 0
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', l.id, 'description', l.description, 'product_id', l.product_id, 'vendor', l.vendor_name,
           'bill_number', l.vendor_invoice_number, 'bill_date', l.vendor_invoice_date, 'taxable_paise', l.taxable_paise,
           'tax_paise', l.igst_paise + l.cgst_paise + l.sgst_paise + l.cess_paise,
           'eligible', l.eligible, 'tag', l.tag, 'tagged', l.tagged)
           order by l.vendor_invoice_date, l.description), '[]'::jsonb),
         jsonb_build_object(
           'igst_paise', coalesce(sum(l.igst_paise) filter (where l.eligible and l.tag = 'common'), 0),
           'cgst_paise', coalesce(sum(l.cgst_paise) filter (where l.eligible and l.tag = 'common'), 0),
           'sgst_paise', coalesce(sum(l.sgst_paise) filter (where l.eligible and l.tag = 'common'), 0),
           'cess_paise', coalesce(sum(l.cess_paise) filter (where l.eligible and l.tag = 'common'), 0))
  into v_lines, v_common
  from lines l;

  v_common := jsonb_build_object(
    'itc', v_common,
    'reverse', jsonb_build_object(
      'igst_paise', round((v_common ->> 'igst_paise')::numeric * v_share),
      'cgst_paise', round((v_common ->> 'cgst_paise')::numeric * v_share),
      'sgst_paise', round((v_common ->> 'sgst_paise')::numeric * v_share),
      'cess_paise', round((v_common ->> 'cess_paise')::numeric * v_share)));

  select coalesce(jsonb_agg(jsonb_build_object(
           'product_id', x.product_id, 'name', x.product_name, 'unit_code', x.unit_code,
           'purchased_qty', x.purchased_qty, 'itc_paise', round(x.itc_igst + x.itc_cgst + x.itc_sgst + x.itc_cess),
           'opening_qty', x.opening_qty, 'opening_paise', round(x.open_igst + x.open_cgst + x.open_sgst + x.open_cess),
           'uses', jsonb_build_object(
             'goods', x.goods_qty, 'restaurant', x.restaurant_qty, 'exempt', x.exempt_qty,
             'dishes_keep', x.dishes_keep_qty, 'dishes_reverse', x.dishes_reverse_qty,
             'made_goods', x.made_goods_qty, 'made_dishes', x.made_dishes_qty,
             'written_off', x.written_off_qty, 'staff_meal', x.staff_meal_qty),
           'reverse', jsonb_build_object('igst_paise', x.reverse_igst, 'cgst_paise', x.reverse_cgst,
                                         'sgst_paise', x.reverse_sgst, 'cess_paise', x.reverse_cess),
           'kept_paise', x.kept_paise, 'written_off_paise', x.written_off_paise,
           'held_qty', x.held_qty, 'held_paise', round(x.held_igst + x.held_cgst + x.held_sgst + x.held_cess))
           order by x.product_name), '[]'::jsonb)
  into v_items
  from public.itc_split_items(p_business_id, v_gstin, v_outlets, v_from, v_to, true) x;

  return jsonb_build_object(
    'period', jsonb_build_object('from', v_from, 'to', v_to),
    'gstin', v_gstin,
    'turnover', v_turnover,
    'common', v_common,
    'items', v_items,
    'lines', v_lines);
end;
$$;
revoke execute on function public.itc_split(uuid, date, text) from public, anon;
grant execute on function public.itc_split(uuid, date, text) to authenticated;
