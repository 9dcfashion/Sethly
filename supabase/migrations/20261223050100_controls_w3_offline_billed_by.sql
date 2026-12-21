-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 3 controls (2/3): who billed a late offline bill
-- ════════════════════════════════════════════════════════════════════════════
-- Until now the server went by who is signed in when an offline bill syncs. A cashier's
-- bill that synced while the owner was signed in on that tablet counted as the owner's
-- own and was accepted without anyone looking at it (20261222050000).
--
-- The till now records who made the bill, and on which device, when it is made:
-- meta.offline.billed_by (user id) and meta.offline.device_id. created_by stays the
-- person signed in at sync (never taken from the till's claim); billed_by only decides
-- the late-bill rule and what is shown:
--   * "own bill, accepted on its date" only when billed_by = the person syncing AND that
--     person may accept back-dated bills (owner / manager: approvals.grant + day.close);
--   * someone else's bill goes to the manager: the cashier asks (PIN here or the owner's
--     phone), or the owner / manager signed in on that tablet accepts it in one tap,
--     which the till sends as meta.offline.accepted_by = their own id (accepted only
--     when it is the person syncing, and they may accept);
--   * a billed_by that is not a member of the business counts as "someone else".
-- A bill from a till without this field (the live app before wave 3, or a bill queued
-- before the update) keeps the old rule, so nothing in the live app stops working.
-- The log entry names both: "billed offline by Vicky, synced by Mrs Kapoor".
--
-- Same signature and trigger as 20261222050000; only the attribution is new.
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
  -- W3: who made the bill on the till, and who accepts someone else's bill.
  v_billed_known boolean := false;
  v_billed_by uuid;
  v_accepted_by uuid;
  v_maker uuid;
  v_uuid constant text := '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$';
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
  if coalesce(v_meta ->> 'backdate_approval_id', '') ~* v_uuid then
    v_approval_id := (v_meta ->> 'backdate_approval_id')::uuid;
  end if;
  v_billed_known := v_off is not null and v_off ? 'billed_by';
  if v_billed_known and coalesce(v_off ->> 'billed_by', '') ~* v_uuid then
    v_billed_by := (v_off ->> 'billed_by')::uuid;
    if not exists (select 1 from public.business_members m where m.business_id = new.business_id and m.user_id = v_billed_by) then
      v_billed_by := null;
    end if;
  end if;
  if coalesce(v_off ->> 'accepted_by', '') ~* v_uuid then
    v_accepted_by := (v_off ->> 'accepted_by')::uuid;
  end if;
  -- Whose bill it is in the log: the maker when known, else the person syncing (old tills).
  v_maker := case when v_billed_known then coalesce(v_billed_by, new.created_by) else new.created_by end;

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
                                 'redated_from', v_redated, 'total_paise', new.total_paise)
              || case when v_billed_known then jsonb_build_object(
                   'billed_by', v_billed_by, 'billed_by_name', coalesce(public.controls_person(v_billed_by), 'someone not on the staff list'),
                   'synced_by', new.created_by, 'synced_by_name', public.controls_person(new.created_by),
                   'device_id', new.pos_device_id) else '{}'::jsonb end;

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
    perform public.controls_log_event(new.business_id, new.outlet_id, 'backdated', v_maker, jsonb_build_object(
      'action', 'offline_bill', 'approval_id', v_approval.id, 'document_type', 'bill', 'document_id', new.id,
      'document_label', new.invoice_number,
      'detail', v_detail || jsonb_build_object('accepted', 'approved', 'approved_by', public.controls_person(v_approval.approved_by))));
    return new;
  end if;

  -- The maker could approve this himself (owner / manager) and is the one syncing it:
  -- accepted on its date, listed for the owner. A till that does not say who billed it
  -- (before wave 3) keeps the old rule: the person syncing.
  -- (A closed day was refused above: it is never written into.)
  if v_enforce and new.created_by is not null
     and (not v_billed_known or v_billed_by = new.created_by)
     and public.approval_can_decide(new.created_by, new.business_id, new.outlet_id, 'backdated_bill', null) then
    perform public.controls_log_event(new.business_id, new.outlet_id, 'backdated', new.created_by, jsonb_build_object(
      'action', 'offline_bill', 'document_type', 'bill', 'document_id', new.id, 'document_label', new.invoice_number,
      'detail', v_detail || jsonb_build_object('accepted', 'own_ok')));
    return new;
  end if;

  -- Someone else's bill, accepted with one tap by the owner / manager signed in on the till.
  if v_enforce and new.created_by is not null and v_billed_known
     and v_billed_by is distinct from new.created_by and v_accepted_by = new.created_by
     and public.approval_can_decide(new.created_by, new.business_id, new.outlet_id, 'backdated_bill', null) then
    perform public.controls_log_event(new.business_id, new.outlet_id, 'backdated', v_maker, jsonb_build_object(
      'action', 'offline_bill', 'document_type', 'bill', 'document_id', new.id, 'document_label', new.invoice_number,
      'detail', v_detail || jsonb_build_object('accepted', 'manager_ok', 'approved_by', public.controls_person(new.created_by))));
    return new;
  end if;

  if v_enforce then
    if v_redated is not null then
      raise exception 'A manager has to OK posting this bill dated today%.',
        case when v_billed_known and v_billed_by is distinct from new.created_by
             then ' (billed offline by ' || coalesce(public.controls_person(v_billed_by), 'someone else') || ')' else '' end
        using hint = 'backdated_needs_ok';
    end if;
    raise exception 'This bill is dated % (%). %A manager has to OK a back-dated bill.',
      to_char(new.invoice_date, 'FMDD Mon YYYY'),
      case when 'clock_moved_back' = any (v_flags) or 'dated_before_last_bill' = any (v_flags)
           then 'the tablet''s clock looks set back' else 'older than ' || v_hours || ' hours' end,
      case when v_billed_known and v_billed_by is distinct from new.created_by
           then 'Billed offline by ' || coalesce(public.controls_person(v_billed_by), 'someone else') || ', not by you: ' else '' end
      using hint = 'backdated_needs_ok';
  end if;
  perform public.controls_log_event(new.business_id, new.outlet_id, 'backdated', new.created_by, jsonb_build_object(
    'action', 'offline_bill', 'document_type', 'bill', 'document_id', new.id, 'document_label', new.invoice_number,
    'detail', v_detail || jsonb_build_object('accepted', 'old_app')));
  return new;
end;
$$;

revoke execute on function public.guard_offline_backdating() from public, anon, authenticated;
