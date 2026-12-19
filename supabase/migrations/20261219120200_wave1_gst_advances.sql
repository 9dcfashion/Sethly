-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 1 joins: advances in the monthly GST pack (GSTR-1 11A, 11B, 13)
-- ════════════════════════════════════════════════════════════════════════════
-- Replaces the two stubs of 20261219080100_gst_return_data.sql (same signatures
-- and columns) with real versions reading the advances register
-- (advance_gst_register, 20261219050100_advances.sql).
--
--   11A  'received': advances received in the month (receipt vouchers, less
--        refund vouchers of the month) that no invoice of the same month used.
--   11B  'adjusted': advances of an EARLIER month used on an invoice of this
--        month (less such adjustments reversed this month by a cancelled bill).
--   An advance received and used in the same month is in neither (its invoice
--   carries the tax). Advances kept on cancellation stay in 11A of their month.
--   Only advances that carry GST (services: bookings, catering) are reported;
--   goods advances carry none (notification 66/2017).
--   13   receipt vouchers (doc 6) and refund vouchers (doc 8) issued in the month,
--        per series, under the seller GSTIN.
-- Both are called only inside gst_return_data(), which checks reports.view; the
-- outlets the caller cannot open are left out, as for bills.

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
  with reg as (
    select r.event, r.event_date, r.place_of_supply_state, r.is_inter_state, r.gst_rate,
           r.taxable_paise, r.cgst_paise, r.sgst_paise, r.igst_paise,
           rv.voucher_date as received_on
    from public.advance_gst_register r
    join public.advance_vouchers v on v.id = r.voucher_id
    -- For a refund voucher, the receipt it pays back; otherwise the voucher itself.
    join public.advance_vouchers rv on rv.id = coalesce(v.against_voucher_id, v.id)
    where r.business_id = p_business_id
      and coalesce(r.seller_gstin, '') = coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), '')
      and r.supply_kind = 'service' and r.gst_rate > 0
      and r.event_date between p_from and p_to
      and public.can_access_outlet(r.outlet_id)
  ),
  tagged as (
    -- 11A: received / refunded this month, and (negative) this month's own advances used this month.
    select 'received'::text as kind, reg.*, 1 as sign from reg where reg.event in ('received', 'refunded')
    union all
    select 'received', reg.*, -1 from reg
    where reg.event in ('adjusted', 'adjustment_reversed') and reg.received_on between p_from and p_to
    union all
    -- 11B: earlier months' advances used (or given back by a cancelled bill) this month.
    select 'adjusted', reg.*, 1 from reg
    where reg.event in ('adjusted', 'adjustment_reversed') and reg.received_on < p_from
  )
  select t.kind, t.place_of_supply_state, t.is_inter_state, t.gst_rate,
         sum(t.sign * t.taxable_paise)::bigint, sum(t.sign * t.igst_paise)::bigint,
         sum(t.sign * t.cgst_paise)::bigint, sum(t.sign * t.sgst_paise)::bigint, 0::bigint
  from tagged t
  group by t.kind, t.place_of_supply_state, t.is_inter_state, t.gst_rate
  having sum(t.sign * t.taxable_paise) <> 0 or sum(t.sign * (t.igst_paise + t.cgst_paise + t.sgst_paise)) <> 0
  order by 1, 2, 3, 4;
$$;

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
  with v as (
    select case when x.kind = 'receipt' then 6 else 8 end as doc_num,
           regexp_replace(x.voucher_number, '/[0-9]+$', '') as series,
           x.voucher_number,
           coalesce(nullif(substring(x.voucher_number from '([0-9]+)$'), ''), '0')::bigint as seq
    from public.advance_vouchers x
    where x.business_id = p_business_id
      and coalesce(x.seller_gstin, '') = coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), '')
      and x.voucher_date between p_from and p_to
      and public.can_access_outlet(x.outlet_id)
  )
  -- Vouchers are never cancelled or deleted; numbers run without gaps per series.
  select v.doc_num, v.series,
         (array_agg(v.voucher_number order by v.seq))[1],
         (array_agg(v.voucher_number order by v.seq desc))[1],
         count(*)::integer, 0
  from v
  group by v.doc_num, v.series
  order by 1, 2;
$$;

revoke execute on function public.gst_advances_for_period(uuid, text, date, date) from public, anon, authenticated;
revoke execute on function public.gst_advance_documents(uuid, text, date, date) from public, anon, authenticated;
