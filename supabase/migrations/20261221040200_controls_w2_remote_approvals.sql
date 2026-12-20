-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 2 controls (3/5): approval from the owner's phone, borrowed PINs
-- ════════════════════════════════════════════════════════════════════════════
-- D23: the owner had to type her PIN on the cashier's screen; a 10 % approval
-- covered every line (the Coke too); a cashier typed the manager's PIN while he
-- was on the back-office tablet and nothing noticed; refused attempts left no trace.
--
--   request_remote_approval   the cashier taps "Ask on phone": a pending request
--                             (15 minutes) the approvers see in their inbox (and,
--                             if the business set up the WhatsApp template
--                             META_WA_APPROVAL_TEMPLATE_NAME, a WhatsApp to the
--                             business phone).
--   decide_approval_request   the owner / manager approves (a lower % is fine, and
--                             only some lines: "bakery items only", with the rupee
--                             cap worked out from those lines) or says no. An
--                             approval becomes an ordinary manager_approvals row
--                             (via 'remote'), so every *_approved wrapper and
--                             post_sales_invoice_approved accept it unchanged.
--   approval_request_status   the cashier's screen polls it and carries on by itself.
--   approvals_heartbeat       the approvals bell: pending count + "this person has the
--                             app open on this device" (staff_presence).
--   grant_manager_approval    (re-created) records the device the PIN was typed on
--                             and flags 'approver_elsewhere' when that approver had the
--                             app open on another device in the last 5 minutes; a
--                             wrong PIN is a control event.
--   log_control_event         a refused attempt (the cashier closed the "needs manager"
--                             box, opened a page the role cannot use …). Two refused
--                             attempts by one person in 10 minutes = an alert to the
--                             owner (inbox, and WhatsApp META_WA_CONTROL_ALERT_TEMPLATE_NAME
--                             if set up).
--   controls_exceptions       (re-created) by business day, plus refused attempts,
--                             flagged approvals, approvals from the phone, alerts.

-- ── Who may approve what (one place) ────────────────────────────────────────

create or replace function public.approval_can_decide(
  p_approver uuid, p_business_id uuid, p_outlet_id uuid, p_kind text, p_percent numeric)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select p_approver is not null
     and public.has_perm_for(p_approver, p_business_id, 'approvals.grant')
     and (p_outlet_id is null or public.can_access_outlet_for(p_approver, p_outlet_id))
     and case p_kind
           when 'discount' then public.max_discount_for(p_approver, p_business_id) >= coalesce(p_percent, 0)
           when 'void_item' then public.has_perm_for(p_approver, p_business_id, 'orders.void')
           when 'comp_item' then public.has_perm_for(p_approver, p_business_id, 'orders.void')
           when 'cancel_order' then public.has_perm_for(p_approver, p_business_id, 'orders.void')
           when 'cancel_bill' then public.has_perm_for(p_approver, p_business_id, 'sales.cancel')
           when 'day_unlock' then public.has_perm_for(p_approver, p_business_id, 'day.close')
           when 'return_override' then public.has_perm_for(p_approver, p_business_id, 'sales.return_override')
           when 'credit_limit' then public.has_perm_for(p_approver, p_business_id, 'khata.manage')
           when 'backdated_bill' then public.has_perm_for(p_approver, p_business_id, 'day.close')
           else true end;
$$;

revoke execute on function public.approval_can_decide(uuid, uuid, uuid, text, numeric) from public, anon, authenticated;

-- The business phone as +91XXXXXXXXXX, or null.
create or replace function public.controls_owner_mobile(p_business_id uuid)
returns text
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_digits text;
begin
  select regexp_replace(coalesce(b.phone, ''), '\D', '', 'g') into v_digits from public.businesses b where b.id = p_business_id;
  if length(v_digits) = 12 and left(v_digits, 2) = '91' then
    v_digits := substr(v_digits, 3);
  elsif length(v_digits) = 11 and left(v_digits, 1) = '0' then
    v_digits := substr(v_digits, 2);
  end if;
  return case when v_digits ~ '^[6-9][0-9]{9}$' then '+91' || v_digits end;
end;
$$;

-- A WhatsApp to the business phone through the outbox. Sent only when the business
-- has set up the Meta template named in p_template_env (otherwise the outbox marks it
-- as not sendable). Never fails the caller.
create or replace function public.controls_notify_owner(
  p_business_id uuid, p_kind text, p_subject text, p_text text, p_template_env text, p_params jsonb,
  p_related_table text, p_related_id uuid, p_actor uuid, p_dedupe text)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_mobile text := public.controls_owner_mobile(p_business_id);
  v_business public.businesses;
begin
  if v_mobile is null then
    return;
  end if;
  select * into v_business from public.businesses where id = p_business_id;
  perform public.queue_message(p_business_id, 'whatsapp', v_mobile, jsonb_build_object(
    'kind', p_kind,
    'subject', left(p_subject, 200),
    'text', left(p_text, 4000),
    'html', null,
    'business_name', coalesce(nullif(trim(coalesce(v_business.trade_name, '')), ''), v_business.legal_name),
    'brand_color', v_business.brand_color,
    'consent', 'none',
    'customer_id', null,
    'meta_template', jsonb_build_object('name_env', p_template_env, 'params', coalesce(p_params, '[]'::jsonb))),
    p_related_table, p_related_id, p_actor, p_dedupe);
exception when others then
  raise warning 'controls_notify_owner failed: %', sqlerrm;
end;
$$;

revoke execute on function public.controls_owner_mobile(uuid) from public, anon, authenticated;
revoke execute on function public.controls_notify_owner(uuid, text, text, text, text, jsonb, text, uuid, uuid, text)
  from public, anon, authenticated;

-- ── Control events ──────────────────────────────────────────────────────────

