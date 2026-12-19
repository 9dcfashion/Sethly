-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · A bill can be paid with an advance taken earlier
-- ════════════════════════════════════════════════════════════════════════════
-- Pre-orders (a custom cake) and table bookings take an advance on a receipt
-- voucher. When the order is billed, the advance is one of the bill's payments:
-- sales_payments.mode = 'advance', reference = the receipt voucher number
-- (20261219050100_advances.sql checks the voucher and records the adjustment).
--
-- The list of allowed modes is only ever WIDENED here: whatever an earlier
-- migration allows stays allowed and 'advance' is added. The new check is built
-- from the current one, so another migration that widens the same list the same
-- way (for example a store-credit mode) composes with this one in either order.

do $$
declare
  v_def text;
begin
  select pg_get_constraintdef(c.oid) into v_def
  from pg_constraint c
  where c.conrelid = 'public.sales_payments'::regclass and c.conname = 'sales_payments_mode_check';

  if v_def is null then
    raise exception 'sales_payments_mode_check was not found';
  end if;
  if position('''advance''' in v_def) > 0 then
    return; -- already allowed
  end if;

  -- v_def is "CHECK (<expression>)": keep <expression> and allow 'advance' too.
  execute 'alter table public.sales_payments drop constraint sales_payments_mode_check';
  execute 'alter table public.sales_payments add constraint sales_payments_mode_check CHECK ((mode = ''advance''::text) OR '
          || substr(v_def, 7) || ') not valid';
  -- Validating separately takes a lighter lock than adding a validated check.
  execute 'alter table public.sales_payments validate constraint sales_payments_mode_check';
end;
$$;

-- An advance is never "collected later" against a credit bill: it is part of the bill's own payments.
alter table public.sales_payments add constraint sales_payments_advance_not_collection
  check (not (is_collection and mode = 'advance')) not valid;
alter table public.sales_payments validate constraint sales_payments_advance_not_collection;
