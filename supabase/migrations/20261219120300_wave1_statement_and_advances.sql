-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 1 joins: store credit on the khata statement; a booking's
-- advance across split bills
-- ════════════════════════════════════════════════════════════════════════════
--
-- 1. Khata statement (khata_statement_data, 20261219020100) with store credit
--    from the one-screen exchange (20261219030100). Two new row kinds:
--      store_credit       store credit made from this customer's return (used on
--                         the new bill and/or kept): it leaves the khata (debit),
--      store_credit_used  a bill of this customer paid with store credit (credit).
--    A return in an exchange now debits only the money given back. Before, the
--    part used on the new bill was credited twice (once on the credit note, once
--    as the new bill's store credit payment) and the khata looked smaller than
--    what the customer owes. What the customer owes stays
--    sales_invoices.amount_due_paise (an exchange lowers it by
--    exchanges.set_against_due_paise): the rows now add up to it.
--
-- 2. A booking's advance used on split bills (table bills, 20261219040000): the
--    advance is used once across the bills (each bill takes what is left, capped
--    at the bill: apply_advance_payment refuses more). When one of the bills is
--    cancelled, the booking stays billed while another bill still uses its
--    advance, and points at that bill.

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
    -- A bill: what was paid at the counter in money (store credit has its own row below).
    -- An exchange's new bill comes after its return (same moment) on the statement.
    select i.invoice_date,
           i.created_at + case when exists (select 1 from public.exchanges nx where nx.new_invoice_id = i.id)
                               then interval '2 microseconds' else interval '0' end,
           'bill', i.id, i.invoice_number, null,
           i.total_paise, coalesce(pc.paid, 0)::bigint, pc.modes, null,
           i.taxable_paise, (i.cgst_paise + i.sgst_paise + i.igst_paise + i.cess_paise)::bigint, null
    from public.sales_invoices i
    left join lateral (
      select sum(sp.amount_paise) as paid, string_agg(distinct sp.mode, ',') as modes
      from public.sales_payments sp
      where sp.invoice_id = i.id and not sp.is_collection and sp.mode not in ('credit', 'store_credit')
    ) pc on true
    where i.customer_id = p_customer_id and i.status = 'posted'
    union all
    -- A return: the credit note, less the money given back. In an exchange the
    -- store credit it made is its own row (store_credit).
    select c.credit_note_date, c.created_at, 'return', c.id, c.credit_note_number, c.reason,
           case when x.id is null then c.refund_paise
                when x.refund_mode is not null then x.refund_paise else 0 end::bigint,
           c.total_paise,
           case when x.id is null then c.refund_mode else x.refund_mode end, i.invoice_number,
           -c.taxable_paise, -(c.cgst_paise + c.sgst_paise + c.igst_paise + c.cess_paise)::bigint, null
    from public.credit_notes c
    join public.sales_invoices i on i.id = c.invoice_id
    left join public.exchanges x on x.credit_note_id = c.id
    where i.customer_id = p_customer_id and i.status = 'posted'
    union all
    -- Store credit made from that return: used on the new bill and/or kept by the customer.
    select c.credit_note_date, c.created_at + interval '1 microsecond', 'store_credit', c.id,
           coalesce(sc.code, c.credit_note_number),
           concat_ws(' · ',
             case when x.applied_paise > 0 then 'Used on bill ' || coalesce(ni.invoice_number, '') end,
             case when x.kept_paise > 0 then 'Kept as store credit' end),
           (x.applied_paise + x.kept_paise)::bigint, 0::bigint, null, i.invoice_number, null, null, null
    from public.exchanges x
    join public.credit_notes c on c.id = x.credit_note_id
    join public.sales_invoices i on i.id = c.invoice_id
    left join public.store_credits sc on sc.credit_note_id = c.id
    left join public.sales_invoices ni on ni.id = x.new_invoice_id
    where i.customer_id = p_customer_id and i.status = 'posted' and x.applied_paise + x.kept_paise > 0
    union all
    -- A bill of this customer paid (in part) with store credit.
    select i.invoice_date, sp.created_at + interval '3 microseconds', 'store_credit_used', sp.id, sp.reference, null,
           0::bigint, sp.amount_paise, null, i.invoice_number, null, null, null
    from public.sales_payments sp
    join public.sales_invoices i on i.id = sp.invoice_id
    where i.customer_id = p_customer_id and i.status = 'posted' and sp.mode = 'store_credit' and not sp.is_collection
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

revoke execute on function public.khata_statement_data(uuid, date, date) from public, anon, authenticated;

-- A cancelled bill gives its advance back to the booking. With split bills the
-- booking stays billed while another bill still uses its advance.
create or replace function public.reverse_advance_on_cancel()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order public.advance_orders;
  v_other uuid;
begin
  if new.status <> 'cancelled' or old.status = 'cancelled' then
    return new;
  end if;
  update public.advance_adjustments
  set reversed_at = now(), reversed_on = public.ist_today()
  where invoice_id = new.id and reversed_at is null;
  if not found then
    return new;
  end if;
  for v_order in
    select o.* from public.advance_orders o
    where o.status = 'delivered'
      and (o.invoice_id = new.id
           or exists (select 1 from public.advance_adjustments a where a.order_id = o.id and a.invoice_id = new.id))
  loop
    select a.invoice_id into v_other
    from public.advance_adjustments a
    join public.sales_invoices i on i.id = a.invoice_id
    where a.order_id = v_order.id and a.reversed_at is null and a.kind = 'invoice' and i.status = 'posted'
    order by a.created_at desc
    limit 1;
    if v_other is not null then
      if v_order.invoice_id is distinct from v_other then
        update public.advance_orders set invoice_id = v_other, updated_by = new.cancelled_by where id = v_order.id;
      end if;
      perform public.advance_log(v_order, new.cancelled_by,
        format('Bill %s cancelled; its share of the advance can be used again', new.invoice_number));
    else
      update public.advance_orders set status = 'ready', invoice_id = null, delivered_at = null, updated_by = new.cancelled_by
      where id = v_order.id;
      perform public.advance_log(v_order, new.cancelled_by,
        format('Bill %s cancelled; the advance can be used again', new.invoice_number));
    end if;
  end loop;
  return new;
end;
$$;

revoke execute on function public.reverse_advance_on_cancel() from public, anon, authenticated;
