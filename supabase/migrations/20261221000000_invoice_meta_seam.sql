-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 seam: per-bill and per-line "meta" carried from the payload to the rows
-- ════════════════════════════════════════════════════════════════════════════
-- Wave-2 features need to attach facts to a bill or a bill line at posting time
-- (the batch sold, "served at the table", the sales order it fulfils, ...).
-- Instead of each of them re-creating post_sales_invoice, the payload may carry:
--   p -> 'meta'             an object for the bill    -> sales_invoices.meta
--   p -> 'items' -> i -> 'meta'  an object for line i+1 -> sales_invoice_items.meta
-- post_sales_invoice_trade (every POS, settle, approved and offline bill) records
-- them in transaction-local settings keyed by the payload's client_uuid, and
-- BEFORE INSERT triggers copy them onto the rows as post_sales_invoice inserts
-- them (bills are immutable after insert, so the rows are never updated).
-- Features read NEW.meta in their own AFTER INSERT triggers and must validate it
-- (it comes from the app server, but treat it like any other input).
-- Additive: two nullable columns, two triggers, one helper; the wrapper below is
-- the 20261219110100 version with one added line (capture_invoice_meta).

alter table public.sales_invoices add column if not exists meta jsonb;
alter table public.sales_invoice_items add column if not exists meta jsonb;
comment on column public.sales_invoices.meta is 'Wave-2 facts given at posting (payload "meta"); read by feature triggers.';
comment on column public.sales_invoice_items.meta is 'Wave-2 facts for this line given at posting (payload items[i].meta).';

create or replace function public.capture_invoice_meta(p jsonb)
returns void
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_items jsonb;
begin
  select coalesce(jsonb_agg(case when jsonb_typeof(x.i -> 'meta') = 'object' then x.i -> 'meta' else 'null'::jsonb end
                            order by x.n), '[]'::jsonb)
  into v_items
  from jsonb_array_elements(coalesce(p -> 'items', '[]'::jsonb)) with ordinality as x (i, n);
  perform set_config('sethly.meta_client', coalesce(p ->> 'client_uuid', ''), true);
  perform set_config('sethly.meta_bill', case when jsonb_typeof(p -> 'meta') = 'object' then (p -> 'meta')::text else '' end, true);
  perform set_config('sethly.meta_items', v_items::text, true);
end;
$$;
revoke execute on function public.capture_invoice_meta(jsonb) from public, anon, authenticated;

create or replace function public.apply_invoice_meta()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if new.meta is null and new.client_uuid is not null
     and new.client_uuid::text = coalesce(current_setting('sethly.meta_client', true), '')
     and coalesce(current_setting('sethly.meta_bill', true), '') <> '' then
    new.meta := current_setting('sethly.meta_bill', true)::jsonb;
  end if;
  return new;
end;
$$;
revoke execute on function public.apply_invoice_meta() from public, anon, authenticated;

create or replace function public.apply_invoice_item_meta()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
declare
  v_client text := coalesce(current_setting('sethly.meta_client', true), '');
  v_meta jsonb;
begin
  if new.meta is null and v_client <> ''
     and exists (select 1 from public.sales_invoices s where s.id = new.invoice_id and s.client_uuid::text = v_client) then
    v_meta := coalesce(nullif(current_setting('sethly.meta_items', true), ''), '[]')::jsonb -> (new.line_no - 1);
    if jsonb_typeof(v_meta) = 'object' then
      new.meta := v_meta;
    end if;
  end if;
  return new;
end;
$$;
revoke execute on function public.apply_invoice_item_meta() from public, anon, authenticated;

drop trigger if exists sales_invoices_apply_meta on public.sales_invoices;
create trigger sales_invoices_apply_meta before insert on public.sales_invoices
  for each row execute function public.apply_invoice_meta();
drop trigger if exists sales_invoice_items_apply_meta on public.sales_invoice_items;
create trigger sales_invoice_items_apply_meta before insert on public.sales_invoice_items
  for each row execute function public.apply_invoice_item_meta();

