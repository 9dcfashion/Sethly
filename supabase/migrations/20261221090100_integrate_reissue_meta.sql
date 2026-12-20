-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 integration (2/4): Change buyer and the bill's meta
-- ════════════════════════════════════════════════════════════════════════════
-- Corrections' reissue copies the old bill's meta (and every line's meta) onto the new
-- bill, so every AFTER INSERT trigger that reads meta fires again for it.
--   * Cancel route: the old bill is cancelled first, its cancel triggers undo what its
--     insert did (stock kept at another outlet, order deliveries, ...), and the new bill
--     does it again: one sale. The hand-over status of a piece already given to the
--     customer is carried to the new record.
--   * Credit-note route (month filed): the old bill stays, so its effects stay. The new
--     bill's lines must not move the kept piece again, record the order delivery again or
--     copy the prescription again: those triggers skip while
--     current_setting('sethly.reissue') = 'credit_note:<old bill id>' (set only by
--     reissue_sales_invoice, transaction-local; meta from an app payload cannot fake it).
--   * A cancellation charge billed from an order was approved once: the reissue does not
--     ask for (or spend) the approval again.
--   * A bill that sent goods to your own other outlet (meta.stock_transfer) is not moved
--     to another buyer: cancel it and make the right document.
-- Khata (D18): the new bill carries meta.replaces_invoice_id + meta.move_reason, so the
-- wrong customer's statement keeps the bill and shows "taken off: posted by mistake"
-- (khata_on_invoice_replaces records the move).
-- Re-created, same signatures: reissue_sales_invoice (20261221020000), reserve_on_sale
-- (20261221070300, the hand-over trigger), advance_order_line_billed (20261221060100),
-- prescription_on_sale (20261221070100), corrections_reissue_block (20261221020000).
-- Other features adding a meta trigger on bills: skip under 'credit_note:%' when the
-- effect is physical or once-only.

-- ── 1. reissue_sales_invoice ────────────────────────────────────────────────
create or replace function public.reissue_sales_invoice(p_invoice_id uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_actor uuid := auth.uid();
  v_client uuid := nullif(p ->> 'client_uuid', '')::uuid;
  v_reason text := trim(coalesce(p ->> 'reason', ''));
  v_buyer jsonb := coalesce(p -> 'buyer', '{}'::jsonb);
  v_customer_id uuid := nullif(p ->> 'customer_id', '')::uuid;
  v_approval uuid := nullif(p ->> 'approval_id', '')::uuid;
  v_existing public.invoice_reissues;
  v_old public.sales_invoices;
  v_new public.sales_invoices;
  v_customer public.customers;
  v_name text; v_gstin text; v_phone text; v_email text; v_address text; v_pincode text; v_state text;
  v_supply text;
  v_block text;
  v_method text;
  v_why text;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_series public.invoice_series;
  v_number text;
  v_new_id uuid := gen_random_uuid();
  v_khata bigint;
  v_due bigint;
  v_applied bigint := 0;
  v_kept bigint := 0;
  v_moved bigint := 0;
  v_cn_series public.invoice_series;
  v_note_id uuid;
  v_note_number text;
  v_irn_due boolean := false;
  v_serials jsonb;
  v_s jsonb;
  v_item record;
  v_line public.sales_invoice_items;
  v_new_line public.sales_invoice_items;
  v_product public.products;
  v_pay public.sales_payments;
  v_new_pay uuid;
  v_pairs jsonb := '[]'::jsonb;
  v_seen uuid[];
  v_order uuid;
  v_limit bigint;
  v_balance bigint;
  v_over jsonb;
  v_reissue_id uuid := gen_random_uuid();
  v_track boolean;
  v_prev_no_return text;
  v_res public.stock_reservations;
begin
  if v_client is null then
    raise exception 'Missing request id';
  end if;
  -- A retried "Confirm" returns what was already done.
  select * into v_existing from public.invoice_reissues where client_uuid = v_client;
  if found then
    if v_existing.old_invoice_id <> p_invoice_id then
      raise exception 'Duplicate request id';
    end if;
    return jsonb_build_object('reissue_id', v_existing.id, 'new_invoice_id', v_existing.new_invoice_id,
      'new_invoice_number', (select i.invoice_number from public.sales_invoices i where i.id = v_existing.new_invoice_id),
      'method', v_existing.method, 'credit_note_id', v_existing.credit_note_id,
      'credit_note_number', (select c.credit_note_number from public.credit_notes c where c.id = v_existing.credit_note_id),
      'irn_cancel_due', v_existing.irn_cancel_due, 'moved_paise', v_existing.moved_paise, 'due_paise', v_existing.due_paise,
      'over_limit', v_existing.over_limit, 'old_customer_id', (v_existing.old_buyer ->> 'customer_id'),
      'new_customer_id', (v_existing.new_buyer ->> 'customer_id'), 'duplicate', true);
  end if;

  select * into v_old from public.sales_invoices where id = p_invoice_id for update;
  if not found or not public.is_member(v_old.business_id) then
    raise exception 'You are not allowed to change this bill' using errcode = '42501';
  end if;
  if v_approval is not null then
    perform public.use_approval(v_approval, array['cancel_bill'], v_old.business_id, v_actor, v_old.id, false);
  end if;
  if not public.has_perm(v_old.business_id, 'sales.cancel') or not public.can_access_outlet(v_old.outlet_id) then
    raise exception 'Changing the buyer cancels this bill: a manager has to approve it.' using errcode = '42501', hint = 'needs_approval';
  end if;
  if length(v_reason) < 3 then
    raise exception 'Say why the buyer is changed';
  end if;
  if length(v_reason) > 200 then
    v_reason := left(v_reason, 200);
  end if;
  v_block := public.corrections_reissue_block(v_old);
  if v_block is not null then
    raise exception '%', v_block using hint = 'reissue_blocked';
  end if;
  select m.method, m.why into v_method, v_why from public.corrections_reissue_method(v_old) m;

  -- The new buyer.
  if v_customer_id is not null then
    select * into v_customer from public.customers where id = v_customer_id and business_id = v_old.business_id;
    if not found then
      raise exception 'Customer not found';
    end if;
  end if;
  v_gstin := nullif(upper(regexp_replace(coalesce(case when v_buyer ? 'gstin' then v_buyer ->> 'gstin' else v_customer.gstin end, ''), '\s', '', 'g')), '');
  v_name := nullif(trim(coalesce(case when v_buyer ? 'name' then v_buyer ->> 'name' else v_customer.name end, '')), '');
  v_phone := nullif(trim(coalesce(case when v_buyer ? 'phone' then v_buyer ->> 'phone' else v_customer.phone end, '')), '');
  v_email := nullif(lower(trim(coalesce(case when v_buyer ? 'email' then v_buyer ->> 'email' else v_customer.email end, ''))), '');
  v_address := nullif(trim(coalesce(case when v_buyer ? 'address' then v_buyer ->> 'address'
                                     else concat_ws(', ', v_customer.address_line1, v_customer.address_line2, v_customer.city) end, '')), '');
  v_pincode := nullif(trim(coalesce(case when v_buyer ? 'pincode' then v_buyer ->> 'pincode' else v_customer.pincode end, '')), '');
  v_state := nullif(trim(coalesce(case when v_buyer ? 'state_code' then v_buyer ->> 'state_code' else v_customer.state_code end, '')), '');
  if v_gstin is not null and v_gstin !~ '^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$' then
    raise exception 'Check the GSTIN: it should look like 27AAPFU0939F1ZV' using hint = 'invalid';
  end if;
  if v_gstin is not null and v_name is null then
    raise exception 'Enter the buyer''s name (as on their GST registration)' using hint = 'invalid';
  end if;
  if v_pincode is not null and v_pincode !~ '^[1-9][0-9]{5}$' then
    raise exception 'Check the PIN code' using hint = 'invalid';
  end if;
  if v_state is not null and v_state !~ '^[0-9]{2}$' then
    v_state := null;
  end if;
  v_supply := case when v_gstin is not null then 'b2b' else 'b2c' end;
  if v_gstin is not null then
    v_state := left(v_gstin, 2);
  end if;
  if v_customer_id is not distinct from v_old.customer_id
     and v_gstin is not distinct from v_old.customer_gstin
     and coalesce(v_name, '') = coalesce(v_old.customer_name, '') then
    raise exception 'That is already the buyer on this bill' using hint = 'invalid';
  end if;

  v_khata := public.corrections_khata_collections(v_old.id);
  if v_method = 'cancel' then
    v_due := v_old.amount_due_paise + v_khata;
  else
    v_kept := case when v_customer_id is distinct from v_old.customer_id then v_khata else 0 end;
    v_due := v_old.amount_due_paise + v_kept;
    v_applied := v_old.total_paise - v_due;
  end if;
  if v_due > 0 and v_customer_id is null then
    raise exception 'Rs % of this bill is still unpaid (khata). Pick a customer from your list to move it to.',
      to_char(v_due / 100.0, 'FM999999999990.00') using hint = 'needs_customer';
  end if;
  v_irn_due := v_method = 'cancel' and exists (
    select 1 from public.invoice_irns r where r.invoice_id = v_old.id and r.status = 'active');

  -- Serial pieces on the bill: sold again on the new bill (same warranty).
  select coalesce(jsonb_agg(jsonb_build_object('line_no', it.line_no, 'serial', s.serial, 'serial_id', s.serial_id,
                                               'sold_on', ps.sold_on, 'warranty_until', ps.warranty_until)), '[]'::jsonb)
  into v_serials
  from public.sales_item_serials s
  join public.sales_invoice_items it on it.id = s.invoice_item_id
  join public.product_serials ps on ps.id = s.serial_id
  where s.invoice_id = v_old.id and s.state = 'sold';

  -- The new number first, so the old bill can name it.
  v_series := public.lock_series(v_old.business_id, v_old.outlet_id, null, 'invoice', v_fy);
  v_number := public.format_series_number(v_series.number_format, v_series.prefix, v_fy, v_series.next_number);
  update public.invoice_series set next_number = v_series.next_number + 1 where id = v_series.id;

  if v_method = 'cancel' then
    -- Stock back exactly as it went out (as cancel_sales_invoice does); the new bill takes it again below.
    for v_item in
      select m.product_id, sum(m.quantity_delta) as qty
      from public.stock_movements m
      where m.source_table = 'sales_invoices' and m.source_id = v_old.id and m.movement_type = 'sale'
      group by m.product_id
      having sum(m.quantity_delta) <> 0
      order by m.product_id
    loop
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_old.business_id, v_old.outlet_id, v_item.product_id, -v_item.qty, 'sale_cancel',
              'sales_invoices', v_old.id, left('Cancelled ' || v_old.invoice_number || ': buyer changed, reissued as ' || v_number, 300), v_actor);
    end loop;
    -- The cancel triggers give back what the bill used: khata receipts' money, store credit, an
    -- advance, gift vouchers, serial pieces, recipe stock, reward points. The month and day locks apply.
    update public.sales_invoices
    set status = 'cancelled', cancelled_at = now(), cancelled_by = v_actor,
        cancel_reason = left(v_reason || ' · buyer changed, reissued as ' || v_number, 300), amount_due_paise = 0
    where id = v_old.id;
    update public.notification_jobs
    set status = 'failed', last_error = 'Invoice was cancelled before sending'
    where related_table = 'sales_invoices' and related_id = v_old.id and status = 'queued';
  else
    -- A credit note for the whole bill, dated today, against the old bill.
    v_cn_series := public.lock_series(v_old.business_id, v_old.outlet_id, null, 'credit_note', v_fy);
    v_note_number := public.format_series_number(v_cn_series.number_format, v_cn_series.prefix, v_fy, v_cn_series.next_number);
    update public.invoice_series set next_number = v_cn_series.next_number + 1 where id = v_cn_series.id;
    v_note_id := gen_random_uuid();
    insert into public.credit_notes (
      id, business_id, outlet_id, invoice_id, series_id, credit_note_number, financial_year, credit_note_date,
      seller_gstin, reason, restock, is_inter_state,
      taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, round_off_paise, total_paise,
      adjusted_against_due_paise, refund_paise, refund_mode, created_by
    ) values (
      v_note_id, v_old.business_id, v_old.outlet_id, v_old.id, v_cn_series.id, v_note_number, v_fy, v_today,
      v_old.seller_gstin, left('Buyer changed: ' || v_reason || ' · new bill ' || v_number, 300), true, v_old.is_inter_state,
      v_old.taxable_paise, v_old.cgst_paise, v_old.sgst_paise, v_old.igst_paise, v_old.cess_paise, v_old.round_off_paise,
      v_old.total_paise,
      -- What was owed on the old bill, plus what pays for the new one; the rest is kept as store credit.
      v_old.amount_due_paise + v_applied, v_kept, null, v_actor
    );
    -- Nothing physically comes back (the new bill sells the same lines), so a product marked
    -- "cannot be returned" is no reason to refuse this note (refunds guard on credit_note_items).
    v_prev_no_return := current_setting('sethly.allow_no_return', true);
    perform set_config('sethly.allow_no_return', 'on', true);
    for v_line in select * from public.sales_invoice_items where invoice_id = v_old.id order by line_no loop
      insert into public.credit_note_items (
        credit_note_id, business_id, invoice_item_id, line_no, product_id, description, hsn_code, quantity,
        unit_code, unit_price_paise, taxable_paise, gst_rate, cess_rate,
        cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise, return_reason, restocked
      ) values (
        v_note_id, v_old.business_id, v_line.id, v_line.line_no, v_line.product_id, v_line.description, v_line.hsn_code,
        v_line.quantity, v_line.unit_code, v_line.unit_price_paise, v_line.taxable_paise, v_line.gst_rate, v_line.cess_rate,
        v_line.cgst_paise, v_line.sgst_paise, v_line.igst_paise, v_line.cess_paise, v_line.total_paise, 'other', true
      );
    end loop;
    perform set_config('sethly.allow_no_return', coalesce(v_prev_no_return, ''), true);
    -- Stock back as a return would (the new bill takes it again below).
    for v_item in
      select m.product_id, sum(m.quantity_delta) as qty
      from public.stock_movements m
      where m.source_table = 'sales_invoices' and m.source_id = v_old.id and m.movement_type = 'sale'
      group by m.product_id
      having sum(m.quantity_delta) <> 0
      order by m.product_id
    loop
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_old.business_id, v_old.outlet_id, v_item.product_id, -v_item.qty, 'sale_return',
              'credit_notes', v_note_id, left('Credit note ' || v_note_number || ': buyer changed on ' || v_old.invoice_number, 300), v_actor);
    end loop;
    if v_old.amount_due_paise > 0 then
      update public.sales_invoices set amount_due_paise = 0 where id = v_old.id;
    end if;
    if v_applied + v_kept > 0 then
      insert into public.store_credits (business_id, outlet_id, credit_note_id, customer_id, customer_name, customer_phone,
                                        code, original_paise, balance_paise, created_by)
      values (v_old.business_id, v_old.outlet_id, v_note_id, v_old.customer_id, v_old.customer_name, v_old.customer_phone,
              v_note_number, v_applied + v_kept, v_applied + v_kept, v_actor);
      insert into public.store_credit_entries (business_id, store_credit_id, kind, amount_paise, note, created_by)
      select v_old.business_id, sc.id, 'issued', v_applied + v_kept,
             left('Credit note ' || v_note_number || ': buyer changed on ' || v_old.invoice_number, 300), v_actor
      from public.store_credits sc where sc.credit_note_id = v_note_id;
    end if;
  end if;

  -- The new bill: same lines and values (every column, so features that add columns keep theirs), new
  -- number, today, the new buyer. It names the bill it replaces.
  v_new := jsonb_populate_record(null::public.sales_invoices, to_jsonb(v_old) || jsonb_build_object(
    'id', v_new_id, 'series_id', v_series.id, 'pos_device_id', null, 'invoice_number', v_number,
    'financial_year', v_fy, 'invoice_date', v_today,
    'customer_id', v_customer_id, 'customer_name', v_name, 'customer_phone', v_phone, 'customer_email', v_email,
    'customer_gstin', v_gstin, 'customer_address', v_address, 'customer_pincode', v_pincode,
    'customer_state_code', v_state, 'supply_type', v_supply, 'amount_due_paise', v_due,
    'status', 'posted', 'cancelled_at', null, 'cancelled_by', null, 'cancel_reason', null,
    'public_token', public.random_token(), 'public_token_revoked_at', null,
    'client_uuid', v_client, 'source', 'back_office', 'created_by', v_actor, 'created_at', now(), 'updated_at', now(),
    'notes', left(concat_ws(' · ', nullif(trim(coalesce(v_old.notes, '')), ''),
                  format('Issued in place of bill %s dated %s (buyer corrected)', v_old.invoice_number,
                         to_char(v_old.invoice_date, 'DD/MM/YYYY'))), 500),
    'meta', coalesce(v_old.meta, '{}'::jsonb) || jsonb_build_object('reissue_of', v_old.id, 'reissue_of_number', v_old.invoice_number,
                                                                    -- khata: the first customer's statement shows the bill moved away
                                                                    'replaces_invoice_id', v_old.id, 'move_reason', v_reason)
  ));
  -- wave 2 (integrate): the meta triggers on the new bill and its lines know it is a reissue.
  perform set_config('sethly.reissue', v_method || ':' || v_old.id::text, true);
  insert into public.sales_invoices select (v_new).*;

  for v_line in select * from public.sales_invoice_items where invoice_id = v_old.id order by line_no loop
    v_seen := array(select m.id from public.stock_movements m
                    where m.source_table = 'sales_invoices' and m.source_id = v_new_id and m.movement_type = 'consumption');
    v_new_line := jsonb_populate_record(null::public.sales_invoice_items, to_jsonb(v_line) || jsonb_build_object(
      'id', gen_random_uuid(), 'invoice_id', v_new_id, 'created_at', now(), 'updated_at', now()));
    insert into public.sales_invoice_items select (v_new_line).*;
    -- Credit-note route: recipe stock was used once by the first sale and a credit note does not give it
    -- back, so the second use is undone. (A kit's parts did come back on the credit note.)
    if v_method = 'credit_note'
       and not coalesce((select pr.is_kit from public.products pr where pr.id = v_line.product_id), false) then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      select v_old.business_id, m.outlet_id, m.product_id, -sum(m.quantity_delta), 'consumption_reversal',
             'sales_invoices', v_new_id, left('Already used on ' || v_old.invoice_number || ' (buyer changed)', 300), v_actor
      from public.stock_movements m
      where m.source_table = 'sales_invoices' and m.source_id = v_new_id and m.movement_type = 'consumption'
        and m.id <> all (v_seen)
      group by m.outlet_id, m.product_id
      having sum(m.quantity_delta) <> 0;
    end if;
  end loop;

  perform set_config('sethly.reissue', '', true);
  if v_method = 'cancel' then
    for v_res in
      select r.* from public.stock_reservations r
      where r.sales_invoice_id = v_old.id and r.status = 'handed_over'
    loop
      update public.stock_reservations n
      set status = 'handed_over', handed_over_at = v_res.handed_over_at, handed_over_by = v_res.handed_over_by
      from public.sales_invoice_items ni, public.sales_invoice_items oi
      where n.sales_invoice_item_id = ni.id and ni.invoice_id = v_new_id
        and oi.id = v_res.sales_invoice_item_id and ni.line_no = oi.line_no and n.status = 'kept';
    end loop;
  end if;

  -- The new bill takes the stock the old one gave back.
  for v_item in
    select m.product_id, sum(m.quantity_delta) as qty
    from public.stock_movements m
    where m.source_table = 'sales_invoices' and m.source_id = v_old.id and m.movement_type = 'sale'
    group by m.product_id
    having sum(m.quantity_delta) <> 0
    order by m.product_id
  loop
    insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                        source_table, source_id, note, created_by)
    values (v_old.business_id, v_old.outlet_id, v_item.product_id, v_item.qty, 'sale',
            'sales_invoices', v_new_id, left('Sale ' || v_number || ' (in place of ' || v_old.invoice_number || ')', 300), v_actor);
  end loop;

  for v_s in select value from jsonb_array_elements(v_serials) loop
    select * into v_new_line from public.sales_invoice_items where invoice_id = v_new_id and line_no = (v_s ->> 'line_no')::integer;
    select * into v_product from public.products where id = v_new_line.product_id;
    perform public.trade_sell_serial(v_new, v_new_line, v_product, v_s ->> 'serial', v_actor);
    update public.product_serials
    set sold_on = coalesce(nullif(v_s ->> 'sold_on', '')::date, sold_on),
        warranty_until = nullif(v_s ->> 'warranty_until', '')::date
    where id = (v_s ->> 'serial_id')::uuid;
  end loop;

  -- Payments: the money already taken moves to the new bill. Nothing is charged again.
  if v_method = 'cancel' then
    for v_pay in
      select sp.* from public.sales_payments sp
      where sp.invoice_id = v_old.id
        -- a khata receipt's share went back to that customer's account with the cancel
        and not exists (select 1 from public.khata_allocations a where a.sales_payment_id = sp.id)
      order by sp.created_at, sp.id
    loop
      insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, is_collection, received_on, created_by)
      values (v_new_id, v_old.business_id, v_pay.mode, v_pay.amount_paise, v_pay.reference, v_pay.is_collection,
              -- Cash: the drawer took the old bill's cash out when it was cancelled, so it comes back in now.
              case when v_pay.mode = 'cash' then v_today else v_pay.received_on end, v_actor)
      returning id into v_new_pay;
      if v_pay.mode <> 'credit' then
        v_moved := v_moved + v_pay.amount_paise;
      end if;
      v_pairs := v_pairs || jsonb_build_object('old', v_pay.id, 'new', v_new_pay);
    end loop;
  else
    if v_applied > 0 then
      insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, is_collection, received_on, created_by)
      values (v_new_id, v_old.business_id, 'store_credit', v_applied, v_note_number, false, v_today, v_actor);
      v_moved := v_applied;
    end if;
    if v_due > 0 then
      insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, is_collection, received_on, created_by)
      values (v_new_id, v_old.business_id, 'credit', v_due, null, false, v_today, v_actor);
    end if;
  end if;

  -- The tip, the table order and the transport details follow the bill.
  update public.bill_tips set invoice_id = v_new_id where invoice_id = v_old.id;
  update public.order_bills set invoice_id = v_new_id, client_uuid = v_client where invoice_id = v_old.id
  returning order_id into v_order;
  if v_order is not null then
    begin
      perform public.loyalty_earn(v_new_id, v_order);
    exception when others then
      raise warning 'Reward points were not given for bill %: %', v_number, sqlerrm;
    end;
  end if;
  insert into public.invoice_transport_details
  select (jsonb_populate_record(null::public.invoice_transport_details, to_jsonb(t) || jsonb_build_object(
            'invoice_id', v_new_id, 'updated_by', v_actor, 'created_at', now(), 'updated_at', now()))).*
  from public.invoice_transport_details t where t.invoice_id = v_old.id;

  -- The new customer's khata limit: the khata trigger refused the bill if the business blocks it and
  -- this person may not allow it; otherwise an override is logged.
  if v_customer_id is not null and v_due > 0 and v_customer_id is distinct from v_old.customer_id then
    select k.credit_limit_paise into v_limit from public.customer_khata k where k.customer_id = v_customer_id;
    v_balance := public.khata_balance_of(v_customer_id);
    if v_limit is not null and v_balance > v_limit then
      v_over := jsonb_build_object('limit_paise', v_limit, 'balance_paise', v_balance, 'over_paise', v_balance - v_limit,
                                   'allowed_by', v_actor);
      perform public.write_audit(v_old.business_id, v_actor, 'khata.over_limit_allowed', 'sales_invoices', v_new_id, null,
        jsonb_build_object('invoice_number', v_number, 'customer_id', v_customer_id) || v_over);
    end if;
  end if;

  insert into public.invoice_reissues (id, business_id, outlet_id, client_uuid, old_invoice_id, new_invoice_id, credit_note_id,
                                       method, reason, old_buyer, new_buyer, moved_paise, due_paise, kept_paise,
                                       irn_cancel_due, over_limit, created_by)
  values (v_reissue_id, v_old.business_id, v_old.outlet_id, v_client, v_old.id, v_new_id, v_note_id, v_method, v_reason,
          jsonb_build_object('customer_id', v_old.customer_id, 'name', v_old.customer_name, 'gstin', v_old.customer_gstin,
                             'phone', v_old.customer_phone, 'supply_type', v_old.supply_type),
          jsonb_build_object('customer_id', v_customer_id, 'name', v_name, 'gstin', v_gstin, 'phone', v_phone,
                             'supply_type', v_supply),
          v_moved, v_due, v_kept, v_irn_due, v_over, v_actor);
  insert into public.invoice_reissue_payments (business_id, reissue_id, old_payment_id, new_payment_id)
  select v_old.business_id, v_reissue_id, (x ->> 'old')::uuid, (x ->> 'new')::uuid from jsonb_array_elements(v_pairs) x;

  if v_method = 'cancel' then
    perform public.write_audit(v_old.business_id, v_actor, 'sale.cancelled', 'sales_invoices', v_old.id,
      jsonb_build_object('status', 'posted', 'total_paise', v_old.total_paise),
      jsonb_build_object('status', 'cancelled', 'reason', v_reason, 'invoice_number', v_old.invoice_number,
                         'reissued_as', v_number));
  else
    perform public.write_audit(v_old.business_id, v_actor, 'sale.credit_note', 'credit_notes', v_note_id, null,
      jsonb_build_object('credit_note_number', v_note_number, 'invoice_number', v_old.invoice_number,
                         'total_paise', v_old.total_paise, 'reason', v_reason, 'reissued_as', v_number));
  end if;
  perform public.write_audit(v_old.business_id, v_actor, 'sale.reissued', 'sales_invoices', v_new_id,
    jsonb_build_object('invoice_number', v_old.invoice_number, 'customer_id', v_old.customer_id,
                       'customer_name', v_old.customer_name, 'customer_gstin', v_old.customer_gstin,
                       'created_by', v_old.created_by),
    jsonb_build_object('invoice_number', v_number, 'customer_id', v_customer_id, 'customer_name', v_name,
                       'customer_gstin', v_gstin, 'method', v_method, 'reason', v_reason, 'moved_paise', v_moved,
                       'credit_note_number', v_note_number));

  return jsonb_build_object('reissue_id', v_reissue_id, 'new_invoice_id', v_new_id, 'new_invoice_number', v_number,
    'method', v_method, 'credit_note_id', v_note_id, 'credit_note_number', v_note_number, 'irn_cancel_due', v_irn_due,
    'moved_paise', v_moved, 'due_paise', v_due, 'over_limit', v_over, 'old_customer_id', v_old.customer_id,
    'new_customer_id', v_customer_id, 'duplicate', false);
