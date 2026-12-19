-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Wave 1, final: one bill-posting function, and the last joins
-- ════════════════════════════════════════════════════════════════════════════
-- Runs after every wave-1 migration (it must stay the last to define these).
--
-- 1. post_sales_invoice: ONE definition. Before this, three copies replaced each
--    other (20261219079000 clearance, 20261219090000 channels, 20261219100100
--    retail, which was a copy of the OLD body and dropped the other two). This is
--    the retail body with:
--      * clearance (stock): the owner's timed clearance prices are not the
--        cashier's discount;
--      * offers (retail): offers are not the cashier's discount;
--      * channels: an app order's dish may be billed at the app price it was
--        ordered at.
--    Step 7 compares (discount - offers - clearance) with the role limit, or with
--    the percent a manager approved (max_discount_for, the PIN-approved path).
--    lib/sales/post.ts and lib/pos/cart.ts check the same figure.
--    Callers: post_sales_invoice_trade (verticals, every POS / settle bill),
--    post_sales_invoice_approved (now through the trade wrapper), post_exchange.
-- 2. clearance_allowance_paise: on a line with an offer, the clearance share is
--    the % of what the offer left (so offers and clearance are not counted twice).
-- 3. post_sales_invoice_approved goes through post_sales_invoice_trade, so an
--    approved bill keeps its serials, margin lines and trade tenders.
-- 4. Manager PIN for app orders (channels): cancelling an app order whose food is
--    cooked, and a delivery refused at the door, with a 'cancel_order' approval
--    (the existing kind). That approval also stands for cancelling the order's
--    bill (sales.cancel) inside those wrappers.
-- 5. Returns of a box line written off as damaged (one-screen exchange): the
--    write-off is in pieces too (retail's trigger only did the restock).
-- 6. GST pack: food on which the app pays GST u/s 9(5) goes to GSTR-1 Table 14
--    and 3B 3.1.1(ii) by operator GSTIN and stays out of B2C, nil, HSN and tax
--    figures; the purchase-value line of a margin-scheme sale is left out of
--    supply values. Gift-voucher sales are not invoices, so not in the pack.

-- ── 1. The one post_sales_invoice ───────────────────────────────────────────
create or replace function public.post_sales_invoice(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business_id uuid := (p ->> 'business_id')::uuid;
  v_outlet_id uuid := (p ->> 'outlet_id')::uuid;
  v_client_uuid uuid := (p ->> 'client_uuid')::uuid;
  v_source text := p ->> 'source';
  v_device_id uuid := nullif(p ->> 'device_id', '')::uuid;
  v_offline boolean := (p ->> 'source') = 'pos_offline';
  v_doc_type text := p ->> 'document_type';
  v_supply_type text := coalesce(p ->> 'supply_type', 'b2c');
  v_customer_id uuid := nullif(p ->> 'customer_id', '')::uuid;
  v_cust jsonb := coalesce(p -> 'customer', '{}'::jsonb);
  v_pos_state text := p ->> 'place_of_supply_state';
  v_inter boolean := coalesce((p ->> 'is_inter_state')::boolean, false);
  v_subtotal bigint := (p ->> 'subtotal_paise')::bigint;
  v_discount bigint := coalesce((p ->> 'discount_paise')::bigint, 0);
  v_taxable bigint := (p ->> 'taxable_paise')::bigint;
  v_cgst bigint := coalesce((p ->> 'cgst_paise')::bigint, 0);
  v_sgst bigint := coalesce((p ->> 'sgst_paise')::bigint, 0);
  v_igst bigint := coalesce((p ->> 'igst_paise')::bigint, 0);
  v_cess bigint := coalesce((p ->> 'cess_paise')::bigint, 0);
  v_round_off bigint := coalesce((p ->> 'round_off_paise')::bigint, 0);
  v_total bigint := (p ->> 'total_paise')::bigint;
  v_today date := public.ist_today();
  v_date date;
  v_fy text;
  v_business public.businesses;
  v_outlet public.outlets;
  v_device public.pos_devices;
  v_customer public.customers;
  v_series public.invoice_series;
  v_existing public.sales_invoices;
  v_seller_gstin text;
  v_seller_state text;
  v_number text;
  v_seq bigint;
  v_invoice_id uuid;
  v_item jsonb;
  v_pay jsonb;
  v_line integer := 0;
  v_product public.products;
  v_sum_taxable bigint := 0;
  v_sum_cgst bigint := 0;
  v_sum_sgst bigint := 0;
  v_sum_igst bigint := 0;
  v_sum_cess bigint := 0;
  v_sum_discount bigint := 0;
  v_paid bigint := 0;
  v_due bigint := 0;
  v_max_discount numeric;
  v_discount_pct numeric;
  v_warnings jsonb := '[]'::jsonb;
  v_can_override boolean;
  v_item_count integer;
  -- retail (group M): offers, box/pack units, styles.
  v_offer_discount bigint := 0;
  -- wave 1: what the cashier's limit (or a manager's approval) applies to.
  v_limit_discount bigint;
  v_unit public.product_units;
  v_factor numeric;
  v_list_price bigint;
begin
  -- 1. Idempotency: a retried request returns the invoice that was already posted.
  select * into v_existing from public.sales_invoices where client_uuid = v_client_uuid;
  if found then
    if v_existing.business_id <> v_business_id then
      raise exception 'Duplicate request id';
    end if;
    return jsonb_build_object('invoice_id', v_existing.id, 'invoice_number', v_existing.invoice_number,
                              'public_token', v_existing.public_token, 'duplicate', true, 'warnings', '[]'::jsonb);
  end if;

  -- 2. Who and where.
  select * into v_business from public.businesses where id = v_business_id;
  select * into v_outlet from public.outlets where id = v_outlet_id;
  if v_business.id is null or v_outlet.id is null or v_outlet.business_id <> v_business_id then
    raise exception 'Outlet not found';
  end if;
  if not public.has_perm_for(p_actor, v_business_id, 'sales.create')
     or not public.can_access_outlet_for(p_actor, v_outlet_id) then
    raise exception 'You are not allowed to create bills for this outlet' using errcode = '42501';
  end if;
  if not v_outlet.is_active then
    raise exception 'This outlet is not active';
  end if;
  if v_source not in ('pos_online', 'pos_offline', 'back_office') then
    raise exception 'Unknown bill source';
  end if;

  v_item_count := jsonb_array_length(coalesce(p -> 'items', '[]'::jsonb));
  if v_item_count = 0 then
    raise exception 'A bill needs at least one item';
  end if;

  -- 3. Date and financial year. Online bills are always dated today (IST);
  --    offline bills keep the date they were printed with.
  v_date := case when v_offline then coalesce(nullif(p ->> 'invoice_date', '')::date, v_today) else v_today end;
  if v_date > v_today then
    raise exception 'The bill date cannot be in the future';
  end if;
  v_fy := public.financial_year(v_date);

  -- 4. Seller identity and document type.
  v_seller_gstin := case when v_business.gst_scheme = 'unregistered' then null
                         else coalesce(v_outlet.gstin, v_business.gstin) end;
  v_seller_state := coalesce(left(v_seller_gstin, 2), v_outlet.state_code);

  if (v_business.gst_scheme = 'composition' and v_doc_type <> 'bill_of_supply')
     or (v_business.gst_scheme = 'unregistered' and v_doc_type <> 'cash_memo')
     or (v_business.gst_scheme = 'regular' and v_doc_type not in ('tax_invoice', 'bill_of_supply')) then
    raise exception 'Document type % is not valid for a % business', v_doc_type, v_business.gst_scheme;
  end if;
  if v_inter is distinct from (v_seller_state <> v_pos_state) then
    raise exception 'Inter-state flag does not match the place of supply';
  end if;

  -- 5. Customer.
  if v_customer_id is not null then
    select * into v_customer from public.customers where id = v_customer_id and business_id = v_business_id;
    if not found then
      raise exception 'Customer not found';
    end if;
  end if;
  if v_supply_type = 'b2b' and nullif(v_cust ->> 'gstin', '') is null then
    raise exception 'A B2B bill needs the customer''s GSTIN';
  end if;

  -- 6. Totals must be internally consistent (the CHECK constraints repeat this).
  for v_item in select * from jsonb_array_elements(p -> 'items') loop
    v_sum_taxable := v_sum_taxable + (v_item ->> 'taxable_paise')::bigint;
    v_sum_cgst := v_sum_cgst + coalesce((v_item ->> 'cgst_paise')::bigint, 0);
    v_sum_sgst := v_sum_sgst + coalesce((v_item ->> 'sgst_paise')::bigint, 0);
    v_sum_igst := v_sum_igst + coalesce((v_item ->> 'igst_paise')::bigint, 0);
    v_sum_cess := v_sum_cess + coalesce((v_item ->> 'cess_paise')::bigint, 0);
    v_sum_discount := v_sum_discount + coalesce((v_item ->> 'discount_paise')::bigint, 0);
    -- retail: the offer part of a line discount can never be more than the discount itself.
    if coalesce((v_item ->> 'offer_discount_paise')::bigint, 0) < 0
       or coalesce((v_item ->> 'offer_discount_paise')::bigint, 0) > coalesce((v_item ->> 'discount_paise')::bigint, 0) then
      raise exception 'Offer discount on a line is not valid';
    end if;
    v_offer_discount := v_offer_discount + coalesce((v_item ->> 'offer_discount_paise')::bigint, 0);
  end loop;
  if v_sum_taxable <> v_taxable or v_sum_cgst <> v_cgst or v_sum_sgst <> v_sgst
     or v_sum_igst <> v_igst or v_sum_cess <> v_cess or v_sum_discount <> v_discount then
    raise exception 'Bill totals do not match its lines';
  end if;

  -- 7. Discount limit for the cashier's role (or the percent a manager approved, via
  --    max_discount_for). Neither offers (retail, checked by the app server) nor the owner's
  --    timed clearance prices (stock, 20261219070600) are the cashier's discount.
  v_limit_discount := greatest(v_discount - v_offer_discount
                               - public.clearance_allowance_paise(v_business_id, v_outlet_id, p -> 'items', now()), 0);
  if v_limit_discount > 0 then
    v_max_discount := public.max_discount_for(p_actor, v_business_id);
    v_discount_pct := case when v_subtotal > 0 then round(v_limit_discount * 100.0 / v_subtotal, 2) else 0 end;
    if v_discount_pct > v_max_discount then
      if v_offline then
        -- The customer already has this bill, so it is accepted and flagged.
        v_warnings := v_warnings || jsonb_build_object('code', 'discount_over_limit',
          'message', format('Discount %s%% is above the role limit of %s%%', v_discount_pct, v_max_discount));
        perform public.write_audit(v_business_id, p_actor, 'sale.offline_discount_over_limit', 'sales_invoices', null,
          null, jsonb_build_object('client_uuid', v_client_uuid, 'discount_percent', v_discount_pct, 'limit', v_max_discount));
      else
        raise exception '%', format('Discount of %s%% is above your limit of %s%%', v_discount_pct, v_max_discount)
          using hint = 'discount_over_limit';
      end if;
    end if;
  end if;

  -- 8. Payments: must add up to the bill total; "credit" needs a customer.
  for v_pay in select * from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) loop
    if (v_pay ->> 'amount_paise')::bigint <= 0 then
      raise exception 'Payment amounts must be more than zero';
    end if;
    v_paid := v_paid + (v_pay ->> 'amount_paise')::bigint;
    if v_pay ->> 'mode' = 'credit' then
      v_due := v_due + (v_pay ->> 'amount_paise')::bigint;
    end if;
  end loop;
  if v_paid <> v_total then
    raise exception 'Payments (%) do not add up to the bill total (%)',
      to_char(v_paid / 100.0, 'FM999999999990.00'), to_char(v_total / 100.0, 'FM999999999990.00');
  end if;
  if v_due > 0 and v_customer_id is null then
    raise exception 'Select a customer to give credit';
  end if;

  -- 9. Number. Device series: the device issued the number and the server checks it.
  --    Server series: allocate the next number under a row lock (no gaps, no duplicates).
  if v_device_id is not null then
    select * into v_device from public.pos_devices where id = v_device_id for update;
    if not found or v_device.business_id <> v_business_id or v_device.outlet_id <> v_outlet_id then
      raise exception 'This POS device is not registered for this outlet' using hint = 'device_invalid';
    end if;
    if not v_device.is_active then
      raise exception 'This POS device has been deactivated' using hint = 'device_inactive';
    end if;

    v_series := public.lock_series(v_business_id, v_outlet_id, v_device_id, 'invoice', v_fy);
    v_number := p ->> 'invoice_number';
    -- The device renders numbers from the series format; read the running number back out of it.
    v_seq := public.series_sequence_of(v_series.number_format, v_series.prefix, v_fy, v_number);
    if v_seq is null then
      raise exception 'Bill number % does not belong to this device''s series (%/%)',
        coalesce(v_number, '(none)'), v_series.prefix, v_fy using hint = 'number_invalid';
    end if;
    if v_seq < 1 then
      raise exception 'Bill number % is not valid', v_number using hint = 'number_invalid';
    end if;
    if exists (
      select 1 from public.sales_invoices i
      where i.business_id = v_business_id and coalesce(i.seller_gstin, '') = coalesce(v_seller_gstin, '')
        and i.financial_year = v_fy and i.invoice_number = v_number
    ) then
      raise exception 'Bill number % has already been used', v_number using hint = 'number_conflict';
    end if;

    if v_seq > v_series.next_number then
      v_warnings := v_warnings || jsonb_build_object('code', 'series_gap',
        'message', format('Numbers %s to %s of series %s are missing', v_series.next_number, v_seq - 1, v_series.prefix));
      perform public.write_audit(v_business_id, p_actor, 'series.gap', 'invoice_series', v_series.id, null,
        jsonb_build_object('expected', v_series.next_number, 'received', v_seq, 'invoice_number', v_number,
                           'device_id', v_device_id));
    end if;
    if v_seq >= v_series.next_number then
      update public.invoice_series set next_number = v_seq + 1 where id = v_series.id;
    end if;
    update public.pos_devices set last_seen_at = now() where id = v_device_id;
  else
    v_series := public.lock_series(v_business_id, v_outlet_id, null, 'invoice', v_fy);
    v_seq := v_series.next_number;
    v_number := public.format_series_number(v_series.number_format, v_series.prefix, v_fy, v_seq);
    update public.invoice_series set next_number = v_seq + 1 where id = v_series.id;
  end if;

  -- 10. Invoice header.
  insert into public.sales_invoices (
    business_id, outlet_id, series_id, pos_device_id, invoice_number, financial_year, document_type, invoice_date,
    seller_gstin, seller_state_code,
    customer_id, customer_name, customer_phone, customer_email, customer_gstin, customer_address,
    customer_pincode, customer_state_code,
    supply_type, place_of_supply_state, pos_override_reason, is_inter_state, reverse_charge,
    subtotal_paise, discount_paise, taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise,
    round_off_paise, total_paise, amount_due_paise, amount_in_words, notes,
    public_token, client_uuid, source, created_by
  ) values (
    v_business_id, v_outlet_id, v_series.id, v_device_id, v_number, v_fy, v_doc_type, v_date,
    v_seller_gstin, v_seller_state,
    v_customer_id,
    nullif(trim(coalesce(v_cust ->> 'name', '')), ''),
    nullif(v_cust ->> 'phone', ''),
    nullif(lower(trim(coalesce(v_cust ->> 'email', ''))), ''),
    nullif(upper(v_cust ->> 'gstin'), ''),
    nullif(trim(coalesce(v_cust ->> 'address', '')), ''),
    nullif(v_cust ->> 'pincode', ''),
    nullif(v_cust ->> 'state_code', ''),
    v_supply_type, v_pos_state, nullif(trim(coalesce(p ->> 'pos_override_reason', '')), ''), v_inter,
    coalesce((p ->> 'reverse_charge')::boolean, false),
    v_subtotal, v_discount, v_taxable, v_cgst, v_sgst, v_igst, v_cess,
    v_round_off, v_total, v_due, p ->> 'amount_in_words', nullif(trim(coalesce(p ->> 'notes', '')), ''),
    coalesce(nullif(p ->> 'public_token', ''), public.random_token()), v_client_uuid, v_source, p_actor
  ) returning id into v_invoice_id;

  -- 11. Lines + stock.
  v_can_override := public.has_perm_for(p_actor, v_business_id, 'sales.price_override');
  for v_item in select * from jsonb_array_elements(p -> 'items') loop
    v_line := v_line + 1;
    v_product := null;

    if nullif(v_item ->> 'product_id', '') is not null then
      select * into v_product from public.products
      where id = (v_item ->> 'product_id')::uuid and business_id = v_business_id;
      if not found then
        raise exception 'Line %: product not found', v_line;
      end if;
      -- retail: a style is only the size grid; one of its sizes is billed.
      if v_product.is_style then
        raise exception 'Line %: pick a size or colour of "%"', v_line, v_product.name;
      end if;
    end if;

    -- retail: a box/pack line is priced and counted by its pack size (stock stays in the product's own unit).
    v_factor := 1;
    v_list_price := v_product.sale_price_paise;
    if v_product.id is not null and coalesce(nullif(v_item ->> 'unit_code', ''), v_product.unit_code) <> v_product.unit_code then
      select * into v_unit from public.product_units
      where product_id = v_product.id and unit_code = v_item ->> 'unit_code' and is_active;
      if found then
        v_factor := v_unit.factor;
        v_list_price := v_unit.price_paise;
      end if;
    end if;

    if v_product.id is not null then
      -- channels: an app order's dish is billed at the app price it was ordered at.
      if (v_item ->> 'unit_price_paise')::bigint <> v_list_price
         and not public.channel_price_matches(v_business_id, v_client_uuid, v_product.id, (v_item ->> 'unit_price_paise')::bigint) then
        if v_offline then
          -- Offline prices are what the customer paid; accept and log the difference.
          perform public.write_audit(v_business_id, p_actor, 'sale.offline_price_mismatch', 'sales_invoices', v_invoice_id,
            jsonb_build_object('product_id', v_product.id, 'price_paise', v_list_price),
            jsonb_build_object('price_paise', (v_item ->> 'unit_price_paise')::bigint, 'invoice_number', v_number,
                               'product', v_product.name));
        elsif not v_can_override then
          raise exception 'Line %: you are not allowed to change the price of "%"', v_line, v_product.name
            using hint = 'price_override_denied';
        else
          perform public.write_audit(v_business_id, p_actor, 'sale.price_override', 'sales_invoices', v_invoice_id,
            jsonb_build_object('product_id', v_product.id, 'price_paise', v_list_price),
            jsonb_build_object('price_paise', (v_item ->> 'unit_price_paise')::bigint, 'invoice_number', v_number,
                               'product', v_product.name));
        end if;
      end if;
    end if;

    insert into public.sales_invoice_items (
      invoice_id, business_id, line_no, product_id, description, hsn_code, quantity, unit_code,
      unit_price_paise, price_includes_tax, discount_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise,
      offer_discount_paise, unit_factor
    ) values (
      v_invoice_id, v_business_id, v_line, v_product.id,
      coalesce(nullif(trim(coalesce(v_item ->> 'description', '')), ''), v_product.name),
      nullif(v_item ->> 'hsn_code', ''),
      (v_item ->> 'quantity')::numeric,
      coalesce(nullif(v_item ->> 'unit_code', ''), 'PCS'),
      (v_item ->> 'unit_price_paise')::bigint,
      coalesce((v_item ->> 'price_includes_tax')::boolean, true),
      coalesce((v_item ->> 'discount_paise')::bigint, 0),
      (v_item ->> 'taxable_paise')::bigint,
      coalesce((v_item ->> 'gst_rate')::numeric, 0),
      coalesce((v_item ->> 'cess_rate')::numeric, 0),
      coalesce((v_item ->> 'cgst_paise')::bigint, 0),
      coalesce((v_item ->> 'sgst_paise')::bigint, 0),
      coalesce((v_item ->> 'igst_paise')::bigint, 0),
      coalesce((v_item ->> 'cess_paise')::bigint, 0),
      (v_item ->> 'total_paise')::bigint,
      coalesce((v_item ->> 'offer_discount_paise')::bigint, 0),
      v_factor
    );

    if v_product.id is not null and v_product.track_inventory then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_business_id, v_outlet_id, v_product.id, -round((v_item ->> 'quantity')::numeric * v_factor, 3), 'sale',
              'sales_invoices', v_invoice_id, 'Sale ' || v_number, p_actor);

      if v_offline then
        if (select quantity < 0 from public.stock_levels where product_id = v_product.id and outlet_id = v_outlet_id)
           and not v_business.allow_negative_stock then
          v_warnings := v_warnings || jsonb_build_object('code', 'negative_stock',
            'message', format('Stock of "%s" went below zero', v_product.name));
        end if;
      else
        perform public.assert_stock_available(v_business_id, v_outlet_id, v_product.id);
      end if;
    end if;
  end loop;

  -- retail: which offer gave how much on which line (offer report, supplier claims).
  perform public.record_sale_offers(v_invoice_id, v_business_id, p -> 'offers');

  -- 12. Payments.
  insert into public.sales_payments (invoice_id, business_id, mode, amount_paise, reference, received_on, created_by)
  select v_invoice_id, v_business_id, x ->> 'mode', (x ->> 'amount_paise')::bigint,
         nullif(trim(coalesce(x ->> 'reference', '')), ''), v_date, p_actor
  from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) x;

  -- 13. WhatsApp consent captured at the counter.
  if v_customer_id is not null and coalesce((p ->> 'whatsapp_opt_in')::boolean, false) and not v_customer.whatsapp_opt_in then
    update public.customers set whatsapp_opt_in = true where id = v_customer_id;
    v_customer.whatsapp_opt_in := true;
  end if;

  -- 14. Receipts (transactional outbox).
  if coalesce((p -> 'notify' ->> 'email')::boolean, false) and v_business.notify_email_enabled
     and nullif(v_cust ->> 'email', '') is not null then
    perform public.queue_invoice_notification(v_invoice_id, 'email', lower(trim(v_cust ->> 'email')), p_actor);
  end if;
  if coalesce((p -> 'notify' ->> 'whatsapp')::boolean, false) and v_business.notify_whatsapp_enabled
     and v_customer_id is not null and v_customer.whatsapp_opt_in and nullif(v_cust ->> 'phone', '') is not null then
    perform public.queue_invoice_notification(v_invoice_id, 'whatsapp', v_cust ->> 'phone', p_actor);
  end if;

  -- 15. Audit: place-of-supply override.
  if nullif(trim(coalesce(p ->> 'pos_override_reason', '')), '') is not null then
    perform public.write_audit(v_business_id, p_actor, 'sale.place_of_supply_override', 'sales_invoices', v_invoice_id,
      null, jsonb_build_object('place_of_supply_state', v_pos_state, 'reason', p ->> 'pos_override_reason',
                               'invoice_number', v_number));
  end if;

  return jsonb_build_object('invoice_id', v_invoice_id, 'invoice_number', v_number,
                            'public_token', (select public_token from public.sales_invoices where id = v_invoice_id),
                            'duplicate', false, 'warnings', v_warnings);
