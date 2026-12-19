-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Stock operations 6/7 · Pay a supplier, not bill by bill
-- ════════════════════════════════════════════════════════════════════════════
-- "Paid ₹5,000 to Sharma Distributors" is one entry. The app settles the
-- supplier's oldest bills first (by bill date, then by when they were entered)
-- by writing the usual purchase_payments rows, so every bill's paid amount and
-- status stay right and the existing per-bill screens keep working.
--
--   * Only bills at outlets the user can access are settled.
--   * The amount cannot be more than what is due on those bills.
--   * Removing a supplier payment removes its bill payments (purchases.post).
--   * purchase_payments.supplier_payment_id links each bill payment to the
--     supplier payment it came from (null for payments made on one bill).

create table public.supplier_payments (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  vendor_id     uuid not null references public.vendors (id) on delete restrict,
  amount_paise  bigint not null check (amount_paise > 0),
  mode          text not null check (mode in ('cash', 'upi', 'card', 'bank_transfer', 'cheque')),
  paid_on       date not null default public.ist_today(),
  reference     text check (reference is null or length(reference) <= 100),
  client_uuid   uuid not null unique,
  created_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  -- Removed by mistake: its bill payments are deleted, the row stays for the record.
  removed_at    timestamptz,
  removed_by    uuid references auth.users (id) on delete set null
);

create index supplier_payments_vendor_idx on public.supplier_payments (vendor_id, paid_on desc);
create index supplier_payments_business_idx on public.supplier_payments (business_id, paid_on desc);
create index supplier_payments_removed_by_idx on public.supplier_payments (removed_by);

-- Only "removed" may be set, once; deleting is only part of deleting the business.
create or replace function public.guard_supplier_payments()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'A supplier payment cannot be deleted. Remove it instead.';
    end if;
    return old;
  end if;
  if old.removed_at is not null
     or (to_jsonb(new) - array['removed_at', 'removed_by']) is distinct from (to_jsonb(old) - array['removed_at', 'removed_by']) then
    raise exception 'A supplier payment cannot be changed';
  end if;
  return new;
end;
$$;

create trigger supplier_payments_guard before update or delete on public.supplier_payments
  for each row execute function public.guard_supplier_payments();
revoke execute on function public.guard_supplier_payments() from public, anon, authenticated;

alter table public.purchase_payments
  add column if not exists supplier_payment_id uuid references public.supplier_payments (id) on delete cascade;
create index if not exists purchase_payments_supplier_payment_idx on public.purchase_payments (supplier_payment_id);

alter table public.supplier_payments enable row level security;
create policy supplier_payments_select on public.supplier_payments for select to authenticated
  using (public.has_perm(business_id, 'purchases.view'));

revoke all on public.supplier_payments from public, anon, authenticated;
grant select on public.supplier_payments to authenticated;
grant all on public.supplier_payments to service_role;

