-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 1 joins: stock and purchases with the cash drawer and GSTR-3B
-- ════════════════════════════════════════════════════════════════════════════
--
-- 1. "Pay supplier" (20261219070500) remembers the counter the money left from
--    (supplier_payments.outlet_id, added in 20261219120100), so a cash payment is
--    money out of that counter's drawer (drawer_cash_entries 'supplier_payment').
--    p.outlet_id is the outlet the user works at; a business with one outlet
--    needs none. Same function otherwise.
-- 2. GSTR-3B Table 4: goods returned to a supplier (purchase returns and shortage
--    claims, 20261219070400) lower the ITC in the month the supplier's credit note
--    is dated, as GSTR-2B shows it. gst_supplier_credit_notes() gives the pack
--    those amounts (split by ITC-eligible lines) and the returns still waiting
--    for the supplier's credit note.

-- p: {client_uuid, vendor_id, amount_paise, mode, paid_on?, reference?, outlet_id?}
-- Returns {id, settled: [{bill_id, vendor_invoice_number, amount_paise}]}.
create or replace function public.pay_vendor(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_vendor public.vendors;
  v_client uuid;
  v_pay public.supplier_payments;
  v_amount bigint;
  v_mode text;
  v_date date;
  v_ref text;
  v_left bigint;
  v_due_total bigint;
  v_bill record;
  v_take bigint;
  v_settled jsonb := '[]'::jsonb;
  v_outlet uuid := nullif(p ->> 'outlet_id', '')::uuid;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to pay' using hint = 'invalid';
  end if;
  select * into v_vendor from public.vendors where id = nullif(p ->> 'vendor_id', '')::uuid;
  if not found or not public.has_perm(v_vendor.business_id, 'purchases.create') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('pay_vendor:' || v_client::text, 0));
  select * into v_pay from public.supplier_payments where client_uuid = v_client;
  if found then
    if v_pay.vendor_id <> v_vendor.id then
      raise exception 'This request was already used. Refresh the page and try again.' using hint = 'invalid';
    end if;
    return jsonb_build_object('id', v_pay.id, 'settled', coalesce((
      select jsonb_agg(jsonb_build_object('bill_id', pp.purchase_bill_id, 'vendor_invoice_number', b.vendor_invoice_number,
                                          'amount_paise', pp.amount_paise) order by b.vendor_invoice_date, b.created_at)
      from public.purchase_payments pp join public.purchase_bills b on b.id = pp.purchase_bill_id
      where pp.supplier_payment_id = v_pay.id), '[]'::jsonb));
  end if;

  v_amount := nullif(p ->> 'amount_paise', '')::bigint;
  if v_amount is null or v_amount <= 0 then
    raise exception 'Enter the amount paid' using hint = 'invalid_amount';
  end if;
  v_mode := p ->> 'mode';
  if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer', 'cheque') then
    raise exception 'Pick how it was paid' using hint = 'invalid';
  end if;
  v_date := coalesce(nullif(p ->> 'paid_on', '')::date, public.ist_today());
  if v_date > public.ist_today() then
    raise exception 'The payment date cannot be in the future' using hint = 'invalid';
  end if;
  v_ref := nullif(trim(coalesce(p ->> 'reference', '')), '');
  -- The counter the money left from (its cash drawer). A business with one outlet needs no choice.
  if v_outlet is not null then
    if not exists (select 1 from public.outlets o where o.id = v_outlet and o.business_id = v_vendor.business_id)
       or not public.can_access_outlet(v_outlet) then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
  else
    select min(o.id::text)::uuid into v_outlet
    from public.outlets o
    where o.business_id = v_vendor.business_id and o.is_active
    having count(*) = 1;
  end if;
  if v_ref is not null and length(v_ref) > 100 then
    raise exception 'Keep the reference under 100 letters' using hint = 'invalid';
  end if;

  -- Lock the supplier's open bills, oldest first.
  select coalesce(sum(b.total_paise - b.amount_paid_paise - b.returned_paise), 0) into v_due_total
  from public.purchase_bills b
  where b.business_id = v_vendor.business_id and b.vendor_id = v_vendor.id and b.status = 'posted'
    and b.total_paise - b.amount_paid_paise - b.returned_paise > 0
    and public.can_access_outlet(b.outlet_id);
  if v_amount > v_due_total then
    raise exception 'That is more than the % due to this supplier', to_char(v_due_total / 100.0, 'FM999999999990.00')
      using hint = 'too_much';
  end if;

  insert into public.supplier_payments (business_id, vendor_id, amount_paise, mode, paid_on, reference, client_uuid, created_by,
                                       outlet_id)
  values (v_vendor.business_id, v_vendor.id, v_amount, v_mode, v_date, v_ref, v_client, v_user, v_outlet)
  returning * into v_pay;

  v_left := v_amount;
  for v_bill in
    select b.id, b.vendor_invoice_number, b.total_paise - b.amount_paid_paise - b.returned_paise as due
    from public.purchase_bills b
    where b.business_id = v_vendor.business_id and b.vendor_id = v_vendor.id and b.status = 'posted'
      and b.total_paise - b.amount_paid_paise - b.returned_paise > 0
      and public.can_access_outlet(b.outlet_id)
    order by b.vendor_invoice_date nulls last, b.created_at, b.id
    for update of b
  loop
    exit when v_left <= 0;
    v_take := least(v_left, v_bill.due);
    insert into public.purchase_payments (purchase_bill_id, business_id, amount_paise, mode, paid_on, reference,
                                          created_by, supplier_payment_id)
    values (v_bill.id, v_vendor.business_id, v_take, v_mode, v_date, v_ref, v_user, v_pay.id);
    v_settled := v_settled || jsonb_build_object('bill_id', v_bill.id, 'vendor_invoice_number', v_bill.vendor_invoice_number,
                                                 'amount_paise', v_take);
    v_left := v_left - v_take;
  end loop;

  if v_left > 0 then
    raise exception 'That is more than what is due to this supplier' using hint = 'too_much';
  end if;

  perform public.write_audit(v_vendor.business_id, v_user, 'purchase.supplier_paid', 'supplier_payments', v_pay.id, null,
    jsonb_build_object('vendor_id', v_vendor.id, 'vendor', v_vendor.name, 'amount_paise', v_amount, 'mode', v_mode,
                       'paid_on', v_date, 'reference', v_ref, 'settled', v_settled, 'outlet_id', v_outlet));

  return jsonb_build_object('id', v_pay.id, 'settled', v_settled);
