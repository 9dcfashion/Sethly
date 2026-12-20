-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 2 controls (2/5): the business day
-- ════════════════════════════════════════════════════════════════════════════
-- D24: a momo shop open 18:00–02:00 counted its night as two calendar days (the
-- drawer showed −₹4,730 against ₹18,520 counted), Day close at 02:30 closed the
-- NEW day, and a bill made after closing went into the closed day.
--
-- The business day of an outlet:
--   * nominal window of date D: [D + day_ends_at, D+1 + day_ends_at) in IST.
--     day_ends_at = 00:00 (every outlet today) is the calendar day, exactly as before.
--   * closing a day early ends it there: a day closed at time t (before its nominal
--     end) ends at t, and the next business day starts at t. So a bill made after
--     Day close is in the next business day, never in the closed one; its invoice
--     date stays the calendar date (GST month by invoice date).
--   * a day cannot be closed before its nominal start ("1 Jan starts at 5:00 am").
--
-- Where a payment / bill / movement touched the drawer is drawer_payment_time()
-- (20261219060100: when it was saved, or midday of its own date for an offline
-- bill synced another day); the business day of that moment is what counts.
--
-- Re-created here with the business day (same signatures, same results for an
-- outlet whose day ends at midnight and that was not closed early):
--   control_settings_of, cash_drawer_day, open_cash_shift, record_cash_movement
--   (+ float handed to a rider), close_day_counted, close_day, day_close_summary,
--   day_close_build_summary, guard_closed_day_bills.

-- ── Helpers ─────────────────────────────────────────────────────────────────

-- How far past midnight the outlet's day runs.
create or replace function public.outlet_day_cut(p_outlet_id uuid)
returns interval
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select coalesce((select o.day_ends_at - time '00:00' from public.outlets o where o.id = p_outlet_id), interval '0');
$$;

-- When business date p_date starts on paper (before any early close).
create or replace function public.outlet_day_nominal_start(p_outlet_id uuid, p_date date)
returns timestamptz
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.ist_day_start(p_date) + public.outlet_day_cut(p_outlet_id);
$$;

-- The business day a moment belongs to at an outlet.
create or replace function public.outlet_business_date(p_outlet_id uuid, p_at timestamptz)
returns date
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_d date := ((p_at at time zone 'Asia/Kolkata') - public.outlet_day_cut(p_outlet_id))::date;
  v_closed timestamptz;
  v_i integer := 0;
begin
  -- A day closed before this moment is over: the moment belongs to the next one.
  loop
    select c.created_at into v_closed from public.day_closes c where c.outlet_id = p_outlet_id and c.close_date = v_d;
    exit when v_closed is null or p_at < v_closed or v_i >= 2;
    v_d := v_d + 1;
    v_i := v_i + 1;
  end loop;
  return v_d;
end;
$$;

-- The outlet's business day right now.
create or replace function public.outlet_business_today(p_outlet_id uuid)
returns date
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.outlet_business_date(p_outlet_id, now());
$$;

-- [from_at, to_at) of a business day, after early closes.
create or replace function public.outlet_day_window(p_outlet_id uuid, p_date date, out from_at timestamptz, out to_at timestamptz)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_prev timestamptz;
  v_this timestamptz;
begin
  from_at := public.outlet_day_nominal_start(p_outlet_id, p_date);
  to_at := public.outlet_day_nominal_start(p_outlet_id, p_date + 1);
  select c.created_at into v_prev from public.day_closes c where c.outlet_id = p_outlet_id and c.close_date = p_date - 1;
  if v_prev is not null and v_prev < from_at and v_prev > from_at - interval '1 day' then
    from_at := v_prev;
  end if;
  select c.created_at into v_this from public.day_closes c where c.outlet_id = p_outlet_id and c.close_date = p_date;
  if v_this is not null and v_this < to_at and v_this > from_at then
    to_at := v_this;
  end if;
end;
$$;

revoke execute on function public.outlet_day_cut(uuid) from public, anon, authenticated;
revoke execute on function public.outlet_day_nominal_start(uuid, date) from public, anon, authenticated;
revoke execute on function public.outlet_business_date(uuid, timestamptz) from public, anon, authenticated;
revoke execute on function public.outlet_business_today(uuid) from public, anon, authenticated;
revoke execute on function public.outlet_day_window(uuid, date) from public, anon, authenticated;

