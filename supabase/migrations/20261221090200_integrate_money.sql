-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 integration (3/4): every rupee once in the drawer and Day close
-- ════════════════════════════════════════════════════════════════════════════
--   * refund_failed (refunds) dated Day close / the cash paid-out by the calendar day:
--     it now uses the outlet's business day (controls: day_ends_at, early close).
--   * A refund that failed and was paid another way stayed in "money out" in its first
--     mode: drawer_modes now leaves out the failed part and counts what replaced it in its
--     own mode (UPI/card/bank again; cash is already a "Refund" paid-out; store credit is
--     not money). A split refund (store credit + money) already keeps only the money part
--     on the credit note (refunds), so it is counted once.
--   * Khata cheques (khata wave 2): a cheque not cleared yet is not money in: shown as
--     "cheques in hand"; it counts the day it clears; one returned unpaid after it was
--     counted comes off the day it came back. Old cheques (no status) count as before.
--   * Money not matched yet (unmatched_receipts) is money in the day it came, once: the
--     receipt made when it is matched to a customer is not counted again; money marked
--     "not ours" is not counted.
--   * report_payment_modes: a bill payment written by a cheque that came back unpaid is
--     taken off on the day it came back (kind 'bounced').
--   * Mode 'channel' (paid on the app) is already "settled, no money in" in drawer_modes
--     and Day close, and an app refund (refund_mode 'channel') is not money out
--     (controls); report_payment_modes leaves it out of its total in the app.
-- New: khata_money_rows (the khata money of a window), cheques_in_hand.
-- Re-created, same signatures: refund_failed (20261221030000), drawer_cash_entries,
-- drawer_modes (20261221040300), day_close_build_summary (20261221040100),
-- report_payment_modes (20261112000700).

-- ── 1. Khata money of a window ──────────────────────────────────────────────
-- One row per rupee movement (signed), at the moment the drawer counts it.
create or replace function public.khata_money_rows(p_outlet_id uuid, p_from timestamptz, p_to timestamptz)
returns table (source text, ref_id uuid, label text, mode text, amount_paise bigint, happened_at timestamptz, user_id uuid)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with d as (
    select (p_from at time zone 'Asia/Kolkata')::date - 1 as d1, (p_to at time zone 'Asia/Kolkata')::date + 1 as d2
  ),
  rows as (
    -- Receipts (an old cheque without a status too), except one made by matching parked money.
    select 'khata_receipt'::text as source, r.id as ref_id, r.receipt_number::text as label, r.mode, r.amount_paise,
           public.drawer_payment_time(r.created_at, r.receipt_date) as happened_at, r.created_by as user_id
    from public.customer_receipts r, d
    where r.outlet_id = p_outlet_id and r.receipt_date between d.d1 and d.d2
      and (r.mode <> 'cheque' or r.cheque_status is null)
      and not exists (select 1 from public.unmatched_receipts u where u.receipt_id = r.id)
    union all
    -- A cheque counts the day it cleared (also one that later came back: it is taken off then).
    select 'cheque_cleared', r.id, r.receipt_number::text, r.mode, r.amount_paise,
           public.drawer_payment_time(r.created_at, r.cheque_cleared_on), r.created_by
    from public.customer_receipts r, d
    where r.outlet_id = p_outlet_id and r.mode = 'cheque' and r.cheque_status in ('cleared', 'bounced')
      and r.cheque_cleared_on between d.d1 and d.d2
      and not exists (select 1 from public.unmatched_receipts u where u.receipt_id = r.id)
    union all
    -- A counted cheque that came back unpaid: off the day it came back.
    select 'cheque_bounced', r.id, r.receipt_number::text, r.mode, -r.amount_paise,
           public.drawer_payment_time(r.created_at, r.cheque_bounced_on), r.created_by
    from public.customer_receipts r, d
    where r.outlet_id = p_outlet_id and r.mode = 'cheque' and r.cheque_status = 'bounced'
      and r.cheque_cleared_on is not null and r.cheque_bounced_on between d.d1 and d.d2
      and not exists (select 1 from public.unmatched_receipts u where u.receipt_id = r.id)
    union all
    -- Money with no name yet (or matched later): the day it came.
    select 'unmatched_receipt', u.id, coalesce(u.payer_name, u.reference, 'Money not matched yet')::text, u.mode, u.amount_paise,
           public.drawer_payment_time(u.created_at, u.received_on), u.created_by
    from public.unmatched_receipts u, d
    where u.outlet_id = p_outlet_id and u.status in ('open', 'matched') and u.received_on between d.d1 and d.d2
  )
  select * from rows where rows.happened_at >= p_from and rows.happened_at < p_to;
$$;

revoke execute on function public.khata_money_rows(uuid, timestamptz, timestamptz) from public, anon, authenticated;

