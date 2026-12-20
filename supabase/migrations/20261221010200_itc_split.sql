-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 (gst): month-end ITC split (D30, D19, D08)
-- ════════════════════════════════════════════════════════════════════════════
-- Input tax credit (ITC) is not allowed on inputs used for restaurant service at 5 %
-- (standalone premises), for exempt / nil-rated supplies, or on goods written off,
-- expired or eaten by staff. A "Both" outlet buys one Coke and sells it both ways, so
-- only the point of sale knows which. itc_split(business, month, gstin) works it out
-- with no typing:
--   * Inputs traced by use: every eligible purchase line with a product. Its ITC is
--     split by what happened to that product in the month at the outlets of the GSTIN:
--       kept      sold as goods (taxed), used in dishes at specified premises (18 %),
--                 made into goods (production)
--       reversed  sold or served as restaurant service at 5 % (meta.restaurant_service,
--                 SAC 99633x at 5 %), used in dishes billed at 5 % (recipes), made into
--                 such dishes, sold at 0 % (exempt / nil), written off (wastage, expired,
--                 count shortfall) or staff meals
--       held      still in stock at month end: claimed now, looked at again next month
--                 (the held credit of the month before is used first, so a can bought in
--                 December and served in January is reversed in January)
--   * Common inputs: eligible purchase lines with no product (rent, software, POS), or
--     any line tagged 'common'. Reversed in the share of turnover that earns no ITC
--     (restaurant service at 5 % + exempt) in total turnover (Rule 42).
-- The app shows it on GST returns > ITC split and adds the reversal to GSTR-3B 4(B)(1).
-- Lines are tagged in itc_line_tags (default by the rule above); set_itc_line_tag
-- changes one. Read-only otherwise. Additive: one table, three functions.
-- Simplification (documented in the app): the held credit carried in is the previous
-- month's (one month back).

create table if not exists public.itc_line_tags (
  id                     uuid primary key default gen_random_uuid(),
  business_id            uuid not null references public.businesses (id) on delete cascade,
  purchase_bill_item_id  uuid not null unique references public.purchase_bill_items (id) on delete cascade,
  tag                    text not null check (tag in ('common', 'by_use')),
  created_by             uuid references auth.users (id) on delete set null,
  created_at             timestamptz not null default now(),
  updated_at             timestamptz not null default now()
);
create index if not exists itc_line_tags_business_idx on public.itc_line_tags (business_id);
drop trigger if exists itc_line_tags_set_updated_at on public.itc_line_tags;
create trigger itc_line_tags_set_updated_at before update on public.itc_line_tags
  for each row execute function public.set_updated_at();

alter table public.itc_line_tags enable row level security;
drop policy if exists itc_line_tags_select on public.itc_line_tags;
create policy itc_line_tags_select on public.itc_line_tags for select to authenticated
  using (public.has_perm(business_id, 'purchases.view'));
-- Written only through set_itc_line_tag.
revoke all on public.itc_line_tags from anon, authenticated;
revoke insert, update, delete on public.itc_line_tags from authenticated;
grant select on public.itc_line_tags to authenticated;

-- ── Tag one purchase line ───────────────────────────────────────────────────
create or replace function public.set_itc_line_tag(p_item_id uuid, p_tag text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business uuid;
begin
  select b.business_id into v_business
  from public.purchase_bill_items pl
  join public.purchase_bills b on b.id = pl.purchase_bill_id
  where pl.id = p_item_id;
  if v_business is null
     or not (public.has_perm(v_business, 'purchases.create') or public.has_perm(v_business, 'settings.manage')
             or public.has_perm(v_business, 'reports.export')) then
    raise exception 'You are not allowed to change how this purchase is counted' using errcode = '42501';
  end if;
  if p_tag is null then
    delete from public.itc_line_tags where purchase_bill_item_id = p_item_id;
    return;
  end if;
  if p_tag not in ('common', 'by_use') then
    raise exception 'Unknown ITC tag';
  end if;
  insert into public.itc_line_tags (business_id, purchase_bill_item_id, tag, created_by)
  values (v_business, p_item_id, p_tag, auth.uid())
  on conflict (purchase_bill_item_id) do update set tag = excluded.tag, created_by = excluded.created_by;
end;
$$;
revoke execute on function public.set_itc_line_tag(uuid, text) from public, anon;
grant execute on function public.set_itc_line_tag(uuid, text) to authenticated;

-- ── Per product: what the month's traced ITC went into ──────────────────────
-- Internal (no permission check): called by itc_split only. One row per product with
-- eligible by-use ITC in the month (or credit held from the month before when p_carry).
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
             or (m.movement_type = 'adjustment' and m.source_table = 'stock_counts' and m.quantity_delta < 0))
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
revoke execute on function public.itc_split_items(uuid, text, uuid[], date, date, boolean) from public, anon, authenticated;

-- ── The month's ITC split ───────────────────────────────────────────────────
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
                                           and not ((meta ->> 'restaurant_service') = 'true' or coalesce(hsn_code, '') like '99633%')), 0)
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
