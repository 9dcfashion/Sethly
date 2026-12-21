-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 3 controls (1/3): what counts as a refused attempt (D23)
-- ════════════════════════════════════════════════════════════════════════════
-- The owner's rule (30-case re-run, D23): a refused attempt is logged when an action
-- that needs approval does not get it:
--   * the approver says no                    ('denied' event, already logged; now counted)
--   * a wrong manager PIN is typed            ('pin_wrong', already logged and counted)
--   * a request from the owner's phone runs   (new: 'refused' with detail.why = 'expired',
--     out unanswered                           logged once, by the status poll or the bell)
--   * the cashier backs out of the approval   ('refused' from the app, why = 'backed_out')
--     prompt for a SENSITIVE action: cancel /
--     void a paid bill, delete (a dish / order
--     after KOT), a reprint after payment,
--     changing a paid bill's payment mode, a
--     refund or return, editing a paid bill.
-- Backing out of a discount request (or any other non-sensitive prompt) does NOT count:
-- log_control_event now drops it, so an older till that still sends it adds no noise.
-- Two refused attempts by one person within 10 minutes alert the owner (case text),
-- and the alert now says who, what and when ("3:31 pm cancelling bill A/2627/00002 ·
-- 3:32 pm a refund on A/2627/00002").
--
-- Also from D23: a request to the owner's phone waits 10 minutes (was 15), the same as
-- the case's "valid 10 minutes"; the approval itself was already valid 10 minutes.
--
-- Additive: one nullable column; functions re-created with the same signatures. The
-- live app (c673a5a) keeps working: it simply logs fewer refusals (no discount
-- back-outs) and its own back-outs of sensitive prompts keep counting.

alter table public.approval_requests
  add column if not exists refusal_logged_at timestamptz;
comment on column public.approval_requests.refusal_logged_at is
  'When the request ran out unanswered and that was logged as a refused attempt (once).';

-- Requests that ran out before this rule existed are not logged afterwards (no burst
-- of old alerts on the day this goes live).
update public.approval_requests set refusal_logged_at = now()
where status = 'pending' and expires_at < now() and refusal_logged_at is null;

-- D23 16:05: a pre-order cancelled after it went for making (the decorating table) is an
-- exception for the owner, with who approved it (20261223050200). The kinds only gain a value.
alter table public.control_events drop constraint if exists control_events_kind_check;
alter table public.control_events add constraint control_events_kind_check check (kind in (
  'refused', 'pin_wrong', 'pin_borrowed', 'denied', 'alert', 'backdated', 'after_close', 'reviewed',
  'order_cancelled')) not valid;
alter table public.control_events validate constraint control_events_kind_check;

-- ── The sensitive actions (backing out of these is a refused attempt) ──────────

create or replace function public.controls_sensitive_action(p_action text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(p_action, '') in ('cancel_bill', 'reprint', 'payment_mode', 'void_item', 'cancel_order',
                                    'return_override', 'refund', 'edit', 'delete');
$$;

-- One refused attempt in words, for the alert: "cancelling bill A/2627/00002 (backed out)".
create or replace function public.controls_attempt_words(p_kind text, p_action text, p_why text, p_document text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select case p_kind
           when 'pin_wrong' then 'a wrong PIN'
           else case coalesce(p_action, '')
                  when 'cancel_bill' then 'cancelling a bill'
                  when 'reprint' then 'a reprint'
                  when 'payment_mode' then 'changing a payment mode'
                  when 'void_item' then 'cancelling a dish after KOT'
                  when 'cancel_order' then 'cancelling an order after KOT'
                  when 'return_override' then 'a return or refund'
                  when 'refund' then 'a refund'
                  when 'edit' then 'editing a paid bill'
                  when 'delete' then 'deleting'
                  when 'discount' then 'a discount over the limit'
                  when 'page' then 'a page their role cannot use'
                  when 'credit_limit' then 'khata over the limit'
                  when 'backdated_bill' then 'a back-dated bill'
                  else coalesce(nullif(p_action, ''), 'an action') end
         end
         -- The bill it was about; a bare cart id (a bill not saved yet) says nothing to the owner.
         || case when nullif(trim(coalesce(p_document, '')), '') is not null and coalesce(p_action, '') <> 'page'
                      and trim(p_document) !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 then ' (' || left(trim(p_document), 40) || ')' else '' end
         || case p_kind
              when 'denied' then ', the owner said no'
              else case p_why
                     when 'expired' then ', no answer in 10 minutes'
                     when 'backed_out' then ', backed out'
                     else '' end
            end;
$$;

revoke execute on function public.controls_sensitive_action(text) from public, anon, authenticated;
revoke execute on function public.controls_attempt_words(text, text, text, text) from public, anon, authenticated;

-- Same as 20261221040200, plus: denied counts towards the alert, and the alert lists who, what and when.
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
  v_attempts jsonb;
  v_list text;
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

  -- W3: the owner saying no counts as a refused attempt too (D23 rule).
  if p_kind in ('refused', 'pin_wrong', 'denied') and p_user is not null then
    select count(*) into v_n from public.control_events e
    where e.business_id = p_business_id and e.user_id = p_user and e.kind in ('refused', 'pin_wrong', 'denied')
      and e.created_at > now() - interval '10 minutes';
    -- The latest few, for the alert.
    select jsonb_agg(jsonb_build_object('kind', x.kind, 'action', x.action, 'why', x.why, 'document', x.document_label,
                                        'at', x.created_at, 'words', public.controls_attempt_words(x.kind, x.action, x.why, x.document_label))
                     order by x.created_at)
    into v_attempts
    from (select e.kind, e.action, e.detail ->> 'why' as why, e.document_label, e.created_at
          from public.control_events e
          where e.business_id = p_business_id and e.user_id = p_user and e.kind in ('refused', 'pin_wrong', 'denied')
            and e.created_at > now() - interval '10 minutes'
          order by e.created_at desc
          limit 6) x;
    if v_n >= 2 and not exists (
      select 1 from public.control_events e
      where e.business_id = p_business_id and e.user_id = p_user and e.kind = 'alert' and e.created_at > now() - interval '10 minutes') then
      v_name := coalesce(public.controls_person(p_user), 'Someone');
      v_what := coalesce(left(nullif(trim(coalesce(p ->> 'document_label', '')), ''), 60), coalesce(p ->> 'action', 'an action'));
      -- Who, what and when: "3:31 pm cancelling a bill (A/2627/00002), backed out; 3:32 pm a refund (A/2627/00002)".
      select string_agg(to_char((a ->> 'at')::timestamptz at time zone 'Asia/Kolkata', 'FMHH12:MI am') || ' ' || (a ->> 'words'), '; '
                        order by (a ->> 'at')::timestamptz)
      into v_list
      from jsonb_array_elements(v_attempts) a;
      insert into public.control_events (business_id, outlet_id, kind, action, user_id, document_type, document_id, document_label, detail)
      values (p_business_id, p_outlet_id, 'alert', left(coalesce(p ->> 'action', p_kind), 40), p_user,
              left(nullif(p ->> 'document_type', ''), 30),
              case when coalesce(p ->> 'document_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                   then (p ->> 'document_id')::uuid end,
              left(nullif(trim(coalesce(p ->> 'document_label', '')), ''), 200),
              jsonb_build_object('count', v_n, 'name', v_name, 'attempts', v_attempts, 'summary', left(v_list, 600)))
      returning id into v_alert;
      perform public.controls_notify_owner(p_business_id, 'control_alert',
        v_name || ' was refused ' || v_n || ' times in 10 minutes',
        v_name || ' was refused ' || v_n || ' times in the last 10 minutes: ' || coalesce(v_list, v_what)
          || '. Open Approvals in Sethly to see them.',
        'META_WA_CONTROL_ALERT_TEMPLATE_NAME', jsonb_build_array(v_name, v_n::text, v_what),
        'control_events', v_alert, p_user, 'control_alert:' || v_alert::text);
    end if;
  end if;
  return v_id;
end;
$$;

-- Same as 20261221040200, plus: only a sensitive action is logged (the D23 rule above).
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
  -- W3 (D23 rule): only a sensitive action is a refused attempt when the cashier backs out.
  -- "page" is what the app before wave 3 sends from the no-access page; kept so an old till's
  -- refund attempt (credit note page) still counts. A discount back-out is not logged.
  if not (public.controls_sensitive_action(trim(p ->> 'action')) or trim(p ->> 'action') = 'page') then
    return null;
  end if;
  if not public.check_rate_limit('control_event:' || v_user::text, 60, 600) then
    return null;
  end if;
  return public.controls_log_event(v_business, v_outlet, 'refused', v_user, p - 'approval_id');
end;
$$;

-- Same as 20261221040200 except: a request waits 10 minutes (was 15), as the case says.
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
          left(nullif(p ->> 'device_label', ''), 80), now() + interval '10 minutes')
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

  return jsonb_build_object('request_id', v_id, 'approvers', to_jsonb(v_approvers), 'expires_at', now() + interval '10 minutes');
end;
$$;

-- W3: a request nobody answered in time is a refused attempt of the person who asked,
-- logged once (refusal_logged_at). Called by the cashier's status poll and the bell.
create or replace function public.controls_log_expired_requests(p_business_id uuid)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_r record;
  v_n integer := 0;
begin
  for v_r in
    update public.approval_requests r set refusal_logged_at = now()
    where r.business_id = p_business_id and r.status = 'pending' and r.expires_at < now() and r.refusal_logged_at is null
    returning r.*
  loop
    perform public.controls_log_event(v_r.business_id, v_r.outlet_id, 'refused', v_r.requested_by, jsonb_build_object(
      'action', v_r.kind, 'document_type', v_r.document_type, 'document_id', v_r.document_id,
      'document_label', coalesce(v_r.document_label, v_r.document_ref), 'device_key', v_r.device_key,
      'detail', jsonb_build_object('why', 'expired', 'request_id', v_r.id, 'percent', v_r.percent,
                                   'amount_paise', v_r.amount_paise, 'asked_at', v_r.created_at)));
    v_n := v_n + 1;
  end loop;
  return v_n;
end;
$$;

revoke execute on function public.controls_log_expired_requests(uuid) from public, anon, authenticated;

-- Same as 20261221040200, now volatile: it logs a request that ran out (above).
create or replace function public.approval_request_status(p_request_id uuid)
returns jsonb
language plpgsql
volatile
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
  if v.status = 'pending' and v.expires_at < now() and v.refusal_logged_at is null then
    perform public.controls_log_expired_requests(v.business_id);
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

-- Same as 20261221040200 except the message: a request waits 10 minutes.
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
    raise exception 'This request has run out (10 minutes). The cashier can ask again.' using hint = 'request_expired';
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

-- Same as 20261221040200, plus: logs requests that ran out unanswered (refused attempts).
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
  -- W3: requests that ran out unanswered become refused attempts (once), even when the
  -- cashier's screen was closed and nobody polls them any more.
  if exists (select 1 from public.approval_requests r
             where r.business_id = p_business_id and r.status = 'pending' and r.expires_at < now() and r.refusal_logged_at is null) then
    perform public.controls_log_expired_requests(p_business_id);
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

-- Same as 20261221040200 except: the owner's "no" (denied) counts in the refused attempts.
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

  -- Refused attempts (wrong PINs and the owner's "no" too: W3 rule), by person.
  with r as (
    select e.* from public.control_events e
    where e.outlet_id = p_outlet_id and e.kind in ('refused', 'pin_wrong', 'denied') and e.created_at >= v_from and e.created_at < v_to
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
           'orders_cancelled', count(*) filter (where e.kind = 'order_cancelled'),
           'list', coalesce(jsonb_agg(jsonb_build_object(
             'id', e.id, 'kind', e.kind, 'action', e.action, 'by_name', public.controls_person(e.user_id),
             'document', e.document_label, 'document_id', e.document_id, 'detail', e.detail, 'created_at', e.created_at)
             order by e.created_at desc) filter (where e.kind in ('alert', 'denied', 'backdated', 'after_close', 'order_cancelled')), '[]'::jsonb))
  into v_events
  from public.control_events e
  where e.outlet_id = p_outlet_id and e.kind in ('alert', 'denied', 'backdated', 'after_close', 'order_cancelled')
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

revoke execute on function public.controls_log_event(uuid, uuid, text, uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.log_control_event(jsonb) from public, anon, authenticated;
revoke execute on function public.request_remote_approval(jsonb) from public, anon, authenticated;
revoke execute on function public.approval_request_status(uuid) from public, anon, authenticated;
revoke execute on function public.decide_approval_request(uuid, boolean, jsonb) from public, anon, authenticated;
revoke execute on function public.approvals_heartbeat(uuid, text, text, uuid) from public, anon, authenticated;
revoke execute on function public.controls_exceptions(uuid, date) from public, anon, authenticated;
grant execute on function public.log_control_event(jsonb) to authenticated;
grant execute on function public.request_remote_approval(jsonb) to authenticated;
grant execute on function public.approval_request_status(uuid) to authenticated;
grant execute on function public.decide_approval_request(uuid, boolean, jsonb) to authenticated;
grant execute on function public.approvals_heartbeat(uuid, text, text, uuid) to authenticated;
