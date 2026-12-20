-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 (gst): credit notes rounded to the rupee like bills; exact prices kept in step
-- ════════════════════════════════════════════════════════════════════════════
-- 1. create_credit_note: the 20261221010000 body (part lines via credit_line_split) and a
--    credit note that does not close the bill is rounded to the rupee when the business
--    rounds its bills (D12: Rs 2,194.80 -> Rs 2,195.00, round-off +0.20), exactly like
--    post_exchange. The last credit note on a bill still gives back the bill's own
--    round-off less what earlier notes took, so the notes add up to what was paid.
-- 2. products_exact_price_sync: a sale price changed by a screen that does not know the
--    exact price (bulk price edit, import, quick purchase, sizes) drops the old fraction
--    instead of failing products_sale_price_exact_check or billing the old fraction.
-- Same signatures; additive.

-- ── 1. create_credit_note ───────────────────────────────────────────────────
create or replace function public.create_credit_note(
  p_invoice_id uuid,
  p_items jsonb,
  p_reason text,
  p_restock boolean default true,
  p_refund_mode text default 'cash'
)
returns uuid
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_actor uuid := auth.uid();
  v_inv public.sales_invoices;
  v_series public.invoice_series;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_number text;
  v_note_id uuid := gen_random_uuid();
  v_req jsonb;
  v_item public.sales_invoice_items;
  v_prev record;
  v_qty numeric;
  v_remaining numeric;
  v_line integer := 0;
  v_taxable bigint; v_cgst bigint; v_sgst bigint; v_igst bigint; v_cess bigint;
  v_sum_taxable bigint := 0; v_sum_cgst bigint := 0; v_sum_sgst bigint := 0;
  v_sum_igst bigint := 0; v_sum_cess bigint := 0;
  v_round_off bigint := 0;
  v_sum bigint;
  v_total bigint;
  v_adjust bigint;
  v_fully_returned boolean;
  v_track boolean;
  v_rows jsonb := '[]'::jsonb;
  v_row jsonb;
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id for update;
  if not found
     or not public.has_perm(v_inv.business_id, 'sales.credit_note')
     or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'You are not allowed to issue credit notes' using errcode = '42501';
  end if;
  if v_inv.status = 'cancelled' then
    raise exception 'This bill is cancelled';
  end if;
  if length(trim(coalesce(p_reason, ''))) < 3 then
    raise exception 'A reason is required for a credit note';
  end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then
    raise exception 'Select at least one item to return';
  end if;
  if p_refund_mode is not null and p_refund_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
    raise exception 'Unknown refund mode';
  end if;

  -- Work out every line first.
  for v_req in select * from jsonb_array_elements(p_items) loop
    v_qty := round((v_req ->> 'quantity')::numeric, 3);
    if v_qty is null or v_qty <= 0 then
      continue;
    end if;

    select * into v_item from public.sales_invoice_items
    where id = (v_req ->> 'invoice_item_id')::uuid and invoice_id = p_invoice_id;
    if not found then
      raise exception 'Item does not belong to this bill';
    end if;
    if v_rows @> jsonb_build_array(jsonb_build_object('invoice_item_id', v_item.id)) then
      raise exception 'The same line was listed twice';
    end if;

    select coalesce(sum(quantity), 0) as qty, coalesce(sum(taxable_paise), 0) as taxable,
           coalesce(sum(cgst_paise), 0) as cgst, coalesce(sum(sgst_paise), 0) as sgst,
           coalesce(sum(igst_paise), 0) as igst, coalesce(sum(cess_paise), 0) as cess
    into v_prev from public.credit_note_items where invoice_item_id = v_item.id;

    v_remaining := v_item.quantity - v_prev.qty;
    if v_qty > v_remaining then
      raise exception 'Only % of "%" can still be returned', trim(trailing '.' from trim(trailing '0' from v_remaining::text)), v_item.description;
    end if;

    if v_qty = v_remaining then
      v_taxable := v_item.taxable_paise - v_prev.taxable;
      v_cgst := v_item.cgst_paise - v_prev.cgst;
      v_sgst := v_item.sgst_paise - v_prev.sgst;
      v_igst := v_item.igst_paise - v_prev.igst;
      v_cess := v_item.cess_paise - v_prev.cess;
    else
      -- wave 2 (gst): part of a line is worked out like an invoice line (credit_line_split).
      select s.taxable_paise, s.cgst_paise, s.sgst_paise, s.igst_paise, s.cess_paise
      into v_taxable, v_cgst, v_sgst, v_igst, v_cess
      from public.credit_line_split(v_item, v_qty, v_prev.taxable::bigint, v_prev.cgst::bigint, v_prev.sgst::bigint,
                                   v_prev.igst::bigint, v_prev.cess::bigint) s;
    end if;

    v_line := v_line + 1;
    v_rows := v_rows || jsonb_build_object(
      'invoice_item_id', v_item.id, 'line_no', v_line, 'product_id', v_item.product_id,
      'description', v_item.description, 'hsn_code', v_item.hsn_code, 'quantity', v_qty,
      'unit_code', v_item.unit_code, 'unit_price_paise', v_item.unit_price_paise,
      'taxable_paise', v_taxable, 'gst_rate', v_item.gst_rate, 'cess_rate', v_item.cess_rate,
      'cgst_paise', v_cgst, 'sgst_paise', v_sgst, 'igst_paise', v_igst, 'cess_paise', v_cess
    );
    v_sum_taxable := v_sum_taxable + v_taxable;
    v_sum_cgst := v_sum_cgst + v_cgst;
    v_sum_sgst := v_sum_sgst + v_sgst;
    v_sum_igst := v_sum_igst + v_igst;
    v_sum_cess := v_sum_cess + v_cess;
  end loop;

  if v_line = 0 then
    raise exception 'Select at least one item to return';
  end if;

  -- When this note returns everything that was left, also give back the bill's round-off.
  select not exists (
    select 1
    from public.sales_invoice_items i
    where i.invoice_id = p_invoice_id
      and i.quantity
          - coalesce((select sum(c.quantity) from public.credit_note_items c where c.invoice_item_id = i.id), 0)
          - coalesce((select sum((r ->> 'quantity')::numeric) from jsonb_array_elements(v_rows) r
                      where (r ->> 'invoice_item_id')::uuid = i.id), 0) > 0
  ) into v_fully_returned;
  -- wave 2 (gst): any other credit note is rounded to the rupee like a bill (D12: Rs 2,194.80
  -- -> Rs 2,195 with +0.20), as post_exchange already does, so no paise change hands.
  v_sum := v_sum_taxable + v_sum_cgst + v_sum_sgst + v_sum_igst + v_sum_cess;
  if v_fully_returned then
    v_round_off := v_inv.round_off_paise
      - coalesce((select sum(round_off_paise) from public.credit_notes where invoice_id = p_invoice_id), 0);
  elsif coalesce((select b.round_off_enabled from public.businesses b where b.id = v_inv.business_id), false) then
    v_round_off := (round(v_sum / 100.0) * 100)::bigint - v_sum;
  end if;

  v_total := v_sum + v_round_off;
  if v_total < 0 then
    v_round_off := v_round_off - v_total;
    v_total := 0;
  end if;

  -- First knock the credit off what the customer still owes; refund only the rest.
  v_adjust := least(v_inv.amount_due_paise, v_total);

  v_series := public.lock_series(v_inv.business_id, v_inv.outlet_id, null, 'credit_note', v_fy);
  v_number := public.format_series_number(v_series.number_format, v_series.prefix, v_fy, v_series.next_number);
  update public.invoice_series set next_number = v_series.next_number + 1 where id = v_series.id;

  insert into public.credit_notes (
    id, business_id, outlet_id, invoice_id, series_id, credit_note_number, financial_year, credit_note_date,
    seller_gstin, reason, restock, is_inter_state,
    taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, round_off_paise, total_paise,
    adjusted_against_due_paise, refund_paise, refund_mode, created_by
  ) values (
    v_note_id, v_inv.business_id, v_inv.outlet_id, p_invoice_id, v_series.id, v_number, v_fy, v_today,
    v_inv.seller_gstin, trim(p_reason), coalesce(p_restock, false), v_inv.is_inter_state,
    v_sum_taxable, v_sum_cgst, v_sum_sgst, v_sum_igst, v_sum_cess, v_round_off, v_total,
    v_adjust, v_total - v_adjust, case when v_total - v_adjust > 0 then coalesce(p_refund_mode, 'cash') else null end,
    v_actor
  );

  for v_row in select * from jsonb_array_elements(v_rows) loop
    insert into public.credit_note_items (
      credit_note_id, business_id, invoice_item_id, line_no, product_id, description, hsn_code, quantity,
      unit_code, unit_price_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise
    ) values (
      v_note_id, v_inv.business_id, (v_row ->> 'invoice_item_id')::uuid, (v_row ->> 'line_no')::integer,
      nullif(v_row ->> 'product_id', '')::uuid, v_row ->> 'description', v_row ->> 'hsn_code',
      (v_row ->> 'quantity')::numeric, v_row ->> 'unit_code', (v_row ->> 'unit_price_paise')::bigint,
      (v_row ->> 'taxable_paise')::bigint, (v_row ->> 'gst_rate')::numeric, (v_row ->> 'cess_rate')::numeric,
      (v_row ->> 'cgst_paise')::bigint, (v_row ->> 'sgst_paise')::bigint, (v_row ->> 'igst_paise')::bigint,
      (v_row ->> 'cess_paise')::bigint,
      (v_row ->> 'taxable_paise')::bigint + (v_row ->> 'cgst_paise')::bigint + (v_row ->> 'sgst_paise')::bigint
        + (v_row ->> 'igst_paise')::bigint + (v_row ->> 'cess_paise')::bigint
    );

    if coalesce(p_restock, false) and nullif(v_row ->> 'product_id', '') is not null then
      select track_inventory into v_track from public.products where id = (v_row ->> 'product_id')::uuid;
      if coalesce(v_track, false) then
        insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                            source_table, source_id, note, created_by)
        values (v_inv.business_id, v_inv.outlet_id, (v_row ->> 'product_id')::uuid, (v_row ->> 'quantity')::numeric,
                'sale_return', 'credit_notes', v_note_id, 'Return ' || v_number || ' against ' || v_inv.invoice_number, v_actor);
      end if;
    end if;
  end loop;

  if v_adjust > 0 then
    update public.sales_invoices set amount_due_paise = amount_due_paise - v_adjust where id = p_invoice_id;
  end if;

  perform public.write_audit(v_inv.business_id, v_actor, 'sale.credit_note', 'credit_notes', v_note_id, null,
    jsonb_build_object('credit_note_number', v_number, 'invoice_number', v_inv.invoice_number,
                       'total_paise', v_total, 'reason', trim(p_reason), 'restock', coalesce(p_restock, false)));
  return v_note_id;
end;
$$;

-- ── 2. Exact prices kept in step ────────────────────────────────────────────
-- A price changed anywhere that does not know the exact price (bulk price edit, import, quick
-- purchase, style sizes) drops the old exact price instead of failing the check above or
-- billing the old fraction.
create or replace function public.products_exact_price_sync()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  if tg_op = 'UPDATE' and new.sale_price_paise is distinct from old.sale_price_paise
     and new.sale_price_exact_paise is not distinct from old.sale_price_exact_paise then
    new.sale_price_exact_paise := null;
  end if;
  if new.sale_price_exact_paise is not null and round(new.sale_price_exact_paise) <> new.sale_price_paise then
    new.sale_price_exact_paise := null;
  end if;
  return new;
end;
$$;
revoke execute on function public.products_exact_price_sync() from public, anon, authenticated;
drop trigger if exists products_exact_price_sync on public.products;
create trigger products_exact_price_sync before insert or update of sale_price_paise, sale_price_exact_paise on public.products
  for each row execute function public.products_exact_price_sync();
