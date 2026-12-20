-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 (gst): composition turnover meter and a dated switch to regular (D28)
-- ════════════════════════════════════════════════════════════════════════════
-- A composition dealer must leave the scheme from the day the year's aggregate turnover
-- crosses the limit (Rs 1.5 crore for goods and restaurants, Rs 75 lakh in Manipur,
-- Mizoram, Nagaland and Tripura, Rs 50 lakh for services under section 10(2A)).
--   * businesses.composition_opening_paise / _fy: the year's turnover before Sethly;
--     composition_kind: goods | restaurant | services (limit and CMP-08 rate 1 / 5 / 6 %).
--   * composition_status(business, month): the meter (opening + bills - credit notes this
--     financial year, against the limit, 90 % warning), the switch if there was one, the
--     composition part of the month (CMP-08), the quarter's CMP-08 tax up to the switch,
--     and the deadlines (intimation 7 days, ITC on stock 30 days).
--   * switch_to_regular(business, prefix): from this moment the business is regular; every
--     outlet's bill series is closed and a new tax-invoice series starts at 1 (INV/25-26/0001).
--     Recorded in gst_scheme_changes (effective date and moment).
--   * gst_period_cut(business): the moment the business became regular, or null. The GST
--     pack leaves out bills made before it (they belong to CMP-08), so a month is split at
--     the switch. Businesses that never switched are unaffected (null).
-- Additive: three defaulted columns, one table (RLS), four functions.

alter table public.businesses
  add column if not exists composition_opening_paise bigint not null default 0,
  add column if not exists composition_opening_fy text,
  add column if not exists composition_kind text not null default 'goods';
do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'businesses_composition_opening_check') then
    alter table public.businesses add constraint businesses_composition_opening_check
      check (composition_opening_paise >= 0 and (composition_opening_fy is null or composition_opening_fy ~ '^[0-9]{4}$'));
  end if;
  if not exists (select 1 from pg_constraint where conname = 'businesses_composition_kind_check') then
    alter table public.businesses add constraint businesses_composition_kind_check
      check (composition_kind in ('goods', 'restaurant', 'services'));
  end if;
end $$;

create table if not exists public.gst_scheme_changes (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  from_scheme     text not null check (from_scheme in ('regular', 'composition', 'unregistered')),
  to_scheme       text not null check (to_scheme in ('regular', 'composition', 'unregistered')),
  effective_from  date not null,
  effective_at    timestamptz not null default now(),
  invoice_prefix  text,
  turnover_paise  bigint,
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now()
);
create index if not exists gst_scheme_changes_business_idx on public.gst_scheme_changes (business_id, effective_at desc);
alter table public.gst_scheme_changes enable row level security;
drop policy if exists gst_scheme_changes_select on public.gst_scheme_changes;
create policy gst_scheme_changes_select on public.gst_scheme_changes for select to authenticated
  using (public.has_perm(business_id, 'reports.view') or public.has_perm(business_id, 'settings.manage'));
revoke all on public.gst_scheme_changes from anon, authenticated;
revoke insert, update, delete on public.gst_scheme_changes from authenticated;
grant select on public.gst_scheme_changes to authenticated;

-- ── The moment a business left composition (null if it never did) ───────────
create or replace function public.gst_period_cut(p_business_id uuid)
returns timestamptz
language sql
stable
security definer
set search_path = ''
as $$
  select max(c.effective_at) from public.gst_scheme_changes c
  where c.business_id = p_business_id and c.from_scheme = 'composition' and c.to_scheme = 'regular';
$$;
revoke execute on function public.gst_period_cut(uuid) from public, anon, authenticated;

-- ── Limit and rate ──────────────────────────────────────────────────────────
create or replace function public.composition_limit_paise(p_kind text, p_state text)
returns bigint
language sql
immutable
set search_path = ''
as $$
  select case
    when p_kind = 'services' then 500000000::bigint                         -- Rs 50 lakh
    when p_state in ('13', '14', '15', '16') then 750000000::bigint         -- Rs 75 lakh
    else 1500000000::bigint                                                  -- Rs 1.5 crore
  end;
$$;
revoke execute on function public.composition_limit_paise(text, text) from public, anon, authenticated;

