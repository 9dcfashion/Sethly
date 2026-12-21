-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 3 café (D20): UPI that never came stays on the bill as money due
-- ════════════════════════════════════════════════════════════════════════════
-- K1-0457 ₹220: the guest showed a "success" screen while the tablets were offline;
-- after sync the owner checks it and taps "Not received". Until now that only took the
-- ₹220 out of "UPI received": the sale stood but the money was nowhere to recover.
-- Now the bill shows it as due (sales_invoices.amount_due_paise, the existing column
-- for money still to collect), so it is listed under Sales → "Has dues" and on the bill
-- ("₹220.00 due") for the owner to recover. "It came in after all" (not_received →
-- verified) takes it off again. Never more than the bill's total, never below 0, never
-- on a cancelled bill. The day's figures are unchanged (UPI never received was already
-- left out of the money in the drawer).
-- Additive: one trigger on payment_attempts (a controls table; its functions are untouched)
-- and write_off_bill_due (below).

create or replace function public.upi_short_to_due()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv public.sales_invoices;
begin
  if new.invoice_id is null or new.payment_id is null then
    return null;
  end if;
  select * into v_inv from public.sales_invoices where id = new.invoice_id and business_id = new.business_id for update;
  if not found or v_inv.status <> 'posted' then
    return null;
  end if;
  if new.status = 'not_received' and old.status <> 'not_received' then
    update public.sales_invoices
    set amount_due_paise = least(v_inv.total_paise, v_inv.amount_due_paise + new.amount_paise)
    where id = v_inv.id;
  elsif old.status = 'not_received' and new.status <> 'not_received' then
    update public.sales_invoices
    set amount_due_paise = greatest(0, v_inv.amount_due_paise - new.amount_paise)
    where id = v_inv.id;
  end if;
  return null;
exception when others then
  raise warning 'Money due for UPI not received on bill % was not updated: %', new.invoice_id, sqlerrm;
  return null;
end;
$$;

revoke execute on function public.upi_short_to_due() from public, anon, authenticated;

drop trigger if exists payment_attempts_upi_short on public.payment_attempts;
create trigger payment_attempts_upi_short after update of status on public.payment_attempts
  for each row when (old.status is distinct from new.status and (new.status = 'not_received' or old.status = 'not_received'))
  execute function public.upi_short_to_due();

-- "Write off": the owner or a manager gives up on money still due on a bill (the ₹220
-- that never came, a guest who never paid at pickup). The bill stays as it is (GST
-- already charged on it); only the amount still to collect goes to 0, with the reason
-- and who did it in the audit log.
create or replace function public.write_off_bill_due(p_invoice_id uuid, p_reason text)
returns bigint
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv public.sales_invoices;
  v_reason text := left(trim(coalesce(p_reason, '')), 200);
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id for update;
  if not found or not public.can_access_outlet(v_inv.outlet_id)
     or not public.has_perm(v_inv.business_id, 'approvals.grant') then
    raise exception 'Only the owner or a manager can write off money due' using errcode = '42501';
  end if;
  if v_inv.status <> 'posted' or v_inv.amount_due_paise <= 0 then
    raise exception 'Nothing is due on this bill' using hint = 'invalid';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Give a reason (at least 3 letters)' using hint = 'reason_required';
  end if;
  -- A bill on a customer's khata is settled on the khata (statement, allocations), not here.
  if v_inv.customer_id is not null
     and not exists (select 1 from public.customers c where c.id = v_inv.customer_id and c.pay_later) then
    raise exception 'This bill is on a customer''s khata: settle it there' using hint = 'invalid';
  end if;
  update public.sales_invoices set amount_due_paise = 0 where id = v_inv.id;
  perform public.write_audit(v_inv.business_id, auth.uid(), 'sale.due_written_off', 'sales_invoices', v_inv.id,
    jsonb_build_object('amount_due_paise', v_inv.amount_due_paise),
    jsonb_build_object('amount_due_paise', 0, 'written_off_paise', v_inv.amount_due_paise, 'reason', v_reason,
                       'invoice_number', v_inv.invoice_number));
  return v_inv.amount_due_paise;
end;
$$;

revoke execute on function public.write_off_bill_due(uuid, text) from public, anon;
grant execute on function public.write_off_bill_due(uuid, text) to authenticated;