end;
$$;

-- ── 2. corrections_reissue_block ────────────────────────────────────────────
create or replace function public.corrections_reissue_block(p_inv public.sales_invoices)
returns text
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  v_lock boolean := public.gst_period_locked(p_inv.business_id, p_inv.invoice_date);
  v_old_irn boolean := exists (
    select 1 from public.invoice_irns r
    where r.invoice_id = p_inv.id and r.status = 'active' and now() - r.ack_date > interval '24 hours');
  v_trade boolean := exists (
    select 1 from public.sales_payments sp
    where sp.invoice_id = p_inv.id and sp.mode in ('exchange', 'finance', 'bank_offer'));
begin
  if p_inv.status <> 'posted' then
    return 'This bill is cancelled.';
  end if;
  if exists (select 1 from public.credit_notes c where c.invoice_id = p_inv.id) then
    return 'This bill has a return or credit note against it, so its buyer cannot be changed. Make a credit note for the rest and a new bill instead.';
  end if;
  if jsonb_typeof(p_inv.meta) = 'object' and p_inv.meta ? 'stock_transfer' then
    return 'This bill sent goods to your own outlet. Cancel it and make the right document instead.';
  end if;
  if p_inv.tax_by_operator then
    return 'This is an app order on which the app pays the GST: its buyer is the app''s customer.';
  end if;
  if exists (select 1 from public.margin_sales m where m.invoice_id = p_inv.id) then
    return 'A second-hand (margin scheme) bill cannot change buyer here. Return the piece and sell it again.';
  end if;
  if (v_lock or v_old_irn or v_trade)
     and p_inv.cgst_paise + p_inv.sgst_paise + p_inv.igst_paise + p_inv.cess_paise > 0
     and public.ist_today() > public.corrections_cn_deadline(p_inv.invoice_date) then
    return format('Bill %s is dated %s. GST credit notes for it were allowed only until %s (section 34), so it cannot be corrected under GST now.',
                  p_inv.invoice_number, to_char(p_inv.invoice_date, 'DD/MM/YYYY'),
                  to_char(public.corrections_cn_deadline(p_inv.invoice_date), 'DD/MM/YYYY'));
  end if;
  return null;
