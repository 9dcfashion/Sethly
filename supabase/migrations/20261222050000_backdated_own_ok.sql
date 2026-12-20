-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · re-run fix (group e): an owner or manager accepts their OWN back-dated
-- offline bill without a second person
-- ════════════════════════════════════════════════════════════════════════════
-- guard_offline_backdating (20261221040400) sends a flagged offline bill (too old,
-- clock set back, dated before the tablet's last bill) back to the till with "a manager
-- has to OK it". The OK is a manager_approvals row, and an approver can never approve
-- their own request (approvers_for / grant_manager_approval leave the requester out).
-- So when the owner bills on the tablet himself (a one-person shop), nobody can accept
-- his own bill: the till says "Nobody at this outlet can approve yet" and the only way
-- out is Discard. Found in the 30-case re-run (D26), with the owner's PIN set.
--
-- Fix: a bill whose maker could approve back-dated bills (approval_can_decide(...,
-- 'backdated_bill') = approvals.grant + day.close at that outlet) is accepted on its own
-- date and logged as an exception ('backdated', accepted 'own_ok'), exactly like a bill
-- from the old till. A closed day is still never written into: such a bill is refused as
-- before; the till then posts it dated today, which this rule accepts for the same
-- people (the till skips the approval for them). Everyone else still needs the OK.
-- Same signature and trigger; only the "needs the OK" branch gains the own-OK test.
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

  -- The maker could approve this himself (owner / manager): accepted on its date, listed for the owner.
  -- (A closed day was refused above: it is never written into.)
  if v_enforce and new.created_by is not null
     and public.approval_can_decide(new.created_by, new.business_id, new.outlet_id, 'backdated_bill', null) then
    perform public.controls_log_event(new.business_id, new.outlet_id, 'backdated', new.created_by, jsonb_build_object(
      'action', 'offline_bill', 'document_type', 'bill', 'document_id', new.id, 'document_label', new.invoice_number,
      'detail', v_detail || jsonb_build_object('accepted', 'own_ok')));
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
