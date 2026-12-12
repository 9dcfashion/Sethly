-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Bill number formats
-- ════════════════════════════════════════════════════════════════════════════
-- Shops moving from a bill book or other software keep their own numbering:
-- "B/1312/01", "A657583", "INV-2627-0042" … A series may now carry a format:
-- literal letters, digits, "/" and "-", exactly one running number {N} or {N:d}
-- (d = minimum digits, zero padded), and optionally {FY} (e.g. 2627) or {P}
-- (the series prefix). Null keeps the original {P}/{FY}/{N:5}.
--
-- GST Rule 46(b) still holds: at most 16 characters, only A-Z 0-9 / -, unique
-- per financial year. A trigger refuses a series whose numbers could ever clash
-- with another series of the same business and year.
-- POS devices keep the original format (their own prefix), so offline billing
-- is unchanged.

alter table public.invoice_series add column number_format text;

-- ── Formats ─────────────────────────────────────────────────────────────────

create or replace function public.valid_number_format(p_format text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select p_format is not null
    and length(p_format) <= 40
    and (select count(*) from regexp_matches(p_format, '\{N(:[0-9]{1,2})?\}', 'g')) = 1
    and regexp_replace(p_format, '\{N(:[0-9]{1,2})?\}|\{FY\}|\{P\}', '', 'g') ~ '^[A-Z0-9/-]*$'
    -- After the running number comes a letter, "/" or "-", never a digit: "B/{N}1" could not be read back.
    and p_format !~ '\{N(:[0-9]{1,2})?\}([0-9]|\{FY\}|\{P\})'
    and coalesce((regexp_match(p_format, '\{N:([0-9]{1,2})\}'))[1]::int, 1) between 1 and 10;
$$;

alter table public.invoice_series add constraint invoice_series_number_format_check
  check (number_format is null or public.valid_number_format(number_format));

-- The text before and after the running number for a year, and its minimum digits.
create or replace function public.series_number_parts(
  p_format text, p_prefix text, p_fy text,
  out head text, out tail text, out digits integer
)
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_format text := replace(replace(coalesce(p_format, '{P}/{FY}/{N:5}'), '{P}', coalesce(p_prefix, '')), '{FY}', coalesce(p_fy, ''));
  v_match text[];
begin
  v_match := regexp_match(v_format, '^(.*?)\{N(?::([0-9]{1,2}))?\}(.*)$');
  if v_match is null then
    raise exception 'Number format % has no running number {N}', p_format;
  end if;
  head := v_match[1];
  digits := coalesce(v_match[2]::int, 1);
  tail := v_match[3];
end;
$$;

-- The number for a running number. Rule 46(b): at most 16 characters.
create or replace function public.format_series_number(p_format text, p_prefix text, p_fy text, p_seq bigint)
returns text
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_parts record;
  v_number text;
begin
  if p_format is null then
    return public.format_document_number(p_prefix, p_fy, p_seq);
  end if;
  select * into v_parts from public.series_number_parts(p_format, p_prefix, p_fy);
  -- lpad() truncates longer input, so never pad to fewer digits than the number has.
  v_number := v_parts.head || lpad(p_seq::text, greatest(v_parts.digits, length(p_seq::text)), '0') || v_parts.tail;
  if length(v_number) > 16 then
    raise exception 'Bill number % is longer than 16 characters. Start a new series with a shorter format.', v_number;
  end if;
  return v_number;
end;
$$;

-- The running number inside a bill number of this series, or null when it is not one of its numbers.
create or replace function public.series_sequence_of(p_format text, p_prefix text, p_fy text, p_number text)
returns bigint
language plpgsql
immutable
set search_path = public, pg_temp
as $$
declare
  v_parts record;
  v_middle text;
begin
  if p_number is null or length(p_number) > 16 then
    return null;
  end if;
  select * into v_parts from public.series_number_parts(p_format, p_prefix, p_fy);
  if length(p_number) <= length(v_parts.head) + length(v_parts.tail)
     or left(p_number, length(v_parts.head)) <> v_parts.head
     or right(p_number, length(v_parts.tail)) <> v_parts.tail then
    return null;
  end if;
  v_middle := substr(p_number, length(v_parts.head) + 1, length(p_number) - length(v_parts.head) - length(v_parts.tail));
  -- Digits only, padded as the format says, and no extra leading zeros (00042 and 042 are not both ours).
  if v_middle !~ '^[0-9]+$' or length(v_middle) < v_parts.digits or length(v_middle) > 15
     or (length(v_middle) > v_parts.digits and left(v_middle, 1) = '0') then
    return null;
  end if;
  return nullif(v_middle::bigint, 0);
end;
$$;

-- Could two series ever print the same number? Each number is head + digits + tail,
-- and a tail never starts with a digit, so:
--   same head      → only when the tails are equal too;
--   one head longer → only when the extra part starts with a digit (the counter could swallow it).
create or replace function public.series_numbers_overlap(a_head text, a_tail text, b_head text, b_tail text)
returns boolean
language sql
immutable
set search_path = public, pg_temp
as $$
  select case
    when a_head = b_head then a_tail = b_tail
    when left(b_head, length(a_head)) = a_head then substr(b_head, length(a_head) + 1, 1) ~ '[0-9]'
    when left(a_head, length(b_head)) = b_head then substr(a_head, length(b_head) + 1, 1) ~ '[0-9]'
    else false
  end;
$$;

create or replace function public.guard_invoice_series_overlap()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_new record;
  v_other public.invoice_series;
  v_parts record;
begin
  select * into v_new from public.series_number_parts(new.number_format, new.prefix, new.financial_year);
  -- Every series of the year counts, active or not: numbers it already issued stay taken.
  for v_other in
    select * from public.invoice_series s
    where s.business_id = new.business_id and s.financial_year = new.financial_year and s.id <> new.id
  loop
    select * into v_parts from public.series_number_parts(v_other.number_format, v_other.prefix, v_other.financial_year);
    if public.series_numbers_overlap(v_new.head, v_new.tail, v_parts.head, v_parts.tail) then
      raise exception 'Numbers like % could clash with series % (%). Choose a different format.',
        public.format_series_number(new.number_format, new.prefix, new.financial_year, greatest(new.next_number, 1)),
        v_other.prefix,
        public.format_series_number(v_other.number_format, v_other.prefix, v_other.financial_year, greatest(v_other.next_number, 1))
        using hint = 'series_overlap';
    end if;
  end loop;
  return new;
end;
$$;

create trigger invoice_series_overlap
  before insert or update of number_format, prefix, financial_year on public.invoice_series
  for each row execute function public.guard_invoice_series_overlap();

-- A series can be edited freely until it issues its first document (a series that
-- continues an old bill book starts above 1, so next_number alone cannot tell).
create or replace function public.guard_invoice_series()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_changed boolean := new.prefix <> old.prefix or new.financial_year <> old.financial_year
    or new.document_type <> old.document_type or new.number_format is distinct from old.number_format;
  v_used boolean;
begin
  if new.business_id <> old.business_id then
    raise exception 'A series cannot be moved to another business';
  end if;
  if new.next_number < old.next_number or v_changed then
    v_used := exists (select 1 from public.sales_invoices i where i.series_id = old.id)
           or exists (select 1 from public.credit_notes c where c.series_id = old.id);
    if v_used and new.next_number < old.next_number then
      raise exception 'The next number of a series cannot be moved backwards';
    end if;
    if v_used and v_changed then
      raise exception 'A series that has already issued numbers cannot be changed. Create a new series instead.';
    end if;
  end if;
  return new;
end;
$$;

-- ── Rollover, posting and credit notes use the series format ────────────────

create or replace function public.lock_series(
  p_business_id uuid,
  p_outlet_id uuid,
  p_device_id uuid,
  p_document_type text,
  p_fy text
)
returns public.invoice_series
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_series public.invoice_series;
  v_previous public.invoice_series;
begin
  select * into v_series from public.invoice_series s
  where s.business_id = p_business_id and s.outlet_id = p_outlet_id and s.document_type = p_document_type
    and s.financial_year = p_fy and s.is_active
    and s.pos_device_id is not distinct from p_device_id
  for update;
  if found then
    return v_series;
  end if;

  select * into v_previous from public.invoice_series s
  where s.business_id = p_business_id and s.outlet_id = p_outlet_id and s.document_type = p_document_type
    and s.is_active and s.pos_device_id is not distinct from p_device_id
  order by s.financial_year desc
  limit 1;
  if not found then
    raise exception 'No % number series is set up for this %',
      case when p_document_type = 'invoice' then 'invoice' else 'credit note' end,
      case when p_device_id is null then 'outlet' else 'POS device' end
      using hint = 'series_missing';
  end if;

  -- Same prefix and format. A format with {FY} restarts at 1 each year; one without
  -- (e.g. A657583, a running number kept for years) carries on from where it was.
  insert into public.invoice_series (business_id, outlet_id, pos_device_id, document_type, prefix, number_format,
                                     financial_year, next_number, is_active, created_by)
  values (p_business_id, p_outlet_id, p_device_id, p_document_type, v_previous.prefix, v_previous.number_format, p_fy,
          case when v_previous.number_format is not null and position('{FY}' in v_previous.number_format) = 0
               then v_previous.next_number else 1 end,
          true, v_previous.created_by)
  on conflict do nothing;

  select * into v_series from public.invoice_series s
  where s.business_id = p_business_id and s.outlet_id = p_outlet_id and s.document_type = p_document_type
    and s.financial_year = p_fy and s.is_active
    and s.pos_device_id is not distinct from p_device_id
  for update;
  if not found then
    raise exception 'Could not start the % series for financial year %', v_previous.prefix, p_fy;
  end if;
  return v_series;
end;
$$;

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
  end loop;
  if v_sum_taxable <> v_taxable or v_sum_cgst <> v_cgst or v_sum_sgst <> v_sgst
     or v_sum_igst <> v_igst or v_sum_cess <> v_cess or v_sum_discount <> v_discount then
    raise exception 'Bill totals do not match its lines';
  end if;

  -- 7. Discount limit for the cashier's role.
  if v_discount > 0 then
    v_max_discount := public.max_discount_for(p_actor, v_business_id);
    v_discount_pct := case when v_subtotal > 0 then round(v_discount * 100.0 / v_subtotal, 2) else 0 end;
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

      if (v_item ->> 'unit_price_paise')::bigint <> v_product.sale_price_paise then
        if v_offline then
          -- Offline prices are what the customer paid; accept and log the difference.
          perform public.write_audit(v_business_id, p_actor, 'sale.offline_price_mismatch', 'sales_invoices', v_invoice_id,
            jsonb_build_object('product_id', v_product.id, 'price_paise', v_product.sale_price_paise),
            jsonb_build_object('price_paise', (v_item ->> 'unit_price_paise')::bigint, 'invoice_number', v_number,
                               'product', v_product.name));
        elsif not v_can_override then
          raise exception 'Line %: you are not allowed to change the price of "%"', v_line, v_product.name
            using hint = 'price_override_denied';
        else
          perform public.write_audit(v_business_id, p_actor, 'sale.price_override', 'sales_invoices', v_invoice_id,
            jsonb_build_object('product_id', v_product.id, 'price_paise', v_product.sale_price_paise),
            jsonb_build_object('price_paise', (v_item ->> 'unit_price_paise')::bigint, 'invoice_number', v_number,
                               'product', v_product.name));
        end if;
      end if;
    end if;

    insert into public.sales_invoice_items (
      invoice_id, business_id, line_no, product_id, description, hsn_code, quantity, unit_code,
      unit_price_paise, price_includes_tax, discount_paise, taxable_paise, gst_rate, cess_rate,
      cgst_paise, sgst_paise, igst_paise, cess_paise, total_paise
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
      (v_item ->> 'total_paise')::bigint
    );

    if v_product.id is not null and v_product.track_inventory then
      insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type,
                                          source_table, source_id, note, created_by)
      values (v_business_id, v_outlet_id, v_product.id, -((v_item ->> 'quantity')::numeric), 'sale',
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
      v_taxable := least(round(v_item.taxable_paise * v_qty / v_item.quantity)::bigint, v_item.taxable_paise - v_prev.taxable);
      v_cgst := least(round(v_item.cgst_paise * v_qty / v_item.quantity)::bigint, v_item.cgst_paise - v_prev.cgst);
      v_sgst := least(round(v_item.sgst_paise * v_qty / v_item.quantity)::bigint, v_item.sgst_paise - v_prev.sgst);
      v_igst := least(round(v_item.igst_paise * v_qty / v_item.quantity)::bigint, v_item.igst_paise - v_prev.igst);
      v_cess := least(round(v_item.cess_paise * v_qty / v_item.quantity)::bigint, v_item.cess_paise - v_prev.cess);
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

-- ── Privileges ──────────────────────────────────────────────────────────────

revoke execute on function public.valid_number_format(text) from public, anon, authenticated;
revoke execute on function public.series_number_parts(text, text, text) from public, anon, authenticated;
revoke execute on function public.format_series_number(text, text, text, bigint) from public, anon, authenticated;
revoke execute on function public.series_sequence_of(text, text, text, text) from public, anon, authenticated;
revoke execute on function public.series_numbers_overlap(text, text, text, text) from public, anon, authenticated;
revoke execute on function public.guard_invoice_series_overlap() from public, anon, authenticated;
-- The table CHECK runs with the privileges of whoever saves a series.
grant execute on function public.valid_number_format(text) to authenticated, service_role;
grant execute on function public.series_number_parts(text, text, text) to service_role;
grant execute on function public.format_series_number(text, text, text, bigint) to service_role;
grant execute on function public.series_sequence_of(text, text, text, text) to service_role;
grant execute on function public.series_numbers_overlap(text, text, text, text) to service_role;
