-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 integration (1/4): what a returned item is worth back
-- ════════════════════════════════════════════════════════════════════════════
-- Seams between the refunds, corrections and gst work:
--   * A return after a price drop (corrections' value-only credit note) gave back the
--     line's full value: the customer got the price drop twice. A price drop after a
--     partial return was already limited (create_value_credit_note subtracts returns).
--   * post_exchange split the tax of part of a line as "share of the line, floor/rest";
--     create_credit_note (gst, 20261221010400) works it out like an invoice line with
--     CGST = SGST (credit_line_split). Both now go through one helper.
--
-- return_line_credit(item, qty): the credit-note figures for qty of a bill line.
--   No price-drop note on the line: exactly as before (all that is left, or gst's
--   credit_line_split for part of the line). With price-drop notes: what is left of the
--   line after returns AND price drops, shared over the quantity still not returned
--   (all of it for the last pieces), so the notes on a line never add up to more than
--   the customer was charged for it.
-- Re-created, same signatures, only the line-value block changed:
--   create_credit_note (from 20261221010400), post_exchange (from 20261221030000).
-- return_bill (20261221030000) also returns each line's price-drop credit, cess rate
-- and "price includes tax", so the return screen shows the same figure (lib/exchange/math.ts).
-- New: create_value_credit_note_approved (a price drop paid back in cash above the
-- person's cash-refund limit, with the manager's PIN on the same screen).
-- Additive; live callers keep working.

-- ── 1. The helper ───────────────────────────────────────────────────────────
create or replace function public.return_line_credit(
  p_item public.sales_invoice_items, p_qty numeric,
  out taxable_paise bigint, out cgst_paise bigint, out sgst_paise bigint, out igst_paise bigint, out cess_paise bigint
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_prev record;
  v_val record;
  v_eff public.sales_invoice_items := p_item;
  v_left numeric;
begin
  select coalesce(sum(c.quantity), 0)::numeric as qty, coalesce(sum(c.taxable_paise), 0)::bigint as taxable,
         coalesce(sum(c.cgst_paise), 0)::bigint as cgst, coalesce(sum(c.sgst_paise), 0)::bigint as sgst,
         coalesce(sum(c.igst_paise), 0)::bigint as igst, coalesce(sum(c.cess_paise), 0)::bigint as cess
  into v_prev
  from public.credit_note_items c where c.invoice_item_id = p_item.id;

  select count(*)::integer as n, coalesce(sum(v.taxable_paise), 0)::bigint as taxable,
         coalesce(sum(v.cgst_paise), 0)::bigint as cgst, coalesce(sum(v.sgst_paise), 0)::bigint as sgst,
         coalesce(sum(v.igst_paise), 0)::bigint as igst, coalesce(sum(v.cess_paise), 0)::bigint as cess
  into v_val
  from public.credit_note_value_lines v where v.invoice_item_id = p_item.id;

  v_left := p_item.quantity - v_prev.qty;
  if v_val.n > 0 then
    -- A price drop was given on this line: what is left of it (after returns and price
    -- drops) belongs to the pieces not yet returned.
    v_eff.quantity := v_left;
    v_eff.taxable_paise := greatest(p_item.taxable_paise - v_prev.taxable - v_val.taxable, 0);
    v_eff.cgst_paise := greatest(p_item.cgst_paise - v_prev.cgst - v_val.cgst, 0);
    v_eff.sgst_paise := greatest(p_item.sgst_paise - v_prev.sgst - v_val.sgst, 0);
    v_eff.igst_paise := greatest(p_item.igst_paise - v_prev.igst - v_val.igst, 0);
    v_eff.cess_paise := greatest(p_item.cess_paise - v_prev.cess - v_val.cess, 0);
    v_eff.total_paise := v_eff.taxable_paise + v_eff.cgst_paise + v_eff.sgst_paise + v_eff.igst_paise + v_eff.cess_paise;
    select 0::numeric as qty, 0::bigint as taxable, 0::bigint as cgst, 0::bigint as sgst, 0::bigint as igst, 0::bigint as cess
    into v_prev;
  end if;

  if p_qty >= v_left then
    taxable_paise := v_eff.taxable_paise - v_prev.taxable;
    cgst_paise := v_eff.cgst_paise - v_prev.cgst;
    sgst_paise := v_eff.sgst_paise - v_prev.sgst;
    igst_paise := v_eff.igst_paise - v_prev.igst;
    cess_paise := v_eff.cess_paise - v_prev.cess;
  else
    select s.taxable_paise, s.cgst_paise, s.sgst_paise, s.igst_paise, s.cess_paise
    into taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise
    from public.credit_line_split(v_eff, p_qty, v_prev.taxable, v_prev.cgst, v_prev.sgst, v_prev.igst, v_prev.cess) s;
  end if;
end;
$$;

revoke execute on function public.return_line_credit(public.sales_invoice_items, numeric) from public, anon, authenticated;

-- ── 2. create_credit_note (gst 20261221010400 + the helper) ────────────────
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

    -- wave 2 (integrate): what these pieces are worth back: part of a line like an invoice
    -- line (credit_line_split, CGST = SGST), less any price drop already given on the line.
    select c.taxable_paise, c.cgst_paise, c.sgst_paise, c.igst_paise, c.cess_paise
    into v_taxable, v_cgst, v_sgst, v_igst, v_cess
    from public.return_line_credit(v_item, v_qty) c;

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

-- ── 3. post_exchange (refunds 20261221030000 + the helper) ─────────────────
create or replace function public.post_exchange(p_actor uuid, p jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_ex jsonb := coalesce(p -> 'exchange', '{}'::jsonb);
  v_client_uuid uuid := (p ->> 'client_uuid')::uuid;
  v_business_id uuid := (p ->> 'business_id')::uuid;
  v_refund_mode text := nullif(v_ex ->> 'refund_mode', '');
  v_override text := nullif(trim(coalesce(v_ex ->> 'override_reason', '')), '');
  v_approved_by uuid := nullif(v_ex ->> 'approved_by', '')::uuid;
  v_note text := nullif(trim(coalesce(v_ex ->> 'note', '')), '');
  v_has_bill boolean := jsonb_array_length(coalesce(p -> 'items', '[]'::jsonb)) > 0;
  v_split boolean := jsonb_typeof(v_ex -> 'refunds') = 'array';
  v_discount_approval uuid := nullif(v_ex ->> 'discount_approval_id', '')::uuid;
  v_existing public.exchanges;
  v_inv public.sales_invoices;
  v_business public.businesses;
  v_series public.invoice_series;
  v_today date := public.ist_today();
  v_fy text := public.financial_year(public.ist_today());
  v_days integer;
  v_window integer;
  v_outside boolean := false;
  v_approval public.manager_approvals;
  v_can_override boolean;
  v_override_used boolean := false;
  v_req jsonb;
  v_item public.sales_invoice_items;
  v_product public.products;
  v_prev record;
  v_qty numeric;
  v_remaining numeric;
  v_reason_code text;
  v_restock boolean;
  v_line integer := 0;
  v_rows jsonb := '[]'::jsonb;
  v_row jsonb;
  v_total_share bigint;
  v_taxable bigint; v_cgst bigint; v_sgst bigint; v_igst bigint; v_cess bigint; v_gst bigint;
  v_sum bigint := 0;
  v_sum_taxable bigint := 0; v_sum_cgst bigint := 0; v_sum_sgst bigint := 0;
  v_sum_igst bigint := 0; v_sum_cess bigint := 0;
  v_fully_returned boolean;
  v_round_off bigint := 0;
  v_total bigint;
  v_due_adjust bigint;
  v_avail bigint;
  v_new_total bigint := 0;
  v_applied bigint := 0;
  v_left bigint;
  v_refund bigint := 0;
  v_kept bigint := 0;
  v_pays bigint := 0;
  v_rest bigint;
  v_number text;
  v_note_id uuid := gen_random_uuid();
  v_reason text;
  v_any_restock boolean := false;
  v_code text;
  v_credit_id uuid;
  v_payload jsonb;
  v_result jsonb;
  v_new_invoice_id uuid;
  v_new_number text;
  v_exchange_id uuid;
  v_labels text;
  -- refunds
  v_ref jsonb;
  v_ref_mode text;
  v_ref_amount bigint;
  v_sc_req bigint := 0;
  v_sc_count integer := 0;
  v_money bigint := 0;
  v_money_count integer := 0;
  v_money_ref text;
  v_sc_paid bigint;
  v_sc_back bigint;
  v_min_kept bigint;
  v_both boolean;
  v_no_return text := null;
  v_batch_id uuid;
  v_batch_no text;
  v_meta jsonb;
begin
  -- 1. A retried request returns what was already done.
  if v_client_uuid is null or v_business_id is null then
    raise exception 'Missing request id or business';
  end if;
  select * into v_existing from public.exchanges where client_uuid = v_client_uuid;
  if found then
    if v_existing.business_id <> v_business_id then
      raise exception 'Duplicate request id';
    end if;
    return public.exchange_result(v_existing.id, true, '[]'::jsonb);
  end if;

  -- 2. The bill being returned against, and who is asking.
  select * into v_inv from public.sales_invoices where id = nullif(v_ex ->> 'invoice_id', '')::uuid for update;
  if not found or v_inv.business_id <> v_business_id
     or not (public.has_perm_for(p_actor, v_business_id, 'sales.exchange')
             or public.has_perm_for(p_actor, v_business_id, 'sales.credit_note'))
     or not public.can_access_outlet_for(p_actor, v_inv.outlet_id) then
    raise exception 'You are not allowed to take returns on this bill' using errcode = '42501';
  end if;
  if v_inv.status = 'cancelled' then
    raise exception 'This bill is cancelled, so nothing can be returned against it';
  end if;
  if v_refund_mode is not null and v_refund_mode not in ('cash', 'upi', 'card', 'bank_transfer') then
    raise exception 'Unknown refund mode';
  end if;
  if nullif(p ->> 'outlet_id', '') is not null
     and (not exists (select 1 from public.outlets o where o.id = (p ->> 'outlet_id')::uuid and o.business_id = v_business_id)
          or not public.can_access_outlet_for(p_actor, (p ->> 'outlet_id')::uuid)) then
    raise exception 'You do not have access to this outlet' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = v_business_id;

  -- How the money goes back (new callers): one store credit entry, one money entry.
  if v_split then
    for v_ref in select * from jsonb_array_elements(v_ex -> 'refunds') loop
      v_ref_mode := v_ref ->> 'mode';
      if coalesce(v_ref ->> 'amount_paise', '') !~ '^[0-9]{1,13}$' then
        raise exception 'Enter a valid amount to give back';
      end if;
      v_ref_amount := (v_ref ->> 'amount_paise')::bigint;
      if v_ref_amount = 0 then
        continue;
      end if;
      if v_ref_mode = 'store_credit' then
        v_sc_req := v_sc_req + v_ref_amount;
        v_sc_count := v_sc_count + 1;
      elsif v_ref_mode in ('cash', 'upi', 'card', 'bank_transfer') then
        v_money := v_money + v_ref_amount;
        v_money_count := v_money_count + 1;
        v_refund_mode := v_ref_mode;
        v_money_ref := nullif(left(trim(coalesce(v_ref ->> 'reference', '')), 100), '');
      else
        raise exception 'Unknown refund mode';
      end if;
    end loop;
    if v_sc_count > 1 or v_money_count > 1 then
      raise exception 'Give the money back as store credit plus one other way (cash, UPI, card or bank transfer)';
    end if;
    if v_money = 0 then
      v_refund_mode := null;
    end if;
  end if;

  -- A manager's approval for this bill (post_exchange_approved checked and used it).
  v_approval := public.return_approval_in_scope(v_business_id, v_inv.id);
  if v_approval.id is not null then
    v_approved_by := v_approval.approved_by;
  end if;
  v_can_override := public.has_perm_for(p_actor, v_business_id, 'sales.return_override')
                    or (v_approved_by is not null and public.has_perm_for(v_approved_by, v_business_id, 'sales.return_override'));

  -- 3. Return window.
  v_days := v_today - v_inv.invoice_date;
  v_window := public.return_window_of(v_business);
  v_outside := v_window is not null and v_days > v_window;
  if v_outside then
    if not v_can_override then
      raise exception '%', format('This bill is %s days old and returns are accepted within %s days. Ask the owner or a manager to allow it.',
                                  v_days, v_window)
        using hint = 'return_window';
    end if;
    if v_override is null or length(v_override) < 3 then
      raise exception 'Give a reason for taking this return after the return window' using hint = 'return_window';
    end if;
    v_override_used := true;
  end if;

  -- 4. The returned lines, valued at what the customer actually paid for them.
  --    A part of a line is worked out like an invoice line from its share of the line
  --    total (so 1 of "3 for ₹1,598" is ₹532.67) with CGST = SGST (credit_line_split);
  --    the last unit returned gets exactly what is left, so the shares always add up
  --    to the line; a price drop already given on the line is not given again.
  for v_req in select * from jsonb_array_elements(coalesce(v_ex -> 'lines', '[]'::jsonb)) loop
    v_qty := round((v_req ->> 'quantity')::numeric, 3);
    if v_qty is null or v_qty <= 0 then
      continue;
    end if;
    select * into v_item from public.sales_invoice_items
    where id = (v_req ->> 'invoice_item_id')::uuid and invoice_id = v_inv.id;
    if not found then
      raise exception 'Item does not belong to this bill';
    end if;
    if v_rows @> jsonb_build_array(jsonb_build_object('invoice_item_id', v_item.id)) then
      raise exception 'The same line was listed twice';
    end if;
    v_reason_code := nullif(v_req ->> 'reason', '');
    if v_reason_code is not null and v_reason_code not in ('size', 'defect', 'changed_mind', 'wrong_item', 'other') then
      raise exception 'Unknown return reason';
    end if;
    v_restock := coalesce((v_req ->> 'restock')::boolean, true);

    -- "Cannot be returned" (made to order, tinted, cut to length).
    v_product := null;
    if v_item.product_id is not null then
      select * into v_product from public.products where id = v_item.product_id;
      if coalesce(v_product.no_return, false) then
        v_no_return := coalesce(v_no_return || ', ', '') || '"' || v_item.description || '"';
      end if;
    end if;

    -- The batch it was sold from (stock builder: meta.batch_id), checked against the strip.
    v_batch_id := null;
    v_batch_no := null;
    v_meta := v_item.meta;
    if jsonb_typeof(v_meta) = 'object'
       and coalesce(v_meta ->> 'batch_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
      select b.id, b.batch_no into v_batch_id, v_batch_no from public.stock_batches b
      where b.id = (v_meta ->> 'batch_id')::uuid and b.business_id = v_business_id and b.product_id = v_item.product_id;
    end if;
    if nullif(trim(coalesce(v_req ->> 'batch_no', '')), '') is not null and v_batch_no is not null
       and upper(trim(v_req ->> 'batch_no')) <> upper(trim(v_batch_no)) then
      raise exception '%', format('This "%s" is from batch %s, but bill %s sold batch %s. It cannot be returned against this bill.',
                                  v_item.description, upper(trim(v_req ->> 'batch_no')), v_inv.invoice_number, v_batch_no)
        using hint = 'batch_mismatch';
    end if;

    select coalesce(sum(quantity), 0) as qty, coalesce(sum(taxable_paise), 0) as taxable,
           coalesce(sum(cgst_paise), 0) as cgst, coalesce(sum(sgst_paise), 0) as sgst,
           coalesce(sum(igst_paise), 0) as igst, coalesce(sum(cess_paise), 0) as cess
    into v_prev from public.credit_note_items where invoice_item_id = v_item.id;

    v_remaining := v_item.quantity - v_prev.qty;
    if v_qty > v_remaining then
      raise exception 'Only % of "%" can still be returned',
        trim(trailing '.' from trim(trailing '0' from v_remaining::text)), v_item.description;
    end if;

    -- wave 2 (integrate): what these pieces are worth back: part of a line like an invoice
    -- line (credit_line_split, CGST = SGST), less any price drop already given on the line.
    select c.taxable_paise, c.cgst_paise, c.sgst_paise, c.igst_paise, c.cess_paise
    into v_taxable, v_cgst, v_sgst, v_igst, v_cess
    from public.return_line_credit(v_item, v_qty) c;

    v_line := v_line + 1;
    v_any_restock := v_any_restock or v_restock;
    v_rows := v_rows || jsonb_build_object(
      'invoice_item_id', v_item.id, 'line_no', v_line, 'product_id', v_item.product_id,
      'description', v_item.description, 'hsn_code', v_item.hsn_code, 'quantity', v_qty,
      'unit_code', v_item.unit_code, 'unit_price_paise', v_item.unit_price_paise,
      'taxable_paise', v_taxable, 'gst_rate', v_item.gst_rate, 'cess_rate', v_item.cess_rate,
      'cgst_paise', v_cgst, 'sgst_paise', v_sgst, 'igst_paise', v_igst, 'cess_paise', v_cess,
      'reason', v_reason_code, 'restock', v_restock, 'batch_id', v_batch_id
    );
    v_sum_taxable := v_sum_taxable + v_taxable;
    v_sum_cgst := v_sum_cgst + v_cgst;
    v_sum_sgst := v_sum_sgst + v_sgst;
    v_sum_igst := v_sum_igst + v_igst;
    v_sum_cess := v_sum_cess + v_cess;
  end loop;

  if v_line = 0 then
    raise exception 'Pick at least one item that is coming back';
  end if;

  if v_no_return is not null then
    if not v_can_override then
      raise exception '%', format('%s cannot be returned. Ask the owner or a manager to allow it with their PIN.', v_no_return)
        using hint = 'no_return';
    end if;
    if v_override is null or length(v_override) < 3 then
      raise exception '%', format('%s cannot normally be returned. Give a reason for taking it back.', v_no_return)
        using hint = 'no_return';
    end if;
    v_override_used := true;
  end if;

  -- 5. Round-off. The last return of a bill gives back the bill's own round-off
  --    (so the customer gets exactly what they paid); any other return is
  --    rounded to the rupee like a bill, so no paise change hands at the counter.
  select not exists (
    select 1
    from public.sales_invoice_items i
    where i.invoice_id = v_inv.id
      and i.quantity
          - coalesce((select sum(c.quantity) from public.credit_note_items c where c.invoice_item_id = i.id), 0)
          - coalesce((select sum((r ->> 'quantity')::numeric) from jsonb_array_elements(v_rows) r
                      where (r ->> 'invoice_item_id')::uuid = i.id), 0) > 0
  ) into v_fully_returned;
  v_sum := v_sum_taxable + v_sum_cgst + v_sum_sgst + v_sum_igst + v_sum_cess;
  if v_fully_returned then
    v_round_off := v_inv.round_off_paise
      - coalesce((select sum(round_off_paise) from public.credit_notes where invoice_id = v_inv.id), 0);
  elsif v_business.round_off_enabled then
    v_round_off := (round(v_sum / 100.0) * 100)::bigint - v_sum;
  end if;
  v_total := v_sum + v_round_off;
  if v_total < 0 then
    v_round_off := v_round_off - v_total;
    v_total := 0;
  end if;

  -- 6. Where the credit goes: what the customer still owes on that bill first,
  --    then the new bill, then back to the customer or kept as store credit.
  v_due_adjust := least(v_inv.amount_due_paise, v_total);
  v_avail := v_total - v_due_adjust;
  if v_has_bill then
    v_new_total := (p ->> 'total_paise')::bigint;
    v_applied := least(v_avail, v_new_total);
    v_pays := v_new_total - v_applied;
    select coalesce(sum((x ->> 'amount_paise')::bigint), 0) into v_rest
    from jsonb_array_elements(coalesce(p -> 'payments', '[]'::jsonb)) x;
    if v_rest <> v_pays then
      raise exception '%', format('The customer pays ₹%s now, not ₹%s. Check the amounts and try again.',
                                  to_char(v_pays / 100.0, 'FM999999999990.00'), to_char(v_rest / 100.0, 'FM999999999990.00'))
        using hint = 'amount_changed';
    end if;
  end if;
  v_left := v_avail - v_applied;
  if v_split then
    if v_sc_req + v_money <> v_left then
      raise exception '%', format('Give back ₹%s in all, not ₹%s. Check the amounts and try again.',
                                  to_char(v_left / 100.0, 'FM999999999990.00'), to_char((v_sc_req + v_money) / 100.0, 'FM999999999990.00'))
        using hint = 'amount_changed';
    end if;
    v_kept := v_sc_req;
    v_refund := v_money;
    -- Store credit the bill was paid with comes back as store credit first.
    if v_refund > 0 then
      select coalesce(sum(sp.amount_paise), 0) into v_sc_paid
      from public.sales_payments sp where sp.invoice_id = v_inv.id and sp.mode = 'store_credit' and not sp.is_collection;
      select coalesce(sum(x.applied_paise + x.kept_paise), 0) into v_sc_back
      from public.exchanges x where x.original_invoice_id = v_inv.id;
      v_min_kept := greatest(least(greatest(v_sc_paid - v_sc_back, 0), v_avail) - v_applied, 0);
      if v_kept < v_min_kept then
        if not v_can_override then
          raise exception '%', format('₹%s of this bill was paid with store credit. Give at least that much back as store credit, the rest by cash, UPI or card.',
                                      to_char(v_min_kept / 100.0, 'FM999999999990.00'))
            using hint = 'store_credit_first';
        end if;
        v_override_used := true;
      end if;
    end if;
  elsif v_refund_mode is null then
    v_kept := v_left;
  else
    v_refund := v_left;
  end if;
  -- Store credit AND money back: the credit note's refund columns say only the money
  -- (so the cash drawer counts exactly the cash); the store credit is set off on it.
  v_both := v_kept > 0 and v_refund > 0;

  -- A cash refund above the person's limit: only with the approval in this transaction
  -- (also checked by the credit_notes trigger, for every way of making a credit note).
  if v_refund_mode = 'cash' and v_refund > 0
     and public.cash_refund_limit_for(p_actor, v_business_id) is not null
     and v_refund > public.cash_refund_limit_for(p_actor, v_business_id) then
    perform public.check_cash_refund(p_actor, v_business_id, v_inv.id, v_refund);
    v_override_used := true;
  end if;

  if not v_override_used then
    v_approved_by := null;
    v_override := null;
  end if;

  -- 7. The credit note.
  select string_agg(distinct case r ->> 'reason'
                      when 'size' then 'wrong size' when 'defect' then 'defective'
                      when 'changed_mind' then 'changed mind' when 'wrong_item' then 'wrong item'
                      when 'other' then 'other' end, ', ')
  into v_labels from jsonb_array_elements(v_rows) r;
  v_reason := left(coalesce(v_note,
                            case when v_has_bill then 'Exchange' else 'Return' end
                            || coalesce(': ' || v_labels, '')), 300);

  v_series := public.lock_series(v_inv.business_id, v_inv.outlet_id, null, 'credit_note', v_fy);
  v_number := public.format_series_number(v_series.number_format, v_series.prefix, v_fy, v_series.next_number);
  update public.invoice_series set next_number = v_series.next_number + 1 where id = v_series.id;

  insert into public.credit_notes (
    id, business_id, outlet_id, invoice_id, series_id, credit_note_number, financial_year, credit_note_date,
    seller_gstin, reason, restock, is_inter_state,
    taxable_paise, cgst_paise, sgst_paise, igst_paise, cess_paise, round_off_paise, total_paise,
    adjusted_against_due_paise, refund_paise, refund_mode, created_by
  ) values (
    v_note_id, v_inv.business_id, v_inv.outlet_id, v_inv.id, v_series.id, v_number, v_fy, v_today,
    v_inv.seller_gstin, v_reason, v_any_restock, v_inv.is_inter_state,
    v_sum_taxable, v_sum_cgst, v_sum_sgst, v_sum_igst, v_sum_cess, v_round_off, v_total,
    -- Set off against bills: what was owed on the old one plus what pays for the new one
    -- (plus the store credit given back, when money goes back too).
    v_due_adjust + v_applied + case when v_both then v_kept else 0 end,
    -- The rest: refund_mode says how it was paid back; null = kept as store credit.
    case when v_both then v_refund else v_left end,
    case when v_both then v_refund_mode when v_left > 0 then v_refund_mode end,
    p_actor
  );

  for v_row in select * from jsonb_array_elements(v_rows) loop
    insert into public.credit_note_items (
      credit_note_id, business_id, invoice_item_id, line_no, product_id, description, hsn_code, quantity,
      unit_code, unit_price_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise, return_reason, restocked, batch_id
    ) values (
      v_note_id, v_inv.business_id, (v_row ->> 'invoice_item_id')::uuid, (v_row ->> 'line_no')::integer,
      nullif(v_row ->> 'product_id', '')::uuid, v_row ->> 'description', v_row ->> 'hsn_code',
      (v_row ->> 'quantity')::numeric, v_row ->> 'unit_code', (v_row ->> 'unit_price_paise')::bigint,
      (v_row ->> 'taxable_paise')::bigint, (v_row ->> 'gst_rate')::numeric, (v_row ->> 'cess_rate')::numeric,
      (v_row ->> 'cgst_paise')::bigint, (v_row ->> 'sgst_paise')::bigint, (v_row ->> 'igst_paise')::bigint,
      (v_row ->> 'cess_paise')::bigint,
      (v_row ->> 'taxable_paise')::bigint + (v_row ->> 'cgst_paise')::bigint + (v_row ->> 'sgst_paise')::bigint
        + (v_row ->> 'igst_paise')::bigint + (v_row ->> 'cess_paise')::bigint,
      nullif(v_row ->> 'reason', ''), (v_row ->> 'restock')::boolean, nullif(v_row ->> 'batch_id', '')::uuid
    );

    -- Stock: the item comes back (into the batch it was sold from); a damaged one is
    -- written off straight away (shown in the stock history as "Adjustment · Damage").
    if nullif(v_row ->> 'product_id', '') is not null
       and coalesce((select track_inventory from public.products where id = (v_row ->> 'product_id')::uuid), false) then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by, batch_id)
      values (v_inv.business_id, v_inv.outlet_id, (v_row ->> 'product_id')::uuid, (v_row ->> 'quantity')::numeric,
              'sale_return', 'credit_notes', v_note_id, 'Return ' || v_number || ' against ' || v_inv.invoice_number, p_actor,
              nullif(v_row ->> 'batch_id', '')::uuid);
      if not (v_row ->> 'restock')::boolean then
        insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                            source_table, source_id, reason, note, created_by, batch_id)
        values (v_inv.business_id, v_inv.outlet_id, (v_row ->> 'product_id')::uuid, -((v_row ->> 'quantity')::numeric),
                'adjustment', 'credit_notes', v_note_id, 'damage', 'Damaged return ' || v_number, p_actor,
                nullif(v_row ->> 'batch_id', '')::uuid);
      end if;
    end if;
  end loop;

  if v_due_adjust > 0 then
    update public.sales_invoices set amount_due_paise = amount_due_paise - v_due_adjust where id = v_inv.id;
  end if;

  perform public.write_audit(v_inv.business_id, p_actor, 'sale.credit_note', 'credit_notes', v_note_id, null,
    jsonb_build_object('credit_note_number', v_number, 'invoice_number', v_inv.invoice_number,
                       'total_paise', v_total, 'reason', v_reason, 'restock', v_any_restock, 'exchange', v_has_bill));

  -- 8. Store credit: what pays for the new bill now, plus what the customer keeps.
  if v_applied + v_kept > 0 then
    v_code := v_number;
    if exists (select 1 from public.store_credits where business_id = v_business_id and upper(code) = upper(v_code)) then
      v_code := v_number || '-' || upper(left(replace(v_note_id::text, '-', ''), 4));
    end if;
    insert into public.store_credits (business_id, outlet_id, credit_note_id, customer_id, customer_name, customer_phone,
                                      code, original_paise, balance_paise, created_by)
    values (v_business_id, v_inv.outlet_id, v_note_id,
            coalesce(v_inv.customer_id,
                     (select c.id from public.customers c
                      where c.id = nullif(p ->> 'customer_id', '')::uuid and c.business_id = v_business_id)),
            coalesce(v_inv.customer_name, nullif(trim(coalesce(p -> 'customer' ->> 'name', '')), '')),
            coalesce(v_inv.customer_phone, nullif(p -> 'customer' ->> 'phone', '')),
            v_code, v_applied + v_kept, v_applied + v_kept, p_actor)
    returning id into v_credit_id;
    insert into public.store_credit_entries (business_id, store_credit_id, kind, amount_paise, note, created_by)
    values (v_business_id, v_credit_id, 'issued', v_applied + v_kept, 'Credit note ' || v_number, p_actor);
  end if;

  -- 9. The new bill, paid first by the credit note (the trigger on sales_payments
  --    takes it off the store credit), then by what the customer pays now. Like a POS
  --    bill: through the trade wrapper (serials, old item / finance / bank offer,
  --    line meta), or with a manager's discount approval.
  if v_has_bill then
    v_payload := p - 'exchange';
    if v_applied > 0 then
      v_payload := jsonb_set(v_payload, '{payments}',
        jsonb_build_array(jsonb_build_object('mode', 'store_credit', 'amount_paise', v_applied, 'reference', v_code))
        || coalesce(p -> 'payments', '[]'::jsonb));
    end if;
    if v_discount_approval is not null then
      v_result := public.post_sales_invoice_approved(p_actor, v_payload, v_discount_approval);
    else
      v_result := public.post_sales_invoice_trade(p_actor, v_payload);
    end if;
    if coalesce((v_result ->> 'duplicate')::boolean, false) then
      raise exception 'This bill was already saved. Open the sales list to check it.';
    end if;
    v_new_invoice_id := (v_result ->> 'invoice_id')::uuid;
    v_new_number := v_result ->> 'invoice_number';
  end if;

  -- 10. The record of what happened at the counter.
  insert into public.exchanges (
    business_id, outlet_id, client_uuid, original_invoice_id, credit_note_id, new_invoice_id,
    return_paise, set_against_due_paise, applied_paise, new_bill_paise, customer_pays_paise,
    refund_paise, refund_mode, kept_paise, days_since_sale, window_days, outside_window,
    override_reason, approved_by, created_by
  ) values (
    v_business_id, coalesce(nullif(p ->> 'outlet_id', '')::uuid, v_inv.outlet_id), v_client_uuid, v_inv.id, v_note_id,
    v_new_invoice_id, v_total, v_due_adjust, v_applied, v_new_total, v_pays,
    v_refund, case when v_refund > 0 then v_refund_mode end, v_kept, v_days, v_window, v_outside,
    v_override, v_approved_by, p_actor
  ) returning id into v_exchange_id;

  -- How the money went back, one row per way.
  if v_kept > 0 then
    insert into public.credit_note_refunds (business_id, outlet_id, credit_note_id, exchange_id, mode, amount_paise,
                                            store_credit_id, note, approval_id, created_by)
    values (v_business_id, coalesce(nullif(p ->> 'outlet_id', '')::uuid, v_inv.outlet_id), v_note_id, v_exchange_id,
            'store_credit', v_kept, v_credit_id, 'Kept as store credit ' || v_code, v_approval.id, p_actor);
  end if;
  if v_refund > 0 then
    insert into public.credit_note_refunds (business_id, outlet_id, credit_note_id, exchange_id, mode, amount_paise,
                                            reference, approval_id, created_by)
    values (v_business_id, coalesce(nullif(p ->> 'outlet_id', '')::uuid, v_inv.outlet_id), v_note_id, v_exchange_id,
            v_refund_mode, v_refund, v_money_ref, v_approval.id, p_actor);
  end if;

  perform public.write_audit(v_business_id, p_actor, case when v_has_bill then 'sale.exchange' else 'sale.return' end,
    'exchanges', v_exchange_id, null,
    jsonb_build_object('invoice_number', v_inv.invoice_number, 'credit_note_number', v_number,
                       'new_invoice_number', v_new_number, 'return_paise', v_total, 'new_bill_paise', v_new_total,
                       'customer_pays_paise', v_pays, 'refund_paise', v_refund, 'refund_mode', v_refund_mode,
                       'kept_paise', v_kept, 'days_since_sale', v_days, 'approved_by', v_approved_by));
  if v_outside then
    perform public.write_audit(v_business_id, p_actor, 'sale.return_override', 'exchanges', v_exchange_id, null,
      jsonb_build_object('invoice_number', v_inv.invoice_number, 'days_since_sale', v_days, 'window_days', v_window,
                         'reason', v_override, 'approved_by', v_approved_by));
  end if;

  return public.exchange_result(v_exchange_id, false, coalesce(v_result -> 'warnings', '[]'::jsonb));
end;
$$;

-- ── 4. return_bill (refunds 20261221030000 + price drops, cess, tax-inclusive) ─
create or replace function public.return_bill(p_invoice_id uuid)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_inv public.sales_invoices;
  v_business public.businesses;
begin
  select * into v_inv from public.sales_invoices where id = p_invoice_id;
  if not found
     or not (public.has_perm(v_inv.business_id, 'sales.exchange') or public.has_perm(v_inv.business_id, 'sales.credit_note'))
     or not public.can_access_outlet(v_inv.outlet_id) then
    raise exception 'Bill not found' using errcode = '42501';
  end if;
  select * into v_business from public.businesses where id = v_inv.business_id;

  return jsonb_build_object(
    'invoice', jsonb_build_object(
      'id', v_inv.id, 'invoice_number', v_inv.invoice_number, 'invoice_date', v_inv.invoice_date,
      'outlet_id', v_inv.outlet_id, 'status', v_inv.status, 'document_type', v_inv.document_type,
      'supply_type', v_inv.supply_type, 'is_inter_state', v_inv.is_inter_state,
      'customer_id', v_inv.customer_id, 'customer_name', v_inv.customer_name, 'customer_phone', v_inv.customer_phone,
      'customer_email', v_inv.customer_email, 'customer_gstin', v_inv.customer_gstin,
      'customer_address', v_inv.customer_address, 'customer_pincode', v_inv.customer_pincode,
      'customer_state_code', v_inv.customer_state_code,
      'total_paise', v_inv.total_paise, 'round_off_paise', v_inv.round_off_paise,
      'amount_due_paise', v_inv.amount_due_paise),
    'days_since_sale', public.ist_today() - v_inv.invoice_date,
    'window_days', public.return_window_of(v_business),
    'returned_round_off_paise',
      coalesce((select sum(c.round_off_paise) from public.credit_notes c where c.invoice_id = v_inv.id), 0),
    'payments', coalesce((
      select jsonb_agg(jsonb_build_object('mode', x.mode, 'amount_paise', x.amount) order by x.amount desc)
      from (select sp.mode, sum(sp.amount_paise)::bigint as amount from public.sales_payments sp
            where sp.invoice_id = v_inv.id and not sp.is_collection group by sp.mode) x
    ), '[]'::jsonb),
    'store_credit_paid_paise',
      coalesce((select sum(sp.amount_paise) from public.sales_payments sp
                where sp.invoice_id = v_inv.id and sp.mode = 'store_credit' and not sp.is_collection), 0),
    'store_credit_back_paise',
      coalesce((select sum(x.applied_paise + x.kept_paise) from public.exchanges x where x.original_invoice_id = v_inv.id), 0),
    'lines', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', it.id, 'line_no', it.line_no, 'product_id', it.product_id, 'description', it.description,
               'hsn_code', it.hsn_code, 'quantity', it.quantity, 'unit_code', it.unit_code,
               'unit_price_paise', it.unit_price_paise, 'discount_paise', it.discount_paise,
               'gst_rate', it.gst_rate, 'cess_rate', it.cess_rate, 'price_includes_tax', it.price_includes_tax,
               'taxable_paise', it.taxable_paise, 'cgst_paise', it.cgst_paise,
               'sgst_paise', it.sgst_paise, 'igst_paise', it.igst_paise, 'cess_paise', it.cess_paise,
               'total_paise', it.total_paise, 'track_inventory', coalesce(pr.track_inventory, false),
               'no_return', coalesce(pr.no_return, false), 'no_return_reason', pr.no_return_reason,
               'batch', case when sb.id is null then null
                             else jsonb_build_object('id', sb.id, 'batch_no', sb.batch_no, 'expiry_date', sb.expiry_date) end,
               'returned', jsonb_build_object(
                 'quantity', coalesce(r.qty, 0), 'taxable_paise', coalesce(r.taxable, 0),
                 'cgst_paise', coalesce(r.cgst, 0), 'sgst_paise', coalesce(r.sgst, 0),
                 'igst_paise', coalesce(r.igst, 0), 'cess_paise', coalesce(r.cess, 0)),
               -- Price drops (value-only credit notes) already given on the line.
               'value_credited', case when vc.n > 0 then jsonb_build_object(
                 'taxable_paise', vc.taxable, 'cgst_paise', vc.cgst, 'sgst_paise', vc.sgst,
                 'igst_paise', vc.igst, 'cess_paise', vc.cess, 'total_paise', vc.total) end)
             order by it.line_no)
      from public.sales_invoice_items it
      left join public.products pr on pr.id = it.product_id
      left join public.stock_batches sb
        on sb.id = case when jsonb_typeof(it.meta) = 'object'
                             and coalesce(it.meta ->> 'batch_id', '') ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                        then (it.meta ->> 'batch_id')::uuid end
       and sb.business_id = it.business_id and sb.product_id = it.product_id
      left join lateral (
        select sum(c.quantity) as qty, sum(c.taxable_paise) as taxable, sum(c.cgst_paise) as cgst,
               sum(c.sgst_paise) as sgst, sum(c.igst_paise) as igst, sum(c.cess_paise) as cess
        from public.credit_note_items c where c.invoice_item_id = it.id
      ) r on true
      left join lateral (
        select count(*)::integer as n, sum(v.taxable_paise) as taxable, sum(v.cgst_paise) as cgst,
               sum(v.sgst_paise) as sgst, sum(v.igst_paise) as igst, sum(v.cess_paise) as cess,
               sum(v.total_paise) as total
        from public.credit_note_value_lines v where v.invoice_item_id = it.id
      ) vc on true
      where it.invoice_id = v_inv.id
    ), '[]'::jsonb),
    'credit_notes', coalesce((
      select jsonb_agg(jsonb_build_object('id', c.id, 'credit_note_number', c.credit_note_number,
                                          'credit_note_date', c.credit_note_date, 'total_paise', c.total_paise)
                       order by c.created_at)
      from public.credit_notes c where c.invoice_id = v_inv.id
    ), '[]'::jsonb)
  );
end;
$$;

-- ── 5. A price drop paid back in cash above the cash-refund limit ───────────
-- create_value_credit_note for someone whose cash refund needs a manager: the approval
-- (kind return_override, for this bill, asked by the caller) is used in this transaction
-- and the cash-limit trigger on credit_notes accepts it (like create_credit_note_approved).
create or replace function public.create_value_credit_note_approved(p_invoice_id uuid, p jsonb, p_approval_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_business uuid;
begin
  select business_id into v_business from public.sales_invoices where id = p_invoice_id;
  if v_business is null or not public.is_member(v_business) then
    raise exception 'Bill not found' using errcode = '42501';
  end if;
  perform public.use_approval(p_approval_id, array['return_override'], v_business, auth.uid(), p_invoice_id, false);
  return public.create_value_credit_note(p_invoice_id, p);
end;
$$;

revoke execute on function public.create_value_credit_note_approved(uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.create_value_credit_note_approved(uuid, jsonb, uuid) to authenticated;