-- ── This year's turnover (for the app server's check before a bill of supply) ─
-- Service role only: the till asks it before posting a composition bill, so a bill that
-- would cross the limit is refused with the way to switch.
create or replace function public.composition_turnover_for(p_business_id uuid)
returns jsonb
language sql
stable
security definer
set search_path = ''
as $$
  with b as (
    select x.*, public.financial_year(public.ist_today()) as fy,
           make_date(2000 + left(public.financial_year(public.ist_today()), 2)::integer, 4, 1) as fy_start
    from public.businesses x where x.id = p_business_id
  )
  select jsonb_build_object(
    'turnover_paise',
      (case when b.composition_opening_fy = b.fy then b.composition_opening_paise else 0 end)
      + coalesce((select sum(s.taxable_paise) from public.sales_invoices s
                  where s.business_id = b.id and s.status = 'posted' and s.invoice_date >= b.fy_start), 0)
      - coalesce((select sum(n.taxable_paise) from public.credit_notes n
                  where n.business_id = b.id and n.credit_note_date >= b.fy_start), 0),
    'limit_paise', public.composition_limit_paise(b.composition_kind, b.state_code))
  from b;
$$;
revoke execute on function public.composition_turnover_for(uuid) from public, anon, authenticated;
grant execute on function public.composition_turnover_for(uuid) to service_role;