end;
$$;

-- ── 3. reserve_on_sale (hand over at another outlet) ────────────────────────
create or replace function public.reserve_on_sale()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_raw text := coalesce(new.meta ->> 'handover_outlet_id', '');
  v_inv record;
  v_at public.outlets;
  v_billed public.outlets;
  v_product public.products;
  v_qty numeric;
  v_res uuid;
begin
  if jsonb_typeof(new.meta) <> 'object' or v_raw = '' or new.product_id is null then
    return null;
  end if;
  -- wave 2 (integrate): Change buyer by credit note: the old bill keeps its kept piece.
  if coalesce(current_setting('sethly.reissue', true), '') like 'credit_note:%' then
    return null;
  end if;
  if v_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Line %: the outlet to hand over at is not valid', new.line_no using hint = 'invalid';
  end if;
  select s.id, s.business_id, s.outlet_id, s.invoice_number, s.status, s.source, s.created_by, s.customer_name, s.customer_phone
  into v_inv from public.sales_invoices s where s.id = new.invoice_id;
  if not found or v_inv.status <> 'posted' or (v_raw::uuid) = v_inv.outlet_id then
    return null;
  end if;
  select * into v_at from public.outlets where id = v_raw::uuid and business_id = new.business_id;
  if not found then
    raise exception 'The outlet to hand over at is not one of yours' using hint = 'invalid';
  end if;
  if not v_at.is_active then
    raise exception '% is closed, so nothing can be handed over there', v_at.name using hint = 'invalid';
  end if;
  select * into v_product from public.products where id = new.product_id;
  if not found or not coalesce(v_product.track_inventory, false) then
    return null;
  end if;
  select * into v_billed from public.outlets where id = v_inv.outlet_id;
  v_qty := round(new.quantity * coalesce(nullif(new.unit_factor, 0), 1), 3);

  insert into public.stock_reservations (business_id, product_id, outlet_id, billed_outlet_id, product_name, outlet_name,
                                         billed_outlet_name, quantity, unit_code, sales_invoice_id, sales_invoice_item_id,
                                         invoice_number, customer_name, customer_phone, created_by)
  values (new.business_id, v_product.id, v_at.id, v_billed.id, v_product.name, v_at.name, v_billed.name, v_qty,
          v_product.unit_code, v_inv.id, new.id, v_inv.invoice_number, v_inv.customer_name, v_inv.customer_phone, v_inv.created_by)
  returning id into v_res;

  -- B → A before the sale takes it out of A: A stays where it was, B has one less.
  insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                      source_table, source_id, note, created_by)
  values (new.business_id, v_at.id, v_product.id, -v_qty, 'transfer_out', 'stock_reservations', v_res,
          left(format('Kept for bill %s (%s): hand over here', v_inv.invoice_number, v_billed.name), 300), v_inv.created_by),
         (new.business_id, v_billed.id, v_product.id, v_qty, 'transfer_in', 'stock_reservations', v_res,
          left(format('Bill %s: handed over at %s', v_inv.invoice_number, v_at.name), 300), v_inv.created_by);
  -- An offline bill is already printed and handed over: never refused at sync.
  if v_inv.source is distinct from 'pos_offline' then
    perform public.assert_stock_available(new.business_id, v_at.id, v_product.id);
  end if;
  return null;
