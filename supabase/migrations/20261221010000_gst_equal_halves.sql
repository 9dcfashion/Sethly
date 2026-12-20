-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 (gst): CGST = SGST in equal halves; credit notes rounded like bills
-- ════════════════════════════════════════════════════════════════════════════
-- From this release the app works out intra-state tax as CGST = SGST = taxable x half
-- the rate, each rounded to the paisa (lib/gst/engine.ts, TaxSplit "equal"); on a price
-- that includes GST each half is backed out of what the customer pays, so a line still
-- adds up to that amount. Bills already posted keep their figures (nothing is rewritten).
-- The database does not recompute a bill's tax (post_sales_invoice checks that the lines
-- add up), so bills from the app before and after this change are both accepted.
--
-- 1. advance_tax_split / advance_tax_portion (pure maths, same signatures): receipt
--    vouchers and their refunds/adjustments use equal halves too. Old vouchers keep
--    their figures; a part of an old voucher is still capped at what is left on it.
-- 2. credit_line_split: the credit-note figures for part of a bill line, worked out the
--    way the bill line was: what the customer paid for those pieces (after discounts and
--    offers), with the tax backed out of it (or added, for "+ GST" prices) and CGST = SGST.
--    D09: 1 of 2 strips that cost Rs 288.00 -> Rs 144.00 = 137.14 + 3.43 + 3.43 (was 144.01).
--    Returning everything that is left of a line still takes exactly what is left.
--    For the refunds builder: post_exchange can call the same function for part lines.
-- 3. create_credit_note: the 20261213000200 body with the part-line branch calling (2).

-- ── 1. Advances ─────────────────────────────────────────────────────────────
create or replace function public.advance_tax_split(
  p_amount bigint, p_rate numeric, p_inter boolean,
  out taxable_paise bigint, out cgst_paise bigint, out sgst_paise bigint, out igst_paise bigint
)
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_tax bigint;
  v_half bigint;
begin
  cgst_paise := 0;
  sgst_paise := 0;
  igst_paise := 0;
  if coalesce(p_rate, 0) = 0 then
    taxable_paise := p_amount;
    return;
  end if;
  if p_inter then
    v_tax := round(p_amount::numeric - p_amount::numeric / (1 + p_rate / 100));
    igst_paise := v_tax;
    taxable_paise := p_amount - v_tax;
  else
    -- CGST = SGST, each half backed out of the advance (lib/gst/engine.ts, "equal").
    v_half := round(p_amount::numeric * p_rate / 200 / (1 + p_rate / 100));
    cgst_paise := v_half;
    sgst_paise := v_half;
    taxable_paise := p_amount - 2 * v_half;
  end if;
end;
$$;

create or replace function public.advance_tax_portion(
  p_left bigint, p_taxable bigint, p_cgst bigint, p_sgst bigint, p_igst bigint, p_part bigint,
  out taxable_paise bigint, out cgst_paise bigint, out sgst_paise bigint, out igst_paise bigint
)
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_tax bigint;
begin
  if p_left <= 0 or p_part >= p_left then
    taxable_paise := p_taxable;
    cgst_paise := p_cgst;
    sgst_paise := p_sgst;
    igst_paise := p_igst;
    return;
  end if;
  if p_igst > 0 then
    v_tax := round((p_cgst + p_sgst + p_igst)::numeric * p_part / p_left);
    igst_paise := least(p_igst, v_tax);
    cgst_paise := 0;
    sgst_paise := 0;
  else
    -- Each half in proportion (equal halves stay equal); never more than is left.
    igst_paise := 0;
    cgst_paise := least(p_cgst, round(p_cgst::numeric * p_part / p_left)::bigint);
    sgst_paise := least(p_sgst, round(p_sgst::numeric * p_part / p_left)::bigint);
  end if;
  taxable_paise := p_part - cgst_paise - sgst_paise - igst_paise;
end;
$$;