-- The trade wrapper, unchanged except for the capture_invoice_meta line.
create or replace function public.post_sales_invoice_trade(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_result jsonb;
  v_inv public.sales_invoices;
  v_item jsonb;
  v_idx integer := 0;
  v_line public.sales_invoice_items;
  v_product public.products;
  v_serial text;
  v_count integer;
  v_warnings jsonb := '[]'::jsonb;
  v_margin_count integer := 0;
  v_item_count integer;
  v_serial_id uuid;
  v_cost public.sales_invoice_items;
  v_margin public.sales_invoice_items;
  v_used public.product_serials;
  v_sale bigint;
  v_pay jsonb;
  v_customer_paid bigint := 0;
  v_trade_ins jsonb := '[]'::jsonb;
  v_dues integer := 0;
begin
  perform public.capture_invoice_meta(p); -- per-bill / per-line meta for the rows this call inserts
  perform set_config('sethly.trade_post', 'on', true);
  v_result := public.post_sales_invoice(p_actor, p);
  perform set_config('sethly.trade_post', '', true);
  if coalesce((v_result ->> 'duplicate')::boolean, false) then
    return v_result;
  end if;
  select * into v_inv from public.sales_invoices where id = (v_result ->> 'invoice_id')::uuid;
  v_item_count := jsonb_array_length(p -> 'items');

  -- 1. Serials of new pieces.
  for v_item in select value from jsonb_array_elements(p -> 'items') loop
    v_idx := v_idx + 1;
    if jsonb_typeof(v_item -> 'margin') = 'object' then
      v_margin_count := v_margin_count + 1;
      continue;
    end if;
    select * into v_line from public.sales_invoice_items where invoice_id = v_inv.id and line_no = v_idx;
    v_product := null;
    if v_line.product_id is not null then
      select * into v_product from public.products where id = v_line.product_id;
    end if;

    if jsonb_typeof(v_item -> 'serials') = 'array' and jsonb_array_length(v_item -> 'serials') > 0 then
      if v_product.id is null or not v_product.track_serials then
        raise exception 'Line %: "%" does not take serial numbers', v_idx, v_line.description using hint = 'serial_invalid';
      end if;
      v_count := jsonb_array_length(v_item -> 'serials');
      if v_line.quantity <> v_count then
        raise exception 'Line %: scan one serial number for each piece of "%" (% scanned for %)',
          v_idx, v_product.name, v_count, trim(trailing '.' from trim(trailing '0' from v_line.quantity::text))
          using hint = 'serial_count';
      end if;
      for v_serial in select public.trade_norm_serial(x) from jsonb_array_elements_text(v_item -> 'serials') x loop
        perform public.trade_sell_serial(v_inv, v_line, v_product, v_serial, p_actor);
      end loop;
    elsif v_product.id is not null and v_product.track_serials then
      v_warnings := v_warnings || jsonb_build_object('code', 'serial_missing',
        'message', format('No serial number was recorded for "%s". Add it from the bill.', v_product.name));
    end if;
  end loop;

  -- 2. Second-hand pieces under the margin scheme (Rule 32(5)).
  if v_margin_count > 0 then
    if v_margin_count <> v_item_count then
      raise exception 'Second-hand items under the margin scheme go on a bill of their own' using hint = 'margin_invalid';
    end if;
    for v_serial_id in
      select distinct (x -> 'margin' ->> 'serial_id')::uuid from jsonb_array_elements(p -> 'items') x
    loop
      v_cost := null;
      v_margin := null;
      if v_serial_id is null then
        raise exception 'A second-hand line does not say which piece it is' using hint = 'margin_invalid';
      end if;
      if (select count(*) from jsonb_array_elements(p -> 'items') x
          where (x -> 'margin' ->> 'serial_id')::uuid = v_serial_id and x -> 'margin' ->> 'role' = 'cost') <> 1
         or (select count(*) from jsonb_array_elements(p -> 'items') x
             where (x -> 'margin' ->> 'serial_id')::uuid = v_serial_id and x -> 'margin' ->> 'role' = 'margin') > 1
         or (select count(*) from jsonb_array_elements(p -> 'items') x
             where (x -> 'margin' ->> 'serial_id')::uuid = v_serial_id
               and coalesce(x -> 'margin' ->> 'role', '') not in ('cost', 'margin')) > 0 then
        raise exception 'A second-hand item needs one purchase-value line and at most one margin line'
          using hint = 'margin_invalid';
      end if;
      select i.* into v_cost from public.sales_invoice_items i
      join jsonb_array_elements(p -> 'items') with ordinality as x(v, n) on i.line_no = x.n
      where i.invoice_id = v_inv.id and (x.v -> 'margin' ->> 'serial_id')::uuid = v_serial_id and x.v -> 'margin' ->> 'role' = 'cost';
      select i.* into v_margin from public.sales_invoice_items i
      join jsonb_array_elements(p -> 'items') with ordinality as x(v, n) on i.line_no = x.n
      where i.invoice_id = v_inv.id and (x.v -> 'margin' ->> 'serial_id')::uuid = v_serial_id and x.v -> 'margin' ->> 'role' = 'margin';

      select * into v_used from public.product_serials where id = v_serial_id and business_id = v_inv.business_id for update;
      if not found or v_used.condition <> 'used' then
        raise exception 'That is not a second-hand piece' using hint = 'margin_invalid';
      end if;
      if v_used.status <> 'in_stock' or v_used.outlet_id <> v_inv.outlet_id then
        raise exception 'Second-hand piece % is %', v_used.serial,
          case when v_used.status = 'in_stock' then 'at another outlet' else public.trade_serial_state_text(v_used) end
          using hint = 'serial_unavailable';
      end if;
      if v_cost.product_id is not null or v_cost.quantity <> 1 or v_cost.gst_rate <> 0 or v_cost.discount_paise <> 0
         or (v_margin.id is not null and (v_margin.product_id is not null or v_margin.quantity <> 1
                                          or v_margin.discount_paise <> 0 or not v_margin.price_includes_tax
                                          or v_margin.gst_rate <> coalesce(v_used.gst_rate, 0)
                                          or v_margin.unit_price_paise <= 0)) then
        raise exception 'The margin scheme lines of % are not valid', v_used.serial using hint = 'margin_invalid';
      end if;
      v_sale := v_cost.unit_price_paise + coalesce(v_margin.unit_price_paise, 0);
      if (v_margin.id is not null and v_cost.unit_price_paise <> v_used.cost_paise)
         or (v_margin.id is null and v_cost.unit_price_paise > v_used.cost_paise) then
        raise exception 'The purchase value of % is %', v_used.serial,
          to_char(v_used.cost_paise / 100.0, 'FM99999999990.00') using hint = 'margin_invalid';
      end if;

      update public.product_serials set status = 'sold', sold_invoice_id = v_inv.id, sold_on = v_inv.invoice_date
      where id = v_used.id returning * into v_used;
      insert into public.sales_item_serials (business_id, invoice_id, invoice_item_id, serial_id, serial)
      values (v_inv.business_id, v_inv.id, v_cost.id, v_used.id, v_used.serial);
      insert into public.margin_sales (business_id, invoice_id, serial_id, cost_item_id, margin_item_id, purchase_paise,
                                       sale_paise, margin_paise, taxable_paise, tax_paise)
      values (v_inv.business_id, v_inv.id, v_used.id, v_cost.id, v_margin.id, v_used.cost_paise, v_sale,
              greatest(v_sale - v_used.cost_paise, 0), coalesce(v_margin.taxable_paise, 0),
              coalesce(v_margin.cgst_paise + v_margin.sgst_paise + v_margin.igst_paise + v_margin.cess_paise, 0));
      -- Lines without a product move no stock in post_sales_invoice: the piece leaves here
      -- (as a 'sale', so cancelling the bill puts it back like any other line).
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_inv.business_id, v_inv.outlet_id, v_used.product_id, -1, 'sale', 'sales_invoices', v_inv.id,
              'Sale ' || v_inv.invoice_number || ' (second-hand ' || v_used.serial || ')', p_actor);
      perform public.trade_serial_event(v_used, 'sold', p_actor,
        format('Sold on %s under the margin scheme (margin %s)', v_inv.invoice_number,
               to_char(greatest(v_sale - v_used.cost_paise, 0) / 100.0, 'FM99999999990.00')), v_inv.id);
    end loop;
  end if;

  -- 3. Exchange, finance and bank offer payments.
  select coalesce(sum((x ->> 'amount_paise')::bigint), 0) into v_customer_paid
  from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) x
  where x ->> 'mode' in ('cash', 'upi', 'card', 'bank_transfer');
  for v_pay in select value from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) loop
    if v_pay ->> 'mode' = 'exchange' then
      v_trade_ins := v_trade_ins || public.trade_take_in(v_inv, (v_pay ->> 'amount_paise')::bigint,
                                                         coalesce(v_pay -> 'details', '{}'::jsonb), p_actor);
    elsif v_pay ->> 'mode' in ('finance', 'bank_offer') then
      perform public.trade_add_due(v_inv, v_pay ->> 'mode', (v_pay ->> 'amount_paise')::bigint,
                                   coalesce(v_pay -> 'details', '{}'::jsonb), v_customer_paid, p_actor);
      v_dues := v_dues + 1;
    end if;
  end loop;

  if jsonb_array_length(v_trade_ins) > 0 or v_dues > 0 then
    perform public.write_audit(v_inv.business_id, p_actor, 'sale.trade_payments', 'sales_invoices', v_inv.id, null,
      jsonb_build_object('invoice_number', v_inv.invoice_number, 'exchange', v_trade_ins, 'partner_dues', v_dues));
  end if;

  return v_result || jsonb_build_object('warnings', coalesce(v_result -> 'warnings', '[]'::jsonb) || v_warnings,
                                        'trade_ins', v_trade_ins);
end;
$$;

revoke execute on function public.post_sales_invoice_trade(uuid, jsonb) from public, anon, authenticated;
grant execute on function public.post_sales_invoice_trade(uuid, jsonb) to service_role;
