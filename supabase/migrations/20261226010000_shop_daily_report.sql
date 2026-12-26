-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Daily sales report on WhatsApp for shops
-- ════════════════════════════════════════════════════════════════════════════
-- Every night the owner of a shop gets the day's sales on WhatsApp: the total,
-- the B2B / B2C split, money received by mode, sales on credit, returns,
-- discounts, the top items and the month so far.
--
--   * businesses.report_whatsapp: the owner's WhatsApp for reports (+91…).
--     Null = no daily sales report. The night report after Day close goes here
--     too when it is set (before: only to the business phone).
--   * shop_daily_report(business, date): the message. The money comes from
--     day_close_build_summary() of every active shop outlet, so it matches the
--     Day close screen (same business day, same payment rules).
--   * queue_shop_daily_report(business, date, actor, manual): queues it on
--     WhatsApp. The scheduled run skips a day with nothing in it.
--   * queue_daily_shop_reports(date): for the scheduler (23:00 IST,
--     20261226010100_shop_daily_report_scheduler.sql).
--   * send_daily_sales_report(business, date): "Send now" in Settings.
--   * Changing the number is audited and the old number is told, so the report
--     cannot be moved to another phone without the owner knowing.
--
-- B2B = a bill with the buyer's GSTIN (supply_type 'b2b'), as in GSTR-1.
-- B2C = every other bill.

-- ── The owner's WhatsApp for reports ────────────────────────────────────────

alter table public.businesses
  add column if not exists report_whatsapp text
    constraint businesses_report_whatsapp_check check (report_whatsapp is null or report_whatsapp ~ '^\+91[6-9][0-9]{9}$');

comment on column public.businesses.report_whatsapp is
  'Owner WhatsApp (+91XXXXXXXXXX) for the daily sales report and the night report. Null: no daily sales report, and the night report goes to the business phone.';

-- ── Helpers ─────────────────────────────────────────────────────────────────

-- Whole rupees, Indian grouping: 4494485 → ₹44,945.
create or replace function public.shop_report_inr(p_paise bigint)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select public.day_close_inr(round(coalesce(p_paise, 0) / 100.0)::bigint * 100);
$$;

-- "1 bill", "7 bills".
create or replace function public.shop_report_count(p_n bigint, p_one text, p_many text)
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select coalesce(p_n, 0) || ' ' || case when coalesce(p_n, 0) = 1 then p_one else p_many end;
$$;

revoke execute on function public.shop_report_inr(bigint) from public, anon, authenticated;
revoke execute on function public.shop_report_count(bigint, text, text) from public, anon, authenticated;

-- ── The report ──────────────────────────────────────────────────────────────
-- Returns {subject, text, params, bill_count, total_paise, has_activity}.
-- params fill the Meta template META_WA_DAILY_SALES_TEMPLATE_NAME, body e.g.
--   Daily sales for {{1}}, {{2}}. Sales {{3}} from {{4}} bills. B2B {{5}} ({{6}} bills),
--   B2C {{7}} ({{8}} bills). Money received {{9}}. On credit {{10}}.
create or replace function public.shop_daily_report(p_business_id uuid, p_date date)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_business public.businesses;
  v_name text;
  v_date date := coalesce(p_date, public.ist_today());
  v_date_label text;
  v_outlet record;
  v_s jsonb;
  v_from timestamptz;
  v_to timestamptz;
  v_m jsonb;
  v_ids uuid[] := '{}';
  v_outlet_ids uuid[] := '{}';
  v_outlet_lines text[] := '{}';
  v_lines text[] := '{}';
  v_modes jsonb := '{}'::jsonb;
  v_o_ids uuid[];
  v_o_bills integer;
  v_o_total bigint;
  v_bills integer := 0;
  v_total bigint := 0;
  v_b2b_bills integer := 0;
  v_b2b_total bigint := 0;
  v_b2b_tax bigint := 0;
  v_b2c_bills integer := 0;
  v_b2c_total bigint := 0;
  v_b2c_tax bigint := 0;
  v_received bigint := 0;
  v_collections bigint := 0;
  v_advances bigint := 0;
  v_settled bigint := 0;
  v_credit bigint := 0;
  v_credit_bills integer := 0;
  v_discount bigint := 0;
  v_discount_bills integer := 0;
  v_cancelled integer := 0;
  v_cancelled_total bigint := 0;
  v_returns integer := 0;
  v_returns_total bigint := 0;
  v_refunded bigint := 0;
  v_n integer;
  v_a bigint;
  v_b bigint;
  v_c bigint;
  v_mode_text text;
  v_top text;
  v_month_bills integer;
  v_month_total bigint;
  v_activity boolean;
