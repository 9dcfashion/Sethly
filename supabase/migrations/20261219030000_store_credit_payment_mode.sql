-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · A credit note can pay for a bill ("store credit")
-- ════════════════════════════════════════════════════════════════════════════
-- New payment mode 'store_credit': the part of a bill paid with what is left on
-- a credit note. The payment's reference is the credit note's store-credit code
-- (its number). 20261219030100_exchange.sql adds the store credit balance and the
-- trigger that takes the amount off it.
--
-- Widening the list keeps every existing mode, so the app in production keeps
-- working. NOT VALID + VALIDATE avoids holding a full table lock while the
-- existing rows are checked.
-- MERGE NOTE: other branches may add their own modes here (e.g. an advance
-- adjustment). The final constraint must list the union of all modes.

alter table public.sales_payments drop constraint if exists sales_payments_mode_check;
alter table public.sales_payments add constraint sales_payments_mode_check
  check (mode in ('cash', 'upi', 'card', 'bank_transfer', 'credit', 'store_credit')) not valid;
alter table public.sales_payments validate constraint sales_payments_mode_check;
