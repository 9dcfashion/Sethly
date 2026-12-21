-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 3 café (D20): prints made with no internet reach the print log
-- ════════════════════════════════════════════════════════════════════════════
-- T2's printer jams on K2-0207 while the tablets are offline; Aman presses Print three
-- times. The tablet now prints the 2nd and 3rd slip as "DUPLICATE · reprint N" and
-- sends the number of prints with the bill (meta.offline_prints). When the bill
-- arrives, they go into the print log (bill_prints, as the server's print page would
-- have written them), so Needs attention counts the reprints and Exceptions lists them.
-- Additive: one trigger. Only bills made offline (source pos_offline), at most 20
-- prints, never when the bill already has prints logged.

create or replace function public.offline_prints_on_sale()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_n integer;
  i integer;
begin
  if new.source <> 'pos_offline' or jsonb_typeof(new.meta -> 'offline_prints') is distinct from 'number' then
    return null;
  end if;
  v_n := least(greatest(floor((new.meta ->> 'offline_prints')::numeric)::integer, 0), 20);
  if v_n < 1 or exists (select 1 from public.bill_prints p where p.invoice_id = new.id) then
    return null;
  end if;
  for i in 1 .. v_n loop
    insert into public.bill_prints (business_id, outlet_id, invoice_id, print_no, format, printed_by)
    values (new.business_id, new.outlet_id, new.id, i, null, new.created_by);
  end loop;
  if v_n > 1 then
    perform public.write_audit(new.business_id, new.created_by, 'sale.reprinted', 'sales_invoices', new.id, null,
      jsonb_build_object('invoice_number', new.invoice_number, 'print_no', v_n, 'reprint_no', v_n - 1, 'offline', true));
  end if;
  return null;
exception when others then
  raise warning 'Offline prints of bill % were not logged: %', new.id, sqlerrm;
  return null;
end;
$$;

revoke execute on function public.offline_prints_on_sale() from public, anon, authenticated;

drop trigger if exists sales_invoices_offline_prints on public.sales_invoices;
create trigger sales_invoices_offline_prints after insert on public.sales_invoices
  for each row when (new.meta is not null and new.meta ? 'offline_prints')
  execute function public.offline_prints_on_sale();