end;
$$;

-- ── 4. advance_order_line_billed (sales orders) ────────────────────────────
create or replace function public.advance_order_line_billed()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_order_id uuid;
  v_line_id uuid;
  v_approval_id uuid;
  v_order public.advance_orders;
  v_inv public.sales_invoices;
  v_item public.advance_order_items;
  v_approval public.manager_approvals;
  v_reissue text := coalesce(current_setting('sethly.reissue', true), '');
begin
  begin
    v_order_id := nullif(new.meta ->> 'sales_order_id', '')::uuid;
    v_line_id := nullif(new.meta ->> 'sales_order_line_id', '')::uuid;
    v_approval_id := nullif(new.meta ->> 'approval_id', '')::uuid;
  exception when others then
    raise exception 'Line %: the order on this line is not valid', new.line_no using hint = 'invalid';
  end;
  if v_order_id is null then
    return null;
  end if;
  -- wave 2 (integrate): Change buyer by credit note: the old bill keeps its delivery.
  if v_reissue like 'credit_note:%' then
    return null;
  end if;
  select * into v_order from public.advance_orders where id = v_order_id and business_id = new.business_id;
  if not found then
    raise exception 'Line %: the order on this line was not found', new.line_no using hint = 'invalid';
  end if;
  if v_order.status = 'cancelled' then
    raise exception 'Order #% is cancelled', v_order.order_no using hint = 'order_closed';
  end if;
  select * into v_inv from public.sales_invoices where id = new.invoice_id;

  if v_line_id is not null then
    select * into v_item from public.advance_order_items where id = v_line_id and order_id = v_order.id;
    if not found then
      raise exception 'Line %: this line is not on order #% any more. Reload the order.', new.line_no, v_order.order_no
        using hint = 'invalid';
    end if;
    insert into public.sales_order_deliveries (business_id, order_id, line_no, invoice_id, invoice_item_id, product_id, quantity)
    values (new.business_id, v_order.id, v_item.line_no, new.invoice_id, new.id, new.product_id, new.quantity);
  end if;

  -- (A reissued bill's cancellation charge was approved and logged when it was first billed.)
  if new.meta ->> 'kind' = 'cancellation_charge' and v_reissue = '' then
    if not public.has_perm_for(v_inv.created_by, new.business_id, 'approvals.grant') then
      select * into v_approval from public.manager_approvals a
      where a.id = v_approval_id and a.business_id = new.business_id and a.kind = 'other' and a.requested_by = v_inv.created_by
      for update;
      if not found then
        raise exception 'A manager has to approve the cancellation charge.' using hint = 'approval_invalid';
      end if;
      if v_approval.used_at is not null then
        raise exception 'This approval has already been used. Ask the manager again.' using hint = 'approval_used';
      end if;
      if v_approval.expires_at < now() then
        raise exception 'The manager''s approval has run out (10 minutes). Ask again.' using hint = 'approval_expired';
      end if;
      if coalesce(v_approval.amount_paise, -1) < new.total_paise then
        raise exception 'The manager approved a smaller charge (%). Ask again.', public.advance_rupees(v_approval.amount_paise)
          using hint = 'approval_invalid';
      end if;
      update public.manager_approvals set used_at = now(), used_document_id = new.invoice_id where id = v_approval.id;
    end if;
    perform public.advance_log(v_order, v_inv.created_by,
      format('Cancellation charge %s on bill %s%s', public.advance_rupees(new.total_paise), v_inv.invoice_number,
             case when v_approval.id is not null then format(' (approved by %s)', public.controls_person(v_approval.approved_by)) else '' end));
    perform public.write_audit(new.business_id, v_inv.created_by, 'advance.cancellation_charge', 'sales_invoices', new.invoice_id, null,
      jsonb_build_object('order_no', v_order.order_no, 'invoice_number', v_inv.invoice_number, 'amount_paise', new.total_paise,
                         'approved_by', v_approval.approved_by, 'approval_id', v_approval.id));
  end if;
  return null;
end;
$$;

-- ── 5. prescription_on_sale ────────────────────────────────────────────────
create or replace function public.prescription_on_sale()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_rx jsonb := new.meta -> 'prescription';
  v_doctor text;
  v_reg text;
  v_patient text;
  v_no text;
  v_photo text;
begin
  if v_rx is null or jsonb_typeof(v_rx) <> 'object' then
    return new;
  end if;
  -- wave 2 (integrate): Change buyer by credit note: the old bill's register row stands.
  if coalesce(current_setting('sethly.reissue', true), '') like 'credit_note:%' then
    return new;
  end if;
  v_doctor := nullif(left(trim(coalesce(v_rx ->> 'doctor', '')), 120), '');
  v_reg := nullif(left(trim(coalesce(v_rx ->> 'reg_no', '')), 40), '');
  v_patient := nullif(left(trim(coalesce(v_rx ->> 'patient', '')), 120), '');
  v_no := nullif(left(trim(coalesce(v_rx ->> 'rx_no', '')), 40), '');
  v_photo := nullif(trim(coalesce(v_rx ->> 'photo_path', '')), '');
  -- A photo must be one of this business's uploads.
  if v_photo is not null and (length(v_photo) > 300 or split_part(v_photo, '/', 1) <> new.business_id::text) then
    v_photo := null;
  end if;
  if v_doctor is null and v_reg is null and v_patient is null and v_no is null and v_photo is null then
    return new;
  end if;
  insert into public.sale_prescriptions (business_id, outlet_id, invoice_id, doctor_name, doctor_reg_no, patient_name, rx_no, photo_path)
  values (new.business_id, new.outlet_id, new.id, v_doctor, v_reg, v_patient, v_no, v_photo)
  on conflict (invoice_id) do nothing;
  return new;
end;
$$;
