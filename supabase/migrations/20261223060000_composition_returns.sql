-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 3 (composition): CMP-08 and ITC-01 worked out from the data (D28)
-- ════════════════════════════════════════════════════════════════════════════
-- A composition dealer pays CMP-08 every quarter and, on leaving the scheme, claims the GST
-- paid on the stock it holds (ITC-01, section 18(1)(c)). Both are now worked out here; the
-- app (lib/gst/cmp08.ts, lib/gst/itc01.ts) applies the rates, the one-year rule, the capital
-- goods cut of 5 points a quarter and the due dates, and prints the portal layout.
--   * composition_quarter_inputs: per quarter, what Sethly cannot see: sales made before the
--     shop used Sethly, inward supplies on reverse charge, the payment date and interest.
--   * composition_itc01_lines: purchase bills from before Sethly for stock (or capital goods)
--     held on the day of the switch.
--   * composition_cmp08_data(business, month): the quarter's composition sales from the bills
--     (made before the switch), less credit notes on those bills, plus the inputs above.
--   * composition_itc01_data(business): stock held when the business left composition (or now,
--     while still composition), matched to the latest purchase bills first (first in, first
--     out), each bill's GST shared by quantity; the stock no bill in Sethly covers; the lines
--     typed above.
--   * composition_status: re-created, same signature and output. "until" of the composition
--     part is the switch day itself when bills of supply were made that day before the switch
--     (it said the day before), and "until_at" is the switch moment.
--   * A composition-period bill of supply cannot be re-issued after the switch (it would come
--     out in the new tax-invoice series, dated after the switch): trigger on sales_invoices.
-- Additive: two tables (RLS), five new functions, one re-created function, one trigger.

-- ── Per quarter: what the bills do not show ─────────────────────────────────
create table if not exists public.composition_quarter_inputs (
  business_id           uuid not null references public.businesses (id) on delete cascade,
  quarter_start         date not null,
  before_taxable_paise  bigint not null default 0,
  before_exempt_paise   bigint not null default 0,
  rcm_value_paise       bigint not null default 0,
  rcm_igst_paise        bigint not null default 0,
  rcm_cgst_paise        bigint not null default 0,
  rcm_sgst_paise        bigint not null default 0,
  rcm_cess_paise        bigint not null default 0,
  paid_on               date,
  interest_paise        bigint,
  updated_by            uuid references auth.users (id) on delete set null,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  primary key (business_id, quarter_start),
  constraint composition_quarter_inputs_quarter_check check (quarter_start = date_trunc('quarter', quarter_start)::date),
  constraint composition_quarter_inputs_amounts_check check (
    before_taxable_paise >= 0 and before_exempt_paise >= 0 and rcm_value_paise >= 0 and rcm_igst_paise >= 0
    and rcm_cgst_paise >= 0 and rcm_sgst_paise >= 0 and rcm_cess_paise >= 0
    and (interest_paise is null or interest_paise >= 0))
);
alter table public.composition_quarter_inputs enable row level security;
drop policy if exists composition_quarter_inputs_select on public.composition_quarter_inputs;
create policy composition_quarter_inputs_select on public.composition_quarter_inputs for select to authenticated
  using (public.has_perm(business_id, 'reports.view') or public.has_perm(business_id, 'settings.manage'));
revoke all on public.composition_quarter_inputs from anon, authenticated;
grant select on public.composition_quarter_inputs to authenticated;

