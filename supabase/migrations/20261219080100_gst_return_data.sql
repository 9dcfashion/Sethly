-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · GST pack 2: the data behind the monthly GSTR-1 / GSTR-3B pack
-- ════════════════════════════════════════════════════════════════════════════
-- gst_return_data(business, month, gstin) returns, in one round trip, the
-- building blocks the app turns into every GSTR-1 table, the JSON for the GST
-- portal and the GSTR-3B summary (lib/gst-return/*):
--   * big:      B2B and B2C-large bills, one entry each with rate-wise rows
--   * small:    B2C-small totals by place of supply, inter/intra and rate
--   * notes:    credit notes with the original bill's details and rate-wise rows
--   * hsn:      HSN/SAC totals (bills minus credit notes), split B2B / B2C
--   * docs:     documents issued per series (first/last number, cancelled)
--   * purchases: ITC totals for GSTR-3B (only for roles that can see purchases)
--   * advances / advance_docs: from the two contract functions below
--   * lock:     the month lock and its snapshot
-- Bills are matched by the GSTIN they were issued under (GSTR-1 is per GSTIN).
-- Read-only: nothing here changes data.

-- ── Contract for the advances feature (receipt vouchers) ────────────────────
-- These two functions return NO rows until the advances feature replaces them
-- (create or replace, same signature and columns) in a later migration.
--
-- gst_advances_for_period: GSTR-1 Tables 11A and 11B, one row per kind, place of
-- supply and rate. Only advances that carry GST (services: bookings, catering,
-- restaurant). Advances for goods carry no GST (notification 66/2017) and are
-- left out.
--   kind                   'received' = Table 11A(1)/(2): advance received in the
--                          period with no invoice yet in the same period;
--                          'adjusted' = Table 11B(1)/(2): advance of an earlier
--                          period adjusted against an invoice issued in this period.
--   place_of_supply_state  2-digit GST state code.
--   is_inter_state         true → IGST, false → CGST + SGST.
--   gst_rate               e.g. 5 or 18.
--   advance_paise          the advance's value before tax (GSTR-1 "ad_amt").
--   igst/cgst/sgst/cess    tax on it, in paise.
-- Parameters: the business, the seller GSTIN (null for an unregistered business)
-- and the first/last day of the month (IST dates).
create or replace function public.gst_advances_for_period(p_business_id uuid, p_gstin text, p_from date, p_to date)
returns table (
  kind                  text,
  place_of_supply_state text,
  is_inter_state        boolean,
  gst_rate              numeric,
  advance_paise         bigint,
  igst_paise            bigint,
  cgst_paise            bigint,
  sgst_paise            bigint,
  cess_paise            bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  select null::text, null::text, null::boolean, null::numeric,
         null::bigint, null::bigint, null::bigint, null::bigint, null::bigint
  where false;
$$;

-- gst_advance_documents: GSTR-1 Table 13 rows for receipt and refund vouchers.
--   doc_num          6 = receipt voucher, 8 = refund voucher (portal document codes).
--   series           a label for the voucher series (e.g. its prefix).
--   first_number / last_number  the lowest and highest voucher number issued in the month.
--   total_count      numbers in that range; cancelled_count  how many of them were cancelled.
create or replace function public.gst_advance_documents(p_business_id uuid, p_gstin text, p_from date, p_to date)
returns table (
  doc_num          integer,
  series           text,
  first_number     text,
  last_number      text,
  total_count      integer,
  cancelled_count  integer
)
language sql
stable
security definer
set search_path = ''
as $$
  select null::integer, null::text, null::text, null::text, null::integer, null::integer
  where false;
$$;

revoke execute on function public.gst_advances_for_period(uuid, text, date, date) from public, anon, authenticated;
revoke execute on function public.gst_advance_documents(uuid, text, date, date) from public, anon, authenticated;

-- ── The month's data ────────────────────────────────────────────────────────

create or replace function public.gst_return_data(p_business_id uuid, p_period date, p_gstin text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  -- GSTR-1 Table 5 (B2C large): inter-state bills to unregistered buyers above ₹1,00,000 (from 1 Aug 2024).
  v_b2cl_paise constant bigint := 10000000;
  v_from date;
  v_to date;
  v_business public.businesses;
  v_gstin text;
  v_outlets uuid[];
  v_missing integer;
  v_can_purchases boolean;
  v_itc_flag boolean;
  v_lock public.gst_period_locks;
  v_last public.gst_period_locks;
  v_lock_json jsonb;
  v_result jsonb;
begin
  if not public.has_perm(p_business_id, 'reports.view') then
    raise exception 'You are not allowed to view GST returns' using errcode = '42501';
  end if;
  if p_period is null then
    raise exception 'Choose a month';
  end if;
  v_from := date_trunc('month', p_period)::date;
  v_to := (v_from + interval '1 month - 1 day')::date;

  select * into v_business from public.businesses where id = p_business_id;
  v_gstin := coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), v_business.gstin);

  -- Outlets the caller can read. A bill keeps the GSTIN it was issued under, so bills are
  -- matched on that, not on the outlet's GSTIN today.
  select coalesce(array_agg(o.id), '{}') into v_outlets
  from public.outlets o
  where o.business_id = p_business_id and public.can_access_outlet(o.id);
  -- Outlets under this GSTIN that the caller cannot read: their bills are missing from the pack.
  select count(*) into v_missing
  from public.outlets o
  where o.business_id = p_business_id
    and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '')
    and not public.can_access_outlet(o.id);

  v_can_purchases := public.has_perm(p_business_id, 'purchases.view');
  -- The stock feature may add purchase_bill_items.itc_eligible. Until then every purchase line is eligible.
  v_itc_flag := exists (
    select 1 from pg_catalog.pg_attribute a
    where a.attrelid = 'public.purchase_bill_items'::regclass and a.attname = 'itc_eligible' and not a.attisdropped
  );

  select * into v_lock from public.gst_period_locks l
  where l.business_id = p_business_id and l.period = v_from and l.unlocked_at is null;
  select * into v_last from public.gst_period_locks l
  where l.business_id = p_business_id and l.period = v_from
  order by l.created_at desc limit 1;
  v_lock_json := jsonb_build_object(
    'locked', v_lock.id is not null,
    'locked_at', v_lock.created_at,
    'locked_by', (select coalesce(nullif(pr.full_name, ''), pr.email) from public.profiles pr where pr.id = v_lock.created_by),
    'note', v_lock.note,
    'last_snapshot', v_last.snapshot,
    'last_locked_at', v_last.created_at,
    'unlocked_at', v_last.unlocked_at,
    'unlock_reason', v_last.unlock_reason,
    'current_snapshot', public.gst_period_snapshot(p_business_id, v_from)
  );

  with inv as (
    select i.*,
           case when i.supply_type = 'b2b' and i.customer_gstin is not null then 'b2b'
                when i.is_inter_state and i.total_paise > v_b2cl_paise then 'b2cl'
                else 'b2cs' end as section
    from public.sales_invoices i
    where i.business_id = p_business_id
      and i.invoice_date between v_from and v_to
      and coalesce(i.seller_gstin, '') = coalesce(v_gstin, '')
      and i.outlet_id = any (v_outlets)
  ),
  posted as (
    select * from inv where status = 'posted'
  ),
  lines as (
    select p.id as invoice_id, p.section, p.place_of_supply_state as pos, p.is_inter_state as inter,
           it.hsn_code, it.description, it.quantity, it.unit_code, it.gst_rate,
           it.taxable_paise, it.igst_paise, it.cgst_paise, it.sgst_paise, it.cess_paise
    from posted p
    join public.sales_invoice_items it on it.invoice_id = p.id
  ),
  big_rates as (
    select l.invoice_id, l.gst_rate,
           sum(l.taxable_paise)::bigint as taxable_paise, sum(l.igst_paise)::bigint as igst_paise,
           sum(l.cgst_paise)::bigint as cgst_paise, sum(l.sgst_paise)::bigint as sgst_paise,
           sum(l.cess_paise)::bigint as cess_paise
    from lines l
    where l.section in ('b2b', 'b2cl')
    group by l.invoice_id, l.gst_rate
  ),
  big as (
    select p.id, p.section, p.invoice_number, p.invoice_date, p.document_type, p.customer_gstin, p.customer_name,
           p.place_of_supply_state, p.is_inter_state, p.reverse_charge, p.total_paise,
           coalesce((
             select jsonb_agg(jsonb_build_object(
                      'gst_rate', r.gst_rate, 'taxable_paise', r.taxable_paise, 'igst_paise', r.igst_paise,
                      'cgst_paise', r.cgst_paise, 'sgst_paise', r.sgst_paise, 'cess_paise', r.cess_paise)
                    order by r.gst_rate)
             from big_rates r where r.invoice_id = p.id
           ), '[]'::jsonb) as rates
    from posted p
    where p.section in ('b2b', 'b2cl')
  ),
  small as (
    select l.pos as place_of_supply_state, l.inter as is_inter_state, l.gst_rate,
           count(distinct l.invoice_id)::int as invoice_count,
           sum(l.taxable_paise)::bigint as taxable_paise, sum(l.igst_paise)::bigint as igst_paise,
           sum(l.cgst_paise)::bigint as cgst_paise, sum(l.sgst_paise)::bigint as sgst_paise,
           sum(l.cess_paise)::bigint as cess_paise
    from lines l
    where l.section = 'b2cs'
    group by l.pos, l.inter, l.gst_rate
  ),
  notes as (
    select c.id, c.credit_note_number, c.credit_note_date, c.series_id, c.reason, c.total_paise,
           c.taxable_paise, c.igst_paise, c.cgst_paise, c.sgst_paise, c.cess_paise,
           i.id as invoice_id, i.invoice_number, i.invoice_date, i.supply_type as invoice_supply_type,
           i.customer_gstin, i.customer_name, i.place_of_supply_state, i.is_inter_state,
           i.total_paise as invoice_total_paise,
           case when i.supply_type = 'b2b' and i.customer_gstin is not null then 'b2b'
                when i.is_inter_state and i.total_paise > v_b2cl_paise then 'b2cl'
                else 'b2cs' end as invoice_section
    from public.credit_notes c
    join public.sales_invoices i on i.id = c.invoice_id
    where c.business_id = p_business_id
      and c.credit_note_date between v_from and v_to
      and coalesce(c.seller_gstin, '') = coalesce(v_gstin, '')
      and c.outlet_id = any (v_outlets)
  ),
  note_lines as (
    select n.id as note_id, n.invoice_section, ci.hsn_code, ci.description, ci.quantity, ci.unit_code, ci.gst_rate,
           ci.taxable_paise, ci.igst_paise, ci.cgst_paise, ci.sgst_paise, ci.cess_paise
    from notes n
    join public.credit_note_items ci on ci.credit_note_id = n.id
  ),
  note_rates as (
    select nl.note_id, nl.gst_rate,
           sum(nl.taxable_paise)::bigint as taxable_paise, sum(nl.igst_paise)::bigint as igst_paise,
           sum(nl.cgst_paise)::bigint as cgst_paise, sum(nl.sgst_paise)::bigint as sgst_paise,
           sum(nl.cess_paise)::bigint as cess_paise
    from note_lines nl
    group by nl.note_id, nl.gst_rate
  ),
  hsn as (
    select case when x.section = 'b2b' then 'b2b' else 'b2c' end as section,
           coalesce(x.hsn_code, '') as hsn_code, x.unit_code, x.gst_rate,
           sum(x.sign * x.quantity) as quantity,
           sum(x.sign * x.taxable_paise)::bigint as taxable_paise, sum(x.sign * x.igst_paise)::bigint as igst_paise,
           sum(x.sign * x.cgst_paise)::bigint as cgst_paise, sum(x.sign * x.sgst_paise)::bigint as sgst_paise,
           sum(x.sign * x.cess_paise)::bigint as cess_paise,
           mode() within group (order by x.description) as description
    from (
      select 1 as sign, l.section, l.hsn_code, l.unit_code, l.gst_rate, l.quantity, l.description,
             l.taxable_paise, l.igst_paise, l.cgst_paise, l.sgst_paise, l.cess_paise
      from lines l
      union all
      select -1, nl.invoice_section, nl.hsn_code, nl.unit_code, nl.gst_rate, nl.quantity, nl.description,
             nl.taxable_paise, nl.igst_paise, nl.cgst_paise, nl.sgst_paise, nl.cess_paise
      from note_lines nl
    ) x
    group by 1, 2, 3, 4
  ),
  inv_seq as (
    select i.series_id, i.status, i.invoice_number as number,
           public.series_sequence_of(s.number_format, s.prefix, s.financial_year, i.invoice_number) as seq
    from inv i join public.invoice_series s on s.id = i.series_id
  ),
  note_seq as (
    select n.series_id, 'posted'::text as status, n.credit_note_number as number,
           public.series_sequence_of(s.number_format, s.prefix, s.financial_year, n.credit_note_number) as seq
    from notes n join public.invoice_series s on s.id = n.series_id
  ),
  docs as (
    select d.kind, d.series_id, s.prefix, s.pos_device_id is not null as device,
           count(*)::int as count,
           count(*) filter (where d.status = 'cancelled')::int as cancelled_count,
           min(d.seq) as min_seq, max(d.seq) as max_seq,
           count(*) filter (where d.seq is null)::int as unparsed_count,
           (array_agg(d.number order by d.seq asc nulls last, d.number asc))[1] as first_number,
           (array_agg(d.number order by d.seq desc nulls last, d.number desc))[1] as last_number
    from (
      select 'invoice'::text as kind, * from inv_seq
      union all
      select 'credit_note'::text, * from note_seq
    ) d
    join public.invoice_series s on s.id = d.series_id
    group by d.kind, d.series_id, s.prefix, s.pos_device_id
  ),
  pur as (
    select b.id, b.is_inter_state, b.taxable_paise, b.igst_paise, b.cgst_paise, b.sgst_paise, b.cess_paise,
           v.gstin as vendor_gstin
    from public.purchase_bills b
    join public.outlets o on o.id = b.outlet_id
    left join public.vendors v on v.id = b.vendor_id
    where v_can_purchases
      and b.business_id = p_business_id
      and b.status = 'posted'
      and b.vendor_invoice_date between v_from and v_to
      and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '')
      and b.outlet_id = any (v_outlets)
  ),
  pur_lines as (
    select b.is_inter_state, b.vendor_gstin, pl.taxable_paise, pl.igst_paise, pl.cgst_paise, pl.sgst_paise, pl.cess_paise,
           coalesce((to_jsonb(pl) ->> 'itc_eligible')::boolean, true) as eligible
    from pur b
    join public.purchase_bill_items pl on pl.purchase_bill_id = b.id
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', v_from, 'to', v_to),
    'business', jsonb_build_object(
      'legal_name', v_business.legal_name, 'trade_name', v_business.trade_name,
      'gst_scheme', v_business.gst_scheme, 'state_code', v_business.state_code,
      'hsn_digits', v_business.hsn_digits, 'gstin', v_business.gstin),
    'gstin', v_gstin,
    'gstins', coalesce((
      select jsonb_agg(g order by g) from (
        select v_business.gstin as g
        union
        select o.gstin from public.outlets o where o.business_id = p_business_id and o.gstin is not null
      ) x where g is not null), '[]'::jsonb),
    'outlets_missing', v_missing,
    'b2cl_threshold_paise', v_b2cl_paise,
    'counts', jsonb_build_object(
      'invoices', (select count(*) from posted),
      'cancelled', (select count(*) from inv where status = 'cancelled'),
      'credit_notes', (select count(*) from notes),
      'b2c_with_gstin', (select count(*) from posted where supply_type = 'b2c' and customer_gstin is not null),
      'lines_without_hsn', (select count(*) from lines where coalesce(hsn_code, '') = '')),
    'big', coalesce((select jsonb_agg(to_jsonb(b) order by b.invoice_date, b.invoice_number) from big b), '[]'::jsonb),
    'small', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.place_of_supply_state, s.is_inter_state, s.gst_rate) from small s
    ), '[]'::jsonb),
    'notes', coalesce((
      select jsonb_agg(to_jsonb(n) || jsonb_build_object('rates', coalesce((
               select jsonb_agg(jsonb_build_object(
                        'gst_rate', r.gst_rate, 'taxable_paise', r.taxable_paise, 'igst_paise', r.igst_paise,
                        'cgst_paise', r.cgst_paise, 'sgst_paise', r.sgst_paise, 'cess_paise', r.cess_paise)
                      order by r.gst_rate)
               from note_rates r where r.note_id = n.id), '[]'::jsonb))
             order by n.credit_note_date, n.credit_note_number)
      from notes n
    ), '[]'::jsonb),
    'hsn', coalesce((
      select jsonb_agg(to_jsonb(h) order by h.section, h.hsn_code, h.gst_rate, h.unit_code) from hsn h
    ), '[]'::jsonb),
    'docs', coalesce((
      select jsonb_agg(to_jsonb(d) order by d.kind desc, d.prefix) from docs d
    ), '[]'::jsonb),
    'purchases', case when v_can_purchases then (
      select jsonb_build_object(
        'bills', (select count(*) from pur),
        'taxable_paise', (select coalesce(sum(taxable_paise), 0) from pur),
        'itc', jsonb_build_object(
          'igst_paise', coalesce(sum(pl.igst_paise), 0), 'cgst_paise', coalesce(sum(pl.cgst_paise), 0),
          'sgst_paise', coalesce(sum(pl.sgst_paise), 0), 'cess_paise', coalesce(sum(pl.cess_paise), 0)),
        'ineligible', jsonb_build_object(
          'igst_paise', coalesce(sum(pl.igst_paise) filter (where not pl.eligible), 0),
          'cgst_paise', coalesce(sum(pl.cgst_paise) filter (where not pl.eligible), 0),
          'sgst_paise', coalesce(sum(pl.sgst_paise) filter (where not pl.eligible), 0),
          'cess_paise', coalesce(sum(pl.cess_paise) filter (where not pl.eligible), 0)),
        'zero_tax_inter_paise', coalesce(sum(pl.taxable_paise) filter (
          where pl.is_inter_state and pl.igst_paise + pl.cgst_paise + pl.sgst_paise + pl.cess_paise = 0), 0),
        'zero_tax_intra_paise', coalesce(sum(pl.taxable_paise) filter (
          where not pl.is_inter_state and pl.igst_paise + pl.cgst_paise + pl.sgst_paise + pl.cess_paise = 0), 0),
        'tax_without_gstin_bills', (
          select count(*) from pur
          where vendor_gstin is null and igst_paise + cgst_paise + sgst_paise + cess_paise > 0),
        'itc_flag_present', v_itc_flag)
      from pur_lines pl
    ) else null end,
    'advances', coalesce((
      select jsonb_agg(to_jsonb(a)) from public.gst_advances_for_period(p_business_id, v_gstin, v_from, v_to) a
    ), '[]'::jsonb),
    'advance_docs', coalesce((
      select jsonb_agg(to_jsonb(a)) from public.gst_advance_documents(p_business_id, v_gstin, v_from, v_to) a
    ), '[]'::jsonb),
    -- No sales channel through an e-commerce operator exists yet (Table 14 stays empty).
    'eco', '[]'::jsonb,
    'lock', v_lock_json
  ) into v_result;

  return v_result;
end;
$$;

revoke execute on function public.gst_return_data(uuid, date, text) from public, anon, authenticated;
grant execute on function public.gst_return_data(uuid, date, text) to authenticated;
