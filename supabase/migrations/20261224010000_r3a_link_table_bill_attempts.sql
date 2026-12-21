-- Run-3 group a (D01, D02): "UPI slow? Mark waiting" on a table bill.
-- The table-bill payment screen records its attempts with client_ref 'order:<order id>:<bill no>',
-- but link_payment_attempts only matched the invoice's client_uuid (the POS cart's ref). So a
-- table bill's failed UPI never got its invoice: Day close could not list it ("It came in late"),
-- a late success could not be given back from there, and a waiting UPI paid on the bill stayed
-- "pending". The bill's client_uuid comes from order_bills (ensure_order_bill), so the trigger
-- now also links the attempts of that order bill.
-- Re-creates only the trigger function link_payment_attempts (same signature, same trigger);
-- no posting function (post_sales_invoice*, post_exchange) is touched.

create or replace function public.link_payment_attempts()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ref text;
begin
  if new.client_uuid is not null then
    select 'order:' || ob.order_id::text || ':' || ob.bill_no::text into v_ref
    from public.order_bills ob
    where ob.client_uuid = new.client_uuid;

    update public.payment_attempts
    set invoice_id = new.id
    where business_id = new.business_id
      and invoice_id is null
      and (client_ref = new.client_uuid::text or (v_ref is not null and client_ref = v_ref));
  end if;
  return new;
exception when others then
  raise warning 'link_payment_attempts failed: %', sqlerrm;
  return new;
end;
$$;

revoke execute on function public.link_payment_attempts() from public, anon, authenticated;