-- ── Meter, switch and the month's composition part ──────────────────────────
create or replace function public.composition_status(p_business_id uuid, p_period date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_business public.businesses;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_fy_start date;
  v_opening bigint;
  v_sales bigint;
  v_limit bigint;
  v_rate numeric;
  v_change public.gst_scheme_changes;
  v_from date;
  v_to date;
  v_q_from date;
  v_part jsonb;
  v_quarter jsonb;
begin
  if not (public.has_perm(p_business_id, 'reports.view') or public.has_perm(p_business_id, 'settings.manage')
          or public.has_perm(p_business_id, 'dashboard.view')) then
    raise exception 'You are not allowed to see the turnover' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = p_business_id;
  v_fy_start := make_date(2000 + left(v_fy, 2)::integer, 4, 1);
  v_opening := case when v_business.composition_opening_fy = v_fy then v_business.composition_opening_paise else 0 end;
  select coalesce(sum(s.taxable_paise), 0) into v_sales
  from public.sales_invoices s
  where s.business_id = p_business_id and s.status = 'posted' and s.invoice_date >= v_fy_start;
  v_sales := v_sales - coalesce((select sum(n.taxable_paise) from public.credit_notes n
                                 where n.business_id = p_business_id and n.credit_note_date >= v_fy_start), 0);
  v_limit := public.composition_limit_paise(v_business.composition_kind, v_business.state_code);
  v_rate := case v_business.composition_kind when 'restaurant' then 5 when 'services' then 6 else 1 end;

  select * into v_change from public.gst_scheme_changes c
  where c.business_id = p_business_id and c.from_scheme = 'composition' and c.to_scheme = 'regular'
  order by c.effective_at desc limit 1;

  -- The composition part of the asked month (bills made before the switch, or all of them while composition).
  if p_period is not null and (v_business.gst_scheme = 'composition' or v_change.id is not null) then
    v_from := date_trunc('month', p_period)::date;
    v_to := (v_from + interval '1 month - 1 day')::date;
    select jsonb_build_object(
             'from', v_from,
             'until', case when v_change.id is not null and v_change.effective_from <= v_to
                           then greatest(v_change.effective_from - 1, v_from) else v_to end,
             'invoices', count(distinct s.id),
             'taxable_paise', coalesce(sum(i.taxable_paise) filter (where coalesce(p.gst_rate, 0) > 0), 0),
             'nil_paise', coalesce(sum(i.taxable_paise) filter (where coalesce(p.gst_rate, 0) = 0), 0),
             'tax_paise', round(coalesce(sum(i.taxable_paise) filter (where coalesce(p.gst_rate, 0) > 0), 0) * v_rate / 100))
    into v_part
    from public.sales_invoices s
    join public.sales_invoice_items i on i.invoice_id = s.id
    left join public.products p on p.id = i.product_id
    where s.business_id = p_business_id and s.status = 'posted'
      and s.invoice_date between v_from and v_to
      and (v_change.id is null or s.created_at < v_change.effective_at);
    if (v_part ->> 'invoices')::integer = 0 then
      v_part := null;
    end if;
  end if;

  -- CMP-08 for the quarter in which the business left composition, up to the switch.
  if v_change.id is not null then
    v_q_from := date_trunc('quarter', v_change.effective_from)::date;
    select jsonb_build_object(
             'from', v_q_from, 'until', v_change.effective_from - 1,
             'taxable_paise', coalesce(sum(i.taxable_paise) filter (where coalesce(p.gst_rate, 0) > 0), 0),
             'tax_paise', round(coalesce(sum(i.taxable_paise) filter (where coalesce(p.gst_rate, 0) > 0), 0) * v_rate / 100))
    into v_quarter
    from public.sales_invoices s
    join public.sales_invoice_items i on i.invoice_id = s.id
    left join public.products p on p.id = i.product_id
    where s.business_id = p_business_id and s.status = 'posted'
      and s.invoice_date >= v_q_from and s.created_at < v_change.effective_at;
  end if;

  return jsonb_build_object(
    'scheme', v_business.gst_scheme,
    'kind', v_business.composition_kind,
    'rate', v_rate,
    'fy', v_fy,
    'fy_start', v_fy_start,
    'opening_paise', v_opening,
    'opening_fy', v_business.composition_opening_fy,
    'sales_paise', v_sales,
    'turnover_paise', v_opening + v_sales,
    'limit_paise', v_limit,
    'percent', case when v_limit > 0 then round((v_opening + v_sales) * 100.0 / v_limit, 2) else 0 end,
    'switch', case when v_change.id is null then null else jsonb_build_object(
      'effective_from', v_change.effective_from, 'effective_at', v_change.effective_at,
      'invoice_prefix', v_change.invoice_prefix, 'turnover_paise', v_change.turnover_paise,
      'intimation_by', v_change.effective_from + 7, 'itc_on_stock_by', v_change.effective_from + 30) end,
    'period_part', v_part,
    'quarter', v_quarter,
    'today', v_today);
end;
$$;
revoke execute on function public.composition_status(uuid, date) from public, anon;
grant execute on function public.composition_status(uuid, date) to authenticated;

create or replace function public.set_composition_opening(p_business_id uuid, p_opening_paise bigint, p_kind text)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not public.has_perm(p_business_id, 'settings.manage') then
    raise exception 'You are not allowed to change this' using errcode = '42501';
  end if;
  if p_opening_paise is null or p_opening_paise < 0 or p_opening_paise > 100000000000000 then
    raise exception 'Enter the turnover in rupees';
  end if;
  if p_kind not in ('goods', 'restaurant', 'services') then
    raise exception 'Choose what you sell';
  end if;
  update public.businesses
  set composition_opening_paise = p_opening_paise,
      composition_opening_fy = public.financial_year(public.ist_today()),
      composition_kind = p_kind
  where id = p_business_id;
  perform public.write_audit(p_business_id, auth.uid(), 'gst.composition_opening', 'businesses', p_business_id, null,
    jsonb_build_object('opening_paise', p_opening_paise, 'kind', p_kind, 'fy', public.financial_year(public.ist_today())));
end;
$$;
revoke execute on function public.set_composition_opening(uuid, bigint, text) from public, anon;
grant execute on function public.set_composition_opening(uuid, bigint, text) to authenticated;

create or replace function public.switch_to_regular(p_business_id uuid, p_prefix text default 'INV')
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business public.businesses;
  v_fy text := public.financial_year(public.ist_today());
  v_prefix text := upper(trim(coalesce(p_prefix, 'INV')));
  v_outlet record;
  v_old public.invoice_series;
  v_new_prefix text;
  v_n integer := 0;
  v_series jsonb := '[]'::jsonb;
  v_turnover bigint;
begin
  if not public.has_perm(p_business_id, 'settings.manage') then
    raise exception 'Only the owner can change the GST registration' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = p_business_id for update;
  if v_business.gst_scheme <> 'composition' then
    raise exception 'This business is not under the composition scheme';
  end if;
  if v_prefix !~ '^[A-Z0-9]([A-Z0-9-]{0,1}[A-Z0-9])?$' then
    raise exception 'The bill prefix can be 1 to 3 letters or digits (for example INV)';
  end if;
  v_turnover := (public.composition_status(p_business_id, null) ->> 'turnover_paise')::bigint;

  for v_outlet in
    select o.id from public.outlets o where o.business_id = p_business_id order by o.created_at, o.id
  loop
    v_n := v_n + 1;
    v_new_prefix := case when v_n = 1 then v_prefix else v_prefix || v_n::text end;
    if exists (select 1 from public.invoice_series s
               where s.business_id = p_business_id and s.prefix = v_new_prefix and s.financial_year = v_fy) then
      raise exception 'Bills starting % already exist this year. Choose another prefix.', v_new_prefix;
    end if;
    select * into v_old from public.invoice_series s
    where s.business_id = p_business_id and s.outlet_id = v_outlet.id and s.document_type = 'invoice'
      and s.financial_year = v_fy and s.pos_device_id is null and s.is_active
    for update;
    if found then
      update public.invoice_series set is_active = false where id = v_old.id;
    end if;
    insert into public.invoice_series (business_id, outlet_id, document_type, prefix, financial_year, next_number,
                                       number_format, created_by)
    values (p_business_id, v_outlet.id, 'invoice', v_new_prefix, v_fy, 1, v_old.number_format, auth.uid());
    v_series := v_series || jsonb_build_object('outlet_id', v_outlet.id, 'prefix', v_new_prefix, 'old_prefix', v_old.prefix);
    v_old := null;
  end loop;

  update public.businesses set gst_scheme = 'regular' where id = p_business_id;
  insert into public.gst_scheme_changes (business_id, from_scheme, to_scheme, effective_from, effective_at, invoice_prefix,
                                         turnover_paise, created_by)
  values (p_business_id, 'composition', 'regular', public.ist_today(), now(), v_prefix, v_turnover, auth.uid());
  perform public.write_audit(p_business_id, auth.uid(), 'gst.scheme_switched', 'businesses', p_business_id,
    jsonb_build_object('gst_scheme', 'composition'),
    jsonb_build_object('gst_scheme', 'regular', 'effective_from', public.ist_today(), 'series', v_series, 'turnover_paise', v_turnover));
  return jsonb_build_object('effective_from', public.ist_today(), 'series', v_series);
end;
$$;
revoke execute on function public.switch_to_regular(uuid, text) from public, anon;
grant execute on function public.switch_to_regular(uuid, text) to authenticated;

-- ── The GST pack split at the switch ────────────────────────────────────────
-- gst_return_data: the 20261219120500 body with bills (and their credit notes) made before
-- gst_period_cut left out. Same signature and output; unchanged for every business that
-- never left composition.
create or replace function public.gst_return_data(p_business_id uuid, p_period date, p_gstin text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  -- GSTR-1 Table 5 (B2C large): inter-state bills to unregistered buyers above ₹1,00,000 (from 1 Aug 2024).
  v_b2cl_paise constant bigint := 10000000;
  v_from date;
  v_to date;
  v_business public.businesses;
  v_gstin text;
  v_outlets uuid[];
  v_missing integer;
  v_can_purchases boolean;
  v_itc_flag boolean;
  v_lock public.gst_period_locks;
  v_last public.gst_period_locks;
  v_lock_json jsonb;
  v_result jsonb;
  -- wave 2 (gst): bills made before the business left composition belong to CMP-08, not here.
  v_cut timestamptz := public.gst_period_cut(p_business_id);
begin
  if not public.has_perm(p_business_id, 'reports.view') then
    raise exception 'You are not allowed to view GST returns' using errcode = '42501';
  end if;
  if p_period is null then
    raise exception 'Choose a month';
  end if;
  v_from := date_trunc('month', p_period)::date;
  v_to := (v_from + interval '1 month - 1 day')::date;

  select * into v_business from public.businesses where id = p_business_id;
  v_gstin := coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), v_business.gstin);

  -- Outlets the caller can read. A bill keeps the GSTIN it was issued under, so bills are
  -- matched on that, not on the outlet's GSTIN today.
  select coalesce(array_agg(o.id), '{}') into v_outlets
  from public.outlets o
  where o.business_id = p_business_id and public.can_access_outlet(o.id);
  -- Outlets under this GSTIN that the caller cannot read: their bills are missing from the pack.
  select count(*) into v_missing
  from public.outlets o
  where o.business_id = p_business_id
    and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '')
    and not public.can_access_outlet(o.id);

  v_can_purchases := public.has_perm(p_business_id, 'purchases.view');
  -- The stock feature may add purchase_bill_items.itc_eligible. Until then every purchase line is eligible.
  v_itc_flag := exists (
    select 1 from pg_catalog.pg_attribute a
    where a.attrelid = 'public.purchase_bill_items'::regclass and a.attname = 'itc_eligible' and not a.attisdropped
  );

  select * into v_lock from public.gst_period_locks l
  where l.business_id = p_business_id and l.period = v_from and l.unlocked_at is null;
  select * into v_last from public.gst_period_locks l
  where l.business_id = p_business_id and l.period = v_from
  order by l.created_at desc limit 1;
  v_lock_json := jsonb_build_object(
    'locked', v_lock.id is not null,
    'locked_at', v_lock.created_at,
    'locked_by', (select coalesce(nullif(pr.full_name, ''), pr.email) from public.profiles pr where pr.id = v_lock.created_by),
    'note', v_lock.note,
    'last_snapshot', v_last.snapshot,
    'last_locked_at', v_last.created_at,
    'unlocked_at', v_last.unlocked_at,
    'unlock_reason', v_last.unlock_reason,
    'current_snapshot', public.gst_period_snapshot(p_business_id, v_from)
  );

  with inv as (
    select i.*,
           case when i.supply_type = 'b2b' and i.customer_gstin is not null then 'b2b'
                when i.is_inter_state and i.total_paise > v_b2cl_paise then 'b2cl'
                else 'b2cs' end as section
    from public.sales_invoices i
    where i.business_id = p_business_id
      and i.invoice_date between v_from and v_to
      and coalesce(i.seller_gstin, '') = coalesce(v_gstin, '')
      and i.outlet_id = any (v_outlets)
      and (v_cut is null or i.created_at >= v_cut)
  ),
  posted as (
    select * from inv where status = 'posted'
  ),
  lines as (
    select p.id as invoice_id, p.section, p.place_of_supply_state as pos, p.is_inter_state as inter,
           it.hsn_code, it.description, it.quantity, it.unit_code, it.gst_rate,
           it.taxable_paise, it.igst_paise, it.cgst_paise, it.sgst_paise, it.cess_paise
    from posted p
    join public.sales_invoice_items it on it.invoice_id = p.id
    -- wave 1: food on which the app pays GST u/s 9(5) is in Table 14 (below), not here; the
    -- purchase-value line of a margin-scheme sale is not a supply value (Rule 32(5)).
    where not coalesce(it.tax_by_operator, false)
      and not exists (select 1 from public.margin_sales ms where ms.cost_item_id = it.id)
  ),
  big_rates as (
    select l.invoice_id, l.gst_rate,
           sum(l.taxable_paise)::bigint as taxable_paise, sum(l.igst_paise)::bigint as igst_paise,
           sum(l.cgst_paise)::bigint as cgst_paise, sum(l.sgst_paise)::bigint as sgst_paise,
           sum(l.cess_paise)::bigint as cess_paise
    from lines l
    where l.section in ('b2b', 'b2cl')
    group by l.invoice_id, l.gst_rate
  ),
  big as (
    select p.id, p.section, p.invoice_number, p.invoice_date, p.document_type, p.customer_gstin, p.customer_name,
           p.place_of_supply_state, p.is_inter_state, p.reverse_charge, p.total_paise,
           coalesce((
             select jsonb_agg(jsonb_build_object(
                      'gst_rate', r.gst_rate, 'taxable_paise', r.taxable_paise, 'igst_paise', r.igst_paise,
                      'cgst_paise', r.cgst_paise, 'sgst_paise', r.sgst_paise, 'cess_paise', r.cess_paise)
                    order by r.gst_rate)
             from big_rates r where r.invoice_id = p.id
           ), '[]'::jsonb) as rates
    from posted p
    where p.section in ('b2b', 'b2cl')
  ),
  small as (
    select l.pos as place_of_supply_state, l.inter as is_inter_state, l.gst_rate,
           count(distinct l.invoice_id)::int as invoice_count,
           sum(l.taxable_paise)::bigint as taxable_paise, sum(l.igst_paise)::bigint as igst_paise,
           sum(l.cgst_paise)::bigint as cgst_paise, sum(l.sgst_paise)::bigint as sgst_paise,
           sum(l.cess_paise)::bigint as cess_paise
    from lines l
    where l.section = 'b2cs'
    group by l.pos, l.inter, l.gst_rate
  ),
  notes as (
    select c.id, c.credit_note_number, c.credit_note_date, c.series_id, c.reason, c.total_paise,
           c.taxable_paise, c.igst_paise, c.cgst_paise, c.sgst_paise, c.cess_paise,
           i.id as invoice_id, i.invoice_number, i.invoice_date, i.supply_type as invoice_supply_type,
           i.customer_gstin, i.customer_name, i.place_of_supply_state, i.is_inter_state,
           i.total_paise as invoice_total_paise,
           case when i.supply_type = 'b2b' and i.customer_gstin is not null then 'b2b'
                when i.is_inter_state and i.total_paise > v_b2cl_paise then 'b2cl'
                else 'b2cs' end as invoice_section
    from public.credit_notes c
    join public.sales_invoices i on i.id = c.invoice_id
    where c.business_id = p_business_id
      and c.credit_note_date between v_from and v_to
      and coalesce(c.seller_gstin, '') = coalesce(v_gstin, '')
      and c.outlet_id = any (v_outlets)
      and (v_cut is null or i.created_at >= v_cut)
  ),
  note_lines as (
    select n.id as note_id, n.invoice_section, ci.hsn_code, ci.description, ci.quantity, ci.unit_code, ci.gst_rate,
           ci.taxable_paise, ci.igst_paise, ci.cgst_paise, ci.sgst_paise, ci.cess_paise
    from notes n
    join public.credit_note_items ci on ci.credit_note_id = n.id
    join public.sales_invoice_items oi on oi.id = ci.invoice_item_id
    where not coalesce(oi.tax_by_operator, false)
      and not exists (select 1 from public.margin_sales ms where ms.cost_item_id = oi.id)
  ),
  note_rates as (
    select nl.note_id, nl.gst_rate,
           sum(nl.taxable_paise)::bigint as taxable_paise, sum(nl.igst_paise)::bigint as igst_paise,
           sum(nl.cgst_paise)::bigint as cgst_paise, sum(nl.sgst_paise)::bigint as sgst_paise,
           sum(nl.cess_paise)::bigint as cess_paise
    from note_lines nl
    group by nl.note_id, nl.gst_rate
  ),
  hsn as (
    select case when x.section = 'b2b' then 'b2b' else 'b2c' end as section,
           coalesce(x.hsn_code, '') as hsn_code, x.unit_code, x.gst_rate,
           sum(x.sign * x.quantity) as quantity,
           sum(x.sign * x.taxable_paise)::bigint as taxable_paise, sum(x.sign * x.igst_paise)::bigint as igst_paise,
           sum(x.sign * x.cgst_paise)::bigint as cgst_paise, sum(x.sign * x.sgst_paise)::bigint as sgst_paise,
           sum(x.sign * x.cess_paise)::bigint as cess_paise,
           mode() within group (order by x.description) as description
    from (
      select 1 as sign, l.section, l.hsn_code, l.unit_code, l.gst_rate, l.quantity, l.description,
             l.taxable_paise, l.igst_paise, l.cgst_paise, l.sgst_paise, l.cess_paise
      from lines l
      union all
      select -1, nl.invoice_section, nl.hsn_code, nl.unit_code, nl.gst_rate, nl.quantity, nl.description,
             nl.taxable_paise, nl.igst_paise, nl.cgst_paise, nl.sgst_paise, nl.cess_paise
      from note_lines nl
    ) x
    group by 1, 2, 3, 4
  ),
  inv_seq as (
    select i.series_id, i.status, i.invoice_number as number,
           public.series_sequence_of(s.number_format, s.prefix, s.financial_year, i.invoice_number) as seq
    from inv i join public.invoice_series s on s.id = i.series_id
  ),
  note_seq as (
    select n.series_id, 'posted'::text as status, n.credit_note_number as number,
           public.series_sequence_of(s.number_format, s.prefix, s.financial_year, n.credit_note_number) as seq
    from notes n join public.invoice_series s on s.id = n.series_id
  ),
  docs as (
    select d.kind, d.series_id, s.prefix, s.pos_device_id is not null as device,
           count(*)::int as count,
           count(*) filter (where d.status = 'cancelled')::int as cancelled_count,
           min(d.seq) as min_seq, max(d.seq) as max_seq,
           count(*) filter (where d.seq is null)::int as unparsed_count,
           (array_agg(d.number order by d.seq asc nulls last, d.number asc))[1] as first_number,
           (array_agg(d.number order by d.seq desc nulls last, d.number desc))[1] as last_number
    from (
      select 'invoice'::text as kind, * from inv_seq
      union all
      select 'credit_note'::text, * from note_seq
    ) d
    join public.invoice_series s on s.id = d.series_id
    group by d.kind, d.series_id, s.prefix, s.pos_device_id
  ),
  pur as (
    select b.id, b.is_inter_state, b.taxable_paise, b.igst_paise, b.cgst_paise, b.sgst_paise, b.cess_paise,
           v.gstin as vendor_gstin
    from public.purchase_bills b
    join public.outlets o on o.id = b.outlet_id
    left join public.vendors v on v.id = b.vendor_id
    where v_can_purchases
      and b.business_id = p_business_id
      and b.status = 'posted'
      and b.vendor_invoice_date between v_from and v_to
      and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '')
      and b.outlet_id = any (v_outlets)
  ),
  pur_lines as (
    select b.is_inter_state, b.vendor_gstin, pl.taxable_paise, pl.igst_paise, pl.cgst_paise, pl.sgst_paise, pl.cess_paise,
           coalesce((to_jsonb(pl) ->> 'itc_eligible')::boolean, true) as eligible
    from pur b
    join public.purchase_bill_items pl on pl.purchase_bill_id = b.id
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', v_from, 'to', v_to),
    'business', jsonb_build_object(
      'legal_name', v_business.legal_name, 'trade_name', v_business.trade_name,
      'gst_scheme', v_business.gst_scheme, 'state_code', v_business.state_code,
      'hsn_digits', v_business.hsn_digits, 'gstin', v_business.gstin),
    'gstin', v_gstin,
    'gstins', coalesce((
      select jsonb_agg(g order by g) from (
        select v_business.gstin as g
        union
        select o.gstin from public.outlets o where o.business_id = p_business_id and o.gstin is not null
      ) x where g is not null), '[]'::jsonb),
    'outlets_missing', v_missing,
    'b2cl_threshold_paise', v_b2cl_paise,
    'counts', jsonb_build_object(
      'invoices', (select count(*) from posted),
      'cancelled', (select count(*) from inv where status = 'cancelled'),
      'credit_notes', (select count(*) from notes),
      'b2c_with_gstin', (select count(*) from posted where supply_type = 'b2c' and customer_gstin is not null),
      'lines_without_hsn', (select count(*) from lines where coalesce(hsn_code, '') = '')),
    'big', coalesce((select jsonb_agg(to_jsonb(b) order by b.invoice_date, b.invoice_number) from big b), '[]'::jsonb),
    'small', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.place_of_supply_state, s.is_inter_state, s.gst_rate) from small s
    ), '[]'::jsonb),
    'notes', coalesce((
      select jsonb_agg(to_jsonb(n) || jsonb_build_object('rates', coalesce((
               select jsonb_agg(jsonb_build_object(
                        'gst_rate', r.gst_rate, 'taxable_paise', r.taxable_paise, 'igst_paise', r.igst_paise,
                        'cgst_paise', r.cgst_paise, 'sgst_paise', r.sgst_paise, 'cess_paise', r.cess_paise)
                      order by r.gst_rate)
               from note_rates r where r.note_id = n.id), '[]'::jsonb))
             order by n.credit_note_date, n.credit_note_number)
      from notes n
    ), '[]'::jsonb),
    'hsn', coalesce((
      select jsonb_agg(to_jsonb(h) order by h.section, h.hsn_code, h.gst_rate, h.unit_code) from hsn h
    ), '[]'::jsonb),
    'docs', coalesce((
      select jsonb_agg(to_jsonb(d) order by d.kind desc, d.prefix) from docs d
    ), '[]'::jsonb),
    'purchases', case when v_can_purchases then (
      select jsonb_build_object(
        'bills', (select count(*) from pur),
        'taxable_paise', (select coalesce(sum(taxable_paise), 0) from pur),
        'itc', jsonb_build_object(
          'igst_paise', coalesce(sum(pl.igst_paise), 0), 'cgst_paise', coalesce(sum(pl.cgst_paise), 0),
          'sgst_paise', coalesce(sum(pl.sgst_paise), 0), 'cess_paise', coalesce(sum(pl.cess_paise), 0)),
        'ineligible', jsonb_build_object(
          'igst_paise', coalesce(sum(pl.igst_paise) filter (where not pl.eligible), 0),
          'cgst_paise', coalesce(sum(pl.cgst_paise) filter (where not pl.eligible), 0),
          'sgst_paise', coalesce(sum(pl.sgst_paise) filter (where not pl.eligible), 0),
          'cess_paise', coalesce(sum(pl.cess_paise) filter (where not pl.eligible), 0)),
        'zero_tax_inter_paise', coalesce(sum(pl.taxable_paise) filter (
          where pl.is_inter_state and pl.igst_paise + pl.cgst_paise + pl.sgst_paise + pl.cess_paise = 0), 0),
        'zero_tax_intra_paise', coalesce(sum(pl.taxable_paise) filter (
          where not pl.is_inter_state and pl.igst_paise + pl.cgst_paise + pl.sgst_paise + pl.cess_paise = 0), 0),
        'tax_without_gstin_bills', (
          select count(*) from pur
          where vendor_gstin is null and igst_paise + cgst_paise + sgst_paise + cess_paise > 0),
        'itc_flag_present', v_itc_flag)
      from pur_lines pl
    ) else null end,
    'advances', coalesce((
      select jsonb_agg(to_jsonb(a)) from public.gst_advances_for_period(p_business_id, v_gstin, v_from, v_to) a
    ), '[]'::jsonb),
    'advance_docs', coalesce((
      select jsonb_agg(to_jsonb(a)) from public.gst_advance_documents(p_business_id, v_gstin, v_from, v_to) a
    ), '[]'::jsonb),
    -- No sales channel through an e-commerce operator exists yet (Table 14 stays empty).
    -- Table 14(b) / 3B 3.1.1(ii): restaurant service through an e-commerce operator who pays the
    -- GST u/s 9(5), by the operator's GSTIN, net of credit notes on those lines.
    'eco', coalesce((
      select jsonb_agg(jsonb_build_object('operator_gstin', e.gstin, 'operator_name', e.name, 'value_paise', e.value)
                       order by e.gstin)
      from (
        select coalesce(x.gstin, '') as gstin, max(x.name) as name, sum(x.value)::bigint as value
        from (
          select p.operator_gstin as gstin, p.operator_name as name, it.taxable_paise as value
          from posted p
          join public.sales_invoice_items it on it.invoice_id = p.id
          where it.tax_by_operator
          union all
          select i.operator_gstin, i.operator_name, -ci.taxable_paise
          from notes n
          join public.sales_invoices i on i.id = n.invoice_id
          join public.credit_note_items ci on ci.credit_note_id = n.id
          join public.sales_invoice_items oi on oi.id = ci.invoice_item_id
          where oi.tax_by_operator
        ) x
        group by 1
      ) e
      where e.value <> 0), '[]'::jsonb),
    'lock', v_lock_json
  ) into v_result;

  return v_result;
end;
$$;

revoke execute on function public.gst_return_data(uuid, date, text) from public, anon, authenticated;
grant execute on function public.gst_return_data(uuid, date, text) to authenticated;
