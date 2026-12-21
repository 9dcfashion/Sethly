-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 3 (folio): ITC tagged to an outlet, and rooms at 5 % (D19)
-- ════════════════════════════════════════════════════════════════════════════
-- D19: coffee beans bought for two cafés of one GSTIN, used 40 % at the hotel café
-- (food at 18 % with input credit) and 60 % at the standalone café (food at 5 %, no
-- credit). "The system must let ITC be tagged to an outlet or marked common."
--
--   itc_line_tags.tag = 'outlet'   the line's ITC is split between outlets by the
--                                  percentages in outlet_shares
--                                  ([{outlet_id, percent}], adding up to 100).
--   set_itc_line_outlets           sets them (same permission as set_itc_line_tag).
--
-- Each outlet's share is given back in the part of THAT outlet's month turnover that
-- earns no credit (restaurant service at 5 %, rooms at 5 %, exempt): the hotel café's
-- beans keep all their credit, the standalone café's give all of it back. An outlet
-- with no sales that month uses its food-rate setting (5 % gives back, 18 % keeps),
-- else the whole GSTIN's share.
--
-- itc_split (20261222010100 body) also counts rooms up to ₹7,500 a night (SAC 99631x
-- at 5 %, no input credit under GST 2.0) as turnover that earns no credit, and returns
-- an "outlets" section; the app adds its reversal to GSTR-3B 4(B)(1). Lines tagged
-- 'outlet' are no longer traced by use (itc_split_items reads only 'by_use').
-- Additive: one nullable column, the tag list widened, one function, itc_split
-- re-created with the same signature (unchanged figures when nothing is tagged
-- 'outlet' and no room is billed at 5 %).

alter table public.itc_line_tags add column if not exists outlet_shares jsonb;

do $$
begin
  alter table public.itc_line_tags drop constraint if exists itc_line_tags_tag_check;
  alter table public.itc_line_tags add constraint itc_line_tags_tag_check check (tag in ('common', 'by_use', 'outlet')) not valid;
  alter table public.itc_line_tags validate constraint itc_line_tags_tag_check;
end;
$$;

-- ── Split one purchase line between outlets ─────────────────────────────────
create or replace function public.set_itc_line_outlets(p_item_id uuid, p_shares jsonb)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business uuid;
  v_gstin text;
  v_share jsonb;
  v_outlet uuid;
  v_pct numeric;
  v_sum numeric := 0;
  v_seen uuid[] := '{}';
  v_clean jsonb := '[]'::jsonb;
begin
  select b.business_id, coalesce(o.gstin, x.gstin, '') into v_business, v_gstin
  from public.purchase_bill_items pl
  join public.purchase_bills b on b.id = pl.purchase_bill_id
  join public.outlets o on o.id = b.outlet_id
  join public.businesses x on x.id = b.business_id
  where pl.id = p_item_id;
  if v_business is null
     or not (public.has_perm(v_business, 'purchases.create') or public.has_perm(v_business, 'settings.manage')
             or public.has_perm(v_business, 'reports.export')) then
    raise exception 'You are not allowed to change how this purchase is counted' using errcode = '42501';
  end if;
  if jsonb_typeof(p_shares) <> 'array' or jsonb_array_length(p_shares) = 0 then
    raise exception 'Give each outlet its share of this purchase';
  end if;
  for v_share in select * from jsonb_array_elements(p_shares) loop
    if coalesce(v_share ->> 'outlet_id', '') !~* '^[0-9a-f-]{36}$' then
      raise exception 'Pick the outlet';
    end if;
    v_outlet := (v_share ->> 'outlet_id')::uuid;
    if coalesce(v_share ->> 'percent', '') !~ '^[0-9]{1,3}(\.[0-9]{1,2})?$' then
      raise exception 'Enter each share as a percent, like 40';
    end if;
    v_pct := (v_share ->> 'percent')::numeric;
    continue when v_pct = 0;
    if v_pct > 100 then
      raise exception 'A share cannot be more than 100 %%';
    end if;
    if v_outlet = any (v_seen) then
      raise exception 'Each outlet once, please';
    end if;
    if not exists (select 1 from public.outlets o join public.businesses x on x.id = o.business_id
                   where o.id = v_outlet and o.business_id = v_business and coalesce(o.gstin, x.gstin, '') = v_gstin) then
      raise exception 'That outlet is not under the GSTIN of this purchase';
    end if;
    v_seen := v_seen || v_outlet;
    v_sum := v_sum + v_pct;
    v_clean := v_clean || jsonb_build_array(jsonb_build_object('outlet_id', v_outlet, 'percent', v_pct));
  end loop;
  if v_sum <> 100 then
    raise exception 'The shares add up to % %%, not 100 %%', v_sum;
  end if;
  insert into public.itc_line_tags (business_id, purchase_bill_item_id, tag, outlet_shares, created_by)
  values (v_business, p_item_id, 'outlet', v_clean, auth.uid())
  on conflict (purchase_bill_item_id) do update
    set tag = excluded.tag, outlet_shares = excluded.outlet_shares, created_by = excluded.created_by;
