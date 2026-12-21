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
-- Additive: one trigger on payment_attempts (a controls table; its functions are untouched).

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
