-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 2 controls (4/5): payment attempts, every rupee in the drawer
-- ════════════════════════════════════════════════════════════════════════════
-- D01: a UPI payment showed "pending", was marked failed, the guest paid by card,
-- then the UPI came in late: there was nowhere to record it or its refund.
-- D20: UPI taken while the tablets were offline counted as received; ₹220 that
-- never arrived stayed "paid". D24: a rider's float left the drawer unrecorded.
--
--   payment_attempts (table in …040000):
--     pending → success | failed            the cashier, at the counter
--     failed (or pending on a paid bill) → late_success   "it came in after all": give it back
--     late_success → refunded | kept_as_credit
--     to_verify → verified | not_received   UPI taken offline, checked after sync
--   An offline bill's UPI payment becomes a 'to_verify' attempt by itself (trigger on
--   sales_payments); a POS cart's attempts are linked to the bill when it is saved
--   (trigger on sales_invoices, by client_uuid) and a waiting one becomes 'success'
--   when the bill is paid in its mode. The triggers never fail a bill.
--
--   drawer_cash_entries (re-created, 20261219120100 + 2 sources):
--     rider_float       − float handed to a rider (cash_movements kind 'rider_float',
--                         through the existing "cash movements" branch)
--     rider_float_back  + the float he brings back at his hand-over, only when it was
--                         recorded going out (otherwise, as before, it is not counted)
--     excess_refund     − a late payment given back in cash
--   drawer_modes (re-created): money in by mode as before, less UPI never received;
--     plus tips by mode, late payments and their refunds, money out by mode (refunds,
--     advance refunds, supplier payments, paid-outs) and the net per mode.

-- ── Attempts: the triggers ──────────────────────────────────────────────────

-- A POS cart's attempts belong to the bill saved from that cart.
create or replace function public.link_payment_attempts()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.client_uuid is not null then
    update public.payment_attempts
    set invoice_id = new.id
    where business_id = new.business_id and client_ref = new.client_uuid::text and invoice_id is null;
  end if;
  return new;
exception when others then
  raise warning 'link_payment_attempts failed: %', sqlerrm;
  return new;
end;
$$;

revoke execute on function public.link_payment_attempts() from public, anon, authenticated;

create trigger sales_invoices_link_attempts after insert on public.sales_invoices
  for each row execute function public.link_payment_attempts();

-- A payment saved on a bill: an attempt still "waiting" in that mode came in; UPI on a
-- bill made offline has to be checked (nobody could see it arrive).
create or replace function public.offline_upi_to_verify()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv record;
begin
  if new.mode not in ('upi', 'card', 'bank_transfer') or new.is_collection then
    return new;
  end if;
  update public.payment_attempts
  set status = 'success'
  where invoice_id = new.invoice_id and mode = new.mode and status = 'pending';
  if new.mode <> 'upi' then
    return new;
  end if;
  select i.id, i.outlet_id, i.source into v_inv from public.sales_invoices i where i.id = new.invoice_id;
  if v_inv.source = 'pos_offline' then
    insert into public.payment_attempts (business_id, outlet_id, invoice_id, payment_id, mode, amount_paise, status, source,
                                         reference, created_by)
    values (new.business_id, v_inv.outlet_id, new.invoice_id, new.id, 'upi', new.amount_paise, 'to_verify', 'offline',
            left(new.reference, 80), new.created_by)
    on conflict (payment_id) do nothing;
  end if;
  return new;
exception when others then
  raise warning 'offline_upi_to_verify failed: %', sqlerrm;
  return new;
end;
$$;

revoke execute on function public.offline_upi_to_verify() from public, anon, authenticated;

create trigger sales_payments_offline_upi after insert on public.sales_payments
  for each row execute function public.offline_upi_to_verify();

-- ── Attempts: the API ───────────────────────────────────────────────────────