-- Cheques received at the outlet up to p_at and not cleared yet (not money until they clear).
create or replace function public.cheques_in_hand(p_outlet_id uuid, p_at timestamptz)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select jsonb_build_object('count', count(*), 'amount_paise', coalesce(sum(r.amount_paise), 0)::bigint)
  from public.customer_receipts r
  where r.outlet_id = p_outlet_id and r.mode = 'cheque' and r.cheque_status = 'pending'
    and public.drawer_payment_time(r.created_at, r.receipt_date) < p_at;
$$;

revoke execute on function public.cheques_in_hand(uuid, timestamptz) from public, anon, authenticated;

-- ── 2. refund_failed ────────────────────────────────────────────────────────
create or replace function public.refund_failed(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_mode text := p ->> 'mode';
  v_reference text := nullif(left(trim(coalesce(p ->> 'reference', '')), 100), '');
  v_why text := nullif(left(trim(coalesce(p ->> 'note', '')), 200), '');
  v_note public.credit_notes;
  v_inv public.sales_invoices;
  v_old public.credit_note_refunds;
  v_existing public.credit_note_refunds;
  v_outlet uuid;
  v_approval public.manager_approvals;
  v_cash_id uuid;
  v_shift uuid;
  v_credit_id uuid;
  v_code text;
  v_new_id uuid;
  v_today date;
  v_labels jsonb := '{"cash": "Cash", "upi": "UPI", "card": "Card", "bank_transfer": "Bank transfer", "store_credit": "Store credit"}';
begin
  if v_client is null then
    raise exception 'Missing request id';
  end if;
  select * into v_existing from public.credit_note_refunds where client_uuid = v_client;
  if found then
    return jsonb_build_object('refund_id', v_existing.id, 'failed_id', v_existing.replaces_id, 'mode', v_existing.mode,
                              'amount_paise', v_existing.amount_paise, 'duplicate', true,
                              'store_credit_code', (select code from public.store_credits where id = v_existing.store_credit_id),
                              'refunds', public.credit_note_refund_list(v_existing.credit_note_id));
  end if;
  if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer', 'store_credit') then
    raise exception 'Choose how to give the money back' using hint = 'invalid';
  end if;

  select * into v_note from public.credit_notes where id = nullif(p ->> 'credit_note_id', '')::uuid for update;
  if not found
     or not (public.has_perm_for(p_actor, v_note.business_id, 'sales.exchange')
             or public.has_perm_for(p_actor, v_note.business_id, 'sales.credit_note')) then
    raise exception 'Credit note not found' using errcode = '42501';
  end if;
  v_outlet := coalesce(nullif(p ->> 'outlet_id', '')::uuid, v_note.outlet_id);
  if not exists (select 1 from public.outlets o where o.id = v_outlet and o.business_id = v_note.business_id)
     or not public.can_access_outlet_for(p_actor, v_outlet) then
    raise exception 'You do not have access to this outlet' using errcode = '42501';
  end if;
  select * into v_inv from public.sales_invoices where id = v_note.invoice_id;

  -- The refund that failed.
  if nullif(p ->> 'refund_id', '') is not null then
    select * into v_old from public.credit_note_refunds
    where id = (p ->> 'refund_id')::uuid and credit_note_id = v_note.id for update;
  else
    select * into v_old from public.credit_note_refunds
    where credit_note_id = v_note.id and status = 'paid' and mode in ('upi', 'card', 'bank_transfer')
      and not exists (select 1 from public.credit_note_refunds n where n.replaces_id = credit_note_refunds.id)
    order by created_at desc
    limit 1
    for update;
    if not found and not exists (select 1 from public.credit_note_refunds where credit_note_id = v_note.id)
       and v_note.refund_mode in ('upi', 'card', 'bank_transfer') and v_note.refund_paise > 0 then
      insert into public.credit_note_refunds (business_id, outlet_id, credit_note_id, mode, amount_paise, note,
                                              created_by, created_at)
      values (v_note.business_id, v_note.outlet_id, v_note.id, v_note.refund_mode, v_note.refund_paise,
              'As on the credit note', v_note.created_by, v_note.created_at)
      returning * into v_old;
    end if;
  end if;
  if v_old.id is null then
    raise exception 'There is no UPI, card or bank refund on this credit note to mark as failed' using hint = 'invalid';
  end if;
  if v_old.status <> 'paid' or v_old.mode not in ('upi', 'card', 'bank_transfer') then
    raise exception 'Only a UPI, card or bank refund that went through can be marked as failed' using hint = 'invalid';
  end if;
  if exists (select 1 from public.credit_note_refunds n where n.replaces_id = v_old.id) then
    raise exception 'This refund was already paid another way' using hint = 'invalid';
  end if;

  if nullif(p ->> 'approval_id', '') is not null then
    v_approval := public.use_approval((p ->> 'approval_id')::uuid, array['return_override'], v_note.business_id,
                                      p_actor, v_note.invoice_id, false);
  end if;

  if v_mode = 'cash' then
    perform public.check_cash_refund(p_actor, v_note.business_id, v_note.invoice_id, v_old.amount_paise);
    -- wave 2 (integrate): the outlet's business day (night outlets, after an early Day close).
    v_today := public.outlet_business_today(v_outlet);
    if exists (select 1 from public.day_closes where outlet_id = v_outlet and close_date = v_today) then
      raise exception 'Today has been closed at this outlet, so cash cannot be paid out now. Give it by UPI or card, or as store credit.'
        using hint = 'day_closed';
    end if;
    select id into v_shift from public.cash_shifts where outlet_id = v_outlet and status = 'open';
    insert into public.cash_movements (business_id, outlet_id, shift_id, movement_date, kind, amount_paise, category, note,
                                       approval_id, created_by)
    values (v_note.business_id, v_outlet, v_shift, v_today, 'paid_out', v_old.amount_paise, 'Refund',
            left(format('Refund on %s (%s failed)', v_note.credit_note_number, v_labels ->> v_old.mode), 200),
            v_approval.id, p_actor)
    returning id into v_cash_id;
  elsif v_mode = 'store_credit' then
    if exists (select 1 from public.store_credits where credit_note_id = v_note.id) then
      raise exception 'This credit note already has store credit. Give the money back by cash, UPI or card.' using hint = 'invalid';
    end if;
    v_code := v_note.credit_note_number;
    if exists (select 1 from public.store_credits where business_id = v_note.business_id and upper(code) = upper(v_code)) then
      v_code := v_note.credit_note_number || '-' || upper(left(replace(v_note.id::text, '-', ''), 4));
    end if;
    insert into public.store_credits (business_id, outlet_id, credit_note_id, customer_id, customer_name, customer_phone,
                                      code, original_paise, balance_paise, created_by)
    values (v_note.business_id, v_note.outlet_id, v_note.id, v_inv.customer_id, v_inv.customer_name, v_inv.customer_phone,
            v_code, v_old.amount_paise, v_old.amount_paise, p_actor)
    returning id into v_credit_id;
    insert into public.store_credit_entries (business_id, store_credit_id, kind, amount_paise, note, created_by)
    values (v_note.business_id, v_credit_id, 'issued', v_old.amount_paise,
            format('Credit note %s (%s refund failed)', v_note.credit_note_number, v_labels ->> v_old.mode), p_actor);
  end if;

  update public.credit_note_refunds
  set status = 'failed', failed_at = now(), failed_by = p_actor, failure_note = coalesce(v_why, 'Refund failed')
  where id = v_old.id;

  insert into public.credit_note_refunds (business_id, outlet_id, credit_note_id, exchange_id, mode, amount_paise, reference,
                                          store_credit_id, cash_movement_id, replaces_id, approval_id, note, client_uuid,
                                          created_by)
  values (v_note.business_id, v_outlet, v_note.id, v_old.exchange_id, v_mode, v_old.amount_paise, v_reference,
          v_credit_id, v_cash_id, v_old.id, v_approval.id,
          left(format('Instead of the %s refund that failed', v_labels ->> v_old.mode), 200), v_client, p_actor)
  returning id into v_new_id;

  if v_cash_id is not null and v_approval.id is not null then
    update public.manager_approvals set used_document_id = coalesce(used_document_id, v_note.invoice_id) where id = v_approval.id;
  end if;

  perform public.write_audit(v_note.business_id, p_actor, 'sale.refund_failed', 'credit_notes', v_note.id, null,
    jsonb_build_object('credit_note_number', v_note.credit_note_number, 'invoice_number', v_inv.invoice_number,
                       'failed_mode', v_old.mode, 'amount_paise', v_old.amount_paise, 'paid_by', v_mode,
                       'reason', coalesce(v_why, 'Refund failed'), 'approval_id', v_approval.id,
                       'approved_by', v_approval.approved_by));

  return jsonb_build_object('refund_id', v_new_id, 'failed_id', v_old.id, 'mode', v_mode, 'amount_paise', v_old.amount_paise,
                            'duplicate', false, 'store_credit_code', v_code,
                            'refunds', public.credit_note_refund_list(v_note.id));
end;
$$;

-- ── 3. drawer_cash_entries ──────────────────────────────────────────────────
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
  -- 1. Cash taken on a bill, or collected later against it.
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
  -- 3. The cash of a bill goes out when the bill is cancelled.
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
  -- 4. Cash refunds on credit notes.
  select 'cash_refund'::text, c.id, c.invoice_id, c.credit_note_number::text, -c.refund_paise, c.created_at, c.created_by
  from public.credit_notes c
  where c.business_id = v_business and c.outlet_id = p_outlet_id
    and c.credit_note_date between v_from_date and v_to_date
    and c.refund_mode = 'cash' and c.refund_paise > 0 and c.created_at >= p_from and c.created_at < p_to
  union all
  -- 5. Paid out, taken out (owner / bank), put in, float handed to a rider.
  select m.kind, m.id, null::uuid, coalesce(m.category, m.note, m.kind)::text,
         case when m.kind = 'cash_in' then m.amount_paise else -m.amount_paise end, m.created_at, m.created_by
  from public.cash_movements m
  where m.outlet_id = p_outlet_id and m.voided_at is null and m.created_at >= p_from and m.created_at < p_to
  union all
  -- 6. Khata receipts in cash, and cash parked as "not matched yet" (counted once, the day it came).
  select k.source, k.ref_id, null::uuid, k.label, k.amount_paise, k.happened_at, k.user_id
  from public.khata_money_rows(p_outlet_id, p_from, p_to) k
  where k.mode = 'cash'
  union all
  -- 7. Advances in cash (+) and given back in cash (−).
  select case when v.kind = 'receipt' then 'advance_receipt' else 'refund_voucher' end::text, v.id, null::uuid,
         v.voucher_number::text, case when v.kind = 'receipt' then v.amount_paise else -v.amount_paise end,
         public.drawer_payment_time(v.created_at, v.voucher_date), v.created_by
  from public.advance_vouchers v
  where v.outlet_id = p_outlet_id and v.mode = 'cash' and v.voucher_date between v_from_date and v_to_date
    and public.drawer_payment_time(v.created_at, v.voucher_date) >= p_from
    and public.drawer_payment_time(v.created_at, v.voucher_date) < p_to
  union all
  -- 8. Tips left in cash.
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
  -- 11. A rider's hand-over: only what he handed in beyond (or short of) his cash bills.
  select 'rider_difference'::text, h.id, null::uuid, coalesce(r.name, 'Rider')::text,
         (h.cash_paise - h.float_paise) - h.expected_cash_paise, h.created_at, h.created_by
  from public.rider_handovers h
  left join public.riders r on r.id = h.rider_id
  where h.outlet_id = p_outlet_id and h.created_at >= p_from and h.created_at < p_to
    and (h.cash_paise - h.float_paise) <> h.expected_cash_paise
  union all
  -- 12. The float a rider brings back, when it was recorded leaving the drawer (5.):
  --     up to what went out to him in the 20 hours before and is not back yet.
  select 'rider_float_back'::text, h.id, null::uuid, coalesce(r.name, 'Rider')::text, fb.back, h.created_at, h.created_by
  from public.rider_handovers h
  left join public.riders r on r.id = h.rider_id
  cross join lateral (
    select least(h.float_paise, greatest(0, fo.amount - coalesce((
             select sum(h2.float_paise) from public.rider_handovers h2
             where h2.outlet_id = h.outlet_id and h2.rider_id = h.rider_id
               and h2.created_at < h.created_at and h2.created_at > fo.first_at), 0)))::bigint as back
    from (
      select coalesce(sum(m.amount_paise), 0)::bigint as amount, min(m.created_at) as first_at
      from public.cash_movements m
      where m.outlet_id = h.outlet_id and m.rider_id = h.rider_id and m.kind = 'rider_float' and m.voided_at is null
        and m.created_at <= h.created_at and m.created_at > h.created_at - interval '20 hours'
    ) fo
  ) fb
  where h.outlet_id = p_outlet_id and h.created_at >= p_from and h.created_at < p_to and h.float_paise > 0 and fb.back > 0
  union all
  -- 13. A late payment (came in after the bill was paid another way) given back in cash.
  select 'excess_refund'::text, pa.id, pa.invoice_id, coalesce(i.invoice_number, 'Late payment')::text, -pa.amount_paise,
         pa.refunded_at, pa.refunded_by
  from public.payment_attempts pa
  left join public.sales_invoices i on i.id = pa.invoice_id
  where pa.outlet_id = p_outlet_id and pa.status = 'refunded' and pa.refund_mode = 'cash'
    and pa.refunded_at >= p_from and pa.refunded_at < p_to
  -- 14. ── Other features: add `union all` branches here (same columns, signed) ──
  ;
end;
$$;

-- ── 4. drawer_modes ─────────────────────────────────────────────────────────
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
      and sp.mode not in ('credit', 'advance', 'store_credit', 'exchange', 'finance', 'bank_offer', 'voucher', 'channel')
      and public.drawer_payment_time(sp.created_at, sp.received_on) >= p_from
      and public.drawer_payment_time(sp.created_at, sp.received_on) < p_to
  ),
  checks as (
    select pa.status, pa.mode, pa.amount_paise
    from public.payment_attempts pa
    join pay on pay.id = pa.payment_id
    where pa.status in ('to_verify', 'not_received')
  ),
  parts as (
    select mode, case when khata then -moved else amount_paise - moved end as amount from pay
    union all
    select to_mode, moved from pay where to_mode is not null
    union all
    select mode, -amount_paise from checks where status = 'not_received'
    union all
    -- Khata money: cheques when they clear (off when they come back), parked money once.
    select k.mode, k.amount_paise
    from public.khata_money_rows(p_outlet_id, p_from, p_to) k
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
      and sp.mode in ('advance', 'store_credit', 'exchange', 'finance', 'bank_offer', 'voucher', 'channel')
      and public.drawer_payment_time(sp.created_at, sp.received_on) >= p_from
      and public.drawer_payment_time(sp.created_at, sp.received_on) < p_to
    group by sp.mode
  ),
  tips as (
    select t.mode, sum(t.amount_paise)::bigint as amount
    from public.bill_tips t
    where t.outlet_id = p_outlet_id and t.created_at >= p_from and t.created_at < p_to
    group by t.mode
  ),
  excess as (
    select pa.mode, pa.status, pa.amount_paise, pa.refund_mode
    from public.payment_attempts pa
    where pa.outlet_id = p_outlet_id and pa.status in ('late_success', 'refunded', 'kept_as_credit')
      and coalesce(pa.resolved_at, pa.updated_at) >= p_from and coalesce(pa.resolved_at, pa.updated_at) < p_to
  ),
  outs as (
    -- (less a UPI / card / bank refund that failed: what replaced it is counted below)
    select c.refund_mode as mode, 'refund'::text as kind,
           c.refund_paise - coalesce((select sum(f.amount_paise) from public.credit_note_refunds f
                                      where f.credit_note_id = c.id and f.status = 'failed' and f.replaces_id is null
                                        and f.mode = c.refund_mode), 0) as amount
    from public.credit_notes c
    where c.outlet_id = p_outlet_id and c.refund_mode is not null and c.refund_paise > 0
      and c.refund_mode <> 'channel' -- refunded by the app from its payout: nothing left the shop
      and c.created_at >= p_from and c.created_at < p_to
    union all
    -- A failed refund paid again by UPI / card / bank (cash is a "Refund" paid-out below).
    select f.mode, 'refund', f.amount_paise
    from public.credit_note_refunds f
    where f.outlet_id = p_outlet_id and f.replaces_id is not null and f.status = 'paid'
      and f.mode in ('upi', 'card', 'bank_transfer')
      and f.created_at >= p_from and f.created_at < p_to
    union all
    select v.mode, 'advance_refund', v.amount_paise
    from public.advance_vouchers v
    where v.outlet_id = p_outlet_id and v.kind <> 'receipt'
      and public.drawer_payment_time(v.created_at, v.voucher_date) >= p_from
      and public.drawer_payment_time(v.created_at, v.voucher_date) < p_to
    union all
    select sp.mode, 'supplier', sp.amount_paise
    from public.supplier_payments sp
    where sp.outlet_id = p_outlet_id and sp.removed_at is null
      and public.drawer_payment_time(sp.created_at, sp.paid_on) >= p_from
      and public.drawer_payment_time(sp.created_at, sp.paid_on) < p_to
    union all
    select 'cash', 'paid_out', m.amount_paise
    from public.cash_movements m
    where m.outlet_id = p_outlet_id and m.kind = 'paid_out' and m.voided_at is null
      and m.created_at >= p_from and m.created_at < p_to
    union all
    select pa.refund_mode, 'late_payment_refund', pa.amount_paise
    from public.payment_attempts pa
    where pa.outlet_id = p_outlet_id and pa.status = 'refunded' and pa.refunded_at >= p_from and pa.refunded_at < p_to
  ),
  bills as (
    select count(*)::int as n, coalesce(sum(i.total_paise), 0)::bigint as total,
           coalesce(sum(i.amount_due_paise), 0)::bigint as due
    from public.sales_invoices i
    where i.outlet_id = p_outlet_id and i.status = 'posted' and i.created_at >= p_from and i.created_at < p_to
  ),
  net as (
    select mode, sum(amount)::bigint as amount from (
      select mode, amount from modes
      union all select mode, amount from tips
      union all select mode, amount_paise from excess
      union all select mode, -amount from outs
    ) x group by mode
  )
  select jsonb_build_object(
    'modes', coalesce((select jsonb_agg(jsonb_build_object('mode', m.mode, 'amount_paise', m.amount)
                                        order by coalesce(array_position(array['cash', 'upi', 'card', 'bank_transfer', 'cheque'], m.mode), 9))
                       from modes m), '[]'::jsonb),
    'settled', coalesce((select jsonb_agg(jsonb_build_object('mode', s.mode, 'amount_paise', s.amount) order by s.mode)
                         from settled s where s.amount <> 0), '[]'::jsonb),
    'tips', coalesce((select jsonb_agg(jsonb_build_object('mode', t.mode, 'amount_paise', t.amount) order by t.mode)
                      from tips t where t.amount <> 0), '[]'::jsonb),
    'late_payments', jsonb_build_object(
      'in_paise', coalesce((select sum(amount_paise) from excess), 0)::bigint,
      'refunded_paise', coalesce((select sum(amount_paise) from excess where status = 'refunded'), 0)::bigint,
      'kept_paise', coalesce((select sum(amount_paise) from excess where status = 'kept_as_credit'), 0)::bigint,
      'open_paise', coalesce((select sum(amount_paise) from excess where status = 'late_success'), 0)::bigint),
    'out', coalesce((select jsonb_agg(jsonb_build_object('mode', o.mode, 'kind', o.kind, 'amount_paise', o.amount)
                                      order by coalesce(array_position(array['cash', 'upi', 'card', 'bank_transfer', 'cheque'], o.mode), 9), o.kind)
                     from (select mode, kind, sum(amount)::bigint as amount from outs group by mode, kind) o
                     where o.amount <> 0), '[]'::jsonb),
    'net', coalesce((select jsonb_agg(jsonb_build_object('mode', n.mode, 'amount_paise', n.amount)
                                      order by coalesce(array_position(array['cash', 'upi', 'card', 'bank_transfer', 'cheque'], n.mode), 9))
                     from net n where n.amount <> 0), '[]'::jsonb),
    'checks', jsonb_build_object(
      'to_verify_paise', coalesce((select sum(amount_paise) from checks where status = 'to_verify'), 0)::bigint,
      'to_verify_count', (select count(*) from checks where status = 'to_verify'),
      'not_received_paise', coalesce((select sum(amount_paise) from checks where status = 'not_received'), 0)::bigint),
    'cheques_in_hand', public.cheques_in_hand(p_outlet_id, p_to),
    'bill_count', (select n from bills),
    'bills_paise', (select total from bills),
    'credit_paise', (select due from bills));