end;
$$;
revoke execute on function public.set_itc_line_outlets(uuid, jsonb) from public, anon;
grant execute on function public.set_itc_line_outlets(uuid, jsonb) to authenticated;

-- ── itc_split: + outlets, + rooms at 5 % ────────────────────────────────────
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
  v_by_outlet jsonb;
  v_outlet_turnover jsonb;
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

  -- Turnover of the month (bills minus credit notes) per outlet, by whether it earns ITC.
  -- No credit: restaurant service and rooms at 5 % (SAC 99633x / 99631x), and 0 % goods.
  with lines as (
    select s.outlet_id, i.taxable_paise::numeric as value, i.hsn_code, i.gst_rate, i.meta
    from public.sales_invoice_items i
    join public.sales_invoices s on s.id = i.invoice_id
    where s.business_id = p_business_id and s.status = 'posted'
      and s.invoice_date between v_from and v_to
      and coalesce(s.seller_gstin, '') = coalesce(v_gstin, '')
      and s.outlet_id = any (v_outlets)
    union all
    select n.outlet_id, -c.taxable_paise::numeric, i.hsn_code, i.gst_rate, i.meta
    from public.credit_note_items c
    join public.credit_notes n on n.id = c.credit_note_id
    join public.sales_invoice_items i on i.id = c.invoice_item_id
    where n.business_id = p_business_id and n.credit_note_date between v_from and v_to
      and coalesce(n.seller_gstin, '') = coalesce(v_gstin, '')
      and n.outlet_id = any (v_outlets)
  ),
  per_outlet as (
    select outlet_id,
           coalesce(sum(value), 0) as total,
           coalesce(sum(value) filter (where ((meta ->> 'restaurant_service') = 'true' or coalesce(hsn_code, '') like '99633%'
                                              or coalesce(hsn_code, '') like '99631%')
                                             and gst_rate < 12), 0) as no_itc,
           coalesce(sum(value) filter (where gst_rate = 0
                                             and not (coalesce((meta ->> 'restaurant_service') = 'true', false)
                                                      or coalesce(hsn_code, '') like '99633%'
                                                      or coalesce(hsn_code, '') like '99631%')), 0) as exempt
    from lines
    group by outlet_id
  )
  select coalesce(jsonb_agg(jsonb_build_object('outlet_id', outlet_id, 'total', total, 'no_itc', no_itc, 'exempt', exempt)), '[]'::jsonb)
  into v_outlet_turnover
  from per_outlet;

  select coalesce(sum(t.total), 0), coalesce(sum(t.no_itc), 0), coalesce(sum(t.exempt), 0)
  into v_total, v_no_itc, v_exempt
  from jsonb_to_recordset(v_outlet_turnover) as t (outlet_id uuid, total numeric, no_itc numeric, exempt numeric);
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
           t.tag is not null as tagged,
           case when t.tag = 'outlet' then t.outlet_shares end as outlet_shares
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
           'eligible', l.eligible, 'tag', l.tag, 'tagged', l.tagged, 'outlet_shares', l.outlet_shares)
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

  -- Lines tagged to outlets: each outlet's share given back in that outlet's no-credit share.
  with shares as (
    select pl.id as line_id, pl.description, (s ->> 'outlet_id')::uuid as outlet_id, (s ->> 'percent')::numeric / 100 as part,
           pl.igst_paise, pl.cgst_paise, pl.sgst_paise, pl.cess_paise
    from public.purchase_bill_items pl
    join public.purchase_bills b on b.id = pl.purchase_bill_id
    join public.outlets o on o.id = b.outlet_id
    join public.itc_line_tags t on t.purchase_bill_item_id = pl.id and t.tag = 'outlet'
    cross join lateral jsonb_array_elements(coalesce(t.outlet_shares, '[]'::jsonb)) s
    where b.business_id = p_business_id and b.status = 'posted'
      and b.vendor_invoice_date between v_from and v_to
      and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '')
      and b.outlet_id = any (v_outlets)
      and coalesce((to_jsonb(pl) ->> 'itc_eligible')::boolean, true)
      and pl.igst_paise + pl.cgst_paise + pl.sgst_paise + pl.cess_paise > 0
  ),
  outlet_share as (
    select o.id as outlet_id, o.name,
           coalesce(t.total, 0) as total, coalesce(t.no_itc, 0) as no_itc, coalesce(t.exempt, 0) as exempt,
           case when coalesce(t.total, 0) > 0 then least(greatest((t.no_itc + t.exempt) / t.total, 0), 1)
                when o.restaurant_gst_rate = 5 then 1
                when o.restaurant_gst_rate = 18 then 0
                else v_share end as share
    from public.outlets o
    left join jsonb_to_recordset(v_outlet_turnover) as t (outlet_id uuid, total numeric, no_itc numeric, exempt numeric)
      on t.outlet_id = o.id
    where o.business_id = p_business_id and (o.id = any (v_outlets) or o.id in (select outlet_id from shares))
  ),
  parts as (
    select sh.line_id, sh.description, sh.outlet_id, os.name, sh.part, os.share,
           sh.igst_paise * sh.part as igst, sh.cgst_paise * sh.part as cgst, sh.sgst_paise * sh.part as sgst, sh.cess_paise * sh.part as cess
    from shares sh join outlet_share os on os.outlet_id = sh.outlet_id
  )
  select jsonb_build_object(
    'turnover', coalesce((select jsonb_agg(jsonb_build_object('outlet_id', os.outlet_id, 'name', os.name,
                                                              'total_paise', round(os.total), 'no_itc_paise', round(os.no_itc),
                                                              'exempt_paise', round(os.exempt), 'reverse_share', round(os.share, 6))
                                           order by os.name)
                          from outlet_share os where os.outlet_id = any (v_outlets)), '[]'::jsonb),
    'parts', coalesce((select jsonb_agg(jsonb_build_object('line_id', p.line_id, 'description', p.description,
                                                           'outlet_id', p.outlet_id, 'name', p.name, 'percent', round(p.part * 100, 2),
                                                           'tax_paise', round(p.igst + p.cgst + p.sgst + p.cess),
                                                           'reverse_paise', round((p.igst + p.cgst + p.sgst + p.cess) * p.share),
                                                           'reverse_share', round(p.share, 6))
                                        order by p.description, p.name)
                       from parts p), '[]'::jsonb),
    'itc', jsonb_build_object(
      'igst_paise', coalesce((select round(sum(igst)) from parts), 0), 'cgst_paise', coalesce((select round(sum(cgst)) from parts), 0),
      'sgst_paise', coalesce((select round(sum(sgst)) from parts), 0), 'cess_paise', coalesce((select round(sum(cess)) from parts), 0)),
    'reverse', jsonb_build_object(
      'igst_paise', coalesce((select round(sum(igst * share)) from parts), 0),
      'cgst_paise', coalesce((select round(sum(cgst * share)) from parts), 0),
      'sgst_paise', coalesce((select round(sum(sgst * share)) from parts), 0),
      'cess_paise', coalesce((select round(sum(cess * share)) from parts), 0)))
  into v_by_outlet;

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
    'outlets', v_by_outlet,
    'items', v_items,
    'lines', v_lines);
end;
$$;
revoke execute on function public.itc_split(uuid, date, text) from public, anon;
grant execute on function public.itc_split(uuid, date, text) to authenticated;
