-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · re-run fix (group e, D20): a cancelled bill's offline UPI is not asked about
-- ════════════════════════════════════════════════════════════════════════════
-- Day close → Needs attention kept asking "UPI ₹410.00 taken offline on K2/2627/00002:
-- did it come in?" after that bill was cancelled as the duplicate of token 58. Nothing is
-- owed on a cancelled bill, so the question is noise (and "Not received" on it would be
-- counted as a shortfall). controls_attention (20261221040400) is re-created with the
-- same body and signature; the only change is "and i.status is distinct from 'cancelled'"
-- in the UPI-to-verify list.
create or replace function public.controls_attention(p_outlet_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
  v_since date;
  v_upi jsonb;
  v_late jsonb;
  v_waiting jsonb;
  v_dupes jsonb;
  v_stock jsonb;
  v_events jsonb;
  v_failed jsonb;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found or not public.can_access_outlet(v_outlet.id)
     or not (public.has_perm(v_outlet.business_id, 'day.close') or public.has_perm(v_outlet.business_id, 'approvals.grant')
             or public.has_perm(v_outlet.business_id, 'reports.view')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_since := public.ist_today() - 2;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', pa.id, 'invoice_id', pa.invoice_id, 'invoice_number', i.invoice_number, 'amount_paise', pa.amount_paise,
           'reference', pa.reference, 'status', pa.status, 'invoice_date', i.invoice_date, 'created_at', pa.created_at)
           order by pa.created_at), '[]'::jsonb)
  into v_upi
  from public.payment_attempts pa
  left join public.sales_invoices i on i.id = pa.invoice_id
  where pa.outlet_id = v_outlet.id and pa.status = 'to_verify' and i.status is distinct from 'cancelled';

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', pa.id, 'invoice_id', pa.invoice_id, 'invoice_number', i.invoice_number, 'mode', pa.mode,
           'amount_paise', pa.amount_paise, 'reference', pa.reference, 'created_at', pa.created_at)
           order by pa.created_at), '[]'::jsonb)
  into v_late
  from public.payment_attempts pa
  left join public.sales_invoices i on i.id = pa.invoice_id
  where pa.outlet_id = v_outlet.id and pa.status = 'late_success';

  -- Marked "waiting" at the counter, and the bill was then paid another way (or nothing
  -- happened for half an hour).
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', pa.id, 'invoice_id', pa.invoice_id, 'invoice_number', i.invoice_number, 'mode', pa.mode,
           'amount_paise', pa.amount_paise, 'created_at', pa.created_at, 'by_name', public.controls_person(pa.created_by))
           order by pa.created_at), '[]'::jsonb)
  into v_waiting
  from public.payment_attempts pa
  left join public.sales_invoices i on i.id = pa.invoice_id
  where pa.outlet_id = v_outlet.id and pa.status = 'pending'
    and (pa.invoice_id is not null or pa.created_at < now() - interval '30 minutes')
    and pa.created_at > now() - interval '3 days';

  -- Marked "did not come" in the last 3 hours on a bill paid another way: if it arrives
  -- late after all, one tap makes it money to give back (not counted in the badge).
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', pa.id, 'invoice_id', pa.invoice_id, 'invoice_number', i.invoice_number, 'mode', pa.mode,
           'amount_paise', pa.amount_paise, 'created_at', pa.created_at, 'by_name', public.controls_person(pa.created_by))
           order by pa.created_at desc), '[]'::jsonb)
  into v_failed
  from public.payment_attempts pa
  join public.sales_invoices i on i.id = pa.invoice_id
  where pa.outlet_id = v_outlet.id and pa.status = 'failed' and pa.created_at > now() - interval '3 hours';

  with b as (
    select i.id, i.invoice_number, i.total_paise, i.pos_device_id, i.created_by, i.invoice_date,
           coalesce(case when coalesce(i.meta #>> '{offline,made_at}', '') ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
                         then (i.meta #>> '{offline,made_at}')::timestamptz end,
                    case when i.source <> 'pos_offline' then i.created_at end) as made_at,
           (select string_agg(coalesce(it.product_id::text, lower(it.description)) || '×' || trim(to_char(it.quantity, 'FM9999999990.999')), ','
                              order by coalesce(it.product_id::text, lower(it.description)), it.quantity)
            from public.sales_invoice_items it where it.invoice_id = i.id) as sig
    from public.sales_invoices i
    where i.outlet_id = v_outlet.id and i.status = 'posted' and i.invoice_date >= v_since
  ),
  pairs as (
    select a.id as a_id, a.invoice_number as a_number, a.total_paise, b2.id as b_id, b2.invoice_number as b_number,
           a.made_at as a_at, b2.made_at as b_at
    from b a
    join b b2 on b2.sig = a.sig and b2.id::text > a.id::text
    where a.made_at is not null and b2.made_at is not null
      and abs(extract(epoch from (b2.made_at - a.made_at))) <= 120
      and (a.pos_device_id is distinct from b2.pos_device_id or a.created_by is distinct from b2.created_by)
      and not exists (select 1 from public.control_events e
                      where e.outlet_id = v_outlet.id and e.kind = 'reviewed' and e.action = 'duplicate'
                        and e.detail ->> 'pair' = a.id::text || ':' || b2.id::text)
  )
  select coalesce(jsonb_agg(jsonb_build_object(
           'a_id', p.a_id, 'a_number', p.a_number, 'b_id', p.b_id, 'b_number', p.b_number, 'total_paise', p.total_paise,
           'a_at', p.a_at, 'b_at', p.b_at,
           -- The later one is usually the repeat.
           'later_id', case when p.b_at >= p.a_at then p.b_id else p.a_id end,
           'later_number', case when p.b_at >= p.a_at then p.b_number else p.a_number end)
           order by p.a_at), '[]'::jsonb)
  into v_dupes
  from (select * from pairs order by a_at limit 20) p;

  select coalesce(jsonb_agg(jsonb_build_object('product_id', p.id, 'name', p.name, 'quantity', sl.quantity,
                                               'unit_code', p.unit_code) order by sl.quantity), '[]'::jsonb)
  into v_stock
  from (select * from public.stock_levels s where s.outlet_id = v_outlet.id and s.quantity < 0 order by s.quantity limit 20) sl
  join public.products p on p.id = sl.product_id
  where p.track_inventory and p.is_active;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', e.id, 'kind', e.kind, 'action', e.action, 'by_name', public.controls_person(e.user_id),
           'document_id', e.document_id, 'document_label', e.document_label, 'detail', e.detail, 'created_at', e.created_at)
           order by e.created_at desc), '[]'::jsonb)
  into v_events
  from (select * from public.control_events e
        where e.outlet_id = v_outlet.id and e.kind in ('backdated', 'after_close', 'alert', 'pin_borrowed')
          and e.reviewed_at is null and e.created_at > now() - interval '7 days'
        order by e.created_at desc limit 30) e;

  return jsonb_build_object(
    'upi_to_verify', v_upi,
    'late_payments', v_late,
    'waiting', v_waiting,
    'duplicates', v_dupes,
    'negative_stock', v_stock,
    'events', v_events,
    'recent_failed', v_failed,
    'reprints_today', (select count(*) from public.bill_prints bp
                       where bp.outlet_id = v_outlet.id and bp.print_no > 1
                         and bp.created_at >= public.ist_day_start(public.ist_today())),
    'count', jsonb_array_length(v_upi) + jsonb_array_length(v_late) + jsonb_array_length(v_waiting)
             + jsonb_array_length(v_dupes) + jsonb_array_length(v_stock) + jsonb_array_length(v_events));
end;
$$;

revoke execute on function public.controls_attention(uuid) from public, anon, authenticated;
grant execute on function public.controls_attention(uuid) to authenticated;