end;
$$;

revoke execute on function public.post_sales_invoice(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.post_sales_invoice(uuid, jsonb) to service_role;

-- ── 2. Clearance next to offers ─────────────────────────────────────────────
create or replace function public.clearance_allowance_paise(
  p_business_id uuid,
  p_outlet_id uuid,
  p_items jsonb,
  p_at timestamptz default now()
)
returns bigint
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with clock as (
    select (extract(hour from (p_at at time zone 'Asia/Kolkata')) * 60
            + extract(minute from (p_at at time zone 'Asia/Kolkata')))::int as m
  ),
  items as (
    -- wave 1: the offer part of a line (retail) is neither clearance nor the cashier's.
    select x.n, (x.i ->> 'product_id')::uuid as product_id,
           greatest(coalesce((x.i ->> 'discount_paise')::bigint, 0) - coalesce((x.i ->> 'offer_discount_paise')::bigint, 0), 0) as disc,
           round((x.i ->> 'quantity')::numeric * (x.i ->> 'unit_price_paise')::bigint)
             - coalesce((x.i ->> 'offer_discount_paise')::bigint, 0) as gross
    from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) with ordinality as x (i, n)
    where jsonb_typeof(x.i) = 'object' and nullif(x.i ->> 'product_id', '') is not null
  ),
  covered as (
    select it.n, it.disc, it.gross, max(r.percent_off) as pct
    from items it
    join public.products p on p.id = it.product_id and p.business_id = p_business_id
    join public.clearance_rules r
      on r.business_id = p_business_id and r.is_active
     and (r.outlet_id is null or r.outlet_id = p_outlet_id)
     and (select m from clock) between (extract(hour from r.starts_at) * 60 + extract(minute from r.starts_at))::int
                                  and (extract(hour from r.ends_at) * 60 + extract(minute from r.ends_at))::int
     and (it.product_id = any (r.product_ids) or p.variant_of = any (r.product_ids) or p.category_id = any (r.category_ids))
    where it.disc > 0
    group by it.n, it.disc, it.gross
  )
  select coalesce(sum(least(disc, round(gross * pct / 100))), 0)::bigint from covered;