-- Record an event. A refused attempt or a wrong PIN by someone who already had one in
-- the last 10 minutes raises an alert for the owner (once per 10 minutes per person).
-- p: action, approval_id, document_type, document_id, document_label, device_key, detail.
create or replace function public.controls_log_event(p_business_id uuid, p_outlet_id uuid, p_kind text, p_user uuid, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_id uuid;
  v_alert uuid;
  v_n integer;
  v_name text;
  v_what text;
begin
  insert into public.control_events (business_id, outlet_id, kind, action, user_id, approval_id, document_type, document_id,
                                     document_label, device_key, detail)
  values (p_business_id, p_outlet_id, p_kind, left(nullif(trim(coalesce(p ->> 'action', '')), ''), 40), p_user,
          nullif(p ->> 'approval_id', '')::uuid, left(nullif(p ->> 'document_type', ''), 30),
          case when coalesce(p ->> 'document_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               then (p ->> 'document_id')::uuid end,
          left(nullif(trim(coalesce(p ->> 'document_label', '')), ''), 200), left(nullif(p ->> 'device_key', ''), 80),
          case when jsonb_typeof(p -> 'detail') = 'object' then p -> 'detail' else '{}'::jsonb end)
  returning id into v_id;

  if p_kind in ('refused', 'pin_wrong') and p_user is not null then
    select count(*) into v_n from public.control_events e
    where e.business_id = p_business_id and e.user_id = p_user and e.kind in ('refused', 'pin_wrong')
      and e.created_at > now() - interval '10 minutes';
    if v_n >= 2 and not exists (
      select 1 from public.control_events e
      where e.business_id = p_business_id and e.user_id = p_user and e.kind = 'alert' and e.created_at > now() - interval '10 minutes') then
      v_name := coalesce(public.controls_person(p_user), 'Someone');
      v_what := coalesce(left(nullif(trim(coalesce(p ->> 'document_label', '')), ''), 60), coalesce(p ->> 'action', 'an action'));
      insert into public.control_events (business_id, outlet_id, kind, action, user_id, document_type, document_id, document_label, detail)
      values (p_business_id, p_outlet_id, 'alert', left(coalesce(p ->> 'action', p_kind), 40), p_user,
              left(nullif(p ->> 'document_type', ''), 30),
              case when coalesce(p ->> 'document_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   then (p ->> 'document_id')::uuid end,
              left(nullif(trim(coalesce(p ->> 'document_label', '')), ''), 200),
              jsonb_build_object('count', v_n, 'name', v_name))
      returning id into v_alert;
      perform public.controls_notify_owner(p_business_id, 'control_alert',
        v_name || ' was refused ' || v_n || ' times in 10 minutes',
        v_name || ' tried ' || v_n || ' things their role cannot do in the last 10 minutes (last: ' || v_what
          || '). Open Approvals in Sethly to see them.',
        'META_WA_CONTROL_ALERT_TEMPLATE_NAME', jsonb_build_array(v_name, v_n::text, v_what),
        'control_events', v_alert, p_user, 'control_alert:' || v_alert::text);
    end if;
  end if;
  return v_id;
end;
$$;

revoke execute on function public.controls_log_event(uuid, uuid, text, uuid, jsonb) from public, anon, authenticated;

-- From the app: a refused attempt by the signed-in person. p: outlet_id, action,
-- document_type, document_id, document_label, device_key, detail.
create or replace function public.log_control_event(p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet uuid := nullif(p ->> 'outlet_id', '')::uuid;
  v_business uuid;
begin
  select o.business_id into v_business from public.outlets o where o.id = v_outlet;
  if v_user is null or v_business is null or not public.is_member(v_business) or not public.can_access_outlet(v_outlet) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if nullif(trim(coalesce(p ->> 'action', '')), '') is null then
    raise exception 'Say what was tried' using hint = 'invalid';
  end if;
  if not public.check_rate_limit('control_event:' || v_user::text, 60, 600) then
    return null;
  end if;
  return public.controls_log_event(v_business, v_outlet, 'refused', v_user, p - 'approval_id');
end;
$$;

-- Tick off an item of the "needs attention" list. p_detail: what was decided.
create or replace function public.review_control_event(p_event_id uuid, p_detail jsonb default null)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v public.control_events;
begin
  select * into v from public.control_events where id = p_event_id for update;
  if not found or not public.is_member(v.business_id)
     or not (public.has_perm(v.business_id, 'approvals.grant') or public.has_perm(v.business_id, 'day.close'))
     or (v.outlet_id is not null and not public.can_access_outlet(v.outlet_id))
     -- An alert or a borrowed-PIN flag is for an approver, never the person it is about.
     or (v.kind in ('alert', 'pin_borrowed', 'refused', 'pin_wrong', 'denied')
         and (not public.has_perm(v.business_id, 'approvals.grant') or v.user_id = auth.uid())) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v.reviewed_at is not null then
    return;
  end if;
  update public.control_events set reviewed_at = now(), reviewed_by = auth.uid() where id = v.id;
  perform public.write_audit(v.business_id, auth.uid(), 'approval.event_reviewed', 'control_events', v.id, null,
    jsonb_build_object('kind', v.kind, 'document', v.document_label, 'detail', p_detail));
end;
$$;

revoke execute on function public.log_control_event(jsonb) from public, anon, authenticated;
revoke execute on function public.review_control_event(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.log_control_event(jsonb) to authenticated;
grant execute on function public.review_control_event(uuid, jsonb) to authenticated;

-- ── PIN on the cashier's screen: device + borrowed-PIN flag ─────────────────

create or replace function public.grant_manager_approval(p_actor uuid, p jsonb, p_pin_ok boolean)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid := nullif(p ->> 'business_id', '')::uuid;
  v_outlet uuid := nullif(p ->> 'outlet_id', '')::uuid;
  v_approver uuid := nullif(p ->> 'approver_id', '')::uuid;
  v_kind text := p ->> 'kind';
  v_percent numeric := nullif(p ->> 'percent', '')::numeric;
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_reason text := nullif(trim(coalesce(p ->> 'reason', '')), '');
  v_doc_type text := nullif(p ->> 'document_type', '');
  v_doc_id uuid := nullif(p ->> 'document_id', '')::uuid;
  v_doc_ref text := nullif(trim(coalesce(p ->> 'document_ref', '')), '');
  v_label text := nullif(trim(coalesce(p ->> 'document_label', '')), '');
  v_device text := left(nullif(trim(coalesce(p ->> 'device_key', '')), ''), 80);
  v_device_label text := left(nullif(trim(coalesce(p ->> 'device_label', '')), ''), 80);
  v_lines jsonb := case when jsonb_typeof(p -> 'lines') = 'array' then p -> 'lines' end;
  v_pin public.staff_pins;
  v_id uuid;
  v_ok boolean;
  v_left integer;
  v_flags text[] := '{}';
  v_elsewhere record;
begin
  if v_kind is null or v_kind not in ('discount', 'void_item', 'comp_item', 'cancel_order', 'cancel_bill', 'reprint',
                                      'payment_mode', 'cash_pickup', 'cash_variance', 'day_unlock', 'other',
                                      'return_override', 'credit_limit', 'backdated_bill') then
    raise exception 'Unknown approval' using hint = 'invalid';
  end if;
  if p_actor is null or v_business is null or not public.is_member_for(p_actor, v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_outlet is not null and (not exists (select 1 from public.outlets o where o.id = v_outlet and o.business_id = v_business)
                               or not public.can_access_outlet_for(p_actor, v_outlet)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_percent is not null and (v_percent < 0 or v_percent > 100) then
    raise exception 'Enter a valid discount' using hint = 'invalid';
  end if;
  if v_amount is not null and (v_amount < 0 or v_amount > 99999999999) then
    raise exception 'Enter a valid amount' using hint = 'invalid';
  end if;
  if length(v_reason) > 300 then
    v_reason := left(v_reason, 300);
  end if;
  if v_kind = 'discount' and v_percent is null then
    raise exception 'Say how much discount' using hint = 'invalid';
  end if;
  if v_kind = 'credit_limit' and (v_amount is null or v_doc_type not in ('customer', 'cart')
                                  or (v_doc_type = 'customer' and v_doc_id is null)
                                  or (v_doc_type = 'cart' and v_doc_ref is null)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_kind = 'return_override' and (v_doc_type is distinct from 'bill' or v_doc_id is null) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  -- A back-dated offline bill is approved for that one bill (its client_uuid).
  if v_kind = 'backdated_bill' and (v_doc_type is distinct from 'cart' or v_doc_ref is null) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_lines is not null and (v_kind <> 'discount' or jsonb_array_length(v_lines) > 200) then
    v_lines := null;
  end if;

  if v_doc_id is not null then
    v_ok := case v_doc_type
      when 'bill' then exists (select 1 from public.sales_invoices x where x.id = v_doc_id and x.business_id = v_business)
      when 'order' then exists (select 1 from public.orders x where x.id = v_doc_id and x.business_id = v_business)
      when 'order_item' then exists (select 1 from public.order_items x where x.id = v_doc_id and x.business_id = v_business)
      when 'payment' then exists (select 1 from public.sales_payments x where x.id = v_doc_id and x.business_id = v_business)
      when 'shift' then exists (select 1 from public.cash_shifts x where x.id = v_doc_id and x.business_id = v_business)
      when 'cash_movement' then exists (select 1 from public.cash_movements x where x.id = v_doc_id and x.business_id = v_business)
      when 'customer' then exists (select 1 from public.customers x where x.id = v_doc_id and x.business_id = v_business)
      else false end;
    if not v_ok then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
    if v_label is null and v_doc_type = 'bill' then
      select invoice_number into v_label from public.sales_invoices where id = v_doc_id;
    elsif v_label is null and v_doc_type = 'customer' then
      select name into v_label from public.customers where id = v_doc_id;
    end if;
  end if;
  if v_kind = 'discount' and v_doc_type = 'cart' and v_doc_ref is null then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  if not public.check_rate_limit('approval_pin:' || p_actor::text, 30, 600) then
    return jsonb_build_object('ok', false, 'error', 'too_many');
  end if;

  if v_approver is null or v_approver = p_actor
     or not public.approval_can_decide(v_approver, v_business, v_outlet, v_kind, v_percent) then
    return jsonb_build_object('ok', false, 'error', 'not_allowed');
  end if;

  select * into v_pin from public.staff_pins where business_id = v_business and user_id = v_approver for update;
  if not found then
    return jsonb_build_object('ok', false, 'error', 'no_pin');
  end if;
  if v_pin.locked_until is not null and v_pin.locked_until > now() then
    return jsonb_build_object('ok', false, 'error', 'locked', 'locked_until', v_pin.locked_until);
  end if;

  if not coalesce(p_pin_ok, false) then
    perform public.controls_log_event(v_business, v_outlet, 'pin_wrong', p_actor, jsonb_build_object(
      'action', v_kind, 'document_type', v_doc_type, 'document_id', v_doc_id, 'document_label', coalesce(v_label, v_doc_ref),
      'device_key', v_device, 'detail', jsonb_build_object('approver', public.controls_person(v_approver))));
    if v_pin.failed_attempts + 1 >= 5 then
      update public.staff_pins set failed_attempts = 0, locked_until = now() + interval '15 minutes'
      where business_id = v_business and user_id = v_approver;
      perform public.write_audit(v_business, p_actor, 'approval.pin_locked', 'manager_approvals', null, null,
        jsonb_build_object('approver', public.controls_person(v_approver), 'kind', v_kind));
      return jsonb_build_object('ok', false, 'error', 'locked', 'locked_until', now() + interval '15 minutes');
    end if;
    update public.staff_pins set failed_attempts = failed_attempts + 1
    where business_id = v_business and user_id = v_approver
    returning 5 - failed_attempts into v_left;
    perform public.write_audit(v_business, p_actor, 'approval.pin_wrong', 'manager_approvals', null, null,
      jsonb_build_object('approver', public.controls_person(v_approver), 'kind', v_kind));
    return jsonb_build_object('ok', false, 'error', 'wrong_pin', 'attempts_left', v_left);
  end if;

  update public.staff_pins set failed_attempts = 0, locked_until = null
  where business_id = v_business and user_id = v_approver;

  -- The approver had the app open on another device a moment ago: they are not at this
  -- counter, so someone else typed their PIN here.
  select sp.device_label, sp.last_seen_at into v_elsewhere
  from public.staff_presence sp
  where sp.business_id = v_business and sp.user_id = v_approver and sp.last_seen_at > now() - interval '5 minutes'
    and sp.device_key is distinct from v_device
  order by sp.last_seen_at desc
  limit 1;
  if found then
    v_flags := array['approver_elsewhere'];
  end if;

  insert into public.manager_approvals (business_id, outlet_id, kind, requested_by, approved_by, percent, amount_paise,
                                        reason, document_type, document_id, document_ref, document_label, expires_at,
                                        via, device_key, device_label, flags, lines)
  values (v_business, v_outlet, v_kind, p_actor, v_approver, v_percent, v_amount, v_reason, v_doc_type, v_doc_id,
          v_doc_ref, v_label, now() + interval '10 minutes', 'pin', v_device, v_device_label, v_flags, v_lines)
  returning id into v_id;

  if cardinality(v_flags) > 0 then
    perform public.controls_log_event(v_business, v_outlet, 'pin_borrowed', p_actor, jsonb_build_object(
      'action', v_kind, 'approval_id', v_id, 'document_type', v_doc_type, 'document_id', v_doc_id,
      'document_label', coalesce(v_label, v_doc_ref), 'device_key', v_device,
      'detail', jsonb_build_object('approver', public.controls_person(v_approver), 'approver_id', v_approver,
                                   'requested_by', public.controls_person(p_actor),
                                   'typed_on', v_device_label, 'approver_on', v_elsewhere.device_label,
                                   'approver_seen_at', v_elsewhere.last_seen_at)));
  end if;

  perform public.write_audit(v_business, p_actor, 'approval.granted', 'manager_approvals', v_id, null,
    jsonb_build_object('kind', v_kind, 'approved_by', v_approver, 'approver', public.controls_person(v_approver),
                       'requested_by', public.controls_person(p_actor), 'percent', v_percent, 'amount_paise', v_amount,
                       'reason', v_reason, 'document_type', v_doc_type, 'document_id', v_doc_id,
                       'document', coalesce(v_label, v_doc_ref), 'via', 'pin', 'device', v_device_label, 'flags', v_flags));

  return jsonb_build_object('ok', true, 'approval_id', v_id, 'approver_name', public.controls_person(v_approver),
                            'kind', v_kind, 'percent', v_percent, 'amount_paise', v_amount, 'lines', v_lines,
                            'flags', to_jsonb(v_flags), 'expires_at', now() + interval '10 minutes');
end;
$$;

revoke execute on function public.grant_manager_approval(uuid, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.grant_manager_approval(uuid, jsonb, boolean) to service_role;

-- Same as 20261219120000, plus the back-dated bill kind.
create or replace function public.approvers_for(p_outlet_id uuid, p_kind text, p_percent numeric default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.outlets where id = p_outlet_id;
  if v_business is null or not public.is_member(v_business) or not public.can_access_outlet(p_outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return coalesce((
    select jsonb_agg(x order by x.is_owner desc, x.name) from (
      select m.user_id, public.controls_person(m.user_id) as name, r.name as role_name, coalesce(r.system_key = 'owner', false) as is_owner,
             exists (select 1 from public.staff_pins s where s.business_id = v_business and s.user_id = m.user_id) as has_pin,
             case when public.has_perm_for(m.user_id, v_business, 'sales.discount') then r.max_discount_percent else 0 end
               as max_discount_percent,
             public.approval_can_decide(m.user_id, v_business, p_outlet_id, p_kind, p_percent) as can,
             exists (select 1 from public.staff_presence sp
                     where sp.business_id = v_business and sp.user_id = m.user_id
                       and sp.last_seen_at > now() - interval '5 minutes') as online
      from public.business_members m
      join public.roles r on r.id = m.role_id
      where m.business_id = v_business and m.is_active and m.user_id <> auth.uid()
        and public.has_perm_for(m.user_id, v_business, 'approvals.grant')
        and public.can_access_outlet_for(m.user_id, p_outlet_id)
    ) x), '[]'::jsonb);
end;
$$;

revoke execute on function public.approvers_for(uuid, text, numeric) from public, anon, authenticated;
grant execute on function public.approvers_for(uuid, text, numeric) to authenticated;

-- ── Remote approval ─────────────────────────────────────────────────────────

-- The cashier asks the approvers on their own phones. p: outlet_id, kind, percent,
-- amount_paise, reason, summary, document_type, document_id, document_ref,
-- document_label, lines [{key, label, amount_paise}], device_key, device_label.
-- An earlier pending request of this person for the same thing is replaced.
create or replace function public.request_remote_approval(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet uuid := nullif(p ->> 'outlet_id', '')::uuid;
  v_business uuid;
  v_kind text := p ->> 'kind';
  v_percent numeric := nullif(p ->> 'percent', '')::numeric;
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_doc_type text := nullif(p ->> 'document_type', '');
  v_doc_id uuid := nullif(p ->> 'document_id', '')::uuid;
  v_doc_ref text := left(nullif(trim(coalesce(p ->> 'document_ref', '')), ''), 80);
  v_label text := left(nullif(trim(coalesce(p ->> 'document_label', '')), ''), 200);
  v_summary text := left(nullif(trim(coalesce(p ->> 'summary', '')), ''), 300);
  v_lines jsonb;
  v_ok boolean;
  v_approvers text[];
  v_id uuid;
  v_name text;
begin
  select o.business_id into v_business from public.outlets o where o.id = v_outlet;
  if v_user is null or v_business is null or not public.is_member(v_business) or not public.can_access_outlet(v_outlet) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_kind is null or v_kind not in ('discount', 'void_item', 'comp_item', 'cancel_order', 'cancel_bill', 'reprint',
                                      'payment_mode', 'cash_pickup', 'cash_variance', 'day_unlock', 'other',
                                      'return_override', 'credit_limit', 'backdated_bill') then
    raise exception 'Unknown approval' using hint = 'invalid';
  end if;
  if v_percent is not null and (v_percent < 0 or v_percent > 100) then
    raise exception 'Enter a valid discount' using hint = 'invalid';
  end if;
  if v_amount is not null and (v_amount < 0 or v_amount > 99999999999) then
    raise exception 'Enter a valid amount' using hint = 'invalid';
  end if;
  if v_kind = 'discount' and v_percent is null then
    raise exception 'Say how much discount' using hint = 'invalid';
  end if;
  if (v_kind = 'discount' and v_doc_type = 'cart' and v_doc_ref is null)
     or (v_kind = 'backdated_bill' and (v_doc_type is distinct from 'cart' or v_doc_ref is null))
     or (v_kind = 'return_override' and (v_doc_type is distinct from 'bill' or v_doc_id is null))
     or (v_kind = 'credit_limit' and (v_amount is null or v_doc_type not in ('customer', 'cart'))) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_doc_id is not null then
    v_ok := case v_doc_type
      when 'bill' then exists (select 1 from public.sales_invoices x where x.id = v_doc_id and x.business_id = v_business)
      when 'order' then exists (select 1 from public.orders x where x.id = v_doc_id and x.business_id = v_business)
      when 'order_item' then exists (select 1 from public.order_items x where x.id = v_doc_id and x.business_id = v_business)
      when 'payment' then exists (select 1 from public.sales_payments x where x.id = v_doc_id and x.business_id = v_business)
      when 'shift' then exists (select 1 from public.cash_shifts x where x.id = v_doc_id and x.business_id = v_business)
      when 'cash_movement' then exists (select 1 from public.cash_movements x where x.id = v_doc_id and x.business_id = v_business)
      when 'customer' then exists (select 1 from public.customers x where x.id = v_doc_id and x.business_id = v_business)
      else false end;
    if not v_ok then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
    if v_label is null and v_doc_type = 'bill' then
      select invoice_number into v_label from public.sales_invoices where id = v_doc_id;
    end if;
  end if;
  -- The lines a discount may cover: key (≤ 80), label (≤ 120), amount_paise (> 0).
  if v_kind = 'discount' and jsonb_typeof(p -> 'lines') = 'array' and jsonb_array_length(p -> 'lines') between 1 and 200 then
    select jsonb_agg(jsonb_build_object('key', left(x ->> 'key', 80), 'label', left(coalesce(x ->> 'label', ''), 120),
                                        'amount_paise', (x ->> 'amount_paise')::bigint) order by n)
    into v_lines
    from jsonb_array_elements(p -> 'lines') with ordinality as t (x, n)
    where jsonb_typeof(x) = 'object' and nullif(x ->> 'key', '') is not null
      and coalesce(x ->> 'amount_paise', '') ~ '^[0-9]{1,11}$';
  end if;

  if not public.check_rate_limit('approval_request:' || v_user::text, 20, 600) then
    raise exception 'Too many requests. Wait a few minutes.' using hint = 'too_many';
  end if;

  select array_agg(public.controls_person(m.user_id) order by public.controls_person(m.user_id)) into v_approvers
  from public.business_members m
  where m.business_id = v_business and m.is_active and m.user_id <> v_user
    and public.approval_can_decide(m.user_id, v_business, v_outlet, v_kind, v_percent);
  if v_approvers is null then
    raise exception 'Nobody at this outlet can approve this. The owner can give a manager the "Approve with a PIN" permission.'
      using hint = 'no_approver';
  end if;

  update public.approval_requests set status = 'cancelled'
  where business_id = v_business and requested_by = v_user and status = 'pending' and kind = v_kind
    and coalesce(document_ref, '') = coalesce(v_doc_ref, '') and document_id is not distinct from v_doc_id;

  insert into public.approval_requests (business_id, outlet_id, kind, requested_by, percent, amount_paise, reason, summary,
                                        document_type, document_id, document_ref, document_label, lines, device_key,
                                        device_label, expires_at)
  values (v_business, v_outlet, v_kind, v_user, v_percent, v_amount, left(nullif(trim(coalesce(p ->> 'reason', '')), ''), 300),
          v_summary, v_doc_type, v_doc_id, v_doc_ref, v_label, v_lines, left(nullif(p ->> 'device_key', ''), 80),
          left(nullif(p ->> 'device_label', ''), 80), now() + interval '15 minutes')
  returning id into v_id;

  v_name := coalesce(public.controls_person(v_user), 'A cashier');
  perform public.write_audit(v_business, v_user, 'approval.requested', 'approval_requests', v_id, null,
    jsonb_build_object('kind', v_kind, 'percent', v_percent, 'amount_paise', v_amount, 'document', coalesce(v_label, v_doc_ref),
                       'summary', v_summary));
  perform public.controls_notify_owner(v_business, 'approval_request',
    v_name || ' asks for approval',
    v_name || ' asks: ' || coalesce(v_summary, v_kind) || '. Open Approvals in Sethly to approve or say no.',
    'META_WA_APPROVAL_TEMPLATE_NAME', jsonb_build_array(v_name, coalesce(v_summary, v_kind), coalesce(v_label, '')),
    'approval_requests', v_id, v_user, 'approval_request:' || v_id::text);

  return jsonb_build_object('request_id', v_id, 'approvers', to_jsonb(v_approvers), 'expires_at', now() + interval '15 minutes');
end;
$$;

-- What the cashier's screen polls: the status, and the approval once given.
create or replace function public.approval_request_status(p_request_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v public.approval_requests;
begin
  select * into v from public.approval_requests where id = p_request_id;
  if not found or not public.is_member(v.business_id)
     or not (v.requested_by = auth.uid() or public.has_perm(v.business_id, 'approvals.grant')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return jsonb_build_object(
    'id', v.id,
    'status', case when v.status = 'pending' and v.expires_at < now() then 'expired' else v.status end,
    'decided_by_name', public.controls_person(v.decided_by),
    'decision_note', v.decision_note,
    'approval', case when v.status = 'approved' then jsonb_build_object(
      'id', v.approval_id, 'approver_name', public.controls_person(v.decided_by), 'kind', v.kind,
      'percent', v.approved_percent, 'amount_paise', v.approved_amount_paise, 'lines', v.approved_lines) end);
end;
$$;

-- The cashier gives up waiting.
create or replace function public.cancel_approval_request(p_request_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v public.approval_requests;
begin
  select * into v from public.approval_requests where id = p_request_id for update;
  if not found or v.requested_by is distinct from auth.uid() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v.status = 'pending' then
    update public.approval_requests set status = 'cancelled' where id = v.id;
  end if;
end;
$$;

-- The owner / manager answers on their phone. p: percent (≤ asked), lines (keys of
-- the asked lines it covers; null = all), note. Approve → a manager_approvals row for
-- the person who asked, valid 10 minutes, with the rupee cap of what was approved.
create or replace function public.decide_approval_request(p_request_id uuid, p_approve boolean, p jsonb default '{}'::jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v public.approval_requests;
  v_percent numeric;
  v_amount bigint;
  v_lines jsonb;
  v_keys text[];
  v_note text := left(nullif(trim(coalesce(p ->> 'note', '')), ''), 200);
  v_id uuid;
begin
  select * into v from public.approval_requests where id = p_request_id for update;
  if not found or v_user is null or not public.is_member(v.business_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v.status <> 'pending' then
    raise exception 'This request has already been answered or withdrawn.' using hint = 'request_closed';
  end if;
  if v.expires_at < now() then
    raise exception 'This request has run out (15 minutes). The cashier can ask again.' using hint = 'request_expired';
  end if;
  if v.requested_by = v_user then
    raise exception 'Someone else has to approve this.' using hint = 'not_allowed';
  end if;

  if not coalesce(p_approve, false) then
    if not public.has_perm_for(v_user, v.business_id, 'approvals.grant')
       or (v.outlet_id is not null and not public.can_access_outlet_for(v_user, v.outlet_id)) then
      raise exception 'Not allowed' using errcode = '42501';
    end if;
    update public.approval_requests
    set status = 'denied', decided_by = v_user, decided_at = now(), decision_note = v_note
    where id = v.id;
    perform public.controls_log_event(v.business_id, v.outlet_id, 'denied', v.requested_by, jsonb_build_object(
      'action', v.kind, 'document_type', v.document_type, 'document_id', v.document_id,
      'document_label', coalesce(v.document_label, v.document_ref),
      'detail', jsonb_build_object('by', public.controls_person(v_user), 'note', v_note, 'percent', v.percent,
                                   'amount_paise', v.amount_paise, 'request_id', v.id)));
    perform public.write_audit(v.business_id, v_user, 'approval.denied', 'approval_requests', v.id, null,
      jsonb_build_object('kind', v.kind, 'requested_by', public.controls_person(v.requested_by), 'note', v_note));
    return jsonb_build_object('ok', true, 'status', 'denied');
  end if;

  v_percent := coalesce(nullif(p ->> 'percent', '')::numeric, v.percent);
  if v.kind = 'discount' then
    if v_percent is null or v_percent <= 0 or v_percent > coalesce(v.percent, 0) then
      raise exception 'Approve at most the % asked for.', trim(to_char(coalesce(v.percent, 0), 'FM990.##'), '.') || '%'
        using hint = 'invalid';
    end if;
  end if;
  if not public.approval_can_decide(v_user, v.business_id, v.outlet_id, v.kind, v_percent) then
    raise exception 'You cannot approve this (your own limit is lower). Ask the owner.' using hint = 'not_allowed';
  end if;

  -- Lines it covers and the rupee cap.
  v_amount := v.amount_paise;
  if v.kind = 'discount' and v.lines is not null and jsonb_typeof(p -> 'lines') = 'array' then
    if jsonb_array_length(p -> 'lines') = 0 then
      raise exception 'Tick at least one item the discount is for.' using hint = 'invalid';
    end if;
    select array_agg(x #>> '{}') into v_keys from jsonb_array_elements(p -> 'lines') x where jsonb_typeof(x) = 'string';
    -- Every line ticked is the same as the whole bill.
    if v_keys is not null and not exists (
      select 1 from jsonb_array_elements(v.lines) l where not ((l ->> 'key') = any (v_keys))) then
      v_keys := null;
    end if;
  end if;
  if v.kind = 'discount' and v_keys is not null then
    -- Line by line, rounded like the till rounds each line's discount.
    select jsonb_agg(l order by n), coalesce(sum(round((l ->> 'amount_paise')::bigint * v_percent / 100.0)), 0)::bigint
    into v_lines, v_amount
    from jsonb_array_elements(v.lines) with ordinality as t (l, n)
    where v_keys is null or (l ->> 'key') = any (v_keys);
    if v_lines is null then
      raise exception 'Tick at least one item the discount is for.' using hint = 'invalid';
    end if;
  elsif v.kind = 'discount' and v.amount_paise is not null and coalesce(v.percent, 0) > 0 then
    v_amount := round(v.amount_paise * v_percent / v.percent)::bigint;
  end if;

  insert into public.manager_approvals (business_id, outlet_id, kind, requested_by, approved_by, percent, amount_paise,
                                        reason, document_type, document_id, document_ref, document_label, expires_at,
                                        via, request_id, device_key, device_label, lines)
  values (v.business_id, v.outlet_id, v.kind, v.requested_by, v_user, case when v.kind = 'discount' then v_percent else v.percent end,
          v_amount, coalesce(v_note, v.reason), v.document_type, v.document_id, v.document_ref, v.document_label,
          now() + interval '10 minutes', 'remote', v.id, v.device_key, v.device_label,
          case when v.kind = 'discount' and v_keys is not null then v_lines end)
  returning id into v_id;

  update public.approval_requests
  set status = 'approved', decided_by = v_user, decided_at = now(), decision_note = v_note,
      approved_percent = case when v.kind = 'discount' then v_percent else v.percent end,
      approved_amount_paise = v_amount,
      approved_lines = case when v.kind = 'discount' and v_keys is not null then v_lines end,
      approval_id = v_id
  where id = v.id;

  perform public.write_audit(v.business_id, v.requested_by, 'approval.granted', 'manager_approvals', v_id, null,
    jsonb_build_object('kind', v.kind, 'approved_by', v_user, 'approver', public.controls_person(v_user),
                       'requested_by', public.controls_person(v.requested_by), 'percent', v_percent, 'amount_paise', v_amount,
                       'document', coalesce(v.document_label, v.document_ref), 'via', 'remote',
                       'lines', case when v_keys is not null then jsonb_array_length(v_lines) end));
  return jsonb_build_object('ok', true, 'status', 'approved', 'approval_id', v_id, 'percent', v_percent, 'amount_paise', v_amount);
end;
$$;

-- The approver's inbox: requests waiting that this person may answer.
create or replace function public.pending_approval_requests(p_business_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce(jsonb_agg(jsonb_build_object(
           'id', r.id, 'kind', r.kind, 'outlet_id', r.outlet_id, 'outlet_name', o.name,
           'requested_by_name', public.controls_person(r.requested_by), 'percent', r.percent,
           'amount_paise', r.amount_paise, 'reason', r.reason, 'summary', r.summary,
           'document_type', r.document_type, 'document_id', r.document_id, 'document_label', r.document_label,
           'lines', r.lines, 'device_label', r.device_label, 'created_at', r.created_at, 'expires_at', r.expires_at,
           'can', public.approval_can_decide(auth.uid(), r.business_id, r.outlet_id, r.kind, r.percent),
           'max_discount_percent', public.max_discount_for(auth.uid(), r.business_id))
         order by r.created_at desc), '[]'::jsonb)
  from public.approval_requests r
  left join public.outlets o on o.id = r.outlet_id
  where r.business_id = p_business_id and r.status = 'pending' and r.expires_at > now()
    and public.is_member(p_business_id) and public.has_perm(p_business_id, 'approvals.grant')
    and r.requested_by is distinct from auth.uid()
    and (r.outlet_id is null or public.can_access_outlet(r.outlet_id));
$$;

-- The approvals bell (every ~25 s while the app is open): "I am on this device",
-- and what is waiting for me.
create or replace function public.approvals_heartbeat(p_business_id uuid, p_device_key text, p_device_label text default null,
                                                     p_outlet_id uuid default null)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_key text := left(nullif(trim(coalesce(p_device_key, '')), ''), 80);
  v_approver boolean;
begin
  if v_user is null or not public.is_member(p_business_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_key is not null and length(v_key) >= 8 then
    insert into public.staff_presence (business_id, user_id, device_key, device_label, outlet_id, last_seen_at)
    values (p_business_id, v_user, v_key, left(nullif(trim(coalesce(p_device_label, '')), ''), 80),
            case when p_outlet_id is not null and exists (select 1 from public.outlets o where o.id = p_outlet_id and o.business_id = p_business_id)
                 then p_outlet_id end, now())
    on conflict (business_id, user_id, device_key) do update
      set last_seen_at = now(), device_label = coalesce(excluded.device_label, staff_presence.device_label),
          outlet_id = coalesce(excluded.outlet_id, staff_presence.outlet_id);
    -- Old devices drop off.
    delete from public.staff_presence where user_id = v_user and business_id = p_business_id
      and last_seen_at < now() - interval '14 days';
  end if;
  v_approver := public.has_perm(p_business_id, 'approvals.grant');
  return jsonb_build_object(
    'pending', case when v_approver then (
      select count(*) from public.approval_requests r
      where r.business_id = p_business_id and r.status = 'pending' and r.expires_at > now()
        and r.requested_by is distinct from v_user
        and (r.outlet_id is null or public.can_access_outlet(r.outlet_id))) else 0 end,
    'alerts', case when v_approver or public.has_perm(p_business_id, 'day.close') then (
      select count(*) from public.control_events e
      where e.business_id = p_business_id and e.kind in ('alert', 'pin_borrowed') and e.reviewed_at is null
        and e.created_at > now() - interval '2 days'
        and (e.outlet_id is null or public.can_access_outlet(e.outlet_id))) else 0 end);
end;
$$;

revoke execute on function public.request_remote_approval(jsonb) from public, anon, authenticated;
revoke execute on function public.approval_request_status(uuid) from public, anon, authenticated;
revoke execute on function public.cancel_approval_request(uuid) from public, anon, authenticated;
revoke execute on function public.decide_approval_request(uuid, boolean, jsonb) from public, anon, authenticated;
revoke execute on function public.pending_approval_requests(uuid) from public, anon, authenticated;
revoke execute on function public.approvals_heartbeat(uuid, text, text, uuid) from public, anon, authenticated;
grant execute on function public.request_remote_approval(jsonb) to authenticated;
grant execute on function public.approval_request_status(uuid) to authenticated;
grant execute on function public.cancel_approval_request(uuid) to authenticated;
grant execute on function public.decide_approval_request(uuid, boolean, jsonb) to authenticated;
grant execute on function public.pending_approval_requests(uuid) to authenticated;
grant execute on function public.approvals_heartbeat(uuid, text, text, uuid) to authenticated;

-- ── The exceptions of a business day ────────────────────────────────────────
-- 20261219060100, by business day, plus: refused attempts (by person), approvals
-- flagged as a borrowed PIN, approvals from the phone, alerts, bills accepted
-- back-dated or made after Day close, and payment checks.
create or replace function public.controls_exceptions(p_outlet_id uuid, p_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_from timestamptz;
  v_to timestamptz;
  v_approvals jsonb;
  v_cancelled jsonb;
  v_reprints jsonb;
  v_fixes jsonb;
  v_moves jsonb;
  v_shifts jsonb;
  v_floats jsonb;
  v_refused jsonb;
  v_flagged jsonb;
  v_events jsonb;
begin
  select w.from_at, w.to_at into v_from, v_to from public.outlet_day_window(p_outlet_id, p_date) w;

  select jsonb_build_object(
           'count', count(*),
           'remote', count(*) filter (where a.via = 'remote'),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'id', a.id, 'kind', a.kind, 'requested_by_name', public.controls_person(a.requested_by),
             'approved_by_name', public.controls_person(a.approved_by), 'percent', a.percent,
             'amount_paise', a.amount_paise, 'reason', a.reason,
             'document', coalesce(a.document_label, a.document_ref), 'used', a.used_at is not null,
             'via', a.via, 'device_label', a.device_label, 'flags', to_jsonb(a.flags),
             'lines', case when a.lines is null then null else jsonb_array_length(a.lines) end,
             'created_at', a.created_at) order by a.created_at desc), '[]'::jsonb))
  into v_approvals
  from public.manager_approvals a
  where a.outlet_id = p_outlet_id and a.created_at >= v_from and a.created_at < v_to;

  with c as (
    select i.id, i.invoice_number, i.total_paise, i.cancel_reason, i.cancelled_at, i.cancelled_by, i.invoice_date,
           exists (select 1 from public.bill_prints bp where bp.invoice_id = i.id) as printed,
           coalesce((select sum(case when sp.mode = 'cash' then sp.amount_paise - coalesce(case when pc.from_mode = 'cash' then pc.amount_paise end, 0)
                                     else coalesce(case when pc.to_mode = 'cash' then pc.amount_paise end, 0) end)
                     from public.sales_payments sp left join public.payment_corrections pc on pc.payment_id = sp.id
                     where sp.invoice_id = i.id), 0)::bigint as cash_paise,
           (select public.controls_person(a.approved_by) from public.manager_approvals a
            where a.document_id = i.id and a.kind = 'cancel_bill' and a.used_at is not null
            order by a.created_at desc limit 1) as approved_by_name
    from public.sales_invoices i
    where i.outlet_id = p_outlet_id and i.status = 'cancelled' and i.cancelled_at >= v_from and i.cancelled_at < v_to
  )
  select jsonb_build_object(
           'count', count(*), 'total_paise', coalesce(sum(c.total_paise), 0)::bigint,
           'after_print', count(*) filter (where c.printed),
           'cash_taken', count(*) filter (where c.cash_paise > 0),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'id', c.id, 'invoice_number', c.invoice_number, 'total_paise', c.total_paise, 'reason', c.cancel_reason,
             'cancelled_at', c.cancelled_at, 'by_name', public.controls_person(c.cancelled_by), 'printed', c.printed,
             'cash_paise', c.cash_paise, 'approved_by_name', c.approved_by_name,
             'other_day', c.invoice_date <> p_date) order by c.cancelled_at desc), '[]'::jsonb))
  into v_cancelled
  from c;

  select jsonb_build_object(
           'count', count(*),
           'bills', count(distinct bp.invoice_id),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'invoice_id', bp.invoice_id, 'invoice_number', i.invoice_number, 'print_no', bp.print_no,
             'by_name', public.controls_person(bp.printed_by), 'approved_by_name', public.controls_person(a.approved_by),
             'printed_at', bp.created_at) order by bp.created_at desc), '[]'::jsonb))
  into v_reprints
  from public.bill_prints bp
  join public.sales_invoices i on i.id = bp.invoice_id
  left join public.manager_approvals a on a.id = bp.approval_id
  where bp.outlet_id = p_outlet_id and bp.print_no > 1 and bp.created_at >= v_from and bp.created_at < v_to;

  select jsonb_build_object(
           'count', count(*),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'id', pc.id, 'invoice_id', pc.invoice_id, 'invoice_number', i.invoice_number, 'from_mode', pc.from_mode,
             'to_mode', pc.to_mode, 'amount_paise', pc.amount_paise, 'reason', pc.reason,
             'by_name', public.controls_person(pc.corrected_by), 'approved_by_name', public.controls_person(a.approved_by),
             'created_at', pc.created_at) order by pc.created_at desc), '[]'::jsonb))
  into v_fixes
  from public.payment_corrections pc
  join public.sales_invoices i on i.id = pc.invoice_id
  left join public.manager_approvals a on a.id = pc.approval_id
  where pc.outlet_id = p_outlet_id and pc.created_at >= v_from and pc.created_at < v_to;

  select jsonb_build_object(
           'paid_out_paise', coalesce(sum(m.amount_paise) filter (where m.kind = 'paid_out' and m.voided_at is null), 0)::bigint,
           'paid_out_no_bill', count(*) filter (where m.kind = 'paid_out' and m.voided_at is null
                                                and coalesce(m.note, '') !~* '(bill|invoice|receipt|#|no\.?\s*[0-9])'
                                                and m.amount_paise > 50000),
           'pickup_paise', coalesce(sum(m.amount_paise) filter (where m.kind = 'pickup' and m.voided_at is null), 0)::bigint,
           'cash_in_paise', coalesce(sum(m.amount_paise) filter (where m.kind = 'cash_in' and m.voided_at is null), 0)::bigint,
           'rider_float_paise', coalesce(sum(m.amount_paise) filter (where m.kind = 'rider_float' and m.voided_at is null), 0)::bigint,
           'voided', count(*) filter (where m.voided_at is not null))
  into v_moves
  from public.cash_movements m
  where m.outlet_id = p_outlet_id and m.created_at >= v_from and m.created_at < v_to;

  select coalesce(jsonb_agg(jsonb_build_object(
           'shift_no', s.shift_no, 'by_name', public.controls_person(s.opened_by),
           'difference_paise', s.difference_paise, 'reason', s.variance_reason) order by s.shift_no), '[]'::jsonb)
  into v_shifts
  from public.cash_shifts s
  where s.outlet_id = p_outlet_id and s.shift_date = p_date and s.status = 'closed' and s.difference_paise <> 0;

  select coalesce(jsonb_agg(jsonb_build_object(
           'shift_no', s.shift_no, 'by_name', public.controls_person(s.opened_by),
           'float_paise', s.opening_float_paise, 'carried_paise', s.carried_float_paise,
           'gap_paise', s.opening_float_paise - s.carried_float_paise) order by s.shift_no), '[]'::jsonb)
  into v_floats
  from public.cash_shifts s
  where s.outlet_id = p_outlet_id and s.shift_date = p_date and s.carried_float_paise is not null
    and s.opening_float_paise <> s.carried_float_paise;

  -- Refused attempts (and wrong PINs), by person.
  with r as (
    select e.* from public.control_events e
    where e.outlet_id = p_outlet_id and e.kind in ('refused', 'pin_wrong') and e.created_at >= v_from and e.created_at < v_to
  ),
  per as (
    select r.user_id, count(*)::int as n from r group by r.user_id
  )
  select jsonb_build_object(
           'count', (select count(*) from r),
           'by_person', coalesce((select jsonb_agg(jsonb_build_object('name', public.controls_person(per.user_id), 'count', per.n)
                                                   order by per.n desc) from per), '[]'::jsonb),
           'list', coalesce((select jsonb_agg(jsonb_build_object(
                      'id', r.id, 'kind', r.kind, 'action', r.action, 'by_name', public.controls_person(r.user_id),
                      'document', r.document_label, 'detail', r.detail, 'created_at', r.created_at) order by r.created_at desc)
                    from (select * from r order by created_at desc limit 30) r), '[]'::jsonb))
  into v_refused;

  select coalesce(jsonb_agg(jsonb_build_object(
           'id', a.id, 'kind', a.kind, 'approved_by_name', public.controls_person(a.approved_by),
           'requested_by_name', public.controls_person(a.requested_by), 'percent', a.percent, 'amount_paise', a.amount_paise,
           'document', coalesce(a.document_label, a.document_ref), 'device_label', a.device_label,
           'flags', to_jsonb(a.flags), 'created_at', a.created_at) order by a.created_at desc), '[]'::jsonb)
  into v_flagged
  from public.manager_approvals a
  where a.outlet_id = p_outlet_id and cardinality(a.flags) > 0 and a.created_at >= v_from and a.created_at < v_to;

  select jsonb_build_object(
           'alerts', count(*) filter (where e.kind = 'alert'),
           'denied', count(*) filter (where e.kind = 'denied'),
           'backdated', count(*) filter (where e.kind = 'backdated'),
           'after_close', count(*) filter (where e.kind = 'after_close'),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'id', e.id, 'kind', e.kind, 'action', e.action, 'by_name', public.controls_person(e.user_id),
             'document', e.document_label, 'document_id', e.document_id, 'detail', e.detail, 'created_at', e.created_at)
             order by e.created_at desc) filter (where e.kind in ('alert', 'denied', 'backdated', 'after_close')), '[]'::jsonb))
  into v_events
  from public.control_events e
  where e.outlet_id = p_outlet_id and e.kind in ('alert', 'denied', 'backdated', 'after_close')
    and e.created_at >= v_from and e.created_at < v_to;

  return jsonb_build_object(
    'approvals', v_approvals,
    'discounts_approved', (select count(*) from jsonb_array_elements(v_approvals -> 'list') e where e ->> 'kind' = 'discount'),
    'bills_cancelled', v_cancelled,
    'reprints', v_reprints,
    'mode_fixes', v_fixes,
    'cash', v_moves || jsonb_build_object('shift_differences', v_shifts, 'float_gaps', v_floats),
    'refused', v_refused,
    'flagged_approvals', v_flagged,
    'events', v_events);
end;
$$;

revoke execute on function public.controls_exceptions(uuid, date) from public, anon, authenticated;

-- The exceptions message after Day close: 20261219060100 plus refused attempts and
-- approvals flagged as a borrowed PIN (only these two lines are new).
create or replace function public.controls_send_exceptions(p_close_id uuid, p_actor uuid)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_close public.day_closes;
  v_outlet public.outlets;
  v_business public.businesses;
  v_x jsonb;
  v_s jsonb;
  v_name text;
  v_place text;
  v_date_label text;
  v_cash text;
  v_disc text;
  v_voids text;
  v_bills text;
  v_reprints text;
  v_fixes text;
  v_moves text;
  v_refused text;
  v_flagged text;
  v_lines text[] := '{}';
  v_payload jsonb;
  v_mobile text;
  v_key text;
  v_count integer := 0;
  v_n integer;
begin
  select * into v_close from public.day_closes where id = p_close_id;
  if not found then
    return 0;
  end if;
  select * into v_outlet from public.outlets where id = v_close.outlet_id;
  select * into v_business from public.businesses where id = v_close.business_id;
  v_s := v_close.summary;
  v_x := coalesce(v_s -> 'exceptions', '{}'::jsonb);
  v_name := coalesce(nullif(trim(coalesce(v_business.trade_name, '')), ''), v_business.legal_name);
  v_place := case when lower(trim(v_name)) = lower(v_outlet.name) then v_outlet.name else v_name || ' – ' || v_outlet.name end;
  v_date_label := to_char(v_close.close_date, 'Dy, FMDD Mon YYYY');

  v_cash := case when v_close.difference_paise = 0 then 'matches'
                 when v_close.difference_paise < 0 then 'short by ' || public.day_close_inr(-v_close.difference_paise)
                 else 'over by ' || public.day_close_inr(v_close.difference_paise) end
            || coalesce(' (' || v_close.variance_reason || ')', '');
  select v_cash || coalesce('; ' || string_agg('shift ' || (e ->> 'shift_no') || ' ' || left(e ->> 'by_name', 20) || ' '
                    || case when (e ->> 'difference_paise')::bigint < 0 then 'short ' else 'over ' end
                    || public.day_close_inr(abs((e ->> 'difference_paise')::bigint)), ', '), '')
  into v_cash
  from jsonb_array_elements(coalesce(v_x #> '{cash,shift_differences}', '[]'::jsonb)) e;

  v_moves := 'Paid out ' || public.day_close_inr(coalesce((v_x #>> '{cash,paid_out_paise}')::bigint, 0))
          || ' · Taken out ' || public.day_close_inr(coalesce((v_x #>> '{cash,pickup_paise}')::bigint, 0));

  select count(*)::int, string_agg(left(e ->> 'requested_by_name', 20) || ' ' || trim(to_char((e ->> 'percent')::numeric, 'FM990.##'), '.')
                                   || '% (ok ' || left(e ->> 'approved_by_name', 20)
                                   || case when e ->> 'via' = 'remote' then ' by phone' else '' end
                                   || case when jsonb_array_length(coalesce(e -> 'flags', '[]'::jsonb)) > 0 then ', FLAGGED' else '' end
                                   || ')', ', ')
  into v_n, v_disc
  from jsonb_array_elements(coalesce(v_x #> '{approvals,list}', '[]'::jsonb)) e
  where e ->> 'kind' = 'discount' and (e ->> 'used')::boolean;
  v_disc := case when v_n = 0 then 'none' else v_n || ': ' || v_disc end;

  v_n := coalesce((v_s #>> '{voids,count}')::integer, 0);
  v_voids := case when v_n = 0 then 'none'
                  else v_n || case when v_n = 1 then ' item, ' else ' items, ' end
                       || public.day_close_inr(coalesce((v_s #>> '{voids,amount_paise}')::bigint, 0)) end;

  v_n := coalesce((v_x #>> '{bills_cancelled,count}')::integer, 0);
  if v_n = 0 then
    v_bills := 'none';
  else
    select v_n || ', ' || public.day_close_inr(coalesce((v_x #>> '{bills_cancelled,total_paise}')::bigint, 0)) || ' ('
           || string_agg(left(e ->> 'by_name', 20) || ' ' || public.day_close_inr((e ->> 'total_paise')::bigint) || ' at '
                         || to_char((e ->> 'cancelled_at')::timestamptz at time zone 'Asia/Kolkata', 'FMHH12:MI am')
                         || case when (e ->> 'printed')::boolean then ', printed' else '' end
                         || case when (e ->> 'cash_paise')::bigint > 0 then ', cash taken' else '' end, '; ') || ')'
    into v_bills
    from (select e from jsonb_array_elements(coalesce(v_x #> '{bills_cancelled,list}', '[]'::jsonb)) e limit 3) t;
  end if;

  v_n := coalesce((v_x #>> '{reprints,count}')::integer, 0);
  v_reprints := case when v_n = 0 then 'none'
                     else v_n || ' on ' || coalesce((v_x #>> '{reprints,bills}')::integer, 0) || ' bill(s)' end;

  v_n := coalesce((v_x #>> '{mode_fixes,count}')::integer, 0);
  if v_n = 0 then
    v_fixes := 'none';
  else
    select v_n || ': ' || string_agg((e ->> 'invoice_number') || ' ' || (e ->> 'from_mode') || '→' || (e ->> 'to_mode') || ' '
                                     || public.day_close_inr((e ->> 'amount_paise')::bigint), ', ')
    into v_fixes
    from (select e from jsonb_array_elements(coalesce(v_x #> '{mode_fixes,list}', '[]'::jsonb)) e limit 3) t;
  end if;

  v_n := coalesce((v_x #>> '{refused,count}')::integer, 0);
  if v_n = 0 then
    v_refused := 'none';
  else
    select v_n || ' (' || string_agg(left(e ->> 'name', 20) || ' ' || (e ->> 'count'), ', ') || ')'
    into v_refused
    from (select e from jsonb_array_elements(coalesce(v_x #> '{refused,by_person}', '[]'::jsonb)) e limit 3) t;
  end if;

  v_n := jsonb_array_length(coalesce(v_x -> 'flagged_approvals', '[]'::jsonb));
  if v_n = 0 then
    v_flagged := 'none';
  else
    select v_n || ': ' || string_agg(left(e ->> 'approved_by_name', 20) || ' PIN for ' || left(e ->> 'requested_by_name', 20)
                                     || coalesce(' on ' || left(e ->> 'device_label', 20), ''), ', ')
    into v_flagged
    from (select e from jsonb_array_elements(v_x -> 'flagged_approvals') e limit 3) t;
  end if;

  if v_close.difference_paise = 0 and v_disc = 'none' and v_voids = 'none' and v_bills = 'none'
     and v_reprints = 'none' and v_fixes = 'none' and v_refused = 'none' and v_flagged = 'none'
     and jsonb_array_length(coalesce(v_x #> '{cash,shift_differences}', '[]'::jsonb)) = 0 then
    return 0;
  end if;

  v_lines := v_lines || ('*Exceptions · ' || v_outlet.name || '*');
  v_lines := v_lines || v_date_label;
  v_lines := v_lines || ''::text;
  v_lines := v_lines || ('Cash: ' || v_cash);
  v_lines := v_lines || v_moves;
  v_lines := v_lines || ('Discounts over the limit: ' || v_disc);
  v_lines := v_lines || ('Cancelled after KOT: ' || v_voids);
  v_lines := v_lines || ('Bills cancelled: ' || v_bills);
  v_lines := v_lines || ('Reprints: ' || v_reprints);
  v_lines := v_lines || ('Payment mode fixed: ' || v_fixes);
  v_lines := v_lines || ('Refused attempts: ' || v_refused);
  v_lines := v_lines || ('PIN used while that manager was on another device: ' || v_flagged);

  v_payload := jsonb_build_object(
    'kind', 'exceptions',
    'subject', 'Exceptions · ' || v_outlet.name || ' · ' || to_char(v_close.close_date, 'FMDD Mon') || ': cash ' || v_cash,
    'text', array_to_string(v_lines, E'\n'),
    'html', null,
    'business_name', v_name,
    'brand_color', v_business.brand_color,
    'consent', 'none',
    'customer_id', null,
    'meta_template', jsonb_build_object('name_env', 'META_WA_EXCEPTIONS_TEMPLATE_NAME',
                                        'params', jsonb_build_array(v_place, v_date_label, v_cash, v_moves, v_disc,
                                                                    v_voids, v_bills, v_reprints, v_fixes)));
  v_key := 'exceptions:' || v_close.outlet_id || ':' || v_close.close_date || ':';

  if public.queue_message(v_business.id, 'email', lower(trim(coalesce(v_business.email, ''))), v_payload,
                          'day_closes', v_close.id, p_actor, v_key || 'email') is not null then
    v_count := v_count + 1;
  end if;
  v_mobile := public.controls_owner_mobile(v_business.id);
  if v_mobile is not null and public.queue_message(v_business.id, 'whatsapp', v_mobile, v_payload, 'day_closes', v_close.id,
                                                   p_actor, v_key || 'whatsapp') is not null then
    v_count := v_count + 1;
  end if;
  return v_count;
end;
$$;

revoke execute on function public.controls_send_exceptions(uuid, uuid) from public, anon, authenticated;