revoke execute on function public.advance_tax_split(bigint, numeric, boolean) from public, anon, authenticated;
revoke execute on function public.advance_tax_portion(bigint, bigint, bigint, bigint, bigint, bigint) from public, anon, authenticated;

-- ── 2. Part of a bill line on a credit note ─────────────────────────────────
create or replace function public.credit_line_split(
  p_item public.sales_invoice_items, p_qty numeric,
  p_prev_taxable bigint, p_prev_cgst bigint, p_prev_sgst bigint, p_prev_igst bigint, p_prev_cess bigint,
  out taxable_paise bigint, out cgst_paise bigint, out sgst_paise bigint, out igst_paise bigint, out cess_paise bigint
)
language plpgsql
stable
set search_path = public, pg_temp
as $$
declare
  v_rate numeric := coalesce(p_item.gst_rate, 0);
  v_cess_rate numeric := coalesce(p_item.cess_rate, 0);
  v_div numeric;
  v_value bigint;
  v_half bigint;
  v_inter boolean := coalesce(p_item.igst_paise, 0) > 0;
begin
  cgst_paise := 0; sgst_paise := 0; igst_paise := 0; cess_paise := 0;
  if p_item.cgst_paise + p_item.sgst_paise + p_item.igst_paise + p_item.cess_paise = 0 then
    -- No tax on the line (nil rate, composition, unregistered): the paid share is all taxable.
    taxable_paise := round(p_item.total_paise * p_qty / p_item.quantity)::bigint;
  elsif p_item.price_includes_tax then
    -- What the customer paid for these pieces, with the tax backed out like the bill line.
    v_value := round(p_item.total_paise * p_qty / p_item.quantity)::bigint;
    v_div := 1 + (v_rate + v_cess_rate) / 100;
    cess_paise := round(v_value * v_cess_rate / 100 / v_div)::bigint;
    if v_inter then
      igst_paise := round(v_value * v_rate / 100 / v_div)::bigint;
    else
      v_half := round(v_value * v_rate / 200 / v_div)::bigint;
      cgst_paise := v_half;
      sgst_paise := v_half;
    end if;
    taxable_paise := v_value - cgst_paise - sgst_paise - igst_paise - cess_paise;
  else
    taxable_paise := round(p_item.taxable_paise * p_qty / p_item.quantity)::bigint;
    cess_paise := round(taxable_paise * v_cess_rate / 100)::bigint;
    if v_inter then
      igst_paise := round(taxable_paise * v_rate / 100)::bigint;
    else
      v_half := round(taxable_paise * v_rate / 200)::bigint;
      cgst_paise := v_half;
      sgst_paise := v_half;
    end if;
  end if;
  -- Never more than what is still left on the line.
  taxable_paise := greatest(least(taxable_paise, p_item.taxable_paise - coalesce(p_prev_taxable, 0)), 0);
  cgst_paise := greatest(least(cgst_paise, p_item.cgst_paise - coalesce(p_prev_cgst, 0)), 0);
  sgst_paise := greatest(least(sgst_paise, p_item.sgst_paise - coalesce(p_prev_sgst, 0)), 0);
  igst_paise := greatest(least(igst_paise, p_item.igst_paise - coalesce(p_prev_igst, 0)), 0);
  cess_paise := greatest(least(cess_paise, p_item.cess_paise - coalesce(p_prev_cess, 0)), 0);
end;
$$;

revoke execute on function public.credit_line_split(public.sales_invoice_items, numeric, bigint, bigint, bigint, bigint, bigint)
  from public, anon, authenticated;

-- ── 3. create_credit_note ───────────────────────────────────────────────────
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
  if v_fully_returned then
    v_round_off := v_inv.round_off_paise
      - coalesce((select sum(round_off_paise) from public.credit_notes where invoice_id = p_invoice_id), 0);
  end if;

  v_total := v_sum_taxable + v_sum_cgst + v_sum_sgst + v_sum_igst + v_sum_cess + v_round_off;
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