$$;

-- ── 5. day_close_build_summary ──────────────────────────────────────────────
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
  v_from timestamptz;
  v_to timestamptz;
  v_d1 date;
  v_d2 date;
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
  v_checks jsonb;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found then
    raise exception 'Outlet not found' using hint = 'invalid';
  end if;
  if p_date is null then
    raise exception 'Choose a date' using hint = 'invalid';
  end if;
  v_biz := v_outlet.business_id;
  select w.from_at, w.to_at into v_from, v_to from public.outlet_day_window(v_outlet.id, p_date) w;
  v_d1 := p_date - 1;
  v_d2 := p_date + 1;

  -- Bills of the business day.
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
  where i.outlet_id = p_outlet_id and i.business_id = v_biz and i.invoice_date between v_d1 and v_d2 and i.status = 'posted'
    and public.drawer_payment_time(i.created_at, i.invoice_date) >= v_from
    and public.drawer_payment_time(i.created_at, i.invoice_date) < v_to;

  select jsonb_build_object('count', count(*), 'total_paise', coalesce(sum(i.total_paise), 0)::bigint)
  into v_cancelled_bills
  from public.sales_invoices i
  where i.outlet_id = p_outlet_id and i.business_id = v_biz and i.invoice_date between v_d1 and v_d2 and i.status = 'cancelled'
    and public.drawer_payment_time(i.created_at, i.invoice_date) >= v_from
    and public.drawer_payment_time(i.created_at, i.invoice_date) < v_to;

  with pay as (
    select sp.mode,
           case when sp.mode in ('advance', 'store_credit', 'exchange', 'finance', 'bank_offer', 'voucher', 'channel') then 'settled'
                when sp.mode = 'credit' then 'credit'
                when sp.is_collection then 'collection' else 'bill' end as kind,
           sp.amount_paise, sp.invoice_id, false as adj
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    where sp.business_id = v_biz and sp.received_on between v_d1 and v_d2
      and public.drawer_payment_time(sp.created_at, sp.received_on) >= v_from
      and public.drawer_payment_time(sp.created_at, sp.received_on) < v_to
      and i.outlet_id = p_outlet_id and i.status = 'posted'
      and not exists (select 1 from public.khata_allocations ka where ka.sales_payment_id = sp.id)
    union all
    -- UPI checked after an offline sync and found never received: not money in (the bill stays).
    select pa.mode, 'bill', -pa.amount_paise, pa.invoice_id, true
    from public.payment_attempts pa
    join public.sales_payments sp on sp.id = pa.payment_id
    join public.sales_invoices i on i.id = sp.invoice_id
    where pa.outlet_id = p_outlet_id and pa.status = 'not_received' and i.status = 'posted'
      and sp.received_on between v_d1 and v_d2
      and public.drawer_payment_time(sp.created_at, sp.received_on) >= v_from
      and public.drawer_payment_time(sp.created_at, sp.received_on) < v_to
    union all
    -- Khata money (wave 2 integrate): cheques when they clear, off when they come back; parked money once.
    select k.mode, 'collection', k.amount_paise, null::uuid, false
    from public.khata_money_rows(p_outlet_id, v_from, v_to) k
    union all
    select v.mode, 'advance', case when v.kind = 'receipt' then v.amount_paise else -v.amount_paise end, null::uuid, false
    from public.advance_vouchers v
    where v.business_id = v_biz and v.outlet_id = p_outlet_id and v.voucher_date between v_d1 and v_d2
      and public.drawer_payment_time(v.created_at, v.voucher_date) >= v_from
      and public.drawer_payment_time(v.created_at, v.voucher_date) < v_to
    union all
    select g.mode, 'advance', g.total_paise, null::uuid, false
    from public.gift_voucher_sales g
    where g.business_id = v_biz and g.outlet_id = p_outlet_id and g.sale_date between v_d1 and v_d2
      and public.drawer_payment_time(g.created_at, g.sale_date) >= v_from
      and public.drawer_payment_time(g.created_at, g.sale_date) < v_to
  ),
  modes as (
    select mode,
           coalesce(sum(amount_paise) filter (where kind = 'bill'), 0)::bigint as bills_paise,
           coalesce(sum(amount_paise) filter (where kind = 'collection'), 0)::bigint as collections_paise,
           coalesce(sum(amount_paise) filter (where kind = 'advance'), 0)::bigint as advances_paise,
           coalesce(sum(amount_paise), 0)::bigint as total_paise,
           count(*) filter (where not adj)::int as payment_count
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

  -- Payment checks: offline UPI still to verify, UPI never received, late payments to give back.
  select jsonb_build_object(
           'to_verify_paise', coalesce(sum(pa.amount_paise) filter (where pa.status = 'to_verify'), 0)::bigint,
           'to_verify_count', count(*) filter (where pa.status = 'to_verify'),
           'not_received_paise', coalesce(sum(pa.amount_paise) filter (where pa.status = 'not_received'), 0)::bigint,
           'not_received_count', count(*) filter (where pa.status = 'not_received'),
           'excess_paise', coalesce(sum(pa.amount_paise) filter (where pa.status in ('late_success', 'refunded', 'kept_as_credit')), 0)::bigint,
           'excess_refunded_paise', coalesce(sum(pa.amount_paise) filter (where pa.status = 'refunded'), 0)::bigint,
           'excess_kept_paise', coalesce(sum(pa.amount_paise) filter (where pa.status = 'kept_as_credit'), 0)::bigint,
           'excess_open_paise', coalesce(sum(pa.amount_paise) filter (where pa.status = 'late_success'), 0)::bigint)
  into v_checks
  from public.payment_attempts pa
  left join public.sales_payments sp on sp.id = pa.payment_id
  where pa.outlet_id = p_outlet_id and pa.created_at >= v_from - interval '2 days' and pa.created_at < v_to + interval '2 days'
    and coalesce(public.drawer_payment_time(sp.created_at, sp.received_on), pa.created_at) >= v_from
    and coalesce(public.drawer_payment_time(sp.created_at, sp.received_on), pa.created_at) < v_to;

  select coalesce(sum(c.refund_paise), 0)::bigint into v_refunds
  from public.credit_notes c
  where c.outlet_id = p_outlet_id and c.business_id = v_biz and c.credit_note_date between v_d1 and v_d2
    and public.drawer_payment_time(c.created_at, c.credit_note_date) >= v_from
    and public.drawer_payment_time(c.created_at, c.credit_note_date) < v_to
    and c.refund_mode = 'cash';

  select coalesce(sum(t.amount_paise), 0)::bigint into v_cash_tips
  from public.bill_tips t
  where t.outlet_id = p_outlet_id and t.business_id = v_biz and t.tip_date between v_d1 and v_d2 and t.mode = 'cash'
    and public.drawer_payment_time(t.created_at, t.tip_date) >= v_from
    and public.drawer_payment_time(t.created_at, t.tip_date) < v_to;

  with d as (
    select i.created_by, i.discount_paise
    from public.sales_invoices i
    where i.outlet_id = p_outlet_id and i.business_id = v_biz and i.invoice_date between v_d1 and v_d2
      and public.drawer_payment_time(i.created_at, i.invoice_date) >= v_from
      and public.drawer_payment_time(i.created_at, i.invoice_date) < v_to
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

  with v as (
    select oi.id, oi.name, oi.variant_label, oi.quantity, oi.void_reason, oi.voided_by, oi.voided_at,
           o.order_no, p.food_type,
           public.day_close_item_value(oi.quantity, oi.unit_price_paise, oi.modifiers) as amount
    from public.orders o
    join public.order_items oi on oi.order_id = o.id
    left join public.products p on p.id = oi.product_id
    where o.outlet_id = p_outlet_id and o.business_id = v_biz and o.order_date between v_d1 and v_d2
      and public.drawer_payment_time(o.created_at, o.order_date) >= v_from
      and public.drawer_payment_time(o.created_at, o.order_date) < v_to
      and oi.status = 'void'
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
    where o.outlet_id = p_outlet_id and o.business_id = v_biz and o.order_date between v_d1 and v_d2
      and public.drawer_payment_time(o.created_at, o.order_date) >= v_from
      and public.drawer_payment_time(o.created_at, o.order_date) < v_to
      and o.status <> 'cancelled'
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

  with ord as (
    select o.id, o.order_type, o.channel, o.guests
    from public.orders o
    where o.outlet_id = p_outlet_id and o.business_id = v_biz and o.order_date between v_d1 and v_d2
      and public.drawer_payment_time(o.created_at, o.order_date) >= v_from
      and public.drawer_payment_time(o.created_at, o.order_date) < v_to
      and o.status <> 'cancelled'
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
    where o.outlet_id = p_outlet_id and o.business_id = v_biz and o.order_date between v_d1 and v_d2
      and public.drawer_payment_time(o.created_at, o.order_date) >= v_from
      and public.drawer_payment_time(o.created_at, o.order_date) < v_to
      and o.status = 'cancelled'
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

  -- Orders still running (from this business day or earlier) at the moment of asking.
  with r as (
    select o.id, o.order_no, o.order_date, o.status, o.order_type, o.created_at, t.name as table_name,
           coalesce((select sum(public.day_close_item_value(oi.quantity, oi.unit_price_paise, oi.modifiers))
                     from public.order_items oi
                     where oi.order_id = o.id and oi.status <> 'void' and not oi.is_comp), 0)::bigint as amount
    from public.orders o
    left join public.dining_tables t on t.id = o.table_id
    where o.outlet_id = p_outlet_id and o.business_id = v_biz
      and o.status in ('pending', 'open', 'billed') and o.order_date <= v_d2
      and public.drawer_payment_time(o.created_at, o.order_date) < v_to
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

  select coalesce(jsonb_agg(to_jsonb(t) order by t.quantity desc, t.name), '[]'::jsonb)
  into v_top
  from (
    select it.product_id, max(it.description) as name, max(p.food_type) as food_type,
           sum(it.quantity) as quantity, sum(it.total_paise)::bigint as total_paise
    from public.sales_invoice_items it
    join public.sales_invoices i on i.id = it.invoice_id
    left join public.products p on p.id = it.product_id
    where i.outlet_id = p_outlet_id and i.business_id = v_biz and i.invoice_date between v_d1 and v_d2
      and public.drawer_payment_time(i.created_at, i.invoice_date) >= v_from
      and public.drawer_payment_time(i.created_at, i.invoice_date) < v_to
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
    'window', jsonb_build_object('from', v_from, 'to', v_to, 'day_ends_at', to_char(v_outlet.day_ends_at, 'HH24:MI')),
    'sales', v_sales,
    'cancelled_bills', v_cancelled_bills,
    'payments', jsonb_build_object('modes', v_modes, 'received_paise', v_bills_paid + v_collections + v_advances,
                                   'bills_paise', v_bills_paid, 'collections_paise', v_collections,
                                   'advances_paise', v_advances, 'settled', v_settled, 'checks', v_checks,
                                   'cheques_in_hand', public.cheques_in_hand(p_outlet_id, v_to)),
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

-- ── 6. report_payment_modes ─────────────────────────────────────────────────
create or replace function public.report_payment_modes(p_business_id uuid, p_outlet_id uuid, p_from date, p_to date)
returns table (received_on date, mode text, kind text, payment_count bigint, amount_paise bigint)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  perform public.assert_can_report(p_business_id);
  return query
  select sp.received_on, sp.mode, case when sp.is_collection then 'collection' else 'sale' end,
         count(*), sum(sp.amount_paise)::bigint
  from public.sales_payments sp
  join public.sales_invoices i on i.id = sp.invoice_id
  where sp.business_id = p_business_id and i.status = 'posted'
    and i.outlet_id in (select public.report_outlets(p_business_id, p_outlet_id))
    and sp.received_on between p_from and p_to
  group by sp.received_on, sp.mode, sp.is_collection
  union all
  -- wave 2 (integrate): a cheque that came back unpaid takes its bill payments off that day.
  select r.cheque_bounced_on, sp.mode, 'bounced'::text, count(*), -sum(x.amount_paise)::bigint
  from public.khata_payment_reversals x
  join public.customer_receipts r on r.id = x.receipt_id
  join public.sales_payments sp on sp.id = x.sales_payment_id
  join public.sales_invoices i on i.id = sp.invoice_id
  where x.business_id = p_business_id
    and i.outlet_id in (select public.report_outlets(p_business_id, p_outlet_id))
    and r.cheque_bounced_on between p_from and p_to
  group by r.cheque_bounced_on, sp.mode
  order by 1, 2;
end;
$$;
