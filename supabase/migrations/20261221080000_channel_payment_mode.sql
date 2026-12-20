-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · "Paid on the app": an order from an app or a marketplace is paid by
-- the app's payout, not at the counter
-- ════════════════════════════════════════════════════════════════════════════
-- sales_payments.mode = 'channel'
--   The bill of an order that came through Swiggy / Zomato / Amazon / ONDC … is
--   paid by that app later, in its payout (net of its fees, TCS and TDS). Until
--   the payout arrives the app owes it: it is not money received that day.
--   20261221080100_channels_w2.sql only lets it on a bill that carries the app.
--
-- credit_notes.refund_mode = 'channel'
--   The app refunded the customer and takes it back from its payout: the shop
--   pays nothing out of the drawer or the bank. Written only through
--   refund_channel_bill (20261221080100).
--
-- Both lists are only ever WIDENED (the pattern of 20261219050000 and
-- 20261219110000): whatever an earlier migration allows stays allowed, and the
-- new check is built from the current one so another migration widening the
-- same list composes with this one in any order. The live app never writes
-- 'channel', so it keeps working unchanged before the new code is deployed.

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
  if position('''channel''' in v_def) > 0 then
    return; -- already allowed
  end if;
  -- v_def is "CHECK (<expression>)": keep <expression> and allow 'channel' too.
  execute 'alter table public.sales_payments drop constraint sales_payments_mode_check';
  execute 'alter table public.sales_payments add constraint sales_payments_mode_check CHECK ((mode = ''channel''::text) OR '
          || substr(v_def, 7) || ') not valid';
  execute 'alter table public.sales_payments validate constraint sales_payments_mode_check';
end;
$$;

-- An app pays its orders in its payout: never "collected later" against a bill.
alter table public.sales_payments add constraint sales_payments_channel_not_collection
  check (not (is_collection and mode = 'channel')) not valid;
alter table public.sales_payments validate constraint sales_payments_channel_not_collection;

do $$
declare
  v_def text;
begin
  select pg_get_constraintdef(c.oid) into v_def
  from pg_constraint c
  where c.conrelid = 'public.credit_notes'::regclass and c.conname = 'credit_notes_refund_mode_check';
  if v_def is null then
    raise exception 'credit_notes_refund_mode_check was not found';
  end if;
  if position('''channel''' in v_def) > 0 then
    return;
  end if;
  execute 'alter table public.credit_notes drop constraint credit_notes_refund_mode_check';
  execute 'alter table public.credit_notes add constraint credit_notes_refund_mode_check CHECK ((refund_mode = ''channel''::text) OR '
          || substr(v_def, 7) || ') not valid';
  execute 'alter table public.credit_notes validate constraint credit_notes_refund_mode_check';
end;
$$;