end;
$$;

revoke execute on function public.pay_vendor(jsonb) from public, anon, authenticated;
grant execute on function public.pay_vendor(jsonb) to authenticated;

-- Suppliers' credit notes for goods returned (or short supplied) under this GSTIN:
--   credit_notes             tax of returns whose supplier credit note is dated in the month,
--   credit_notes_ineligible  the part on lines whose ITC could not be claimed anyway,
--   waiting_*                returns made by the month's end with no supplier credit note yet.
-- Null for a role that cannot see purchases (like gst_return_data's purchases).
create or replace function public.gst_supplier_credit_notes(p_business_id uuid, p_period date, p_gstin text default null)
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
  v_result jsonb;
begin
  if not public.has_perm(p_business_id, 'reports.view') then
    raise exception 'You are not allowed to view GST returns' using errcode = '42501';
  end if;
  if not public.has_perm(p_business_id, 'purchases.view') then
    return null;
  end if;
  if p_period is null then
    raise exception 'Choose a month';
  end if;
  v_from := date_trunc('month', p_period)::date;
  v_to := (v_from + interval '1 month - 1 day')::date;
  select * into v_business from public.businesses where id = p_business_id;
  v_gstin := coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), v_business.gstin);

  with r as (
    select pr.id, pr.return_date, pr.vendor_credit_note_date,
           coalesce(pr.vendor_credit_note_date between v_from and v_to, false) as matched,
           ri.igst_paise, ri.cgst_paise, ri.sgst_paise, ri.cess_paise,
           coalesce(bi.itc_eligible, true) as eligible
    from public.purchase_returns pr
    join public.outlets o on o.id = pr.outlet_id
    join public.purchase_return_items ri on ri.return_id = pr.id
    join public.purchase_bill_items bi on bi.id = ri.purchase_bill_item_id
    where pr.business_id = p_business_id and pr.status = 'posted'
      and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '')
      and public.can_access_outlet(pr.outlet_id)
  )
  select jsonb_build_object(
    'count', count(distinct r.id) filter (where r.matched),
    'credit_notes', jsonb_build_object(
      'igst_paise', coalesce(sum(r.igst_paise) filter (where r.matched), 0),
      'cgst_paise', coalesce(sum(r.cgst_paise) filter (where r.matched), 0),
      'sgst_paise', coalesce(sum(r.sgst_paise) filter (where r.matched), 0),
      'cess_paise', coalesce(sum(r.cess_paise) filter (where r.matched), 0)),
    'credit_notes_ineligible', jsonb_build_object(
      'igst_paise', coalesce(sum(r.igst_paise) filter (where r.matched and not r.eligible), 0),
      'cgst_paise', coalesce(sum(r.cgst_paise) filter (where r.matched and not r.eligible), 0),
      'sgst_paise', coalesce(sum(r.sgst_paise) filter (where r.matched and not r.eligible), 0),
      'cess_paise', coalesce(sum(r.cess_paise) filter (where r.matched and not r.eligible), 0)),
    'waiting_count', count(distinct r.id) filter (where r.vendor_credit_note_date is null and r.return_date <= v_to),
    'waiting_tax_paise', coalesce(sum(r.igst_paise + r.cgst_paise + r.sgst_paise + r.cess_paise)
                                    filter (where r.vendor_credit_note_date is null and r.return_date <= v_to), 0))
  into v_result
  from r;
  return v_result;
end;
$$;

revoke execute on function public.gst_supplier_credit_notes(uuid, date, text) from public, anon, authenticated;
grant execute on function public.gst_supplier_credit_notes(uuid, date, text) to authenticated;