-- For screens: the outlet's business day now, when it started and when it ends.
create or replace function public.business_day_info(p_outlet_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
  v_today date;
  v_w record;
  v_nominal date;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found or not public.is_member(v_outlet.business_id) or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_today := public.outlet_business_today(v_outlet.id);
  select * into v_w from public.outlet_day_window(v_outlet.id, v_today);
  v_nominal := ((now() at time zone 'Asia/Kolkata') - public.outlet_day_cut(v_outlet.id))::date;
  return jsonb_build_object(
    'today', v_today,
    'day_ends_at', to_char(v_outlet.day_ends_at, 'HH24:MI'),
    'from', v_w.from_at,
    'to', v_w.to_at,
    -- True between an early Day close and the next day's nominal start: bills now go to the next business day.
    'after_close', v_today > v_nominal,
    'closed_date', case when v_today > v_nominal then v_nominal end);
end;
$$;

-- Owner / settings: when the outlet's day ends (00:00 to 08:00).
create or replace function public.set_outlet_day_end(p_outlet_id uuid, p_day_ends_at time)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id for update;
  if not found or not public.has_perm(v_outlet.business_id, 'settings.manage') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_day_ends_at is null or p_day_ends_at < time '00:00' or p_day_ends_at > time '08:00'
     or extract(minute from p_day_ends_at)::int % 30 <> 0 or extract(second from p_day_ends_at) <> 0 then
    raise exception 'Pick a time between midnight and 8:00 am, on the hour or half hour' using hint = 'invalid';
  end if;
  if exists (select 1 from public.cash_shifts s where s.outlet_id = v_outlet.id and s.status = 'open') then
    raise exception 'Close the open shift first, then change when the day ends.' using hint = 'shift_open';
  end if;
  update public.outlets set day_ends_at = p_day_ends_at where id = v_outlet.id;
  perform public.write_audit(v_outlet.business_id, auth.uid(), 'settings.day_end_set', 'outlets', v_outlet.id,
    jsonb_build_object('day_ends_at', to_char(v_outlet.day_ends_at, 'HH24:MI')),
    jsonb_build_object('day_ends_at', to_char(p_day_ends_at, 'HH24:MI'), 'outlet_name', v_outlet.name));
end;
$$;

revoke execute on function public.business_day_info(uuid) from public, anon, authenticated;
revoke execute on function public.set_outlet_day_end(uuid, time) from public, anon, authenticated;
grant execute on function public.business_day_info(uuid) to authenticated;
grant execute on function public.set_outlet_day_end(uuid, time) to authenticated;

-- ── Settings (+ offline back-dating hours) ──────────────────────────────────

create or replace function public.control_settings_of(p_business_id uuid)
returns public.control_settings
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v public.control_settings;
begin
  select * into v from public.control_settings where business_id = p_business_id;
  if not found then
    v.business_id := p_business_id;
    v.free_reprints := 1;
    v.variance_reason_paise := 10000;
    v.lock_closed_days := true;
    v.offline_backdate_hours := 24;
  end if;
  return v;
end;
$$;

revoke execute on function public.control_settings_of(uuid) from public, anon, authenticated;

-- ── The drawer for a business day ───────────────────────────────────────────

create or replace function public.cash_drawer_day(p_outlet_id uuid, p_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
  v_today date;
  v_date date;
  v_from timestamptz;
  v_to timestamptz;
  v_float jsonb;
  v_open public.cash_shifts;
  v_settings public.control_settings;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found
     or not (public.has_perm(v_outlet.business_id, 'day.close') or public.has_perm(v_outlet.business_id, 'reports.view'))
     or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_today := public.outlet_business_today(v_outlet.id);
  v_date := coalesce(p_date, v_today);
  if v_date > v_today then
    raise exception 'That day has not started yet' using hint = 'invalid';
  end if;
  select w.from_at, w.to_at into v_from, v_to from public.outlet_day_window(v_outlet.id, v_date) w;
  v_float := public.drawer_day_float(v_outlet.id, v_date);
  v_settings := public.control_settings_of(v_outlet.business_id);
  select * into v_open from public.cash_shifts where outlet_id = v_outlet.id and status = 'open';

  return jsonb_build_object(
    'date', v_date,
    'business_today', v_today,
    'window', jsonb_build_object('from', v_from, 'to', v_to, 'day_ends_at', to_char(v_outlet.day_ends_at, 'HH24:MI')),
    'closed', exists (select 1 from public.day_closes c where c.outlet_id = v_outlet.id and c.close_date = v_date),
    'settings', jsonb_build_object('variance_reason_paise', v_settings.variance_reason_paise,
                                   'free_reprints', v_settings.free_reprints,
                                   'lock_closed_days', v_settings.lock_closed_days,
                                   'offline_backdate_hours', v_settings.offline_backdate_hours),
    'float', v_float,
    'drawer', public.drawer_summary(v_outlet.id, v_from, least(v_to, now()), (v_float ->> 'float_paise')::bigint),
    'entries', public.drawer_entry_list(v_outlet.id, v_from, least(v_to, now()), 300),
    'modes', public.drawer_modes(v_outlet.id, v_from, least(v_to, now())),
    'open_shift', case when v_open.id is null then null else public.shift_report(v_open) end,
    'shifts', coalesce((
      select jsonb_agg(public.shift_report(s) order by s.shift_no)
      from public.cash_shifts s where s.outlet_id = v_outlet.id and s.shift_date = v_date), '[]'::jsonb),
    'movements', coalesce((
      select jsonb_agg(jsonb_build_object(
        'id', m.id, 'kind', m.kind, 'amount_paise', m.amount_paise, 'category', m.category, 'note', m.note,
        'taken_by_name', public.controls_person(m.taken_by), 'by_name', public.controls_person(m.created_by),
        'approved_by_name', public.controls_person(a.approved_by), 'created_at', m.created_at,
        'voided', m.voided_at is not null, 'void_reason', m.void_reason, 'shift_id', m.shift_id,
        'rider_name', r.name) order by m.created_at desc)
      from public.cash_movements m
      left join public.manager_approvals a on a.id = m.approval_id
      left join public.riders r on r.id = m.rider_id
      where m.outlet_id = v_outlet.id and m.created_at >= v_from and m.created_at < v_to), '[]'::jsonb),
    -- Riders of this counter, for "float to rider".
    'riders', coalesce((
      select jsonb_agg(jsonb_build_object('id', r.id, 'name', r.name, 'float_paise', r.float_paise) order by r.name)
      from public.riders r where r.outlet_id = v_outlet.id and r.is_active), '[]'::jsonb),
    'exceptions', public.controls_exceptions(v_outlet.id, v_date));
end;
$$;

-- Open a shift: it belongs to the business day it starts in (a 6 pm shift that
-- runs to 2 am is one shift of one day).
create or replace function public.open_cash_shift(p_outlet_id uuid, p_float_paise bigint, p_denominations jsonb default null)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_business uuid := public.can_work_drawer(p_outlet_id);
  v_today date;
  v_no smallint;
  v_carried bigint;
  v_counted bigint := public.denomination_total(p_denominations);
  v_id uuid;
begin
  if p_float_paise is null or p_float_paise < 0 or p_float_paise > 99999999999 then
    raise exception 'Enter the cash in the drawer' using hint = 'invalid';
  end if;
  if v_counted is not null and v_counted <> p_float_paise then
    raise exception 'The notes add up to a different amount. Count again.' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('cash_drawer:' || p_outlet_id::text, 0));
  v_today := public.outlet_business_today(p_outlet_id);
  if exists (select 1 from public.cash_shifts where outlet_id = p_outlet_id and status = 'open') then
    raise exception 'A shift is already open at this counter. Close it first.' using hint = 'shift_open';
  end if;
  if exists (select 1 from public.day_closes where outlet_id = p_outlet_id and close_date = v_today) then
    raise exception 'Today has been closed. Open the next shift tomorrow.' using hint = 'day_closed';
  end if;

  select coalesce(max(shift_no), 0) + 1 into v_no from public.cash_shifts where outlet_id = p_outlet_id and shift_date = v_today;
  if v_no > 1 then
    select counted_cash_paise into v_carried from public.cash_shifts
    where outlet_id = p_outlet_id and shift_date = v_today and status = 'closed' order by shift_no desc limit 1;
  else
    select c.closing_float_paise into v_carried from public.day_closes c
    where c.outlet_id = p_outlet_id and c.close_date < v_today and c.closing_float_paise is not null
    order by c.close_date desc limit 1;
  end if;

  insert into public.cash_shifts (business_id, outlet_id, shift_date, shift_no, opened_by, opening_float_paise,
                                  carried_float_paise, opening_denominations)
  values (v_business, p_outlet_id, v_today, v_no, v_user, p_float_paise, v_carried, p_denominations)
  returning id into v_id;

  perform public.write_audit(v_business, v_user, 'shift.opened', 'cash_shifts', v_id, null,
    jsonb_build_object('outlet_id', p_outlet_id, 'shift_no', v_no, 'float_paise', p_float_paise,
                       'carried_paise', v_carried, 'business_date', v_today));
  return v_id;
end;
$$;

-- Paid out / taken out / put in / float handed to a rider. p: kind, amount_paise,
-- category, note, approval_id, rider_id (rider_float).
create or replace function public.record_cash_movement(p_outlet_id uuid, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_business uuid := public.can_work_drawer(p_outlet_id);
  v_today date := public.outlet_business_today(p_outlet_id);
  v_kind text := p ->> 'kind';
  v_amount bigint := nullif(p ->> 'amount_paise', '')::bigint;
  v_category text := nullif(trim(coalesce(p ->> 'category', '')), '');
  v_note text := nullif(trim(coalesce(p ->> 'note', '')), '');
  v_rider uuid := nullif(p ->> 'rider_id', '')::uuid;
  v_rider_name text;
  v_approval public.manager_approvals;
  v_taken uuid;
  v_shift uuid;
  v_id uuid;
begin
  if v_kind is null or v_kind not in ('paid_out', 'pickup', 'cash_in', 'rider_float') then
    raise exception 'Choose paid out, taken out, put in or float to a rider' using hint = 'invalid';
  end if;
  if v_amount is null or v_amount <= 0 or v_amount > 99999999999 then
    raise exception 'Enter the amount' using hint = 'invalid';
  end if;
  if length(v_category) > 40 or length(v_note) > 200 then
    raise exception 'Keep the note short' using hint = 'invalid';
  end if;
  if v_kind = 'paid_out' and v_category is null and v_note is null then
    raise exception 'Say what it was paid for' using hint = 'invalid';
  end if;
  if v_kind = 'rider_float' then
    select r.name into v_rider_name from public.riders r
    where r.id = v_rider and r.outlet_id = p_outlet_id and r.business_id = v_business and r.is_active;
    if v_rider_name is null then
      raise exception 'Pick the rider who takes the float' using hint = 'invalid';
    end if;
    v_category := coalesce(v_category, left('Float · ' || v_rider_name, 40));
  elsif v_rider is not null then
    raise exception 'A rider goes only with a float' using hint = 'invalid';
  end if;
  if exists (select 1 from public.day_closes where outlet_id = p_outlet_id and close_date = v_today) then
    raise exception 'Today has been closed. Cash cannot be added to it now.' using hint = 'day_closed';
  end if;

  if v_kind = 'pickup' then
    if public.has_perm_for(v_user, v_business, 'approvals.grant') and nullif(p ->> 'approval_id', '') is null then
      v_taken := v_user;
    else
      v_approval := public.use_approval(nullif(p ->> 'approval_id', '')::uuid, array['cash_pickup'], v_business, v_user, null, false);
      if coalesce(v_approval.amount_paise, 0) < v_amount then
        raise exception 'That is more than was approved. Ask again.' using hint = 'approval_invalid';
      end if;
      v_taken := v_approval.approved_by;
    end if;
  end if;

  select id into v_shift from public.cash_shifts where outlet_id = p_outlet_id and status = 'open';

  insert into public.cash_movements (business_id, outlet_id, shift_id, movement_date, kind, amount_paise, category, note,
                                     taken_by, approval_id, created_by, rider_id)
  values (v_business, p_outlet_id, v_shift, v_today, v_kind, v_amount, v_category, v_note, v_taken, v_approval.id, v_user,
          case when v_kind = 'rider_float' then v_rider end)
  returning id into v_id;

  if v_approval.id is not null then
    update public.manager_approvals set used_document_id = v_id where id = v_approval.id and used_document_id is null;
  end if;

  perform public.write_audit(v_business, v_user, 'cash.' || v_kind, 'cash_movements', v_id, null,
    jsonb_build_object('outlet_id', p_outlet_id, 'amount_paise', v_amount, 'category', v_category, 'note', v_note,
                       'taken_by', v_taken, 'approved_by', v_approval.approved_by, 'rider', v_rider_name));
  return v_id;
end;
$$;

-- Count the drawer and close the business day (Z). Same as 20261219060100 with
-- the business day's window, and a day cannot be closed before it starts.
create or replace function public.close_day_counted(p_outlet_id uuid, p_date date, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_today date;
  v_date date;
  v_from timestamptz;
  v_to timestamptz;
  v_counted bigint := nullif(p ->> 'counted_cash_paise', '')::bigint;
  v_notes jsonb := case when jsonb_typeof(p -> 'denominations') = 'object' then p -> 'denominations' end;
  v_reason text := nullif(trim(coalesce(p ->> 'variance_reason', '')), '');
  v_note text := nullif(trim(coalesce(p ->> 'note', '')), '');
  v_keep bigint := nullif(p ->> 'closing_float_paise', '')::bigint;
  v_shift public.cash_shifts;
  v_float jsonb;
  v_drawer jsonb;
  v_summary jsonb;
  v_expected bigint;
  v_limit bigint;
  v_id uuid;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found or not public.has_perm(v_outlet.business_id, 'day.close') or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_today := public.outlet_business_today(v_outlet.id);
  v_date := coalesce(p_date, v_today);
  if v_date > v_today or now() < public.outlet_day_nominal_start(v_outlet.id, v_date) then
    raise exception 'That day has not started yet' using hint = 'invalid';
  end if;
  if v_counted is null or v_counted < 0 or v_counted > 99999999999 then
    raise exception 'Enter the cash you counted' using hint = 'invalid';
  end if;
  if v_notes is not null and public.denomination_total(v_notes) <> v_counted then
    raise exception 'The notes add up to a different amount. Count again.' using hint = 'invalid';
  end if;
  if v_keep is not null and (v_keep < 0 or v_keep > v_counted) then
    raise exception 'You can leave at most the cash you counted in the drawer' using hint = 'invalid';
  end if;
  if length(v_note) > 500 or length(v_reason) > 300 then
    raise exception 'Keep the note short' using hint = 'invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('close_day:' || v_outlet.id::text || ':' || v_date::text, 0));
  if exists (select 1 from public.day_closes c where c.outlet_id = v_outlet.id and c.close_date = v_date) then
    raise exception 'This day has already been closed' using hint = 'already_closed';
  end if;

  select w.from_at, w.to_at into v_from, v_to from public.outlet_day_window(v_outlet.id, v_date) w;
  v_float := public.drawer_day_float(v_outlet.id, v_date);
  v_drawer := public.drawer_summary(v_outlet.id, v_from, least(v_to, now()), (v_float ->> 'float_paise')::bigint);
  v_expected := (v_drawer ->> 'expected_paise')::bigint;
  if nullif(p ->> 'expected_cash_paise', '') is not null and (p ->> 'expected_cash_paise')::bigint <> v_expected then
    raise exception 'Cash came in or went out while you were counting: the drawer should now hold %. Check your count and close again.',
      public.day_close_inr(v_expected) using hint = 'expected_changed';
  end if;
  v_limit := (public.control_settings_of(v_outlet.business_id)).variance_reason_paise;
  if abs(v_counted - v_expected) > v_limit and v_reason is null then
    raise exception 'The cash is % by %. Say why before closing.',
      case when v_counted < v_expected then 'short' else 'over' end, public.day_close_inr(abs(v_counted - v_expected))
      using hint = 'reason_needed';
  end if;

  -- The shift still open on this day ends with the same count.
  select * into v_shift from public.cash_shifts
  where outlet_id = v_outlet.id and status = 'open' and shift_date <= v_date for update;
  if found then
    perform public.close_cash_shift(v_shift.id, jsonb_build_object(
      'counted_cash_paise', v_counted, 'denominations', v_notes, 'variance_reason', coalesce(v_reason, 'Closed with the day')));
  end if;

  v_summary := public.day_close_build_summary(v_outlet.id, v_date);
  v_summary := jsonb_set(v_summary, '{cash,expected_paise}', to_jsonb(v_expected))
            || jsonb_build_object(
                 'drawer', v_drawer || jsonb_build_object('float', v_float),
                 'drawer_modes', public.drawer_modes(v_outlet.id, v_from, least(v_to, now())),
                 'shifts', coalesce((select jsonb_agg(s.summary order by s.shift_no) from public.cash_shifts s
                                     where s.outlet_id = v_outlet.id and s.shift_date = v_date and s.status = 'closed'), '[]'::jsonb),
                 'exceptions', public.controls_exceptions(v_outlet.id, v_date),
                 'z', jsonb_build_object('counted_cash_paise', v_counted, 'difference_paise', v_counted - v_expected,
                                         'variance_reason', v_reason, 'closing_float_paise', v_keep,
                                         'taken_out_paise', case when v_keep is null then null else v_counted - v_keep end,
                                         'denominations', v_notes),
                 'window', jsonb_build_object('from', v_from, 'to', least(v_to, now()),
                                              'day_ends_at', to_char(v_outlet.day_ends_at, 'HH24:MI')));

  insert into public.day_closes (business_id, outlet_id, close_date, expected_cash_paise, counted_cash_paise,
                                 difference_paise, summary, note, closed_by, denominations, variance_reason, closing_float_paise)
  values (v_outlet.business_id, v_outlet.id, v_date, v_expected, v_counted, v_counted - v_expected, v_summary, v_note, v_user,
          v_notes, v_reason, v_keep)
  returning id into v_id;

  perform public.write_audit(v_outlet.business_id, v_user, 'day.closed', 'day_closes', v_id, null,
    jsonb_build_object('outlet_id', v_outlet.id, 'outlet_name', v_outlet.name, 'close_date', v_date,
                       'expected_cash_paise', v_expected, 'counted_cash_paise', v_counted,
                       'difference_paise', v_counted - v_expected, 'variance_reason', v_reason,
                       'closing_float_paise', v_keep,
                       'bill_count', (v_summary #>> '{sales,bill_count}')::integer,
                       'sales_paise', (v_summary #>> '{sales,total_paise}')::bigint,
                       'note', v_note));

  perform public.day_close_send_report(v_outlet.id, v_date, v_summary, v_id, v_user);
  perform public.controls_send_exceptions(v_id, v_user);
  return v_id;
end;
$$;

-- The first Day close (no drawer count by notes), with the business day.
create or replace function public.close_day(p_outlet_id uuid, p_date date, p_counted_cash_paise bigint, p_note text)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_outlet public.outlets;
  v_today date;
  v_date date;
  v_note text := nullif(trim(coalesce(p_note, '')), '');
  v_summary jsonb;
  v_expected bigint;
  v_id uuid;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found or not public.has_perm(v_outlet.business_id, 'day.close')
     or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_today := public.outlet_business_today(v_outlet.id);
  v_date := coalesce(p_date, v_today);
  if v_date > v_today or now() < public.outlet_day_nominal_start(v_outlet.id, v_date) then
    raise exception 'That day has not started yet' using hint = 'invalid';
  end if;
  if p_counted_cash_paise is null or p_counted_cash_paise < 0 or p_counted_cash_paise > 99999999999 then
    raise exception 'Enter the cash you counted' using hint = 'invalid';
  end if;
  if length(v_note) > 500 then
    raise exception 'Keep the note under 500 letters' using hint = 'invalid';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('close_day:' || v_outlet.id::text || ':' || v_date::text, 0));
  if exists (select 1 from public.day_closes c where c.outlet_id = v_outlet.id and c.close_date = v_date) then
    raise exception 'This day has already been closed' using hint = 'already_closed';
  end if;

  v_summary := public.day_close_build_summary(v_outlet.id, v_date);
  v_expected := (v_summary #>> '{cash,expected_paise}')::bigint;

  insert into public.day_closes (business_id, outlet_id, close_date, expected_cash_paise, counted_cash_paise,
                                 difference_paise, summary, note, closed_by)
  values (v_outlet.business_id, v_outlet.id, v_date, v_expected, p_counted_cash_paise,
          p_counted_cash_paise - v_expected, v_summary, v_note, v_user)
  returning id into v_id;

  perform public.write_audit(v_outlet.business_id, v_user, 'day.closed', 'day_closes', v_id, null,
    jsonb_build_object('outlet_id', v_outlet.id, 'outlet_name', v_outlet.name, 'close_date', v_date,
                       'expected_cash_paise', v_expected, 'counted_cash_paise', p_counted_cash_paise,
                       'difference_paise', p_counted_cash_paise - v_expected,
                       'bill_count', (v_summary #>> '{sales,bill_count}')::integer,
                       'sales_paise', (v_summary #>> '{sales,total_paise}')::bigint,
                       'note', v_note));

  perform public.day_close_send_report(v_outlet.id, v_date, v_summary, v_id, v_user);
  return v_id;
end;
$$;

create or replace function public.day_close_summary(p_outlet_id uuid, p_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
  v_today date;
  v_date date;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found
     or not (public.has_perm(v_outlet.business_id, 'day.close') or public.has_perm(v_outlet.business_id, 'reports.view'))
     or not public.can_access_outlet(v_outlet.id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  v_today := public.outlet_business_today(v_outlet.id);
  v_date := coalesce(p_date, v_today);
  if v_date > v_today then
    raise exception 'That day has not started yet' using hint = 'invalid';
  end if;
  return public.day_close_build_summary(v_outlet.id, v_date);
end;
$$;

-- ── Day close numbers by business day ───────────────────────────────────────
-- day_close_build_summary as in 20261219120100, with every "dated p_date" filter
-- replaced by "touched the drawer inside the business day's window" (the date is
-- still narrowed to p_date - 1 .. p_date + 1 so the date indexes are used). For an
-- outlet whose day ends at midnight and was not closed early this is the same as
-- before (drawer_payment_time of a row dated D always falls on D).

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
    select r.mode, 'collection', r.amount_paise, null::uuid, false
    from public.customer_receipts r
    where r.business_id = v_biz and r.outlet_id = p_outlet_id and r.receipt_date between v_d1 and v_d2
      and public.drawer_payment_time(r.created_at, r.receipt_date) >= v_from
      and public.drawer_payment_time(r.created_at, r.receipt_date) < v_to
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
                                   'advances_paise', v_advances, 'settled', v_settled, 'checks', v_checks),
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

revoke execute on function public.day_close_build_summary(uuid, date) from public, anon, authenticated;

-- ── Closed-day lock by business day ─────────────────────────────────────────
-- A bill belongs to the business day it touched the drawer in: a bill made after
-- an early Day close is in the next (open) day, one made before is in the closed one.
create or replace function public.guard_closed_day_bills()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.status = 'cancelled' and old.status is distinct from 'cancelled' and auth.uid() is not null
     and exists (select 1 from public.day_closes c
                 where c.outlet_id = old.outlet_id
                   and c.close_date = public.outlet_business_date(old.outlet_id,
                                        public.drawer_payment_time(old.created_at, old.invoice_date)))
     and (public.control_settings_of(old.business_id)).lock_closed_days
     and not public.has_perm_for(auth.uid(), old.business_id, 'approvals.grant')
     and public.approval_in_scope(old.business_id, array['cancel_bill', 'day_unlock'], old.id) is null then
    raise exception 'This day has been closed. A manager has to approve cancelling its bills.' using hint = 'day_locked';
  end if;
  return new;
end;
$$;

revoke execute on function public.guard_closed_day_bills() from public, anon, authenticated;

revoke execute on function public.cash_drawer_day(uuid, date) from public, anon, authenticated;
revoke execute on function public.open_cash_shift(uuid, bigint, jsonb) from public, anon, authenticated;
revoke execute on function public.record_cash_movement(uuid, jsonb) from public, anon, authenticated;
revoke execute on function public.close_day_counted(uuid, date, jsonb) from public, anon, authenticated;
revoke execute on function public.close_day(uuid, date, bigint, text) from public, anon, authenticated;
revoke execute on function public.day_close_summary(uuid, date) from public, anon, authenticated;
grant execute on function public.cash_drawer_day(uuid, date) to authenticated;
grant execute on function public.open_cash_shift(uuid, bigint, jsonb) to authenticated;
grant execute on function public.record_cash_movement(uuid, jsonb) to authenticated;
grant execute on function public.close_day_counted(uuid, date, jsonb) to authenticated;
grant execute on function public.close_day(uuid, date, bigint, text) to authenticated;
grant execute on function public.day_close_summary(uuid, date) to authenticated;