begin
  select * into v_business from public.businesses where id = p_business_id;
  if not found then
    raise exception 'Business not found' using hint = 'invalid';
  end if;
  v_name := coalesce(nullif(trim(coalesce(v_business.trade_name, '')), ''), v_business.legal_name);
  v_date_label := to_char(v_date, 'Dy, FMDD Mon YYYY');

  for v_outlet in
    select o.id, o.name from public.outlets o
    where o.business_id = p_business_id and o.kind = 'shop' and o.is_active
    order by o.name, o.id
  loop
    v_outlet_ids := v_outlet_ids || v_outlet.id;
    v_s := public.day_close_build_summary(v_outlet.id, v_date);
    select w.from_at, w.to_at into v_from, v_to from public.outlet_day_window(v_outlet.id, v_date) w;

    -- The business day's bills, picked exactly as day_close_build_summary picks them.
    select coalesce(array_agg(i.id), '{}'),
           count(*),
           coalesce(sum(i.total_paise), 0)::bigint,
           count(*) filter (where i.supply_type = 'b2b' and i.customer_gstin is not null),
           coalesce(sum(i.total_paise) filter (where i.supply_type = 'b2b' and i.customer_gstin is not null), 0)::bigint,
           coalesce(sum(i.cgst_paise + i.sgst_paise + i.igst_paise + i.cess_paise)
                    filter (where i.supply_type = 'b2b' and i.customer_gstin is not null), 0)::bigint,
           coalesce(sum(i.cgst_paise + i.sgst_paise + i.igst_paise + i.cess_paise)
                    filter (where not (i.supply_type = 'b2b' and i.customer_gstin is not null)), 0)::bigint
    into v_o_ids, v_o_bills, v_o_total, v_n, v_a, v_b, v_c
    from public.sales_invoices i
    where i.outlet_id = v_outlet.id and i.business_id = p_business_id
      and i.invoice_date between v_date - 1 and v_date + 1 and i.status = 'posted'
      and public.drawer_payment_time(i.created_at, i.invoice_date) >= v_from
      and public.drawer_payment_time(i.created_at, i.invoice_date) < v_to;
    v_ids := v_ids || v_o_ids;
    v_bills := v_bills + v_o_bills;
    v_total := v_total + v_o_total;
    v_b2b_bills := v_b2b_bills + v_n;
    v_b2b_total := v_b2b_total + v_a;
    v_b2b_tax := v_b2b_tax + v_b;
    v_b2c_bills := v_b2c_bills + (v_o_bills - v_n);
    v_b2c_total := v_b2c_total + (v_o_total - v_a);
    v_b2c_tax := v_b2c_tax + v_c;

    -- Returns (credit notes) of the business day.
    select count(*), coalesce(sum(c.total_paise), 0)::bigint, coalesce(sum(c.refund_paise), 0)::bigint
    into v_n, v_a, v_b
    from public.credit_notes c
    where c.outlet_id = v_outlet.id and c.business_id = p_business_id
      and c.credit_note_date between v_date - 1 and v_date + 1
      and public.drawer_payment_time(c.created_at, c.credit_note_date) >= v_from
      and public.drawer_payment_time(c.created_at, c.credit_note_date) < v_to;
    v_returns := v_returns + v_n;
    v_returns_total := v_returns_total + v_a;
    v_refunded := v_refunded + v_b;

    -- Money, credit, discounts and cancellations from the Day close summary.
    for v_m in select * from jsonb_array_elements(coalesce(v_s #> '{payments,modes}', '[]'::jsonb)) loop
      v_modes := jsonb_set(v_modes, array[v_m ->> 'mode'],
                           to_jsonb(coalesce((v_modes ->> (v_m ->> 'mode'))::bigint, 0) + coalesce((v_m ->> 'total_paise')::bigint, 0)));
    end loop;
    v_collections := v_collections + coalesce((v_s #>> '{payments,collections_paise}')::bigint, 0);
    v_advances := v_advances + coalesce((v_s #>> '{payments,advances_paise}')::bigint, 0);
    select v_settled + coalesce(sum((e ->> 'total_paise')::bigint), 0)
    into v_settled
    from jsonb_array_elements(coalesce(v_s #> '{payments,settled}', '[]'::jsonb)) e;
    v_credit := v_credit + coalesce((v_s #>> '{tabs,total_paise}')::bigint, 0);
    v_credit_bills := v_credit_bills + coalesce((v_s #>> '{tabs,count}')::integer, 0);
    v_discount := v_discount + coalesce((v_s #>> '{discounts,amount_paise}')::bigint, 0);
    v_discount_bills := v_discount_bills + coalesce((v_s #>> '{discounts,count}')::integer, 0);
    v_cancelled := v_cancelled + coalesce((v_s #>> '{cancelled_bills,count}')::integer, 0);
    v_cancelled_total := v_cancelled_total + coalesce((v_s #>> '{cancelled_bills,total_paise}')::bigint, 0);

    v_outlet_lines := v_outlet_lines || (left(v_outlet.name, 40) || ': ' || public.shop_report_inr(v_o_total)
                                         || ' · ' || public.shop_report_count(v_o_bills, 'bill', 'bills'));
  end loop;

  -- Money received = every mode's bills, old dues collected and advances taken.
  select coalesce(sum(value::bigint), 0)::bigint into v_received from jsonb_each_text(v_modes);
  select string_agg(
           case e.key when 'cash' then 'Cash' when 'upi' then 'UPI' when 'card' then 'Card'
                      when 'bank_transfer' then 'Bank' when 'cheque' then 'Cheque'
                      else initcap(replace(e.key, '_', ' ')) end
           || ' ' || public.shop_report_inr(e.value::bigint), ' · '
           order by coalesce(array_position(array['cash', 'upi', 'card', 'bank_transfer', 'cheque'], e.key), 9), e.key)
  into v_mode_text
  from jsonb_each_text(v_modes) e
  where e.value::bigint <> 0;

  -- Top three items by value.
  select string_agg(left(t.name, 30) || ' ×' || trim(trailing '.' from to_char(t.qty, 'FM999999990.###'))
                    || ' ' || public.shop_report_inr(t.amount), ', ' order by t.amount desc, t.name)
  into v_top
  from (
    select min(trim(it.description)) as name, sum(it.quantity) as qty, sum(it.total_paise)::bigint as amount
    from public.sales_invoice_items it
    where it.invoice_id = any(v_ids) and it.business_id = p_business_id
    group by lower(trim(it.description))
    order by sum(it.total_paise) desc, lower(trim(it.description))
    limit 3
  ) t;

  -- The month so far (bill dates).
  select count(*), coalesce(sum(i.total_paise), 0)::bigint
  into v_month_bills, v_month_total
  from public.sales_invoices i
  where i.business_id = p_business_id and i.outlet_id = any(v_outlet_ids) and i.status = 'posted'
    and i.invoice_date between date_trunc('month', v_date)::date and v_date;

  -- The message.
  v_lines := v_lines || '*Daily sales report*'::text;
  v_lines := v_lines || (v_name || ' · ' || v_date_label);
  v_lines := v_lines || ''::text;
  if v_bills = 0 then
    v_lines := v_lines || 'Sales: no bills'::text;
  else
    v_lines := v_lines || ('Sales: *' || public.shop_report_inr(v_total) || '* from '
                           || public.shop_report_count(v_bills, 'bill', 'bills'));
  end if;
  v_lines := v_lines || ('B2B (buyer''s GSTIN on bill): ' || public.shop_report_inr(v_b2b_total) || ' · '
                         || case when v_b2b_bills = 0 then 'no bills' else public.shop_report_count(v_b2b_bills, 'bill', 'bills') end
                         || case when v_b2b_tax > 0 then ' · GST ' || public.shop_report_inr(v_b2b_tax) else '' end);
  v_lines := v_lines || ('B2C (all other bills): ' || public.shop_report_inr(v_b2c_total) || ' · '
                         || case when v_b2c_bills = 0 then 'no bills' else public.shop_report_count(v_b2c_bills, 'bill', 'bills') end
                         || case when v_b2c_tax > 0 then ' · GST ' || public.shop_report_inr(v_b2c_tax) else '' end);
  if cardinality(v_outlet_lines) > 1 then
    v_lines := v_lines || ''::text;
    v_lines := v_lines || v_outlet_lines;
  end if;

  v_lines := v_lines || ''::text;
  v_lines := v_lines || ('Money received: *' || public.shop_report_inr(v_received) || '*');
  if v_mode_text is not null then
    v_lines := v_lines || v_mode_text;
  end if;
  if v_collections > 0 then
    v_lines := v_lines || ('Includes old dues collected: ' || public.shop_report_inr(v_collections));
  end if;
  if v_advances <> 0 then
    v_lines := v_lines || ('Includes advances taken: ' || public.shop_report_inr(v_advances));
  end if;
  if v_credit > 0 then
    v_lines := v_lines || ('On credit (udhaar): ' || public.shop_report_inr(v_credit) || ' on '
                           || public.shop_report_count(v_credit_bills, 'bill', 'bills'));
  end if;
  if v_settled > 0 then
    v_lines := v_lines || ('Paid by old item, advance or credit note: ' || public.shop_report_inr(v_settled));
  end if;
  if v_returns > 0 then
    v_lines := v_lines || ('Returns: ' || public.shop_report_inr(v_returns_total) || ' on '
                           || public.shop_report_count(v_returns, 'credit note', 'credit notes')
                           || case when v_refunded > 0 then ', ' || public.shop_report_inr(v_refunded) || ' paid back' else '' end);
  end if;
  if v_discount > 0 then
    v_lines := v_lines || ('Discount given: ' || public.shop_report_inr(v_discount) || ' on '
                           || public.shop_report_count(v_discount_bills, 'bill', 'bills'));
  end if;
  if v_cancelled > 0 then
    v_lines := v_lines || ('Bills cancelled: ' || v_cancelled || ', ' || public.shop_report_inr(v_cancelled_total));
  end if;

  if v_top is not null then
    v_lines := v_lines || ''::text;
    v_lines := v_lines || ('Top items: ' || v_top);
  end if;

  v_lines := v_lines || ''::text;
  v_lines := v_lines || (to_char(v_date, 'FMMonth') || ' so far: ' || public.shop_report_inr(v_month_total) || ' from '
                         || public.shop_report_count(v_month_bills, 'bill', 'bills'));

  v_activity := v_bills > 0 or v_cancelled > 0 or v_returns > 0 or v_collections > 0 or v_advances <> 0;

  return jsonb_build_object(
    'subject', 'Daily sales · ' || v_name || ' · ' || to_char(v_date, 'FMDD Mon') || ': '
               || public.shop_report_inr(v_total) || ' from ' || public.shop_report_count(v_bills, 'bill', 'bills'),
    'text', array_to_string(v_lines, E'\n'),
    'params', jsonb_build_array(
      v_name, v_date_label, public.shop_report_inr(v_total), v_bills::text,
      public.shop_report_inr(v_b2b_total), v_b2b_bills::text, public.shop_report_inr(v_b2c_total), v_b2c_bills::text,
      public.shop_report_inr(v_received), public.shop_report_inr(v_credit)),
    'bill_count', v_bills,
    'total_paise', v_total,
    'has_activity', v_activity);
end;
$$;

revoke execute on function public.shop_daily_report(uuid, date) from public, anon, authenticated;

-- Queue the report to the business's report number. Returns the job id, or null
-- when there is no number, WhatsApp is switched off, it was already queued, or
-- (not manual) the shops did nothing that day. A manual send can be repeated
-- once a minute; the scheduled one goes once per day and number.
create or replace function public.queue_shop_daily_report(p_business_id uuid, p_date date, p_actor uuid, p_manual boolean)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business public.businesses;
  v_date date := coalesce(p_date, public.ist_today());
  v_report jsonb;
  v_key text;
begin
  select * into v_business from public.businesses where id = p_business_id;
  if not found or v_business.report_whatsapp is null or not v_business.notify_whatsapp_enabled then
    return null;
  end if;
  v_report := public.shop_daily_report(p_business_id, v_date);
  if not coalesce(p_manual, false) and not coalesce((v_report ->> 'has_activity')::boolean, false) then
    return null;
  end if;
  v_key := 'daily_sales:' || v_date || ':' || v_business.report_whatsapp
        || case when coalesce(p_manual, false)
                then ':manual:' || to_char(now() at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI') else '' end;
  return public.queue_message(p_business_id, 'whatsapp', v_business.report_whatsapp,
    jsonb_build_object(
      'kind', 'daily_sales',
      'subject', v_report ->> 'subject',
      'text', v_report ->> 'text',
      'html', null,
      'business_name', coalesce(nullif(trim(coalesce(v_business.trade_name, '')), ''), v_business.legal_name),
      'brand_color', v_business.brand_color,
      'consent', 'none',
      'customer_id', null,
      'meta_template', jsonb_build_object('name_env', 'META_WA_DAILY_SALES_TEMPLATE_NAME', 'params', v_report -> 'params')),
    'businesses', p_business_id, p_actor, v_key);
end;
$$;

revoke execute on function public.queue_shop_daily_report(uuid, date, uuid, boolean) from public, anon, authenticated;
grant execute on function public.queue_shop_daily_report(uuid, date, uuid, boolean) to service_role;

-- Night job: every business with a report number and an active shop gets the
-- day's report, unless its shops did nothing. Returns the number queued.
create or replace function public.queue_daily_shop_reports(p_date date default null)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_date date := coalesce(p_date, public.ist_today());
  v_business record;
  v_count integer := 0;
begin
  for v_business in
    select b.id from public.businesses b
    where b.report_whatsapp is not null and b.notify_whatsapp_enabled
      and exists (select 1 from public.outlets o where o.business_id = b.id and o.kind = 'shop' and o.is_active)
    order by b.id
  loop
    begin
      if public.queue_shop_daily_report(v_business.id, v_date, null, false) is not null then
        v_count := v_count + 1;
      end if;
    exception when others then
      -- One broken business must not stop the others' reports.
      raise warning 'Daily sales report for business % failed: %', v_business.id, sqlerrm;
    end;
  end loop;
  return v_count;
end;
$$;

revoke execute on function public.queue_daily_shop_reports(date) from public, anon, authenticated;
grant execute on function public.queue_daily_shop_reports(date) to service_role;

-- "Send now" in Settings → Notifications. Null date = yesterday.
create or replace function public.send_daily_sales_report(p_business_id uuid, p_date date)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_business public.businesses;
  v_date date := coalesce(p_date, public.ist_today() - 1);
  v_job uuid;
begin
  if v_user is null or not public.has_perm(p_business_id, 'settings.manage') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = p_business_id;
  if v_business.report_whatsapp is null then
    raise exception 'Save the WhatsApp number for reports first' using hint = 'invalid';
  end if;
  if not v_business.notify_whatsapp_enabled then
    raise exception 'WhatsApp messages are switched off. Switch WhatsApp on above first.' using hint = 'invalid';
  end if;
  if v_date > public.ist_today() or v_date < public.ist_today() - 62 then
    raise exception 'Pick a day in the last two months' using hint = 'invalid';
  end if;
  v_job := public.queue_shop_daily_report(p_business_id, v_date, v_user, true);
  if v_job is null then
    raise exception 'This report was sent a moment ago. Try again in a minute.' using hint = 'invalid';
  end if;
  return v_job;
end;
$$;

revoke execute on function public.send_daily_sales_report(uuid, date) from public, anon, authenticated;
grant execute on function public.send_daily_sales_report(uuid, date) to authenticated;

-- ── A changed number is audited and the old number is told ──────────────────

create or replace function public.businesses_report_whatsapp_changed()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_name text := coalesce(nullif(trim(coalesce(new.trade_name, '')), ''), new.legal_name);
  v_new text;
begin
  if new.report_whatsapp is not distinct from old.report_whatsapp then
    return null;
  end if;
  perform public.write_audit(new.id, v_actor, 'settings.report_whatsapp_changed', 'businesses', new.id,
    jsonb_build_object('report_whatsapp', old.report_whatsapp),
    jsonb_build_object('report_whatsapp', new.report_whatsapp));

  if old.report_whatsapp is not null and new.notify_whatsapp_enabled then
    v_new := case when new.report_whatsapp is null then 'switched off'
                  else 'moved to ' || substr(new.report_whatsapp, 4, 5) || ' ' || substr(new.report_whatsapp, 9) end;
    perform public.queue_message(new.id, 'whatsapp', old.report_whatsapp, jsonb_build_object(
      'kind', 'generic',
      'subject', 'Report number changed · ' || v_name,
      'text', '*' || v_name || '*' || E'\n'
              || 'The daily sales report was ' || v_new || ' by '
              || case when v_actor is null then 'Sethly support' else public.day_close_person(v_actor) end
              || ' at ' || to_char(now() at time zone 'Asia/Kolkata', 'FMHH12:MI am, FMDD Mon') || '.'
              || E'\n' || 'If this was not you, open Sethly → Settings → Notifications and change it back.',
      'html', null,
      'business_name', v_name,
      'brand_color', new.brand_color,
      'consent', 'none',
      'customer_id', null,
      'meta_template', null),
      'businesses', new.id, v_actor,
      'report_whatsapp_changed:' || old.report_whatsapp || ':' || to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS'));
  end if;
  return null;
exception when others then
  -- Saving the setting must never fail because of the notice.
  raise warning 'report_whatsapp notice failed: %', sqlerrm;
  return null;
end;
$$;

revoke execute on function public.businesses_report_whatsapp_changed() from public, anon, authenticated;

drop trigger if exists businesses_report_whatsapp_changed on public.businesses;
create trigger businesses_report_whatsapp_changed
  after update of report_whatsapp on public.businesses
  for each row execute function public.businesses_report_whatsapp_changed();

-- ── The night report goes to the report number too ──────────────────────────
-- day_close_send_report as in 20261208000300_day_close.sql; only the WhatsApp
-- recipient changed: the report number when set, else the business phone.
create or replace function public.day_close_send_report(
  p_outlet_id uuid, p_date date, p_summary jsonb, p_close_id uuid, p_actor uuid)
returns integer
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_outlet public.outlets;
  v_business public.businesses;
  v_close public.day_closes;
  v_name text;
  v_report jsonb;
  v_payload jsonb;
  v_mobile text;
  v_key text;
  v_count integer := 0;
begin
  select * into v_outlet from public.outlets where id = p_outlet_id;
  if not found then
    return 0;
  end if;
  select * into v_business from public.businesses where id = v_outlet.business_id;
  if p_close_id is not null then
    select * into v_close from public.day_closes where id = p_close_id and outlet_id = p_outlet_id;
  end if;
  v_name := coalesce(nullif(trim(coalesce(v_business.trade_name, '')), ''), v_business.legal_name);
  v_report := public.day_close_report(v_name, p_summary, v_close);

  v_payload := jsonb_build_object(
    'kind', 'night_report',
    'subject', v_report ->> 'subject',
    'text', v_report ->> 'text',
    'html', null,
    'business_name', v_name,
    'brand_color', v_business.brand_color,
    'consent', 'none',
    'customer_id', null,
    'meta_template', jsonb_build_object('name_env', 'META_WA_NIGHT_REPORT_TEMPLATE_NAME',
                                        'params', v_report -> 'params'));
  -- A closed day and the automatic 23:45 report are separate messages.
  v_key := 'night_report:' || p_outlet_id || ':' || p_date || ':';

  if public.queue_message(v_business.id, 'email', lower(trim(coalesce(v_business.email, ''))), v_payload,
                          case when v_close.id is null then 'outlets' else 'day_closes' end,
                          coalesce(v_close.id, p_outlet_id), p_actor,
                          v_key || 'email' || case when v_close.id is null then ':auto' else '' end) is not null then
    v_count := v_count + 1;
  end if;

  -- The report number, else the business phone when it is an Indian mobile number.
  v_mobile := coalesce(v_business.report_whatsapp, public.controls_owner_mobile(v_business.id));
  if v_mobile is not null
     and public.queue_message(v_business.id, 'whatsapp', v_mobile, v_payload,
                              case when v_close.id is null then 'outlets' else 'day_closes' end,
                              coalesce(v_close.id, p_outlet_id), p_actor,
                              v_key || 'whatsapp' || case when v_close.id is null then ':auto' else '' end) is not null then
    v_count := v_count + 1;
  end if;

  return v_count;
end;
$$;

revoke execute on function public.day_close_send_report(uuid, date, jsonb, uuid, uuid) from public, anon, authenticated;
