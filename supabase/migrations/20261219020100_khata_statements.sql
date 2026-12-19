-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Khata: summary, statement, "who owes me", receipts, public link
-- ════════════════════════════════════════════════════════════════════════════
-- Read-only views of the khata built in 20261219020000_khata_ledger.sql.
-- Everything is computed from the documents themselves, so a statement always
-- agrees with the bills:
--
--   statement row          debit (+ owes more)         credit (- owes less)
--   opening / debit entry  amount                      -
--   credit correction      -                           amount
--   bill (posted)          bill total                  paid at the counter
--   return (credit note)   refunded in cash/UPI        credit note total
--   payment on one bill    -                           amount  (per-bill "Record payment")
--   receipt                -                           receipt amount
--
-- Cancelled bills are left out together with their own payments. The closing
-- balance of a statement that runs to today equals khata_balance_of().
--
-- Money columns are paise. Wording is left to the app (shared by the screen,
-- the PDF and the WhatsApp text).

-- ── Internal builders (not callable through the API) ────────────────────────

create or replace function public.khata_statement_data(p_customer_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_customer public.customers;
  v_opening bigint;
  v_rows jsonb;
  v_debit bigint;
  v_credit bigint;
begin
  select * into v_customer from public.customers where id = p_customer_id;
  if not found then
    return null;
  end if;

  with ev as (
    select e.entry_date as d, e.created_at as ts, e.kind as kind, e.id as id, null::text as ref, e.note as note,
           case when e.kind = 'credit' then 0 else e.amount_paise end::bigint as debit,
           case when e.kind = 'credit' then e.amount_paise else 0 end::bigint as credit,
           null::text as modes, null::text as against, null::bigint as taxable, null::bigint as tax, null::jsonb as settles
    from public.khata_entries e
    where e.customer_id = p_customer_id
    union all
    select i.invoice_date, i.created_at, 'bill', i.id, i.invoice_number, null,
           i.total_paise, coalesce(pc.paid, 0)::bigint, pc.modes, null,
           i.taxable_paise, (i.cgst_paise + i.sgst_paise + i.igst_paise + i.cess_paise)::bigint, null
    from public.sales_invoices i
    left join lateral (
      select sum(sp.amount_paise) as paid, string_agg(distinct sp.mode, ',') as modes
      from public.sales_payments sp
      where sp.invoice_id = i.id and not sp.is_collection and sp.mode <> 'credit'
    ) pc on true
    where i.customer_id = p_customer_id and i.status = 'posted'
    union all
    select c.credit_note_date, c.created_at, 'return', c.id, c.credit_note_number, c.reason,
           c.refund_paise, c.total_paise, c.refund_mode, i.invoice_number,
           -c.taxable_paise, -(c.cgst_paise + c.sgst_paise + c.igst_paise + c.cess_paise)::bigint, null
    from public.credit_notes c
    join public.sales_invoices i on i.id = c.invoice_id
    where i.customer_id = p_customer_id and i.status = 'posted'
    union all
    select sp.received_on, sp.created_at, 'bill_payment', sp.id, sp.reference, null,
           0, sp.amount_paise, sp.mode, i.invoice_number, null, null, null
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    where i.customer_id = p_customer_id and i.status = 'posted' and sp.is_collection
      and not exists (select 1 from public.khata_allocations a where a.sales_payment_id = sp.id)
    union all
    select r.receipt_date, r.created_at, 'receipt', r.id, r.receipt_number, r.note,
           0, r.amount_paise, r.mode, r.payer_name, null, null,
           (select coalesce(jsonb_agg(jsonb_build_object(
                     'label', coalesce(si.invoice_number, case when en.kind = 'opening' then 'Opening balance' else coalesce(en.note, 'Khata entry') end),
                     'amount_paise', a.amount_paise) order by a.created_at), '[]'::jsonb)
            from public.khata_allocations a
            left join public.sales_invoices si on si.id = a.invoice_id
            left join public.khata_entries en on en.id = a.entry_id
            where a.receipt_id = r.id and a.reversed_at is null)
    from public.customer_receipts r
    where r.customer_id = p_customer_id
  ),
  prior as (
    select coalesce(sum(debit - credit), 0)::bigint as opening from ev where d < p_from
  ),
  inside as (
    select ev.*, row_number() over (order by d, ts, id) as n,
           sum(debit - credit) over (order by d, ts, id rows between unbounded preceding and current row) as running
    from ev
    where d >= p_from and d <= p_to
  )
  select b.opening,
         coalesce((select jsonb_agg(jsonb_build_object(
                    'date', p.d, 'kind', p.kind, 'id', p.id, 'ref', p.ref, 'note', p.note,
                    'debit_paise', p.debit, 'credit_paise', p.credit, 'balance_paise', b.opening + p.running,
                    'modes', p.modes, 'against', p.against, 'taxable_paise', p.taxable, 'tax_paise', p.tax,
                    'settles', p.settles) order by p.n) from inside p), '[]'::jsonb),
         coalesce((select sum(debit) from inside), 0)::bigint,
         coalesce((select sum(credit) from inside), 0)::bigint
  into v_opening, v_rows, v_debit, v_credit
  from prior b;

  return jsonb_build_object(
    'customer', jsonb_build_object('id', v_customer.id, 'name', v_customer.name, 'phone', v_customer.phone,
                                   'gstin', v_customer.gstin,
                                   'address', nullif(concat_ws(', ', v_customer.address_line1, v_customer.address_line2,
                                                              v_customer.city, v_customer.pincode), '')),
    'from', p_from, 'to', p_to,
    'opening_paise', v_opening,
    'debit_paise', v_debit,
    'credit_paise', v_credit,
    'closing_paise', v_opening + v_debit - v_credit,
    'balance_now_paise', public.khata_balance_of(p_customer_id),
    'rows', v_rows);
end;
$$;

-- Customers who owe money (or hold an advance), with ageing by the date of
-- each unpaid item as of p_as_of. An advance (should one exist next to unpaid
-- items) is taken off the oldest bucket first.
create or replace function public.khata_dues_data(p_business_id uuid, p_as_of date)
returns table (
  customer_id uuid, name text, phone text, balance_paise bigint,
  age_0_30_paise bigint, age_31_60_paise bigint, age_61_90_paise bigint, age_90_plus_paise bigint,
  oldest_due_date date, last_receipt_date date, credit_limit_paise bigint
)
language sql
stable
security definer
set search_path = ''
as $$
  with items as (
    select e.customer_id, e.entry_date as d, e.amount_due_paise as due
    from public.khata_entries e
    where e.business_id = p_business_id and e.kind in ('opening', 'debit') and e.amount_due_paise > 0
    union all
    select i.customer_id, i.invoice_date, i.amount_due_paise
    from public.sales_invoices i
    where i.business_id = p_business_id and i.status = 'posted' and i.amount_due_paise > 0 and i.customer_id is not null
  ),
  b as (
    select it.customer_id,
           coalesce(sum(it.due) filter (where p_as_of - it.d <= 30), 0)::bigint as b0,
           coalesce(sum(it.due) filter (where p_as_of - it.d between 31 and 60), 0)::bigint as b1,
           coalesce(sum(it.due) filter (where p_as_of - it.d between 61 and 90), 0)::bigint as b2,
           coalesce(sum(it.due) filter (where p_as_of - it.d > 90), 0)::bigint as b3,
           min(it.d) as oldest
    from items it
    group by it.customer_id
  ),
  adv as (
    select r.customer_id, sum(r.unapplied_paise)::bigint as adv
    from public.customer_receipts r
    where r.business_id = p_business_id and r.unapplied_paise > 0
    group by r.customer_id
  ),
  who as (
    select coalesce(b.customer_id, adv.customer_id) as customer_id,
           coalesce(b.b0, 0) as b0, coalesce(b.b1, 0) as b1, coalesce(b.b2, 0) as b2, coalesce(b.b3, 0) as b3,
           b.oldest, coalesce(adv.adv, 0) as adv
    from b full join adv on adv.customer_id = b.customer_id
  ),
  aged as (
    select w.*,
           greatest(w.b3 - w.adv, 0) as a3,
           greatest(w.adv - w.b3, 0) as r3
    from who w
  ),
  aged2 as (
    select a.*, greatest(a.b2 - a.r3, 0) as a2, greatest(a.r3 - a.b2, 0) as r2 from aged a
  ),
  aged3 as (
    select a.*, greatest(a.b1 - a.r2, 0) as a1, greatest(a.r2 - a.b1, 0) as r1 from aged2 a
  )
  select c.id, c.name, c.phone,
         (a.b0 + a.b1 + a.b2 + a.b3 - a.adv)::bigint,
         greatest(a.b0 - a.r1, 0)::bigint, a.a1::bigint, a.a2::bigint, a.a3::bigint,
         a.oldest,
         (select max(r.receipt_date) from public.customer_receipts r where r.customer_id = c.id),
         (select k.credit_limit_paise from public.customer_khata k where k.customer_id = c.id)
  from aged3 a
  join public.customers c on c.id = a.customer_id
  where a.b0 + a.b1 + a.b2 + a.b3 - a.adv <> 0;
$$;

revoke execute on function public.khata_statement_data(uuid, date, date) from public, anon, authenticated;
revoke execute on function public.khata_dues_data(uuid, date) from public, anon, authenticated;

-- ── API: summary, statement, dues, receipt ──────────────────────────────────

-- Everything the customer page, the POS and table settle need: balance, limit,
-- advance, opening balance and the unpaid items in settling order.
create or replace function public.khata_customer_summary(p_customer_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_customer public.customers;
  v_opening public.khata_entries;
begin
  select * into v_customer from public.customers where id = p_customer_id;
  if not found
     or not (public.has_perm(v_customer.business_id, 'customers.view') or public.has_perm(v_customer.business_id, 'sales.create')) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_opening from public.khata_entries where customer_id = p_customer_id and kind = 'opening';
  return jsonb_build_object(
    'customer_id', v_customer.id,
    'name', v_customer.name,
    'phone', v_customer.phone,
    'balance_paise', public.khata_balance_of(p_customer_id),
    'advance_paise', coalesce((select sum(r.unapplied_paise) from public.customer_receipts r
                               where r.customer_id = p_customer_id and r.unapplied_paise > 0), 0),
    'credit_limit_paise', (select k.credit_limit_paise from public.customer_khata k where k.customer_id = p_customer_id),
    'block_over_limit', coalesce((select s.block_over_limit from public.khata_settings s where s.business_id = v_customer.business_id), false),
    'opening', case when v_opening.id is null then null
                    else jsonb_build_object('id', v_opening.id, 'amount_paise', v_opening.amount_paise,
                                            'date', v_opening.entry_date, 'note', v_opening.note) end,
    'last_receipt', (select jsonb_build_object('id', r.id, 'number', r.receipt_number, 'date', r.receipt_date,
                                               'amount_paise', r.amount_paise, 'mode', r.mode)
                     from public.customer_receipts r where r.customer_id = p_customer_id
                     order by r.receipt_date desc, r.created_at desc limit 1),
    'open_items', coalesce((select jsonb_agg(jsonb_build_object('kind', o.kind, 'id', o.id, 'date', o.item_date, 'label', o.label,
                                                               'amount_paise', o.amount_paise, 'due_paise', o.due_paise))
                            from (select * from public.khata_open_items(p_customer_id) limit 200) o), '[]'::jsonb)
  );
end;
$$;

create or replace function public.khata_statement(p_customer_id uuid, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_business uuid;
begin
  select c.business_id into v_business from public.customers c where c.id = p_customer_id;
  if v_business is null or not public.has_perm(v_business, 'customers.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_from is null or p_to is null or p_from > p_to then
    raise exception 'Pick a valid period';
  end if;
  return public.khata_statement_data(p_customer_id, p_from, p_to);
end;
$$;

create or replace function public.khata_dues(p_business_id uuid, p_as_of date default null)
returns table (
  customer_id uuid, name text, phone text, balance_paise bigint,
  age_0_30_paise bigint, age_31_60_paise bigint, age_61_90_paise bigint, age_90_plus_paise bigint,
  oldest_due_date date, last_receipt_date date, credit_limit_paise bigint
)
language plpgsql
stable
security definer
set search_path = ''
as $$
begin
  if not public.has_perm(p_business_id, 'customers.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  return query select * from public.khata_dues_data(p_business_id, coalesce(p_as_of, public.ist_today()));
end;
$$;

-- One receipt with what it settled, for printing and sharing.
create or replace function public.khata_receipt(p_receipt_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_receipt public.customer_receipts;
  v_customer public.customers;
begin
  select * into v_receipt from public.customer_receipts where id = p_receipt_id;
  if not found or not public.has_perm(v_receipt.business_id, 'customers.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_customer from public.customers where id = v_receipt.customer_id;
  return jsonb_build_object(
    'id', v_receipt.id, 'number', v_receipt.receipt_number, 'date', v_receipt.receipt_date,
    'created_at', v_receipt.created_at, 'mode', v_receipt.mode, 'amount_paise', v_receipt.amount_paise,
    'advance_paise', v_receipt.unapplied_paise, 'balance_after_paise', v_receipt.balance_after_paise,
    'reference', v_receipt.reference, 'payer_name', v_receipt.payer_name, 'note', v_receipt.note,
    'outlet', (select jsonb_build_object('id', o.id, 'name', o.name) from public.outlets o where o.id = v_receipt.outlet_id),
    'received_by', (select pr.full_name from public.profiles pr where pr.id = v_receipt.created_by),
    'customer', jsonb_build_object('id', v_customer.id, 'name', v_customer.name, 'phone', v_customer.phone, 'gstin', v_customer.gstin),
    'balance_now_paise', public.khata_balance_of(v_customer.id),
    'settled', coalesce((select jsonb_agg(jsonb_build_object(
                  'kind', case when a.invoice_id is not null then 'invoice' else en.kind end,
                  'id', coalesce(a.invoice_id, a.entry_id),
                  'label', coalesce(si.invoice_number, case when en.kind = 'opening' then 'Opening balance' else coalesce(en.note, 'Khata entry') end),
                  'date', coalesce(si.invoice_date, en.entry_date),
                  'amount_paise', a.amount_paise,
                  'reversed', a.reversed_at is not null,
                  'due_now_paise', coalesce(si.amount_due_paise, en.amount_due_paise)) order by a.created_at)
                from public.khata_allocations a
                left join public.sales_invoices si on si.id = a.invoice_id
                left join public.khata_entries en on en.id = a.entry_id
                where a.receipt_id = v_receipt.id), '[]'::jsonb)
  );
end;
$$;

-- ── Public statement link (/k/{token}) ──────────────────────────────────────

-- The customer's link: made on first share, the same link after that.
create or replace function public.khata_share_token(p_customer_id uuid)
returns text
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business uuid;
  v_token text;
begin
  select c.business_id into v_business from public.customers c where c.id = p_customer_id;
  if v_business is null or not public.has_perm(v_business, 'customers.view') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select k.share_token into v_token from public.customer_khata k where k.customer_id = p_customer_id;
  if v_token is not null then
    return v_token;
  end if;
  v_token := public.random_token();
  insert into public.customer_khata (customer_id, business_id, share_token, updated_by)
  values (p_customer_id, v_business, v_token, auth.uid())
  on conflict (customer_id) do update set share_token = coalesce(public.customer_khata.share_token, excluded.share_token);
  select k.share_token into v_token from public.customer_khata k where k.customer_id = p_customer_id;
  return v_token;
end;
$$;

-- Turn the link off. Sharing again makes a new link.
create or replace function public.khata_revoke_share_token(p_customer_id uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_business uuid;
begin
  select c.business_id into v_business from public.customers c where c.id = p_customer_id;
  if v_business is null or not public.has_perm(v_business, 'customers.manage') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  update public.customer_khata set share_token = null, updated_by = auth.uid() where customer_id = p_customer_id;
  perform public.write_audit(v_business, auth.uid(), 'khata.link_turned_off', 'customers', p_customer_id, null, null);
end;
$$;

-- Server only (service role): what the public page shows for a token.
create or replace function public.khata_public_statement(p_token text, p_from date, p_to date)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_khata public.customer_khata;
  v_business public.businesses;
  v_data jsonb;
begin
  if p_token is null or length(p_token) < 32 then
    return null;
  end if;
  select * into v_khata from public.customer_khata where share_token = p_token;
  if not found then
    return null;
  end if;
  select * into v_business from public.businesses where id = v_khata.business_id;
  v_data := public.khata_statement_data(v_khata.customer_id, p_from, p_to);
  return v_data || jsonb_build_object('business', jsonb_build_object(
    'name', coalesce(nullif(v_business.trade_name, ''), v_business.legal_name),
    'legal_name', v_business.legal_name,
    'gstin', v_business.gstin,
    'phone', v_business.phone,
    'upi_id', v_business.upi_id,
    'logo_path', v_business.logo_path,
    'brand_color', v_business.brand_color,
    'address', nullif(concat_ws(', ', v_business.address_line1, v_business.address_line2, v_business.city, v_business.pincode), '')));
end;
$$;

revoke execute on function public.khata_customer_summary(uuid) from public, anon, authenticated;
revoke execute on function public.khata_statement(uuid, date, date) from public, anon, authenticated;
revoke execute on function public.khata_dues(uuid, date) from public, anon, authenticated;
revoke execute on function public.khata_receipt(uuid) from public, anon, authenticated;
revoke execute on function public.khata_share_token(uuid) from public, anon, authenticated;
revoke execute on function public.khata_revoke_share_token(uuid) from public, anon, authenticated;
revoke execute on function public.khata_public_statement(text, date, date) from public, anon, authenticated;

grant execute on function public.khata_customer_summary(uuid) to authenticated;
grant execute on function public.khata_statement(uuid, date, date) to authenticated;
grant execute on function public.khata_dues(uuid, date) to authenticated;
grant execute on function public.khata_receipt(uuid) to authenticated;
grant execute on function public.khata_share_token(uuid) to authenticated;
grant execute on function public.khata_revoke_share_token(uuid) to authenticated;