-- "Waiting for UPI / card" at the counter (pending), or a payment that came in for a
-- bill already paid another way (late_success, with invoice_id). p: outlet_id, mode,
-- amount_paise, client_ref, invoice_id, reference, note, status.
create or replace function public.record_payment_attempt(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet uuid := nullif(p ->> 'outlet_id', '')::uuid;
  v_business uuid;
  v_mode text := p ->> 'mode';
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_status text := coalesce(nullif(p ->> 'status', ''), 'pending');
  v_invoice uuid := nullif(p ->> 'invoice_id', '')::uuid;
  v_label text;
  v_id uuid;
begin
  v_business := public.can_work_drawer(v_outlet);
  if v_mode is null or v_mode not in ('upi', 'card', 'bank_transfer') then
    raise exception 'Choose UPI, card or bank transfer' using hint = 'invalid';
  end if;
  if v_amount is null or v_amount <= 0 or v_amount > 99999999999 then
    raise exception 'Enter the amount' using hint = 'invalid';
  end if;
  if v_status not in ('pending', 'late_success') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_status = 'late_success' then
    select i.invoice_number into v_label from public.sales_invoices i
    where i.id = v_invoice and i.business_id = v_business and i.outlet_id = v_outlet;
    if v_label is null then
      raise exception 'Pick the bill this payment came in for' using hint = 'invalid';
    end if;
  elsif v_invoice is not null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if not public.check_rate_limit('payment_attempt:' || v_user::text, 60, 600) then
    raise exception 'Too many tries. Wait a minute.' using hint = 'too_many';
  end if;

  insert into public.payment_attempts (business_id, outlet_id, invoice_id, client_ref, mode, amount_paise, status, source,
                                       reference, note, created_by)
  values (v_business, v_outlet, v_invoice, left(nullif(trim(coalesce(p ->> 'client_ref', '')), ''), 80), v_mode, v_amount,
          v_status, case when v_status = 'late_success' then 'manual' else 'pos' end,
          left(nullif(trim(coalesce(p ->> 'reference', '')), ''), 80), left(nullif(trim(coalesce(p ->> 'note', '')), ''), 200),
          v_user)
  returning id into v_id;

  if v_status = 'late_success' then
    perform public.write_audit(v_business, v_user, 'payment.late_success', 'payment_attempts', v_id, null,
      jsonb_build_object('mode', v_mode, 'amount_paise', v_amount, 'invoice_number', v_label));
  end if;
  return v_id;
end;
$$;

-- Move an attempt on. p: refund_mode, refund_reference, reference, note.
create or replace function public.update_payment_attempt(p_attempt_id uuid, p_status text, p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v public.payment_attempts;
  v_manager boolean;
  v_refund_mode text := nullif(p ->> 'refund_mode', '');
  v_note text := left(nullif(trim(coalesce(p ->> 'note', '')), ''), 200);
  v_ok boolean;
  v_number text;
begin
  select * into v from public.payment_attempts where id = p_attempt_id for update;
  if not found or not public.can_access_outlet(v.outlet_id)
     or not (public.has_perm(v.business_id, 'sales.create') or public.has_perm(v.business_id, 'day.close')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  -- Money going back in cash and "did this UPI really come?" are for the owner or a manager
  -- (approvers): a cashier may close the day but not clear her own payments.
  v_manager := public.has_perm(v.business_id, 'approvals.grant');
  if v.status = p_status then
    return jsonb_build_object('id', v.id, 'status', v.status);
  end if;
  v_ok := case
    when v.status = 'pending' and p_status in ('success', 'failed') then v.created_by = v_user or v_manager
                                                                        or public.has_perm(v.business_id, 'day.close')
    when v.status = 'failed' and p_status = 'late_success' then true
    -- Left "waiting" and the bill was paid another way: it came in after all.
    when v.status = 'pending' and p_status = 'late_success' then v.invoice_id is not null
    when v.status = 'late_success' and p_status = 'refunded' then v_refund_mode is not null and (v_refund_mode <> 'cash' or v_manager)
    when v.status = 'late_success' and p_status = 'kept_as_credit' then v_manager
    when v.status = 'to_verify' and p_status in ('verified', 'not_received') then v_manager
    when v.status = 'not_received' and p_status = 'verified' then v_manager
    else false end;
  if not v_ok then
    if v.status = 'late_success' and p_status = 'refunded' and v_refund_mode is null then
      raise exception 'Say how the money went back' using hint = 'invalid';
    end if;
    raise exception 'This payment cannot be changed that way' using hint = 'invalid';
  end if;
  if v_refund_mode is not null and v_refund_mode not in ('upi', 'card', 'bank_transfer', 'cash') then
    raise exception 'Say how the money went back' using hint = 'invalid';
  end if;
  if p_status = 'refunded' and v_refund_mode = 'cash' and exists (
       select 1 from public.day_closes c where c.outlet_id = v.outlet_id
         and c.close_date = public.outlet_business_today(v.outlet_id)) then
    raise exception 'Today has been closed. Give it back another way, or tomorrow.' using hint = 'day_closed';
  end if;

  update public.payment_attempts
  set status = p_status,
      reference = coalesce(left(nullif(trim(coalesce(p ->> 'reference', '')), ''), 80), reference),
      note = coalesce(v_note, note),
      refund_mode = case when p_status = 'refunded' then v_refund_mode else refund_mode end,
      refund_reference = case when p_status = 'refunded' then left(nullif(trim(coalesce(p ->> 'refund_reference', '')), ''), 80)
                              else refund_reference end,
      refunded_at = case when p_status = 'refunded' then now() else refunded_at end,
      refunded_by = case when p_status = 'refunded' then v_user else refunded_by end,
      resolved_by = case when p_status in ('verified', 'not_received', 'kept_as_credit', 'late_success') then v_user else resolved_by end,
      resolved_at = case when p_status in ('verified', 'not_received', 'kept_as_credit', 'late_success') then now() else resolved_at end
  where id = v.id;

  select invoice_number into v_number from public.sales_invoices where id = v.invoice_id;
  perform public.write_audit(v.business_id, v_user, 'payment.attempt_updated', 'payment_attempts', v.id,
    jsonb_build_object('status', v.status),
    jsonb_build_object('status', p_status, 'mode', v.mode, 'amount_paise', v.amount_paise, 'invoice_number', v_number,
                       'refund_mode', v_refund_mode, 'note', v_note));
  return jsonb_build_object('id', v.id, 'status', p_status);
end;
$$;

revoke execute on function public.record_payment_attempt(jsonb) from public, anon, authenticated;
revoke execute on function public.update_payment_attempt(uuid, text, jsonb) from public, anon, authenticated;
grant execute on function public.record_payment_attempt(jsonb) to authenticated;
grant execute on function public.update_payment_attempt(uuid, text, jsonb) to authenticated;

-- ── THE list of cash sources (20261219120100 + rider float back, excess refunds) ──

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
  -- 6. Khata receipts in cash.
  select 'khata_receipt'::text, r.id, null::uuid, r.receipt_number::text, r.amount_paise,
         public.drawer_payment_time(r.created_at, r.receipt_date), r.created_by
  from public.customer_receipts r
  where r.outlet_id = p_outlet_id and r.mode = 'cash' and r.receipt_date between v_from_date and v_to_date
    and public.drawer_payment_time(r.created_at, r.receipt_date) >= p_from
    and public.drawer_payment_time(r.created_at, r.receipt_date) < p_to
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

revoke execute on function public.drawer_cash_entries(uuid, timestamptz, timestamptz) from public, anon, authenticated;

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
                                                              'gift_voucher', 'cash_tip', 'rider_difference', 'rider_float',
                                                              'rider_float_back', 'cash_refund', 'refund_voucher',
                                                              'excess_refund', 'bill_cancelled', 'mode_fix', 'paid_out',
                                                              'supplier_payment', 'pickup', 'cash_in'], s.source), 50), s.source)
      from s), '[]'::jsonb));
$$;

revoke execute on function public.drawer_summary(uuid, timestamptz, timestamptz, bigint) from public, anon, authenticated;

-- Money by mode in a window. 'modes' (money in) is 20261219120100 less UPI that was
-- checked and never received. New, apart: tips, late payments (and their refunds),
-- money out by mode, the net per mode, and the payment checks.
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
    select c.refund_mode as mode, 'refund'::text as kind, c.refund_paise as amount
    from public.credit_notes c
    where c.outlet_id = p_outlet_id and c.refund_mode is not null and c.refund_paise > 0
      and c.refund_mode <> 'channel' -- refunded by the app from its payout: nothing left the shop
      and c.created_at >= p_from and c.created_at < p_to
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
    'bill_count', (select n from bills),
    'bills_paise', (select total from bills),
    'credit_paise', (select due from bills));
$$;

revoke execute on function public.drawer_modes(uuid, timestamptz, timestamptz) from public, anon, authenticated;
