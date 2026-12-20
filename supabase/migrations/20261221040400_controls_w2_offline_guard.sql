-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 2 controls (5/5): back-dated offline bills, "needs attention"
-- ════════════════════════════════════════════════════════════════════════════
-- Two case runners back-dated bills by setting a tablet's clock and going offline:
-- the server accepted any past date. And after a sync nobody had one list of what
-- to check (UPI to verify, a duplicate order from the second tablet, stock below
-- zero, a bill made after Day close).
--
-- guard_offline_backdating (BEFORE INSERT on sales_invoices, offline bills only):
--   an offline bill dated before today is checked:
--     * dated_before_last_bill  this tablet already sent a bill with a later date
--                               (numbers go up with time on one tablet);
--     * clock_moved_back        it was made before the tablet's own last sync
--                               (meta.offline.made_at < meta.offline.last_sync_at);
--     * too_old                 made more than control_settings.offline_backdate_hours
--                               ago (24 by default);
--     * the business day it would be counted in has been closed.
--   A flagged bill needs the manager's OK (approval kind 'backdated_bill' for that
--   bill's client_uuid, sent as meta.backdate_approval_id); a bill for a closed day is
--   never accepted into it (the till offers "post it dated today", also with the OK:
--   meta.offline.redated_from). A locked GST month already refuses such bills.
--   Enforced only for bills from this version of the till (they carry meta.offline);
--   bills from the till already on the shop's tablets are accepted as before and
--   listed under "needs attention", so nothing stuck in a queue fails on deploy day.
-- record_after_close (AFTER INSERT): a bill made after Day close (counted in the next
--   business day) is listed for the owner. Never fails a bill.
-- controls_attention(outlet): the one list after a sync.

create or replace function public.guard_offline_backdating()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_meta jsonb := case when jsonb_typeof(new.meta) = 'object' then new.meta else '{}'::jsonb end;
  v_off jsonb;
  v_enforce boolean;
  v_made timestamptz;
  v_last_sync timestamptz;
  v_redated date;
  v_hours integer;
  v_flags text[] := '{}';
  v_place date;
  v_closed boolean := false;
  v_approval_id uuid;
  v_approval public.manager_approvals;
  v_detail jsonb;
