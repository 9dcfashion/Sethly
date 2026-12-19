-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 1 joins: every rupee in the drawer counted once
-- ════════════════════════════════════════════════════════════════════════════
-- The cash drawer (20261219060100) lists every cash source in
-- drawer_cash_entries(). The features built next to it add theirs here:
--
--   khata_receipt    + cash received against a customer's khata (customer_receipts),
--                      the whole receipt, also the part kept as their advance. The
--                      bill payment rows a receipt writes (khata_allocations
--                      .sales_payment_id) are NOT counted again as cash collected,
--                      and a bill they paid being cancelled takes nothing out of the
--                      drawer (the money goes back to the customer's khata).
--   advance_receipt  + advance taken in cash on a pre-order or booking (receipt voucher).
--   refund_voucher   − advance given back in cash (refund voucher).
--   cash_tip         + a tip a guest left in cash (bill_tips), not part of the bill.
--   gift_voucher     + gift vouchers sold for cash (gift_voucher_sales; redeeming one is
--                      not money in).
--   rider_difference − / + a rider handed over less / more cash than his cash bills
--                      (the bills of a hand-over are already cash sales: only the
--                      difference is added, so nothing is counted twice).
--   supplier_payment − a supplier paid in cash from this counter ("Pay supplier",
--                      supplier_payments with its outlet; the bill payments it writes
--                      are not counted again). A payment removed by mistake drops out.
--   Exchanges: cash given back is already a cash refund on the credit note
--   (refund_mode 'cash'); store credit kept or used is not cash.
--
-- Payments by an advance ('advance'), a credit note ('store_credit'), an old item
-- taken in exchange ('exchange'), a finance company ('finance'), a bank offer
-- ('bank_offer') or a gift voucher ('voucher') are not money received that day:
-- they are left out of the money by mode (drawer_modes, the Day close payments)
-- and listed apart as "settled without money".

-- Which counter a supplier was paid from (pay_vendor fills it, 20261219120400).
alter table public.supplier_payments
  add column if not exists outlet_id uuid references public.outlets (id) on delete restrict;
create index if not exists supplier_payments_outlet_idx on public.supplier_payments (outlet_id, paid_on);

create or replace function public.drawer_cash_entries(p_outlet_id uuid, p_from timestamptz, p_to timestamptz)
returns table (source text, ref_id uuid, invoice_id uuid, label text, amount_paise bigint, happened_at timestamptz,
               user_id uuid)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
  v_from_date date := (p_from at time zone 'Asia/Kolkata')::date - 1;
  v_to_date date := (p_to at time zone 'Asia/Kolkata')::date + 1;
begin
  select o.business_id into v_business from public.outlets o where o.id = p_outlet_id;
  if v_business is null then
    return;
  end if;

  return query
  with pay as (
    -- Cash payments of the outlet's bills (and payments a correction moved into cash).
    select sp.id, sp.invoice_id, sp.mode, sp.amount_paise, sp.is_collection, sp.created_by,
           public.drawer_payment_time(sp.created_at, sp.received_on) as at,
           i.invoice_number,
           exists (select 1 from public.khata_allocations ka where ka.sales_payment_id = sp.id) as khata
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    left join public.payment_corrections pc on pc.payment_id = sp.id
    where sp.business_id = v_business and sp.received_on between v_from_date and v_to_date
      and i.outlet_id = p_outlet_id
      and (sp.mode = 'cash' or pc.to_mode = 'cash')
  )
  -- 1. Cash taken on a bill, or collected later against it (a khata receipt's share
  --    of a bill is counted once, as the receipt: branch 6).
  select case when pay.is_collection then 'cash_collection' else 'cash_sale' end::text, pay.id, pay.invoice_id,
         pay.invoice_number::text, pay.amount_paise, pay.at, pay.created_by
  from pay
  where pay.mode = 'cash' and not pay.khata and pay.at >= p_from and pay.at < p_to
  union all
  -- 2. A payment moved out of cash (−) or into cash (+), at the payment's own time.
  select 'mode_fix'::text, pc.id, pc.invoice_id, pay.invoice_number::text,
         case when pc.to_mode = 'cash' then pc.amount_paise else -pc.amount_paise end, pay.at, pc.corrected_by
  from public.payment_corrections pc
  join pay on pay.id = pc.payment_id
  where (pc.from_mode = 'cash' or pc.to_mode = 'cash') and pay.at >= p_from and pay.at < p_to
  union all
  -- 3. The cash of a bill goes out when the bill is cancelled (whenever the bill was made).
  --    Money a khata receipt put on the bill stays: it goes back to the customer's khata.
  select 'bill_cancelled'::text, x.id, x.invoice_id, x.invoice_number::text, -x.cash_now, x.cancelled_at, x.cancelled_by
  from (
    select sp.id, i.id as invoice_id, i.invoice_number, i.cancelled_at, i.cancelled_by,
           case when sp.mode = 'cash' then sp.amount_paise - coalesce(case when pc.from_mode = 'cash' then pc.amount_paise end, 0)
                else coalesce(case when pc.to_mode = 'cash' then pc.amount_paise end, 0) end as cash_now
    from public.sales_invoices i
    join public.sales_payments sp on sp.invoice_id = i.id
    left join public.payment_corrections pc on pc.payment_id = sp.id
    where i.outlet_id = p_outlet_id and i.status = 'cancelled' and i.cancelled_at >= p_from and i.cancelled_at < p_to
      and not exists (select 1 from public.khata_allocations ka where ka.sales_payment_id = sp.id)
  ) x
  where x.cash_now > 0
  union all
  -- 4. Cash refunds on credit notes (returns, and cash given back in an exchange).
  select 'cash_refund'::text, c.id, c.invoice_id, c.credit_note_number::text, -c.refund_paise, c.created_at, c.created_by
  from public.credit_notes c
  where c.business_id = v_business and c.outlet_id = p_outlet_id
    and c.credit_note_date between v_from_date and v_to_date
    and c.refund_mode = 'cash' and c.refund_paise > 0 and c.created_at >= p_from and c.created_at < p_to
  union all
  -- 5. Paid out, taken out (owner / bank), put in.
  select m.kind, m.id, null::uuid, coalesce(m.category, m.note, m.kind)::text,
         case when m.kind = 'cash_in' then m.amount_paise else -m.amount_paise end, m.created_at, m.created_by
  from public.cash_movements m
  where m.outlet_id = p_outlet_id and m.voided_at is null and m.created_at >= p_from and m.created_at < p_to
  union all
  -- 6. Khata: cash received against a customer at this counter (the whole receipt).
  select 'khata_receipt'::text, r.id, null::uuid, r.receipt_number::text, r.amount_paise,
         public.drawer_payment_time(r.created_at, r.receipt_date), r.created_by
  from public.customer_receipts r
  where r.outlet_id = p_outlet_id and r.mode = 'cash' and r.receipt_date between v_from_date and v_to_date
    and public.drawer_payment_time(r.created_at, r.receipt_date) >= p_from
    and public.drawer_payment_time(r.created_at, r.receipt_date) < p_to
  union all
  -- 7. Advances: taken in cash (+, receipt voucher) or given back in cash (−, refund voucher).
  select case when v.kind = 'receipt' then 'advance_receipt' else 'refund_voucher' end::text, v.id, null::uuid,
         v.voucher_number::text, case when v.kind = 'receipt' then v.amount_paise else -v.amount_paise end,
         public.drawer_payment_time(v.created_at, v.voucher_date), v.created_by
  from public.advance_vouchers v
  where v.outlet_id = p_outlet_id and v.mode = 'cash' and v.voucher_date between v_from_date and v_to_date
    and public.drawer_payment_time(v.created_at, v.voucher_date) >= p_from
    and public.drawer_payment_time(v.created_at, v.voucher_date) < p_to
  union all
  -- 8. Tips left in cash (not part of the bill).
  select 'cash_tip'::text, t.id, t.invoice_id, i.invoice_number::text, t.amount_paise, t.created_at, t.created_by
  from public.bill_tips t
  join public.sales_invoices i on i.id = t.invoice_id
  where t.outlet_id = p_outlet_id and t.mode = 'cash' and t.tip_date between v_from_date and v_to_date
    and t.created_at >= p_from and t.created_at < p_to
  union all
  -- 9. Suppliers paid in cash from this counter.
  select 'supplier_payment'::text, sp.id, null::uuid, coalesce(v.name, 'Supplier')::text, -sp.amount_paise,
         public.drawer_payment_time(sp.created_at, sp.paid_on), sp.created_by
  from public.supplier_payments sp
  left join public.vendors v on v.id = sp.vendor_id
  where sp.outlet_id = p_outlet_id and sp.mode = 'cash' and sp.removed_at is null
    and sp.paid_on between v_from_date and v_to_date
    and public.drawer_payment_time(sp.created_at, sp.paid_on) >= p_from
    and public.drawer_payment_time(sp.created_at, sp.paid_on) < p_to
  union all
  -- 10. Gift vouchers sold for cash.
  select 'gift_voucher'::text, g.id, null::uuid, g.receipt_number::text, g.total_paise,
         public.drawer_payment_time(g.created_at, g.sale_date), g.created_by
  from public.gift_voucher_sales g
  where g.outlet_id = p_outlet_id and g.mode = 'cash' and g.sale_date between v_from_date and v_to_date
    and public.drawer_payment_time(g.created_at, g.sale_date) >= p_from
    and public.drawer_payment_time(g.created_at, g.sale_date) < p_to
  union all
  -- 11. A rider's hand-over: his cash bills are already cash sales; only what he handed in
  --     beyond them (or short of them) is added. The float he takes out is not recorded
  --     going out, so the float he brings back is not counted coming in.
  select 'rider_difference'::text, h.id, null::uuid, coalesce(r.name, 'Rider')::text,
         (h.cash_paise - h.float_paise) - h.expected_cash_paise, h.created_at, h.created_by
  from public.rider_handovers h
  left join public.riders r on r.id = h.rider_id
  where h.outlet_id = p_outlet_id and h.created_at >= p_from and h.created_at < p_to
    and (h.cash_paise - h.float_paise) <> h.expected_cash_paise
  -- 12. ── Other features: add `union all` branches here (same columns, signed) ──
  ;
end;
$$;

revoke execute on function public.drawer_cash_entries(uuid, timestamptz, timestamptz) from public, anon, authenticated;

-- Same as 20261219060100, with the new sources in reading order.
create or replace function public.drawer_summary(p_outlet_id uuid, p_from timestamptz, p_to timestamptz, p_float bigint)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with e as (
    select * from public.drawer_cash_entries(p_outlet_id, p_from, p_to)
  ),
  s as (
    select e.source, sum(e.amount_paise)::bigint as amount, count(*)::int as n from e group by e.source
  )
  select jsonb_build_object(
    'from', p_from,
    'to', p_to,
    'float_paise', coalesce(p_float, 0),
    'expected_paise', coalesce(p_float, 0) + coalesce((select sum(amount) from s), 0),
    'components', coalesce((
      select jsonb_agg(jsonb_build_object('source', s.source, 'amount_paise', s.amount, 'count', s.n)
                       order by coalesce(array_position(array['cash_sale', 'cash_collection', 'khata_receipt', 'advance_receipt',
                                                              'gift_voucher', 'cash_tip', 'rider_difference', 'cash_refund',
                                                              'refund_voucher', 'bill_cancelled', 'mode_fix', 'paid_out',
                                                              'supplier_payment', 'pickup', 'cash_in'], s.source), 50), s.source)
      from s), '[]'::jsonb));
$$;

revoke execute on function public.drawer_summary(uuid, timestamptz, timestamptz, bigint) from public, anon, authenticated;

-- Money received by mode in a window (after mode corrections), and the bills made.
-- Same as 20261219060100, plus: khata receipts (the whole receipt, by its mode,
-- instead of the bill payments it wrote), advances taken on pre-orders and
-- bookings, and, apart, what was paid with an advance or a credit note
-- ('settled': no money came in for it).
create or replace function public.drawer_modes(p_outlet_id uuid, p_from timestamptz, p_to timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with pay as (
    select sp.id, sp.mode, sp.amount_paise, pc.to_mode, coalesce(pc.amount_paise, 0) as moved,
           exists (select 1 from public.khata_allocations ka where ka.sales_payment_id = sp.id) as khata
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    left join public.payment_corrections pc on pc.payment_id = sp.id
    where i.outlet_id = p_outlet_id and i.status = 'posted'
      and sp.mode not in ('credit', 'advance', 'store_credit', 'exchange', 'finance', 'bank_offer', 'voucher')
      and public.drawer_payment_time(sp.created_at, sp.received_on) >= p_from
      and public.drawer_payment_time(sp.created_at, sp.received_on) < p_to
  ),
  parts as (
    -- A khata receipt's bill payments count as the receipt (below); only a mode fix on them moves money here.
    select mode, case when khata then -moved else amount_paise - moved end as amount from pay
    union all
    select to_mode, moved from pay where to_mode is not null
    union all
    select r.mode, r.amount_paise
    from public.customer_receipts r
    where r.outlet_id = p_outlet_id
      and public.drawer_payment_time(r.created_at, r.receipt_date) >= p_from
      and public.drawer_payment_time(r.created_at, r.receipt_date) < p_to
    union all
    select v.mode, v.amount_paise
    from public.advance_vouchers v
    where v.outlet_id = p_outlet_id and v.kind = 'receipt'
      and public.drawer_payment_time(v.created_at, v.voucher_date) >= p_from
      and public.drawer_payment_time(v.created_at, v.voucher_date) < p_to
    union all
    select g.mode, g.total_paise
    from public.gift_voucher_sales g
    where g.outlet_id = p_outlet_id
      and public.drawer_payment_time(g.created_at, g.sale_date) >= p_from
      and public.drawer_payment_time(g.created_at, g.sale_date) < p_to
  ),
  modes as (
    select mode, sum(amount)::bigint as amount from parts where amount <> 0 group by mode
  ),
  settled as (
    select sp.mode, sum(sp.amount_paise)::bigint as amount
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    where i.outlet_id = p_outlet_id and i.status = 'posted'
      and sp.mode in ('advance', 'store_credit', 'exchange', 'finance', 'bank_offer', 'voucher')
      and public.drawer_payment_time(sp.created_at, sp.received_on) >= p_from
      and public.drawer_payment_time(sp.created_at, sp.received_on) < p_to
    group by sp.mode
  ),
  bills as (
    select count(*)::int as n, coalesce(sum(i.total_paise), 0)::bigint as total,
           coalesce(sum(i.amount_due_paise), 0)::bigint as due
    from public.sales_invoices i
    where i.outlet_id = p_outlet_id and i.status = 'posted' and i.created_at >= p_from and i.created_at < p_to
  )
  select jsonb_build_object(
    'modes', coalesce((select jsonb_agg(jsonb_build_object('mode', m.mode, 'amount_paise', m.amount)
                                        order by coalesce(array_position(array['cash', 'upi', 'card', 'bank_transfer', 'cheque'], m.mode), 9))
                       from modes m), '[]'::jsonb),
    'settled', coalesce((select jsonb_agg(jsonb_build_object('mode', s.mode, 'amount_paise', s.amount) order by s.mode)
                         from settled s where s.amount <> 0), '[]'::jsonb),
    'bill_count', (select n from bills),
    'bills_paise', (select total from bills),
    'credit_paise', (select due from bills));
$$;

revoke execute on function public.drawer_modes(uuid, timestamptz, timestamptz) from public, anon, authenticated;

-- ── Day close numbers ───────────────────────────────────────────────────────
-- day_close_build_summary as in 20261208000300_day_close.sql, with the money of
-- the day counted once: a khata receipt is one collection (the whole receipt, at
-- the outlet that took it) instead of the bill payments it wrote; advances taken
-- and given back on pre-orders and bookings are their own column; payments by an
-- advance or a credit note are listed apart ('settled') and are not money received.

create or replace function public.day_close_build_summary(p_outlet_id uuid, p_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
  v_biz uuid;
  v_sales jsonb;
  v_cancelled_bills jsonb;
  v_modes jsonb;
  v_bills_paid bigint;
  v_collections bigint;
  v_cash_bills bigint;
  v_cash_collections bigint;
  v_refunds bigint;
  v_tabs jsonb;
  v_advances bigint;
  v_cash_advances bigint;
  v_cash_tips bigint;
  v_settled jsonb;
  v_discounts jsonb;
  v_voids jsonb;
  v_comps jsonb;
  v_orders jsonb;
  v_cancelled jsonb;
  v_running jsonb;
  v_top jsonb;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found then
    raise exception 'Outlet not found' using hint = 'invalid';
  end if;
  if p_date is null then
    raise exception 'Choose a date' using hint = 'invalid';
  end if;
  v_biz := v_outlet.business_id;

  -- Bills of the day.
  select jsonb_build_object(
           'bill_count', count(*),
           'total_paise', coalesce(sum(i.total_paise), 0)::bigint,
           'average_paise', case when count(*) = 0 then 0
                                 else round(sum(i.total_paise)::numeric / count(*))::bigint end,
           'taxable_paise', coalesce(sum(i.taxable_paise), 0)::bigint,
           'tax_paise', coalesce(sum(i.cgst_paise + i.sgst_paise + i.igst_paise + i.cess_paise), 0)::bigint,
           'discount_paise', coalesce(sum(i.discount_paise), 0)::bigint,
           'due_paise', coalesce(sum(i.amount_due_paise), 0)::bigint)
  into v_sales
  from public.sales_invoices i
  where i.outlet_id = p_outlet_id and i.business_id = v_biz and i.invoice_date = p_date and i.status = 'posted';

  select jsonb_build_object('count', count(*), 'total_paise', coalesce(sum(i.total_paise), 0)::bigint)
  into v_cancelled_bills
  from public.sales_invoices i
  where i.outlet_id = p_outlet_id and i.business_id = v_biz and i.invoice_date = p_date and i.status = 'cancelled';

  -- Money received that day, by mode. Payments of bills cancelled since do not count.
  -- kind: bill (paid with the bill), collection (paid later against a bill, or a
  -- khata receipt taken here: the whole receipt, instead of the bill payments it
  -- wrote), advance (pre-order / booking advances taken, less those given back),
  -- settled (paid by an advance or a credit note: no money came in), credit (tab).
  with pay as (
    select sp.mode,
           case when sp.mode in ('advance', 'store_credit', 'exchange', 'finance', 'bank_offer', 'voucher') then 'settled'
                when sp.mode = 'credit' then 'credit'
                when sp.is_collection then 'collection' else 'bill' end as kind,
           sp.amount_paise, sp.invoice_id
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    where sp.business_id = v_biz and sp.received_on = p_date
      and i.outlet_id = p_outlet_id and i.status = 'posted'
      and not exists (select 1 from public.khata_allocations ka where ka.sales_payment_id = sp.id)
    union all
    select r.mode, 'collection', r.amount_paise, null::uuid
    from public.customer_receipts r
    where r.business_id = v_biz and r.outlet_id = p_outlet_id and r.receipt_date = p_date
    union all
    select v.mode, 'advance', case when v.kind = 'receipt' then v.amount_paise else -v.amount_paise end, null::uuid
    from public.advance_vouchers v
    where v.business_id = v_biz and v.outlet_id = p_outlet_id and v.voucher_date = p_date
    union all
    -- Gift vouchers sold: money taken in advance too (no bill, no GST).
    select g.mode, 'advance', g.total_paise, null::uuid
    from public.gift_voucher_sales g
    where g.business_id = v_biz and g.outlet_id = p_outlet_id and g.sale_date = p_date
  ),
  modes as (
    select mode,
           coalesce(sum(amount_paise) filter (where kind = 'bill'), 0)::bigint as bills_paise,
           coalesce(sum(amount_paise) filter (where kind = 'collection'), 0)::bigint as collections_paise,
           coalesce(sum(amount_paise) filter (where kind = 'advance'), 0)::bigint as advances_paise,
           coalesce(sum(amount_paise), 0)::bigint as total_paise,
           count(*)::int as payment_count
    from pay
    where kind in ('bill', 'collection', 'advance')
    group by mode
  ),
  settled as (
    select mode, coalesce(sum(amount_paise), 0)::bigint as total_paise, count(*)::int as payment_count
    from pay
    where kind = 'settled'
    group by mode
  )
  select
    coalesce((select jsonb_agg(jsonb_build_object('mode', m.mode, 'bills_paise', m.bills_paise,
                                                  'collections_paise', m.collections_paise,
                                                  'advances_paise', m.advances_paise,
                                                  'total_paise', m.total_paise, 'count', m.payment_count)
                               order by coalesce(array_position(array['cash', 'upi', 'card', 'bank_transfer', 'cheque'], m.mode), 9), m.mode)
              from modes m), '[]'::jsonb),
    coalesce((select sum(bills_paise) from modes), 0)::bigint,
    coalesce((select sum(collections_paise) from modes), 0)::bigint,
    coalesce((select sum(advances_paise) from modes), 0)::bigint,
    coalesce((select bills_paise from modes where mode = 'cash'), 0)::bigint,
    coalesce((select collections_paise from modes where mode = 'cash'), 0)::bigint,
    coalesce((select advances_paise from modes where mode = 'cash'), 0)::bigint,
    coalesce((select jsonb_agg(jsonb_build_object('mode', st.mode, 'total_paise', st.total_paise, 'count', st.payment_count)
                               order by st.mode)
              from settled st), '[]'::jsonb),
    (select jsonb_build_object('count', count(distinct invoice_id), 'total_paise', coalesce(sum(amount_paise), 0)::bigint)
     from pay where kind = 'credit')
  into v_modes, v_bills_paid, v_collections, v_advances, v_cash_bills, v_cash_collections, v_cash_advances, v_settled, v_tabs;

  -- Cash handed back on credit notes (returns) that day.
  select coalesce(sum(c.refund_paise), 0)::bigint into v_refunds
  from public.credit_notes c
  where c.outlet_id = p_outlet_id and c.business_id = v_biz and c.credit_note_date = p_date
    and c.refund_mode = 'cash';

  -- Tips left in cash that day (not part of the bills, but in the drawer).
  select coalesce(sum(t.amount_paise), 0)::bigint into v_cash_tips
  from public.bill_tips t
  where t.outlet_id = p_outlet_id and t.business_id = v_biz and t.tip_date = p_date and t.mode = 'cash';

  -- Discounts on the day's bills, by who made the bill.
  with d as (
    select i.created_by, i.discount_paise
    from public.sales_invoices i
    where i.outlet_id = p_outlet_id and i.business_id = v_biz and i.invoice_date = p_date
      and i.status = 'posted' and i.discount_paise > 0
  ),
  staff as (
    select created_by, count(*)::int as n, sum(discount_paise)::bigint as amount
    from d group by created_by
  )
  select jsonb_build_object(
           'count', (select count(*) from d),
           'amount_paise', coalesce((select sum(discount_paise) from d), 0)::bigint,
           'by_staff', coalesce((
             select jsonb_agg(jsonb_build_object('user_id', s.created_by, 'name', public.day_close_person(s.created_by),
                                                 'count', s.n, 'amount_paise', s.amount)
                              order by s.amount desc, s.n desc)
             from staff s), '[]'::jsonb))
  into v_discounts;

  -- Items cancelled after the KOT (not those of a cancelled or rejected order).
  with v as (
    select oi.id, oi.name, oi.variant_label, oi.quantity, oi.void_reason, oi.voided_by, oi.voided_at,
           o.order_no, p.food_type,
           public.day_close_item_value(oi.quantity, oi.unit_price_paise, oi.modifiers) as amount
    from public.orders o
    join public.order_items oi on oi.order_id = o.id
    left join public.products p on p.id = oi.product_id
    -- Driven by the day's orders (outlet + date index), not every item ever voided at the outlet.
    where o.outlet_id = p_outlet_id and o.business_id = v_biz and o.order_date = p_date
      and oi.status = 'void'
      -- Only a whole cancelled order can hide its items here: a single item voided with a typed
      -- reason that happens to start with 'Order cancelled:' still counts.
      and not (o.status = 'cancelled'
               and (coalesce(oi.void_reason, '') like 'Order cancelled:%'
                    or coalesce(oi.void_reason, '') like 'Order rejected:%'))
  ),
  staff as (
    select voided_by, count(*)::int as n, sum(amount)::bigint as amount from v group by voided_by
  )
  select jsonb_build_object(
           'count', (select count(*) from v),
           'amount_paise', coalesce((select sum(amount) from v), 0)::bigint,
           'by_staff', coalesce((
             select jsonb_agg(jsonb_build_object('user_id', s.voided_by, 'name', public.day_close_person(s.voided_by),
                                                 'count', s.n, 'amount_paise', s.amount)
                              order by s.n desc, s.amount desc)
             from staff s), '[]'::jsonb),
           'items', coalesce((
             select jsonb_agg(to_jsonb(x) order by x.happened_at desc nulls last) from (
               select v.id, v.name, v.variant_label, v.food_type, v.quantity, v.amount as amount_paise,
                      v.void_reason as reason, public.day_close_person(v.voided_by) as by_name,
                      v.order_no, v.voided_at as happened_at
               from v order by v.voided_at desc nulls last limit 30
             ) x), '[]'::jsonb))
  into v_voids;

  -- Free dishes. Who comped a dish is in the audit log (latest 'order.item_comped').
  with c as (
    select oi.id, oi.name, oi.variant_label, oi.quantity, oi.comp_reason, o.order_no, p.food_type,
           public.day_close_item_value(oi.quantity, oi.unit_price_paise, oi.modifiers) as amount,
           a.actor_id as comped_by, a.created_at as comped_at
    from public.orders o
    join public.order_items oi on oi.order_id = o.id
    left join public.products p on p.id = oi.product_id
    left join lateral (
      select al.actor_id, al.created_at
      from public.audit_log al
      where al.entity = 'order_items' and al.entity_id = oi.id and al.action = 'order.item_comped'
      order by al.created_at desc
      limit 1
    ) a on true
    where o.outlet_id = p_outlet_id and o.business_id = v_biz and o.order_date = p_date and o.status <> 'cancelled'
      and oi.is_comp and oi.status <> 'void'
  ),
  staff as (
    select comped_by, count(*)::int as n, sum(amount)::bigint as amount from c group by comped_by
  )
  select jsonb_build_object(
           'count', (select count(*) from c),
           'amount_paise', coalesce((select sum(amount) from c), 0)::bigint,
           'by_staff', coalesce((
             select jsonb_agg(jsonb_build_object('user_id', s.comped_by, 'name', public.day_close_person(s.comped_by),
                                                 'count', s.n, 'amount_paise', s.amount)
                              order by s.n desc, s.amount desc)
             from staff s), '[]'::jsonb),
           'items', coalesce((
             select jsonb_agg(to_jsonb(x) order by x.happened_at desc nulls last) from (
               select c.id, c.name, c.variant_label, c.food_type, c.quantity, c.amount as amount_paise,
                      c.comp_reason as reason, public.day_close_person(c.comped_by) as by_name,
                      c.order_no, c.comped_at as happened_at
               from c order by c.comped_at desc nulls last limit 30
             ) x), '[]'::jsonb))
  into v_comps;

  -- Orders of the day (merged-away and cancelled orders left out), with what their bills came to.
  with ord as (
    select o.id, o.order_type, o.channel, o.guests
    from public.orders o
    where o.outlet_id = p_outlet_id and o.business_id = v_biz and o.order_date = p_date and o.status <> 'cancelled'
  ),
  paid as (
    select b.order_id, sum(i.total_paise)::bigint as total
    from public.order_bills b
    join public.sales_invoices i on i.id = b.invoice_id and i.status = 'posted'
    where b.order_id in (select id from ord)
    group by b.order_id
  ),
  by_type as (
    select ord.order_type, count(*)::int as n, coalesce(sum(paid.total), 0)::bigint as sales
    from ord left join paid on paid.order_id = ord.id
    group by ord.order_type
  ),
  by_channel as (
    select channel, count(*)::int as n from ord group by channel
  )
  select jsonb_build_object(
           'count', (select count(*) from ord),
           'guests', coalesce((select sum(guests) from ord where order_type = 'dine_in'), 0)::int,
           'by_type', coalesce((
             select jsonb_agg(jsonb_build_object('order_type', t.order_type, 'count', t.n, 'sales_paise', t.sales)
                              order by array_position(array['dine_in', 'takeaway', 'delivery'], t.order_type))
             from by_type t), '[]'::jsonb),
           'by_channel', coalesce((
             select jsonb_agg(jsonb_build_object('channel', ch.channel, 'count', ch.n)
                              order by ch.n desc, ch.channel)
             from by_channel ch), '[]'::jsonb))
  into v_orders;

  -- Whole orders cancelled (or QR orders turned down) that day. A merge is not a cancellation.
  -- "Sent" items are those the kitchen had when the order was cancelled; an item voided on its
  -- own before that is already under item voids, so it is not counted twice.
  with x as (
    select o.id, o.order_no, o.order_type, o.channel, o.cancel_reason, o.cancelled_by, o.cancelled_at,
           exists (select 1 from public.order_items r
                   where r.order_id = o.id and r.void_reason like 'Order rejected:%') as rejected,
           (select count(*) from public.order_items s
            where s.order_id = o.id and s.sent_at is not null
              and (s.status <> 'void' or s.void_reason like 'Order cancelled:%'
                   or s.void_reason like 'Order rejected:%'))::int as items_sent,
           coalesce((select sum(public.day_close_item_value(s.quantity, s.unit_price_paise, s.modifiers))
                     from public.order_items s
                     where s.order_id = o.id and s.sent_at is not null
                       and (s.status <> 'void' or s.void_reason like 'Order cancelled:%'
                            or s.void_reason like 'Order rejected:%')), 0)::bigint as sent_amount
    from public.orders o
    where o.outlet_id = p_outlet_id and o.business_id = v_biz and o.order_date = p_date and o.status = 'cancelled'
      and coalesce(o.cancel_reason, '') !~ '^Merged into #[0-9]+$'
  )
  select jsonb_build_object(
           'count', (select count(*) from x),
           'after_kot', (select count(*) from x where items_sent > 0),
           'list', coalesce((
             select jsonb_agg(to_jsonb(y) order by y.cancelled_at desc nulls last) from (
               select x.id, x.order_no, x.order_type, x.channel, x.cancel_reason as reason,
                      public.day_close_person(x.cancelled_by) as by_name, x.rejected, x.items_sent,
                      x.sent_amount as sent_amount_paise, x.cancelled_at
               from x order by x.cancelled_at desc nulls last limit 30
             ) y), '[]'::jsonb))
  into v_cancelled;

  -- Orders still running (from this day or earlier) at the moment of asking.
  with r as (
    select o.id, o.order_no, o.order_date, o.status, o.order_type, o.created_at, t.name as table_name,
           coalesce((select sum(public.day_close_item_value(oi.quantity, oi.unit_price_paise, oi.modifiers))
                     from public.order_items oi
                     where oi.order_id = o.id and oi.status <> 'void' and not oi.is_comp), 0)::bigint as amount
    from public.orders o
    left join public.dining_tables t on t.id = o.table_id
    where o.outlet_id = p_outlet_id and o.business_id = v_biz
      and o.status in ('pending', 'open', 'billed') and o.order_date <= p_date
  )
  select jsonb_build_object(
           'count', (select count(*) from r),
           'pending', (select count(*) from r where status = 'pending'),
           'open', (select count(*) from r where status = 'open'),
           'billed', (select count(*) from r where status = 'billed'),
           'amount_paise', coalesce((select sum(amount) from r), 0)::bigint,
           'list', coalesce((
             select jsonb_agg(to_jsonb(y) order by y.created_at) from (
               select r.id, r.order_no, r.order_date, r.status, r.order_type, r.table_name,
                      r.amount as amount_paise, r.created_at
               from r order by r.created_at limit 20
             ) y), '[]'::jsonb))
  into v_running;

  -- Best sellers: menu items (not add-ons, free dishes or service charge) on the day's bills.
  select coalesce(jsonb_agg(to_jsonb(t) order by t.quantity desc, t.name), '[]'::jsonb)
  into v_top
  from (
    select it.product_id, max(it.description) as name, max(p.food_type) as food_type,
           sum(it.quantity) as quantity, sum(it.total_paise)::bigint as total_paise
    from public.sales_invoice_items it
    join public.sales_invoices i on i.id = it.invoice_id
    left join public.products p on p.id = it.product_id
    where i.outlet_id = p_outlet_id and i.business_id = v_biz and i.invoice_date = p_date
      and i.status = 'posted' and it.product_id is not null
    group by it.product_id
    order by sum(it.quantity) desc, max(it.description)
    limit 5
  ) t;

  return jsonb_build_object(
    'version', 1,
    'date', p_date,
    'outlet', jsonb_build_object('id', v_outlet.id, 'name', v_outlet.name),
    'generated_at', now(),
    'sales', v_sales,
    'cancelled_bills', v_cancelled_bills,
    'payments', jsonb_build_object('modes', v_modes, 'received_paise', v_bills_paid + v_collections + v_advances,
                                   'bills_paise', v_bills_paid, 'collections_paise', v_collections,
                                   'advances_paise', v_advances, 'settled', v_settled),
    'tabs', v_tabs,
    'cash', jsonb_build_object('bills_paise', v_cash_bills, 'collections_paise', v_cash_collections,
                               'advances_paise', v_cash_advances, 'tips_paise', v_cash_tips,
                               'received_paise', v_cash_bills + v_cash_collections + v_cash_advances, 'refunds_paise', v_refunds,
                               'expected_paise', v_cash_bills + v_cash_collections + v_cash_advances + v_cash_tips - v_refunds),
    'discounts', v_discounts,
    'voids', v_voids,
    'comps', v_comps,
    'orders', v_orders || jsonb_build_object('cancelled', v_cancelled, 'running', v_running),
    'top_dishes', v_top
  );
end;
$$;

revoke execute on function public.day_close_build_summary(uuid, date) from public, anon, authenticated;