-- p: {client_uuid, vendor_id, amount_paise, mode, paid_on?, reference?}
-- Returns {id, settled: [{bill_id, vendor_invoice_number, amount_paise}]}.
create or replace function public.pay_vendor(p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_vendor public.vendors;
  v_client uuid;
  v_pay public.supplier_payments;
  v_amount bigint;
  v_mode text;
  v_date date;
  v_ref text;
  v_left bigint;
  v_due_total bigint;
  v_bill record;
  v_take bigint;
  v_settled jsonb := '[]'::jsonb;
begin
  if p is null or jsonb_typeof(p) <> 'object' then
    raise exception 'Nothing to pay' using hint = 'invalid';
  end if;
  select * into v_vendor from public.vendors where id = nullif(p ->> 'vendor_id', '')::uuid;
  if not found or not public.has_perm(v_vendor.business_id, 'purchases.create') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;

  v_client := nullif(p ->> 'client_uuid', '')::uuid;
  if v_client is null then
    raise exception 'A request id is required' using hint = 'invalid';
  end if;
  perform pg_advisory_xact_lock(hashtextextended('pay_vendor:' || v_client::text, 0));
  select * into v_pay from public.supplier_payments where client_uuid = v_client;
  if found then
    if v_pay.vendor_id <> v_vendor.id then
      raise exception 'This request was already used. Refresh the page and try again.' using hint = 'invalid';
    end if;
    return jsonb_build_object('id', v_pay.id, 'settled', coalesce((
      select jsonb_agg(jsonb_build_object('bill_id', pp.purchase_bill_id, 'vendor_invoice_number', b.vendor_invoice_number,
                                          'amount_paise', pp.amount_paise) order by b.vendor_invoice_date, b.created_at)
      from public.purchase_payments pp join public.purchase_bills b on b.id = pp.purchase_bill_id
      where pp.supplier_payment_id = v_pay.id), '[]'::jsonb));
  end if;

  v_amount := nullif(p ->> 'amount_paise', '')::bigint;
  if v_amount is null or v_amount <= 0 then
    raise exception 'Enter the amount paid' using hint = 'invalid_amount';
  end if;
  v_mode := p ->> 'mode';
  if v_mode is null or v_mode not in ('cash', 'upi', 'card', 'bank_transfer', 'cheque') then
    raise exception 'Pick how it was paid' using hint = 'invalid';
  end if;
  v_date := coalesce(nullif(p ->> 'paid_on', '')::date, public.ist_today());
  if v_date > public.ist_today() then
    raise exception 'The payment date cannot be in the future' using hint = 'invalid';
  end if;
  v_ref := nullif(trim(coalesce(p ->> 'reference', '')), '');
  if v_ref is not null and length(v_ref) > 100 then
    raise exception 'Keep the reference under 100 letters' using hint = 'invalid';
  end if;

  -- Lock the supplier's open bills, oldest first.
  select coalesce(sum(b.total_paise - b.amount_paid_paise - b.returned_paise), 0) into v_due_total
  from public.purchase_bills b
  where b.business_id = v_vendor.business_id and b.vendor_id = v_vendor.id and b.status = 'posted'
    and b.total_paise - b.amount_paid_paise - b.returned_paise > 0
    and public.can_access_outlet(b.outlet_id);
  if v_amount > v_due_total then
    raise exception 'That is more than the % due to this supplier', to_char(v_due_total / 100.0, 'FM999999999990.00')
      using hint = 'too_much';
  end if;

  insert into public.supplier_payments (business_id, vendor_id, amount_paise, mode, paid_on, reference, client_uuid, created_by)
  values (v_vendor.business_id, v_vendor.id, v_amount, v_mode, v_date, v_ref, v_client, v_user)
  returning * into v_pay;

  v_left := v_amount;
  for v_bill in
    select b.id, b.vendor_invoice_number, b.total_paise - b.amount_paid_paise - b.returned_paise as due
    from public.purchase_bills b
    where b.business_id = v_vendor.business_id and b.vendor_id = v_vendor.id and b.status = 'posted'
      and b.total_paise - b.amount_paid_paise - b.returned_paise > 0
      and public.can_access_outlet(b.outlet_id)
    order by b.vendor_invoice_date nulls last, b.created_at, b.id
    for update of b
  loop
    exit when v_left <= 0;
    v_take := least(v_left, v_bill.due);
    insert into public.purchase_payments (purchase_bill_id, business_id, amount_paise, mode, paid_on, reference,
                                          created_by, supplier_payment_id)
    values (v_bill.id, v_vendor.business_id, v_take, v_mode, v_date, v_ref, v_user, v_pay.id);
    v_settled := v_settled || jsonb_build_object('bill_id', v_bill.id, 'vendor_invoice_number', v_bill.vendor_invoice_number,
                                                 'amount_paise', v_take);
    v_left := v_left - v_take;
  end loop;

  if v_left > 0 then
    raise exception 'That is more than what is due to this supplier' using hint = 'too_much';
  end if;

  perform public.write_audit(v_vendor.business_id, v_user, 'purchase.supplier_paid', 'supplier_payments', v_pay.id, null,
    jsonb_build_object('vendor_id', v_vendor.id, 'vendor', v_vendor.name, 'amount_paise', v_amount, 'mode', v_mode,
                       'paid_on', v_date, 'reference', v_ref, 'settled', v_settled));

  return jsonb_build_object('id', v_pay.id, 'settled', v_settled);
end;
$$;

create or replace function public.delete_supplier_payment(p_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_pay public.supplier_payments;
begin
  select * into v_pay from public.supplier_payments where id = p_id;
  if not found or not public.has_perm(v_pay.business_id, 'purchases.post') then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if v_pay.removed_at is not null then
    raise exception 'This payment was already removed' using hint = 'already_removed';
  end if;
  if exists (select 1 from public.purchase_payments pp join public.purchase_bills b on b.id = pp.purchase_bill_id
             where pp.supplier_payment_id = p_id and not public.can_access_outlet(b.outlet_id)) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  delete from public.purchase_payments where supplier_payment_id = p_id;
  update public.supplier_payments set removed_at = now(), removed_by = v_user where id = p_id;
  perform public.write_audit(v_pay.business_id, v_user, 'purchase.supplier_payment_removed', 'supplier_payments', p_id,
    jsonb_build_object('amount_paise', v_pay.amount_paise, 'mode', v_pay.mode, 'paid_on', v_pay.paid_on), null);
end;
$$;

revoke execute on function public.pay_vendor(jsonb) from public, anon, authenticated;
revoke execute on function public.delete_supplier_payment(uuid) from public, anon, authenticated;
grant execute on function public.pay_vendor(jsonb) to authenticated;
grant execute on function public.delete_supplier_payment(uuid) to authenticated;
