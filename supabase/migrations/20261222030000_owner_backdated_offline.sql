-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · 30-case re-run (group c): the owner's own back-dated offline bill
-- ════════════════════════════════════════════════════════════════════════════
-- guard_offline_backdating (20261221040400) needs a manager's OK for an offline bill
-- dated before today. The OK is a PIN from SOMEONE ELSE (approvers_for leaves the
-- asker out; grant_manager_approval refuses self-approval). So when the owner bills on
-- the tablet, a bill that syncs more than 24 h later can never be accepted: the dialog
-- says "Nobody at this outlet can approve yet" and the bill stays on the tablet.
-- Re-created with the same body plus one rule: a bill made by the business owner is
-- accepted (also "post it dated today" after a closed day) and logged as
-- accepted = 'owner' (it still shows under "needs attention"). Bills of everyone else:
-- unchanged. A bill for a day that is closed is still refused (the owner posts it dated
-- today), and a locked GST month still refuses back-dated bills (its own trigger).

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
  v_owner boolean;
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

  -- The owner billing on the tablet: nobody else can OK their own bill (approvals_for
  -- leaves the asker out), so it would stay stuck on the tablet. Accept it and log it.
  v_owner := exists (
    select 1 from public.business_members m join public.roles r on r.id = m.role_id
    where m.business_id = new.business_id and m.user_id = new.created_by and m.is_active
      and r.system_key = 'owner');
  if v_enforce and v_owner then
    perform public.controls_log_event(new.business_id, new.outlet_id, 'backdated', new.created_by, jsonb_build_object(
      'action', 'offline_bill', 'document_type', 'bill', 'document_id', new.id, 'document_label', new.invoice_number,
      'detail', v_detail || jsonb_build_object('accepted', 'owner')));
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
