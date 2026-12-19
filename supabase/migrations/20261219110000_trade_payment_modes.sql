-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Payment modes for specialist trades
-- ════════════════════════════════════════════════════════════════════════════
-- A bill can now also be settled with:
--   exchange    an old item (TV, phone, old gold) taken from the customer at an
--               agreed value. Consideration in kind: it does NOT lower the
--               taxable value of what is sold (CGST Rules, Rule 27).
--   finance     the part a finance company pays (EMI / consumer loan). Owed by
--               the finance company until it pays the shop.
--   bank_offer  an instant discount funded by a bank (card offer). The bank pays
--               it to the shop, so it is a payment, not a discount: GST stays on
--               the full price. A discount the shop gives itself stays a discount.
--   voucher     a gift voucher sold earlier (reference = voucher code). Selling a
--               voucher is not a supply (CBIC Circular 243/37/2024); GST is on
--               the goods bought with it.
-- 20261219110100_trade_tools.sql records the details and checks the vouchers.
--
-- The list of allowed modes is only ever WIDENED: whatever an earlier migration
-- allows stays allowed. The new check is built from the current one (exactly
-- like 20261219050000_advance_payment_mode.sql), so other migrations that widen
-- the same list the same way compose with this one in any order.

do $$
declare
  v_def text;
  v_missing text[] := '{}';
  v_mode text;
begin
  select pg_get_constraintdef(c.oid) into v_def
  from pg_constraint c
  where c.conrelid = 'public.sales_payments'::regclass and c.conname = 'sales_payments_mode_check';

  if v_def is null then
    raise exception 'sales_payments_mode_check was not found';
  end if;
  foreach v_mode in array array['exchange', 'finance', 'bank_offer', 'voucher'] loop
    if position(quote_literal(v_mode) in v_def) = 0 then
      v_missing := v_missing || v_mode;
    end if;
  end loop;
  if cardinality(v_missing) = 0 then
    return; -- already allowed
  end if;

  -- v_def is "CHECK (<expression>)": keep <expression> and allow the new modes too.
  execute 'alter table public.sales_payments drop constraint sales_payments_mode_check';
  execute 'alter table public.sales_payments add constraint sales_payments_mode_check CHECK ((mode = ANY ('
          || quote_literal(v_missing::text) || '::text[])) OR ' || substr(v_def, 7) || ') not valid';
  -- Validating separately takes a lighter lock than adding a validated check.
  execute 'alter table public.sales_payments validate constraint sales_payments_mode_check';
end;
$$;

-- These are part of the bill's own payments, never "collected later" against a credit bill.
alter table public.sales_payments add constraint sales_payments_trade_not_collection
  check (not (is_collection and mode in ('exchange', 'finance', 'bank_offer', 'voucher'))) not valid;
alter table public.sales_payments validate constraint sales_payments_trade_not_collection;