$$;

revoke execute on function public.clearance_allowance_paise(uuid, uuid, jsonb, timestamptz) from public, anon, authenticated;

-- ── 3. An approved bill goes through the trade wrapper ──────────────────────
create or replace function public.post_sales_invoice_approved(p_actor uuid, p jsonb, p_approval_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v public.manager_approvals;
  v_business uuid := nullif(p ->> 'business_id', '')::uuid;
  v_client text := p ->> 'client_uuid';
  v_order_discount jsonb;
  v_result jsonb;
begin
  select * into v from public.manager_approvals where id = p_approval_id for update;
  if not found or v.business_id <> v_business or v.kind <> 'discount' then
    raise exception 'This approval is for something else. Ask the manager again.' using hint = 'approval_invalid';
  end if;
  if v.document_type = 'order' then
    if not exists (select 1 from public.order_bills b where b.client_uuid::text = v_client and b.order_id = v.document_id) then
      raise exception 'This approval is for another order. Ask the manager again.' using hint = 'approval_invalid';
    end if;
    select discount into v_order_discount from public.orders where id = v.document_id;
    if jsonb_typeof(v_order_discount) = 'object' and (
         (v_order_discount ->> 'kind' = 'percent' and (v_order_discount ->> 'percent')::numeric > coalesce(v.percent, 0))
      or (v_order_discount ->> 'kind' = 'amount' and (v_order_discount ->> 'paise')::numeric > coalesce(v.amount_paise, 0))) then
      raise exception 'The discount changed after the manager approved it. Ask again.' using hint = 'approval_invalid';
    end if;
  else
    if v.requested_by is distinct from p_actor or v.document_ref is distinct from v_client then
      raise exception 'This approval is for another bill. Ask the manager again.' using hint = 'approval_invalid';
    end if;
    if v.used_at is null and v.expires_at < now() then
      raise exception 'The manager''s approval has run out (10 minutes). Ask again.' using hint = 'approval_expired';
    end if;
    if v.used_document_id is not null and not exists (
      select 1 from public.sales_invoices s where s.id = v.used_document_id and s.client_uuid::text = v_client) then
      raise exception 'This approval has already been used. Ask the manager again.' using hint = 'approval_used';
    end if;
  end if;

  update public.manager_approvals set used_at = coalesce(used_at, now()) where id = v.id;
  perform set_config('sethly.approval_id', v.id::text, true);
  -- wave 1: through the specialist-trades wrapper, so serials, margin lines and trade tenders
  -- of an approved bill are recorded too (it calls post_sales_invoice).
  v_result := public.post_sales_invoice_trade(p_actor, p);
  if v.document_type is distinct from 'order' then
    update public.manager_approvals
    set used_document_id = coalesce(used_document_id, nullif(v_result ->> 'invoice_id', '')::uuid)
    where id = v.id;
  end if;
  return v_result;
end;
$$;

revoke execute on function public.post_sales_invoice_approved(uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.post_sales_invoice_approved(uuid, jsonb, uuid) to service_role;

-- A 'cancel_order' approval also stands for cancelling that order's bill (app orders, refused deliveries).
create or replace function public.approval_grants_perm(p_business_id uuid, p_perm text)
returns boolean
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_raw text;
begin
  if p_perm is null or p_perm not in ('orders.void', 'sales.cancel', 'sales.discount') then
    return false;
  end if;
  v_raw := current_setting('sethly.approval_id', true);
  if v_raw is null or v_raw !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return false;
  end if;
  return exists (
    select 1 from public.manager_approvals a
    where a.id = v_raw::uuid and a.business_id = p_business_id and a.used_at is not null
      and a.requested_by = auth.uid()
      and ((p_perm = 'orders.void' and a.kind in ('void_item', 'comp_item', 'cancel_order'))
        or (p_perm = 'sales.cancel' and a.kind in ('cancel_bill', 'cancel_order'))
        or (p_perm = 'sales.discount' and a.kind = 'discount')));
end;
$$;

revoke execute on function public.approval_grants_perm(uuid, text) from public, anon, authenticated;

-- ── 4. App orders: cancel / refused at the door with a manager's PIN ────────

-- Cancel an app order (food already cooked or sent) by someone without orders.void,
-- once a manager approved it (kind cancel_order, for this order).
create or replace function public.cancel_channel_order_approved(
  p_order_id uuid, p_reason text, p_compensation_paise bigint, p_food text, p_approval_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.orders where id = p_order_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  perform public.use_approval(p_approval_id, array['cancel_order'], v_business, auth.uid(), p_order_id, false);
  return public.cancel_channel_order(p_order_id, p_reason, p_compensation_paise, p_food);
end;
$$;

-- A delivery refused at the door by someone without orders.void / sales.cancel, once a
-- manager approved it (kind cancel_order, for this order): the order and its bill.
create or replace function public.refuse_delivery_approved(p_order_id uuid, p_reason text, p_approval_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.orders where id = p_order_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  perform public.use_approval(p_approval_id, array['cancel_order'], v_business, auth.uid(), p_order_id, false);
  return public.refuse_delivery(p_order_id, p_reason);
end;
$$;

revoke execute on function public.cancel_channel_order_approved(uuid, text, bigint, text, uuid) from public, anon, authenticated;
revoke execute on function public.refuse_delivery_approved(uuid, text, uuid) from public, anon, authenticated;
grant execute on function public.cancel_channel_order_approved(uuid, text, bigint, text, uuid) to authenticated;
grant execute on function public.refuse_delivery_approved(uuid, text, uuid) to authenticated;

-- ── 5. Box lines back: restock and damage write-off both in pieces ──────────
create or replace function public.retail_return_unit_factor()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_factor numeric;
  v_qty numeric;
begin
  select ii.unit_factor, c.quantity into v_factor, v_qty
  from public.credit_note_items c
  join public.sales_invoice_items ii on ii.id = c.invoice_item_id
  where c.credit_note_id = new.source_id and c.product_id = new.product_id
  order by c.line_no desc
  limit 1;
  -- The restock (+ returned quantity) and, in an exchange, the write-off of a damaged
  -- return (- returned quantity) are in the unit the line was sold in.
  if v_factor is not null and v_factor <> 1 and abs(new.quantity_delta) = v_qty then
    new.quantity_delta := round(new.quantity_delta * v_factor, 3);
  end if;
  return new;
end;
$$;

revoke execute on function public.retail_return_unit_factor() from public, anon, authenticated;

drop trigger if exists stock_movements_return_unit_factor on public.stock_movements;
create trigger stock_movements_return_unit_factor before insert on public.stock_movements
  for each row when (new.source_table = 'credit_notes'
                     and (new.movement_type = 'sale_return'
                          or (new.movement_type = 'adjustment' and new.reason = 'damage')))
  execute function public.retail_return_unit_factor();

-- ── 6. GST pack: Table 14 (9(5)) and margin scheme ─────────────────────────
create or replace function public.gst_return_data(p_business_id uuid, p_period date, p_gstin text default null)
returns jsonb
language plpgsql
stable
security definer
set search_path = ''
as $$
declare
  -- GSTR-1 Table 5 (B2C large): inter-state bills to unregistered buyers above ₹1,00,000 (from 1 Aug 2024).
  v_b2cl_paise constant bigint := 10000000;
  v_from date;
  v_to date;
  v_business public.businesses;
  v_gstin text;
  v_outlets uuid[];
  v_missing integer;
  v_can_purchases boolean;
  v_itc_flag boolean;
  v_lock public.gst_period_locks;
  v_last public.gst_period_locks;
  v_lock_json jsonb;
  v_result jsonb;
begin
  if not public.has_perm(p_business_id, 'reports.view') then
    raise exception 'You are not allowed to view GST returns' using errcode = '42501';
  end if;
  if p_period is null then
    raise exception 'Choose a month';
  end if;
  v_from := date_trunc('month', p_period)::date;
  v_to := (v_from + interval '1 month - 1 day')::date;

  select * into v_business from public.businesses where id = p_business_id;
  v_gstin := coalesce(nullif(upper(trim(coalesce(p_gstin, ''))), ''), v_business.gstin);

  -- Outlets the caller can read. A bill keeps the GSTIN it was issued under, so bills are
  -- matched on that, not on the outlet's GSTIN today.
  select coalesce(array_agg(o.id), '{}') into v_outlets
  from public.outlets o
  where o.business_id = p_business_id and public.can_access_outlet(o.id);
  -- Outlets under this GSTIN that the caller cannot read: their bills are missing from the pack.
  select count(*) into v_missing
  from public.outlets o
  where o.business_id = p_business_id
    and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '')
    and not public.can_access_outlet(o.id);

  v_can_purchases := public.has_perm(p_business_id, 'purchases.view');
  -- The stock feature may add purchase_bill_items.itc_eligible. Until then every purchase line is eligible.
  v_itc_flag := exists (
    select 1 from pg_catalog.pg_attribute a
    where a.attrelid = 'public.purchase_bill_items'::regclass and a.attname = 'itc_eligible' and not a.attisdropped
  );

  select * into v_lock from public.gst_period_locks l
  where l.business_id = p_business_id and l.period = v_from and l.unlocked_at is null;
  select * into v_last from public.gst_period_locks l
  where l.business_id = p_business_id and l.period = v_from
  order by l.created_at desc limit 1;
  v_lock_json := jsonb_build_object(
    'locked', v_lock.id is not null,
    'locked_at', v_lock.created_at,
    'locked_by', (select coalesce(nullif(pr.full_name, ''), pr.email) from public.profiles pr where pr.id = v_lock.created_by),
    'note', v_lock.note,
    'last_snapshot', v_last.snapshot,
    'last_locked_at', v_last.created_at,
    'unlocked_at', v_last.unlocked_at,
    'unlock_reason', v_last.unlock_reason,
    'current_snapshot', public.gst_period_snapshot(p_business_id, v_from)
  );

  with inv as (
    select i.*,
           case when i.supply_type = 'b2b' and i.customer_gstin is not null then 'b2b'
                when i.is_inter_state and i.total_paise > v_b2cl_paise then 'b2cl'
                else 'b2cs' end as section
    from public.sales_invoices i
    where i.business_id = p_business_id
      and i.invoice_date between v_from and v_to
      and coalesce(i.seller_gstin, '') = coalesce(v_gstin, '')
      and i.outlet_id = any (v_outlets)
  ),
  posted as (
    select * from inv where status = 'posted'
  ),
  lines as (
    select p.id as invoice_id, p.section, p.place_of_supply_state as pos, p.is_inter_state as inter,
           it.hsn_code, it.description, it.quantity, it.unit_code, it.gst_rate,
           it.taxable_paise, it.igst_paise, it.cgst_paise, it.sgst_paise, it.cess_paise
    from posted p
    join public.sales_invoice_items it on it.invoice_id = p.id
    -- wave 1: food on which the app pays GST u/s 9(5) is in Table 14 (below), not here; the
    -- purchase-value line of a margin-scheme sale is not a supply value (Rule 32(5)).
    where not coalesce(it.tax_by_operator, false)
      and not exists (select 1 from public.margin_sales ms where ms.cost_item_id = it.id)
  ),
  big_rates as (
    select l.invoice_id, l.gst_rate,
           sum(l.taxable_paise)::bigint as taxable_paise, sum(l.igst_paise)::bigint as igst_paise,
           sum(l.cgst_paise)::bigint as cgst_paise, sum(l.sgst_paise)::bigint as sgst_paise,
           sum(l.cess_paise)::bigint as cess_paise
    from lines l
    where l.section in ('b2b', 'b2cl')
    group by l.invoice_id, l.gst_rate
  ),
  big as (
    select p.id, p.section, p.invoice_number, p.invoice_date, p.document_type, p.customer_gstin, p.customer_name,
           p.place_of_supply_state, p.is_inter_state, p.reverse_charge, p.total_paise,
           coalesce((
             select jsonb_agg(jsonb_build_object(
                      'gst_rate', r.gst_rate, 'taxable_paise', r.taxable_paise, 'igst_paise', r.igst_paise,
                      'cgst_paise', r.cgst_paise, 'sgst_paise', r.sgst_paise, 'cess_paise', r.cess_paise)
                    order by r.gst_rate)
             from big_rates r where r.invoice_id = p.id
           ), '[]'::jsonb) as rates
    from posted p
    where p.section in ('b2b', 'b2cl')
  ),
  small as (
    select l.pos as place_of_supply_state, l.inter as is_inter_state, l.gst_rate,
           count(distinct l.invoice_id)::int as invoice_count,
           sum(l.taxable_paise)::bigint as taxable_paise, sum(l.igst_paise)::bigint as igst_paise,
           sum(l.cgst_paise)::bigint as cgst_paise, sum(l.sgst_paise)::bigint as sgst_paise,
           sum(l.cess_paise)::bigint as cess_paise
    from lines l
    where l.section = 'b2cs'
    group by l.pos, l.inter, l.gst_rate
  ),
  notes as (
    select c.id, c.credit_note_number, c.credit_note_date, c.series_id, c.reason, c.total_paise,
           c.taxable_paise, c.igst_paise, c.cgst_paise, c.sgst_paise, c.cess_paise,
           i.id as invoice_id, i.invoice_number, i.invoice_date, i.supply_type as invoice_supply_type,
           i.customer_gstin, i.customer_name, i.place_of_supply_state, i.is_inter_state,
           i.total_paise as invoice_total_paise,
           case when i.supply_type = 'b2b' and i.customer_gstin is not null then 'b2b'
                when i.is_inter_state and i.total_paise > v_b2cl_paise then 'b2cl'
                else 'b2cs' end as invoice_section
    from public.credit_notes c
    join public.sales_invoices i on i.id = c.invoice_id
    where c.business_id = p_business_id
      and c.credit_note_date between v_from and v_to
      and coalesce(c.seller_gstin, '') = coalesce(v_gstin, '')
      and c.outlet_id = any (v_outlets)
  ),
  note_lines as (
    select n.id as note_id, n.invoice_section, ci.hsn_code, ci.description, ci.quantity, ci.unit_code, ci.gst_rate,
           ci.taxable_paise, ci.igst_paise, ci.cgst_paise, ci.sgst_paise, ci.cess_paise
    from notes n
    join public.credit_note_items ci on ci.credit_note_id = n.id
    join public.sales_invoice_items oi on oi.id = ci.invoice_item_id
    where not coalesce(oi.tax_by_operator, false)
      and not exists (select 1 from public.margin_sales ms where ms.cost_item_id = oi.id)
  ),
  note_rates as (
    select nl.note_id, nl.gst_rate,
           sum(nl.taxable_paise)::bigint as taxable_paise, sum(nl.igst_paise)::bigint as igst_paise,
           sum(nl.cgst_paise)::bigint as cgst_paise, sum(nl.sgst_paise)::bigint as sgst_paise,
           sum(nl.cess_paise)::bigint as cess_paise
    from note_lines nl
    group by nl.note_id, nl.gst_rate
  ),
  hsn as (
    select case when x.section = 'b2b' then 'b2b' else 'b2c' end as section,
           coalesce(x.hsn_code, '') as hsn_code, x.unit_code, x.gst_rate,
           sum(x.sign * x.quantity) as quantity,
           sum(x.sign * x.taxable_paise)::bigint as taxable_paise, sum(x.sign * x.igst_paise)::bigint as igst_paise,
           sum(x.sign * x.cgst_paise)::bigint as cgst_paise, sum(x.sign * x.sgst_paise)::bigint as sgst_paise,
           sum(x.sign * x.cess_paise)::bigint as cess_paise,
           mode() within group (order by x.description) as description
    from (
      select 1 as sign, l.section, l.hsn_code, l.unit_code, l.gst_rate, l.quantity, l.description,
             l.taxable_paise, l.igst_paise, l.cgst_paise, l.sgst_paise, l.cess_paise
      from lines l
      union all
      select -1, nl.invoice_section, nl.hsn_code, nl.unit_code, nl.gst_rate, nl.quantity, nl.description,
             nl.taxable_paise, nl.igst_paise, nl.cgst_paise, nl.sgst_paise, nl.cess_paise
      from note_lines nl
    ) x
    group by 1, 2, 3, 4
  ),
  inv_seq as (
    select i.series_id, i.status, i.invoice_number as number,
           public.series_sequence_of(s.number_format, s.prefix, s.financial_year, i.invoice_number) as seq
    from inv i join public.invoice_series s on s.id = i.series_id
  ),
  note_seq as (
    select n.series_id, 'posted'::text as status, n.credit_note_number as number,
           public.series_sequence_of(s.number_format, s.prefix, s.financial_year, n.credit_note_number) as seq
    from notes n join public.invoice_series s on s.id = n.series_id
  ),
  docs as (
    select d.kind, d.series_id, s.prefix, s.pos_device_id is not null as device,
           count(*)::int as count,
           count(*) filter (where d.status = 'cancelled')::int as cancelled_count,
           min(d.seq) as min_seq, max(d.seq) as max_seq,
           count(*) filter (where d.seq is null)::int as unparsed_count,
           (array_agg(d.number order by d.seq asc nulls last, d.number asc))[1] as first_number,
           (array_agg(d.number order by d.seq desc nulls last, d.number desc))[1] as last_number
    from (
      select 'invoice'::text as kind, * from inv_seq
      union all
      select 'credit_note'::text, * from note_seq
    ) d
    join public.invoice_series s on s.id = d.series_id
    group by d.kind, d.series_id, s.prefix, s.pos_device_id
  ),
  pur as (
    select b.id, b.is_inter_state, b.taxable_paise, b.igst_paise, b.cgst_paise, b.sgst_paise, b.cess_paise,
           v.gstin as vendor_gstin
    from public.purchase_bills b
    join public.outlets o on o.id = b.outlet_id
    left join public.vendors v on v.id = b.vendor_id
    where v_can_purchases
      and b.business_id = p_business_id
      and b.status = 'posted'
      and b.vendor_invoice_date between v_from and v_to
      and coalesce(o.gstin, v_business.gstin, '') = coalesce(v_gstin, '')
      and b.outlet_id = any (v_outlets)
  ),
  pur_lines as (
    select b.is_inter_state, b.vendor_gstin, pl.taxable_paise, pl.igst_paise, pl.cgst_paise, pl.sgst_paise, pl.cess_paise,
           coalesce((to_jsonb(pl) ->> 'itc_eligible')::boolean, true) as eligible
    from pur b
    join public.purchase_bill_items pl on pl.purchase_bill_id = b.id
  )
  select jsonb_build_object(
    'period', jsonb_build_object('from', v_from, 'to', v_to),
    'business', jsonb_build_object(
      'legal_name', v_business.legal_name, 'trade_name', v_business.trade_name,
      'gst_scheme', v_business.gst_scheme, 'state_code', v_business.state_code,
      'hsn_digits', v_business.hsn_digits, 'gstin', v_business.gstin),
    'gstin', v_gstin,
    'gstins', coalesce((
      select jsonb_agg(g order by g) from (
        select v_business.gstin as g
        union
        select o.gstin from public.outlets o where o.business_id = p_business_id and o.gstin is not null
      ) x where g is not null), '[]'::jsonb),
    'outlets_missing', v_missing,
    'b2cl_threshold_paise', v_b2cl_paise,
    'counts', jsonb_build_object(
      'invoices', (select count(*) from posted),
      'cancelled', (select count(*) from inv where status = 'cancelled'),
      'credit_notes', (select count(*) from notes),
      'b2c_with_gstin', (select count(*) from posted where supply_type = 'b2c' and customer_gstin is not null),
      'lines_without_hsn', (select count(*) from lines where coalesce(hsn_code, '') = '')),
    'big', coalesce((select jsonb_agg(to_jsonb(b) order by b.invoice_date, b.invoice_number) from big b), '[]'::jsonb),
    'small', coalesce((
      select jsonb_agg(to_jsonb(s) order by s.place_of_supply_state, s.is_inter_state, s.gst_rate) from small s
    ), '[]'::jsonb),
    'notes', coalesce((
      select jsonb_agg(to_jsonb(n) || jsonb_build_object('rates', coalesce((
               select jsonb_agg(jsonb_build_object(
                        'gst_rate', r.gst_rate, 'taxable_paise', r.taxable_paise, 'igst_paise', r.igst_paise,
                        'cgst_paise', r.cgst_paise, 'sgst_paise', r.sgst_paise, 'cess_paise', r.cess_paise)
                      order by r.gst_rate)
               from note_rates r where r.note_id = n.id), '[]'::jsonb))
             order by n.credit_note_date, n.credit_note_number)
      from notes n
    ), '[]'::jsonb),
    'hsn', coalesce((
      select jsonb_agg(to_jsonb(h) order by h.section, h.hsn_code, h.gst_rate, h.unit_code) from hsn h
    ), '[]'::jsonb),
    'docs', coalesce((
      select jsonb_agg(to_jsonb(d) order by d.kind desc, d.prefix) from docs d
    ), '[]'::jsonb),
    'purchases', case when v_can_purchases then (
      select jsonb_build_object(
        'bills', (select count(*) from pur),
        'taxable_paise', (select coalesce(sum(taxable_paise), 0) from pur),
        'itc', jsonb_build_object(
          'igst_paise', coalesce(sum(pl.igst_paise), 0), 'cgst_paise', coalesce(sum(pl.cgst_paise), 0),
          'sgst_paise', coalesce(sum(pl.sgst_paise), 0), 'cess_paise', coalesce(sum(pl.cess_paise), 0)),
        'ineligible', jsonb_build_object(
          'igst_paise', coalesce(sum(pl.igst_paise) filter (where not pl.eligible), 0),
          'cgst_paise', coalesce(sum(pl.cgst_paise) filter (where not pl.eligible), 0),
          'sgst_paise', coalesce(sum(pl.sgst_paise) filter (where not pl.eligible), 0),
          'cess_paise', coalesce(sum(pl.cess_paise) filter (where not pl.eligible), 0)),
        'zero_tax_inter_paise', coalesce(sum(pl.taxable_paise) filter (
          where pl.is_inter_state and pl.igst_paise + pl.cgst_paise + pl.sgst_paise + pl.cess_paise = 0), 0),
        'zero_tax_intra_paise', coalesce(sum(pl.taxable_paise) filter (
          where not pl.is_inter_state and pl.igst_paise + pl.cgst_paise + pl.sgst_paise + pl.cess_paise = 0), 0),
        'tax_without_gstin_bills', (
          select count(*) from pur
          where vendor_gstin is null and igst_paise + cgst_paise + sgst_paise + cess_paise > 0),
        'itc_flag_present', v_itc_flag)
      from pur_lines pl
    ) else null end,
    'advances', coalesce((
      select jsonb_agg(to_jsonb(a)) from public.gst_advances_for_period(p_business_id, v_gstin, v_from, v_to) a
    ), '[]'::jsonb),
    'advance_docs', coalesce((
      select jsonb_agg(to_jsonb(a)) from public.gst_advance_documents(p_business_id, v_gstin, v_from, v_to) a
    ), '[]'::jsonb),
    -- No sales channel through an e-commerce operator exists yet (Table 14 stays empty).
    -- Table 14(b) / 3B 3.1.1(ii): restaurant service through an e-commerce operator who pays the
    -- GST u/s 9(5), by the operator's GSTIN, net of credit notes on those lines.
    'eco', coalesce((
      select jsonb_agg(jsonb_build_object('operator_gstin', e.gstin, 'operator_name', e.name, 'value_paise', e.value)
                       order by e.gstin)
      from (
        select coalesce(x.gstin, '') as gstin, max(x.name) as name, sum(x.value)::bigint as value
        from (
          select p.operator_gstin as gstin, p.operator_name as name, it.taxable_paise as value
          from posted p
          join public.sales_invoice_items it on it.invoice_id = p.id
          where it.tax_by_operator
          union all
          select i.operator_gstin, i.operator_name, -ci.taxable_paise
          from notes n
          join public.sales_invoices i on i.id = n.invoice_id
          join public.credit_note_items ci on ci.credit_note_id = n.id
          join public.sales_invoice_items oi on oi.id = ci.invoice_item_id
          where oi.tax_by_operator
        ) x
        group by 1
      ) e
      where e.value <> 0), '[]'::jsonb),
    'lock', v_lock_json
  ) into v_result;

  return v_result;
end;
$$;

revoke execute on function public.gst_return_data(uuid, date, text) from public, anon, authenticated;
grant execute on function public.gst_return_data(uuid, date, text) to authenticated;