begin
  if new.source is distinct from 'pos_offline' then
    return new;
  end if;
  v_off := case when jsonb_typeof(v_meta -> 'offline') = 'object' then v_meta -> 'offline' end;
  v_enforce := v_off is not null;
  begin
    v_made := nullif(v_off ->> 'made_at', '')::timestamptz;
  exception when others then
    v_made := null;
  end;
  begin
    v_last_sync := nullif(v_off ->> 'last_sync_at', '')::timestamptz;
  exception when others then
    v_last_sync := null;
  end;
  begin
    v_redated := nullif(v_off ->> 'redated_from', '')::date;
  exception when others then
    v_redated := null;
  end;
  if coalesce(v_meta ->> 'backdate_approval_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    v_approval_id := (v_meta ->> 'backdate_approval_id')::uuid;
  end if;

  if new.invoice_date < public.ist_today() then
    v_hours := (public.control_settings_of(new.business_id)).offline_backdate_hours;
    if new.pos_device_id is not null and exists (
      select 1 from public.sales_invoices i
      where i.pos_device_id = new.pos_device_id and i.invoice_date > new.invoice_date) then
      v_flags := v_flags || 'dated_before_last_bill'::text;
    end if;
    if v_made is not null and v_last_sync is not null and v_made < v_last_sync - interval '10 minutes' then
      v_flags := v_flags || 'clock_moved_back'::text;
    end if;
    if now() - coalesce(v_made, public.ist_day_start(new.invoice_date + 1)) > make_interval(hours => v_hours) then
      v_flags := v_flags || 'too_old'::text;
    end if;
    -- The business day the drawer would count it in.
    v_place := public.outlet_business_date(new.outlet_id, public.drawer_payment_time(now(), new.invoice_date));
    v_closed := exists (select 1 from public.day_closes c where c.outlet_id = new.outlet_id and c.close_date = v_place);
  end if;

  if cardinality(v_flags) = 0 and not v_closed and v_redated is null then
    return new;
  end if;
  v_detail := jsonb_build_object('flags', to_jsonb(v_flags), 'invoice_date', new.invoice_date, 'made_at', v_made,
                                 'last_sync_at', v_last_sync, 'closed_day', case when v_closed then v_place end,
                                 'redated_from', v_redated, 'total_paise', new.total_paise);

  if v_closed then
    if v_enforce then
      raise exception 'This bill is dated %, and that day has been closed. Ask the manager to post it dated today.',
        to_char(new.invoice_date, 'FMDD Mon YYYY') using hint = 'backdated_closed_day';
    end if;
    perform public.controls_log_event(new.business_id, new.outlet_id, 'backdated', new.created_by, jsonb_build_object(
      'action', 'offline_bill', 'document_type', 'bill', 'document_id', new.id, 'document_label', new.invoice_number,
      'detail', v_detail || jsonb_build_object('accepted', 'old_app')));
    return new;
  end if;

  if v_approval_id is not null then
    v_approval := public.use_approval(v_approval_id, array['backdated_bill'], new.business_id, new.created_by, null, false);
    if v_approval.document_ref is distinct from new.client_uuid::text then
      raise exception 'This approval is for another bill. Ask the manager again.' using hint = 'approval_invalid';
    end if;
    perform public.controls_log_event(new.business_id, new.outlet_id, 'backdated', new.created_by, jsonb_build_object(
      'action', 'offline_bill', 'approval_id', v_approval.id, 'document_type', 'bill', 'document_id', new.id,
      'document_label', new.invoice_number,
      'detail', v_detail || jsonb_build_object('accepted', 'approved', 'approved_by', public.controls_person(v_approval.approved_by))));
    return new;
  end if;

  if v_enforce then
    if v_redated is not null then
      raise exception 'A manager has to OK posting this bill dated today.' using hint = 'backdated_needs_ok';
    end if;
    raise exception 'This bill is dated % (%). A manager has to OK a back-dated bill.',
      to_char(new.invoice_date, 'FMDD Mon YYYY'),
      case when 'clock_moved_back' = any (v_flags) or 'dated_before_last_bill' = any (v_flags)
           then 'the tablet''s clock looks set back' else 'older than ' || v_hours || ' hours' end
      using hint = 'backdated_needs_ok';
  end if;
  perform public.controls_log_event(new.business_id, new.outlet_id, 'backdated', new.created_by, jsonb_build_object(
    'action', 'offline_bill', 'document_type', 'bill', 'document_id', new.id, 'document_label', new.invoice_number,
    'detail', v_detail || jsonb_build_object('accepted', 'old_app')));
  return new;
end;
$$;

revoke execute on function public.guard_offline_backdating() from public, anon, authenticated;

-- After sales_invoices_apply_meta (alphabetical), so NEW.meta is filled in.
create trigger sales_invoices_offline_guard before insert on public.sales_invoices
  for each row execute function public.guard_offline_backdating();

-- A bill made after its day was closed (it went to the next business day).
create or replace function public.record_after_close()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_at timestamptz;
  v_nominal date;
  v_business_date date;
begin
  v_at := public.drawer_payment_time(new.created_at, new.invoice_date);
  v_nominal := ((v_at at time zone 'Asia/Kolkata') - public.outlet_day_cut(new.outlet_id))::date;
  v_business_date := public.outlet_business_date(new.outlet_id, v_at);
  if v_business_date > v_nominal then
    perform public.controls_log_event(new.business_id, new.outlet_id, 'after_close', new.created_by, jsonb_build_object(
      'action', 'bill', 'document_type', 'bill', 'document_id', new.id, 'document_label', new.invoice_number,
      'detail', jsonb_build_object('closed_date', v_nominal, 'business_date', v_business_date,
                                   'total_paise', new.total_paise, 'invoice_date', new.invoice_date)));
  end if;
  return new;
exception when others then
  raise warning 'record_after_close failed: %', sqlerrm;
  return new;
end;
$$;

revoke execute on function public.record_after_close() from public, anon, authenticated;

create trigger sales_invoices_after_close after insert on public.sales_invoices
  for each row execute function public.record_after_close();

-- ── Needs attention ─────────────────────────────────────────────────────────

-- Everything to check at an outlet now, each with its own fix: UPI to verify, late
-- payments to give back, payments left "waiting", possible duplicate bills from two
-- tablets (same items within 2 minutes), stock below zero, back-dated bills, bills
-- after Day close, alerts and borrowed-PIN flags not yet ticked off.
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
  where pa.outlet_id = v_outlet.id and pa.status = 'to_verify';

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

-- "Not a duplicate": the pair leaves the list.
create or replace function public.review_duplicate_pair(p_outlet_id uuid, p_a uuid, p_b uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
  v_a uuid := least(p_a::text, p_b::text)::uuid;
  v_b uuid := greatest(p_a::text, p_b::text)::uuid;
  v_labels text;
begin
  select o.business_id into v_business from public.outlets o where o.id = p_outlet_id;
  if v_business is null or not public.can_access_outlet(p_outlet_id)
     or not (public.has_perm(v_business, 'day.close') or public.has_perm(v_business, 'approvals.grant')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select string_agg(i.invoice_number, ' & ' order by i.invoice_number) into v_labels
  from public.sales_invoices i where i.id in (v_a, v_b) and i.business_id = v_business and i.outlet_id = p_outlet_id;
  if v_labels is null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  insert into public.control_events (business_id, outlet_id, kind, action, user_id, document_type, document_label, detail,
                                     reviewed_at, reviewed_by)
  values (v_business, p_outlet_id, 'reviewed', 'duplicate', auth.uid(), 'bill', left(v_labels, 200),
          jsonb_build_object('pair', v_a::text || ':' || v_b::text), now(), auth.uid());
end;
$$;

revoke execute on function public.controls_attention(uuid) from public, anon, authenticated;
revoke execute on function public.review_duplicate_pair(uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.controls_attention(uuid) to authenticated;
grant execute on function public.review_duplicate_pair(uuid, uuid, uuid) to authenticated;