-- ── ITC-01: purchase bills from before Sethly ───────────────────────────────
create table if not exists public.composition_itc01_lines (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  kind            text not null default 'input' check (kind in ('input', 'finished', 'capital')),
  supplier_gstin  text check (supplier_gstin is null or supplier_gstin ~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$'),
  supplier_name   text check (supplier_name is null or length(supplier_name) <= 120),
  invoice_number  text not null check (length(trim(invoice_number)) between 1 and 30),
  invoice_date    date not null,
  description     text not null check (length(trim(description)) between 1 and 200),
  product_id      uuid references public.products (id) on delete set null,
  quantity        numeric(14,3) check (quantity is null or quantity > 0),
  unit_code       text references public.units (code),
  taxable_paise   bigint not null check (taxable_paise >= 0),
  gst_rate        numeric(5,2) not null default 0 check (gst_rate >= 0 and gst_rate <= 100),
  igst_paise      bigint not null default 0 check (igst_paise >= 0),
  cgst_paise      bigint not null default 0 check (cgst_paise >= 0),
  sgst_paise      bigint not null default 0 check (sgst_paise >= 0),
  cess_paise      bigint not null default 0 check (cess_paise >= 0),
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now()
);
create index if not exists composition_itc01_lines_business_idx on public.composition_itc01_lines (business_id, invoice_date);
create index if not exists composition_itc01_lines_product_idx on public.composition_itc01_lines (product_id);
alter table public.composition_itc01_lines enable row level security;
drop policy if exists composition_itc01_lines_select on public.composition_itc01_lines;
create policy composition_itc01_lines_select on public.composition_itc01_lines for select to authenticated
  using (public.has_perm(business_id, 'settings.manage')
         or (public.has_perm(business_id, 'reports.view') and public.has_perm(business_id, 'purchases.view')));
revoke all on public.composition_itc01_lines from anon, authenticated;
grant select on public.composition_itc01_lines to authenticated;

-- ── Who may type these figures: the owner, the accountant, whoever enters purchases ─
create or replace function public.composition_can_edit(p_business_id uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select public.has_perm(p_business_id, 'settings.manage') or public.has_perm(p_business_id, 'reports.export')
      or public.has_perm(p_business_id, 'purchases.create');
$$;
revoke execute on function public.composition_can_edit(uuid) from public, anon, authenticated;

-- ── The last switch from composition to regular (null if none) ──────────────
create or replace function public.composition_last_switch(p_business_id uuid)
returns public.gst_scheme_changes
language sql
stable
security definer
set search_path = ''
as $$
  select c.* from public.gst_scheme_changes c
  where c.business_id = p_business_id and c.from_scheme = 'composition' and c.to_scheme = 'regular'
  order by c.effective_at desc limit 1;
$$;
revoke execute on function public.composition_last_switch(uuid) from public, anon, authenticated;

-- ── CMP-08 figures for the quarter of p_period ──────────────────────────────
-- Null when the business was not under composition in that quarter.
create or replace function public.composition_cmp08_data(p_business_id uuid, p_period date default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_business public.businesses;
  v_change public.gst_scheme_changes;
  v_q_from date;
  v_q_to date;
  v_cut timestamptz;
  v_until date;
  v_inputs public.composition_quarter_inputs;
  v_bills jsonb;
  v_notes jsonb;
begin
  if not (public.has_perm(p_business_id, 'reports.view') or public.has_perm(p_business_id, 'settings.manage')) then
    raise exception 'You are not allowed to see the composition return' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = p_business_id;
  if not found then
    return null;
  end if;
  v_q_from := date_trunc('quarter', coalesce(p_period, public.ist_today()))::date;
  v_q_to := (v_q_from + interval '3 months - 1 day')::date;
  v_change := public.composition_last_switch(p_business_id);

  if v_change.id is not null and v_change.effective_from >= v_q_from then
    -- Left composition in this quarter (bills before the switch count) or later (the whole quarter counts).
    v_cut := case when v_change.effective_from <= v_q_to then v_change.effective_at end;
  elsif v_business.gst_scheme <> 'composition' then
    return null;
  end if;

  if v_cut is not null then
    v_until := case when exists (
                      select 1 from public.sales_invoices s
                      where s.business_id = p_business_id and s.status = 'posted'
                        and s.invoice_date = v_change.effective_from and s.created_at < v_cut)
                    then v_change.effective_from else v_change.effective_from - 1 end;
    if v_until < v_q_from then
      return null;
    end if;
  else
    v_until := v_q_to;
  end if;

  -- Bills of supply in the quarter. A line is taxable goods when its own rate or its product's rate is above 0.
  select jsonb_build_object(
           'count', count(distinct s.id),
           'taxable_paise', coalesce(sum(i.taxable_paise) filter (where greatest(coalesce(i.gst_rate, 0), coalesce(p.gst_rate, 0)) > 0), 0),
           'exempt_paise', coalesce(sum(i.taxable_paise) filter (where greatest(coalesce(i.gst_rate, 0), coalesce(p.gst_rate, 0)) = 0), 0))
  into v_bills
  from public.sales_invoices s
  join public.sales_invoice_items i on i.invoice_id = s.id
  left join public.products p on p.id = i.product_id
  where s.business_id = p_business_id and s.status = 'posted'
    and s.invoice_date between v_q_from and v_q_to
    and (v_cut is null or s.created_at < v_cut);

  -- Returns in the quarter against bills made under composition.
  select jsonb_build_object(
           'count', count(distinct n.id),
           'taxable_paise', coalesce(sum(ci.taxable_paise) filter (where greatest(coalesce(oi.gst_rate, 0), coalesce(p.gst_rate, 0)) > 0), 0),
           'exempt_paise', coalesce(sum(ci.taxable_paise) filter (where greatest(coalesce(oi.gst_rate, 0), coalesce(p.gst_rate, 0)) = 0), 0))
  into v_notes
  from public.credit_notes n
  join public.sales_invoices s on s.id = n.invoice_id
  join public.credit_note_items ci on ci.credit_note_id = n.id
  left join public.sales_invoice_items oi on oi.id = ci.invoice_item_id
  left join public.products p on p.id = oi.product_id
  where n.business_id = p_business_id
    and n.credit_note_date between v_q_from and v_q_to
    and s.document_type = 'bill_of_supply'
    and (v_change.id is null or s.created_at < v_change.effective_at or v_business.gst_scheme = 'composition');

  select * into v_inputs from public.composition_quarter_inputs q
  where q.business_id = p_business_id and q.quarter_start = v_q_from;

  return jsonb_build_object(
    'quarter_from', v_q_from,
    'quarter_to', v_q_to,
    'until', v_until,
    'cut_at', v_cut,
    'switched', v_cut is not null,
    'scheme', v_business.gst_scheme,
    'kind', v_business.composition_kind,
    'rate', case v_business.composition_kind when 'restaurant' then 5 when 'services' then 6 else 1 end,
    'gstin', v_business.gstin,
    'legal_name', v_business.legal_name,
    'trade_name', v_business.trade_name,
    'state_code', v_business.state_code,
    'bills', v_bills,
    'notes', v_notes,
    'inputs', case when v_inputs.business_id is null then null else jsonb_build_object(
      'before_taxable_paise', v_inputs.before_taxable_paise, 'before_exempt_paise', v_inputs.before_exempt_paise,
      'rcm_value_paise', v_inputs.rcm_value_paise, 'rcm_igst_paise', v_inputs.rcm_igst_paise,
      'rcm_cgst_paise', v_inputs.rcm_cgst_paise, 'rcm_sgst_paise', v_inputs.rcm_sgst_paise,
      'rcm_cess_paise', v_inputs.rcm_cess_paise, 'paid_on', v_inputs.paid_on, 'interest_paise', v_inputs.interest_paise,
      'updated_at', v_inputs.updated_at) end,
    'today', public.ist_today());
end;
$$;
revoke execute on function public.composition_cmp08_data(uuid, date) from public, anon;
grant execute on function public.composition_cmp08_data(uuid, date) to authenticated;

-- ── Save a quarter's inputs (only the keys sent change) ─────────────────────
create or replace function public.save_composition_quarter(p_business_id uuid, p_quarter date, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_q date := date_trunc('quarter', p_quarter)::date;
  v_row public.composition_quarter_inputs;
  v_key text;
  v_val numeric;
begin
  if p_business_id is null or not public.composition_can_edit(p_business_id) then
    raise exception 'You are not allowed to change the composition return' using errcode = '42501';
  end if;
  if p_quarter is null or v_q < date '2017-07-01' or v_q > public.ist_today() then
    raise exception 'Choose a quarter that has started';
  end if;
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to save';
  end if;
  foreach v_key in array array['before_taxable_paise', 'before_exempt_paise', 'rcm_value_paise', 'rcm_igst_paise',
                                'rcm_cgst_paise', 'rcm_sgst_paise', 'rcm_cess_paise', 'interest_paise'] loop
    if p ? v_key and jsonb_typeof(p -> v_key) <> 'null' then
      if jsonb_typeof(p -> v_key) <> 'number' then
        raise exception 'Enter amounts in rupees';
      end if;
      v_val := (p ->> v_key)::numeric;
      if v_val < 0 or v_val > 100000000000000 or v_val <> trunc(v_val) then
        raise exception 'Enter amounts in rupees';
      end if;
    elsif p ? v_key and v_key <> 'interest_paise' then
      raise exception 'Enter amounts in rupees';
    end if;
  end loop;
  if p ? 'paid_on' and jsonb_typeof(p -> 'paid_on') <> 'null'
     and ((p ->> 'paid_on') !~ '^\d{4}-\d{2}-\d{2}$' or (p ->> 'paid_on')::date > public.ist_today()
          or (p ->> 'paid_on')::date < v_q) then
    raise exception 'The payment date must be in or after the quarter and not in the future';
  end if;

  select * into v_row from public.composition_quarter_inputs q
  where q.business_id = p_business_id and q.quarter_start = v_q for update;
  if not found then
    v_row := jsonb_populate_record(null::public.composition_quarter_inputs, jsonb_build_object(
      'business_id', p_business_id, 'quarter_start', v_q, 'before_taxable_paise', 0, 'before_exempt_paise', 0,
      'rcm_value_paise', 0, 'rcm_igst_paise', 0, 'rcm_cgst_paise', 0, 'rcm_sgst_paise', 0, 'rcm_cess_paise', 0));
  end if;
  v_row := jsonb_populate_record(v_row, p - 'business_id' - 'quarter_start' - 'updated_by' - 'created_at' - 'updated_at');
  insert into public.composition_quarter_inputs as t (business_id, quarter_start, before_taxable_paise, before_exempt_paise,
    rcm_value_paise, rcm_igst_paise, rcm_cgst_paise, rcm_sgst_paise, rcm_cess_paise, paid_on, interest_paise, updated_by, updated_at)
  values (p_business_id, v_q, coalesce(v_row.before_taxable_paise, 0), coalesce(v_row.before_exempt_paise, 0),
    coalesce(v_row.rcm_value_paise, 0), coalesce(v_row.rcm_igst_paise, 0), coalesce(v_row.rcm_cgst_paise, 0),
    coalesce(v_row.rcm_sgst_paise, 0), coalesce(v_row.rcm_cess_paise, 0), v_row.paid_on, v_row.interest_paise, auth.uid(), now())
  on conflict (business_id, quarter_start) do update set
    before_taxable_paise = excluded.before_taxable_paise, before_exempt_paise = excluded.before_exempt_paise,
    rcm_value_paise = excluded.rcm_value_paise, rcm_igst_paise = excluded.rcm_igst_paise,
    rcm_cgst_paise = excluded.rcm_cgst_paise, rcm_sgst_paise = excluded.rcm_sgst_paise,
    rcm_cess_paise = excluded.rcm_cess_paise, paid_on = excluded.paid_on, interest_paise = excluded.interest_paise,
    updated_by = excluded.updated_by, updated_at = excluded.updated_at
  returning * into v_row;
  perform public.write_audit(p_business_id, auth.uid(), 'gst.cmp08_inputs', 'composition_quarter_inputs', null, null,
    to_jsonb(v_row) - 'updated_by' - 'created_at' - 'updated_at');
  return to_jsonb(v_row) - 'updated_by';
end;
$$;
revoke execute on function public.save_composition_quarter(uuid, date, jsonb) from public, anon;
grant execute on function public.save_composition_quarter(uuid, date, jsonb) to authenticated;

-- ── ITC-01: stock held at the switch, matched to purchase bills ─────────────
-- Null for a business that is not and never was under composition. While still under
-- composition it shows the stock held now (what the claim would be if it switched today).
create or replace function public.composition_itc01_data(p_business_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_business public.businesses;
  v_change public.gst_scheme_changes;
  v_at timestamptz;
  v_from date;
  v_result jsonb;
begin
  if not (public.has_perm(p_business_id, 'settings.manage')
          or (public.has_perm(p_business_id, 'reports.view') and public.has_perm(p_business_id, 'purchases.view'))) then
    raise exception 'You are not allowed to see the GST on your stock' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = p_business_id;
  if not found then
    return null;
  end if;
  v_change := public.composition_last_switch(p_business_id);
  if v_change.id is null and v_business.gst_scheme <> 'composition' then
    return null;
  end if;
  v_at := coalesce(v_change.effective_at, now());
  v_from := coalesce(v_change.effective_from, public.ist_today());

  with hand as (
    -- Stock of each product, all outlets, at the moment of the switch.
    select m.product_id, sum(m.quantity_delta) as qty
    from public.stock_movements m
    where m.business_id = p_business_id and m.created_at < v_at
    group by m.product_id
    having sum(m.quantity_delta) > 0
  ),
  pl as (
    -- Posted purchase lines of those products, in the product's own unit, net of returns and rate credits.
    select i.id, i.product_id, i.line_no, b.id as bill_id, b.vendor_invoice_number as invoice_number,
           b.vendor_invoice_date as invoice_date, b.posted_at, v.gstin as supplier_gstin, v.name as supplier_name,
           i.description, i.hsn_code, i.gst_rate, i.itc_eligible,
           (i.quantity - i.short_quantity + i.free_quantity - coalesce(r.qty, 0)) * coalesce(i.unit_factor, 1) as units,
           greatest(i.taxable_paise * (i.quantity - i.short_quantity) / i.quantity - coalesce(r.taxable, 0), 0) as value,
           greatest(i.igst_paise * (i.quantity - i.short_quantity) / i.quantity - coalesce(r.igst, 0), 0) as igst,
           greatest(i.cgst_paise * (i.quantity - i.short_quantity) / i.quantity - coalesce(r.cgst, 0), 0) as cgst,
           greatest(i.sgst_paise * (i.quantity - i.short_quantity) / i.quantity - coalesce(r.sgst, 0), 0) as sgst,
           greatest(i.cess_paise * (i.quantity - i.short_quantity) / i.quantity - coalesce(r.cess, 0), 0) as cess
    from public.purchase_bill_items i
    join public.purchase_bills b on b.id = i.purchase_bill_id
    join hand h on h.product_id = i.product_id
    left join public.vendors v on v.id = b.vendor_id
    left join lateral (
      select sum(ri.quantity) filter (where rt.kind = 'return') as qty,
             sum(ri.taxable_paise) as taxable, sum(ri.igst_paise) as igst, sum(ri.cgst_paise) as cgst,
             sum(ri.sgst_paise) as sgst, sum(ri.cess_paise) as cess
      from public.purchase_return_items ri
      join public.purchase_returns rt on rt.id = ri.return_id
      where ri.purchase_bill_item_id = i.id and rt.status = 'posted' and rt.kind in ('return', 'rate')
        and rt.created_at < v_at
    ) r on true
    where b.business_id = p_business_id and b.status = 'posted' and b.posted_at < v_at
  ),
  ranked as (
    -- What is on the shelf came from the latest bills (first in, first out).
    select pl.*, h.qty as on_hand,
           sum(pl.units) over (partition by pl.product_id
                               order by pl.invoice_date desc, pl.posted_at desc, pl.line_no desc, pl.id
                               rows between unbounded preceding and current row) as upto
    from pl
    join hand h on h.product_id = pl.product_id
    where pl.units > 0
  ),
  taken as (
    select r.*, greatest(least(r.units, r.on_hand - (r.upto - r.units)), 0) as take
    from ranked r
  ),
  used as (
    select t.product_id, sum(t.take) as qty from taken t group by t.product_id
  )
  select jsonb_build_object(
    'business', jsonb_build_object('legal_name', v_business.legal_name, 'trade_name', v_business.trade_name,
                                   'gstin', v_business.gstin, 'state_code', v_business.state_code),
    'scheme', v_business.gst_scheme,
    'switched', v_change.id is not null,
    'effective_from', v_from,
    'effective_at', v_at,
    'stock_day', v_from - 1,
    'claim_by', v_from + 30,
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', t.id, 'bill_id', t.bill_id, 'product_id', t.product_id, 'product_name', p.name,
               'unit_code', p.unit_code, 'hsn_code', coalesce(nullif(t.hsn_code, ''), p.hsn_code),
               'supplier_gstin', t.supplier_gstin, 'supplier_name', t.supplier_name,
               'invoice_number', t.invoice_number, 'invoice_date', t.invoice_date, 'description', t.description,
               'gst_rate', t.gst_rate, 'itc_eligible', t.itc_eligible, 'quantity', t.take, 'bought', t.units,
               'value_paise', round(t.value * t.take / t.units)::bigint,
               'igst_paise', round(t.igst * t.take / t.units)::bigint,
               'cgst_paise', round(t.cgst * t.take / t.units)::bigint,
               'sgst_paise', round(t.sgst * t.take / t.units)::bigint,
               'cess_paise', round(t.cess * t.take / t.units)::bigint)
             order by p.name, t.invoice_date desc, t.line_no)
      from taken t
      join public.products p on p.id = t.product_id
      where t.take > 0), '[]'::jsonb),
    'manual', coalesce((
      select jsonb_agg(to_jsonb(l) - 'business_id' - 'created_by' order by l.invoice_date, l.created_at)
      from public.composition_itc01_lines l
      where l.business_id = p_business_id), '[]'::jsonb),
    'uncovered', coalesce((
      select jsonb_agg(jsonb_build_object(
               'product_id', h.product_id, 'product_name', p.name, 'unit_code', p.unit_code, 'hsn_code', p.hsn_code,
               'gst_rate', p.gst_rate, 'on_hand', h.qty, 'quantity', h.qty - coalesce(u.qty, 0))
             order by p.name)
      from hand h
      join public.products p on p.id = h.product_id
      left join used u on u.product_id = h.product_id
      where h.qty - coalesce(u.qty, 0) > 0 and coalesce(p.gst_rate, 0) > 0), '[]'::jsonb)
  ) into v_result;
  return v_result;
end;
$$;
revoke execute on function public.composition_itc01_data(uuid) from public, anon;
grant execute on function public.composition_itc01_data(uuid) to authenticated;

-- ── ITC-01: add, change or remove a purchase bill from before Sethly ────────
create or replace function public.save_itc01_line(p_business_id uuid, p jsonb)
returns uuid
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_id uuid := nullif(p ->> 'id', '')::uuid;
  v_change public.gst_scheme_changes;
  v_last date;
  v_date date;
  v_product uuid := nullif(p ->> 'product_id', '')::uuid;
  v_gstin text := nullif(upper(regexp_replace(coalesce(p ->> 'supplier_gstin', ''), '\s', '', 'g')), '');
  v_key text;
  v_val numeric;
  v_row public.composition_itc01_lines;
begin
  if p_business_id is null or not public.composition_can_edit(p_business_id) then
    raise exception 'You are not allowed to change the stock claim' using errcode = '42501';
  end if;
  v_change := public.composition_last_switch(p_business_id);
  if v_change.id is null and not exists (select 1 from public.businesses b where b.id = p_business_id and b.gst_scheme = 'composition') then
    raise exception 'Only a business leaving the composition scheme claims GST on its stock this way';
  end if;
  v_last := coalesce(v_change.effective_from - 1, public.ist_today());
  if (p ->> 'quantity') is not null and (p ->> 'quantity') !~ '^\d{1,10}(\.\d{1,3})?$' then
    raise exception 'Enter the quantity as a number';
  end if;
  if nullif(p ->> 'unit_code', '') is not null and not exists (select 1 from public.units u where u.code = p ->> 'unit_code') then
    raise exception 'Choose a unit from the list';
  end if;
  if (p ->> 'invoice_date') is null or (p ->> 'invoice_date') !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception 'Enter the bill date';
  end if;
  v_date := (p ->> 'invoice_date')::date;
  if v_date > v_last or v_date < date '2017-07-01' then
    raise exception 'The bill must be dated on or before %, the day before the switch', to_char(v_last, 'DD/MM/YYYY');
  end if;
  if v_gstin is not null and v_gstin !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' then
    raise exception 'Check the supplier''s GSTIN: it should look like 29AACCI5555E1Z3';
  end if;
  if v_product is not null and not exists (select 1 from public.products x where x.id = v_product and x.business_id = p_business_id) then
    raise exception 'Product not found';
  end if;
  foreach v_key in array array['taxable_paise', 'igst_paise', 'cgst_paise', 'sgst_paise', 'cess_paise'] loop
    if p ? v_key and jsonb_typeof(p -> v_key) not in ('number', 'null') then
      raise exception 'Enter amounts in rupees';
    end if;
    v_val := coalesce((p ->> v_key)::numeric, 0);
    if v_val < 0 or v_val > 100000000000000 or v_val <> trunc(v_val) then
      raise exception 'Enter amounts in rupees';
    end if;
  end loop;
  if coalesce((p ->> 'igst_paise')::bigint, 0) + coalesce((p ->> 'cgst_paise')::bigint, 0)
     + coalesce((p ->> 'sgst_paise')::bigint, 0) + coalesce((p ->> 'cess_paise')::bigint, 0) <= 0 then
    raise exception 'Enter the GST shown on the bill';
  end if;
  if coalesce((p ->> 'igst_paise')::bigint, 0) > 0
     and coalesce((p ->> 'cgst_paise')::bigint, 0) + coalesce((p ->> 'sgst_paise')::bigint, 0) > 0 then
    raise exception 'A bill has either IGST (from another state) or CGST + SGST, not both';
  end if;

  v_row := jsonb_populate_record(null::public.composition_itc01_lines, jsonb_build_object(
    'kind', coalesce(nullif(p ->> 'kind', ''), 'input'),
    'supplier_gstin', v_gstin,
    'supplier_name', nullif(trim(coalesce(p ->> 'supplier_name', '')), ''),
    'invoice_number', upper(trim(coalesce(p ->> 'invoice_number', ''))),
    'invoice_date', v_date,
    'description', trim(coalesce(p ->> 'description', '')),
    'product_id', v_product,
    'quantity', nullif(nullif(p ->> 'quantity', '')::numeric, 0),
    'unit_code', nullif(p ->> 'unit_code', ''),
    'taxable_paise', coalesce((p ->> 'taxable_paise')::bigint, 0),
    'gst_rate', coalesce(nullif(p ->> 'gst_rate', '')::numeric, 0),
    'igst_paise', coalesce((p ->> 'igst_paise')::bigint, 0),
    'cgst_paise', coalesce((p ->> 'cgst_paise')::bigint, 0),
    'sgst_paise', coalesce((p ->> 'sgst_paise')::bigint, 0),
    'cess_paise', coalesce((p ->> 'cess_paise')::bigint, 0)));
  if v_row.kind not in ('input', 'finished', 'capital') then
    raise exception 'Choose what the bill was for';
  end if;
  if length(v_row.invoice_number) = 0 then
    raise exception 'Enter the bill number';
  end if;
  if length(v_row.description) = 0 then
    raise exception 'Say what was bought';
  end if;

  if v_id is not null then
    update public.composition_itc01_lines set
      kind = v_row.kind, supplier_gstin = v_row.supplier_gstin, supplier_name = v_row.supplier_name,
      invoice_number = v_row.invoice_number, invoice_date = v_row.invoice_date, description = v_row.description,
      product_id = v_row.product_id, quantity = v_row.quantity, unit_code = v_row.unit_code,
      taxable_paise = v_row.taxable_paise, gst_rate = v_row.gst_rate, igst_paise = v_row.igst_paise,
      cgst_paise = v_row.cgst_paise, sgst_paise = v_row.sgst_paise, cess_paise = v_row.cess_paise
    where id = v_id and business_id = p_business_id;
    if not found then
      raise exception 'That bill is not in the list any more';
    end if;
  else
    insert into public.composition_itc01_lines (business_id, kind, supplier_gstin, supplier_name, invoice_number, invoice_date,
      description, product_id, quantity, unit_code, taxable_paise, gst_rate, igst_paise, cgst_paise, sgst_paise, cess_paise, created_by)
    values (p_business_id, v_row.kind, v_row.supplier_gstin, v_row.supplier_name, v_row.invoice_number, v_row.invoice_date,
      v_row.description, v_row.product_id, v_row.quantity, v_row.unit_code, v_row.taxable_paise, v_row.gst_rate,
      v_row.igst_paise, v_row.cgst_paise, v_row.sgst_paise, v_row.cess_paise, auth.uid())
    returning id into v_id;
  end if;
  perform public.write_audit(p_business_id, auth.uid(), 'gst.itc01_line', 'composition_itc01_lines', v_id, null,
    to_jsonb(v_row) - 'id' - 'business_id' - 'created_by' - 'created_at');
  return v_id;
end;
$$;
revoke execute on function public.save_itc01_line(uuid, jsonb) from public, anon;
grant execute on function public.save_itc01_line(uuid, jsonb) to authenticated;

create or replace function public.delete_itc01_line(p_line_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_row public.composition_itc01_lines;
begin
  select * into v_row from public.composition_itc01_lines where id = p_line_id;
  if not found or not public.composition_can_edit(v_row.business_id) then
    raise exception 'You are not allowed to change the stock claim' using errcode = '42501';
  end if;
  delete from public.composition_itc01_lines where id = p_line_id;
  perform public.write_audit(v_row.business_id, auth.uid(), 'gst.itc01_line_removed', 'composition_itc01_lines', p_line_id,
    to_jsonb(v_row) - 'business_id' - 'created_by', null);
end;
$$;
revoke execute on function public.delete_itc01_line(uuid) from public, anon;
grant execute on function public.delete_itc01_line(uuid) to authenticated;

-- ── composition_status: the 20261221010300 body, "until" fixed ──────────────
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
  v_until date;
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

  -- wave 3: the last day under composition is the switch day itself when bills of supply were made that day.
  if v_change.id is not null then
    v_until := case when exists (
                      select 1 from public.sales_invoices s
                      where s.business_id = p_business_id and s.status = 'posted'
                        and s.invoice_date = v_change.effective_from and s.created_at < v_change.effective_at)
                    then v_change.effective_from else v_change.effective_from - 1 end;
  end if;

  -- The composition part of the asked month (bills made before the switch, or all of them while composition).
  if p_period is not null and (v_business.gst_scheme = 'composition' or v_change.id is not null) then
    v_from := date_trunc('month', p_period)::date;
    v_to := (v_from + interval '1 month - 1 day')::date;
    select jsonb_build_object(
             'from', v_from,
             'until', case when v_change.id is not null and v_change.effective_from <= v_to
                           then greatest(v_until, v_from) else v_to end,
             'until_at', case when v_change.id is not null and v_change.effective_from <= v_to then v_change.effective_at end,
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

  -- CMP-08 for the quarter in which the business left composition, up to the switch (bills in Sethly only;
  -- composition_cmp08_data adds sales from before Sethly, returns and reverse charge).
  if v_change.id is not null then
    v_q_from := date_trunc('quarter', v_change.effective_from)::date;
    select jsonb_build_object(
             'from', v_q_from, 'until', v_until,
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

-- ── A composition-period bill of supply is not re-issued after the switch ───
-- "Change buyer" cancels a bill and makes it again with the same lines in today's series. After
-- leaving composition that would put a bill of supply, dated after the switch, in the new
-- tax-invoice series, and it can never become a tax invoice (the supply was made under
-- composition). Refused here, whatever screen asks for it.
create or replace function public.guard_composition_reissue()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old public.sales_invoices;
  v_change public.gst_scheme_changes;
  v_ref text := new.meta ->> 'reissue_of';
begin
  if v_ref is null or v_ref !~ '^[0-9a-fA-F-]{36}$' then
    return new;
  end if;
  v_change := public.composition_last_switch(new.business_id);
  if v_change.id is null then
    return new;
  end if;
  select * into v_old from public.sales_invoices where id = v_ref::uuid;
  if found and v_old.business_id = new.business_id and v_old.document_type = 'bill_of_supply'
     and v_old.created_at < v_change.effective_at then
    raise exception 'Bill % was made under the composition scheme, before you switched to regular GST on %. It stays a bill of supply: it cannot be made again as a tax invoice or in the new bill series, so the buyer gets no GST credit on it.',
      v_old.invoice_number, to_char(v_change.effective_from, 'DD/MM/YYYY')
      using hint = 'reissue_blocked';
  end if;
  return new;
end;
$$;
revoke execute on function public.guard_composition_reissue() from public, anon, authenticated;

drop trigger if exists sales_invoices_composition_reissue on public.sales_invoices;
create trigger sales_invoices_composition_reissue
  before insert on public.sales_invoices
  for each row
  when (new.meta ? 'reissue_of')
  execute function public.guard_composition_reissue();
