-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 2 stock 7/7 · The amount on the supplier's credit note
-- ════════════════════════════════════════════════════════════════════════════
-- D27: our debit note for the Calcium came to ₹2,000.04 (₹1,904.80 + ₹95.24),
-- the supplier's credit note CN-0412 says ₹2,000.00 (rounded to the rupee), and
-- CN-0450 for the bottles says ₹566.40 (not rounded). The supplier ledger must
-- end at ₹7,187.00, so what is owed has to follow the supplier's figure.
--
-- When the supplier's credit note is noted, its amount can be typed too
-- (set_purchase_return_vendor_total): within ₹1 of our debit note (a round-off,
-- never a different value). The bill's returned amount (what is owed) then uses
-- it. Our debit note, its tax and GSTR-3B are not changed: only the round-off.
--
-- Additive: one nullable column; guard_purchase_returns and
-- refresh_purchase_bill_balance re-created with the same signatures and the same
-- behaviour while the column is empty; one new function.

alter table public.purchase_returns add column if not exists vendor_total_paise bigint;
alter table public.purchase_returns drop constraint if exists purchase_returns_vendor_total_check;
alter table public.purchase_returns add constraint purchase_returns_vendor_total_check
  check (vendor_total_paise is null or (vendor_total_paise >= 0 and abs(vendor_total_paise - total_paise) <= 100));
comment on column public.purchase_returns.vendor_total_paise is
  'The amount on the supplier''s credit note when it differs from total_paise by its round-off (at most ₹1). What is owed uses it.';

-- Same rules, plus the supplier's amount may be noted while the note stands.
create or replace function public.guard_purchase_returns()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_mutable text[] := array['status', 'cancelled_at', 'cancelled_by', 'cancel_reason', 'vendor_credit_note_no',
                            'vendor_credit_note_date', 'matched_at', 'updated_at', 'vendor_total_paise'];
  v_totals text[] := array['taxable_paise', 'cgst_paise', 'sgst_paise', 'igst_paise', 'cess_paise', 'total_paise'];
begin
  if tg_op = 'DELETE' then
    if exists (select 1 from public.businesses b where b.id = old.business_id) then
      raise exception 'A debit note cannot be deleted. Cancel it instead.';
    end if;
    return old;
  end if;
  if old.status = 'cancelled' then
    raise exception 'A cancelled debit note cannot be changed';
  end if;
  if old.total_paise = 0 and old.taxable_paise = 0 and old.status = 'posted' and new.status = 'posted' then
    v_mutable := v_mutable || v_totals;
  end if;
  if (to_jsonb(new) - v_mutable) is distinct from (to_jsonb(old) - v_mutable) then
    raise exception 'A debit note cannot be edited. Cancel it and make a new one.';
  end if;
  return new;
end;
$$;
revoke execute on function public.guard_purchase_returns() from public, anon, authenticated;

-- returned_paise and payment_status of a bill, from its debit notes (the supplier's
-- amount when noted) and payments.
create or replace function public.refresh_purchase_bill_balance(p_bill_id uuid)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_returned bigint;
begin
  select coalesce(sum(coalesce(r.vendor_total_paise, r.total_paise)), 0) into v_returned
  from public.purchase_returns r where r.purchase_bill_id = p_bill_id and r.status = 'posted';
  update public.purchase_bills b
  set returned_paise = v_returned,
      payment_status = case when b.amount_paid_paise + v_returned <= 0 then 'unpaid'
                            when b.amount_paid_paise + v_returned >= b.total_paise then 'paid'
                            else 'partial' end
  where b.id = p_bill_id and b.status = 'posted';
end;
$$;
revoke execute on function public.refresh_purchase_bill_balance(uuid) from public, anon, authenticated;

-- The amount on the supplier's credit note (null: same as our debit note).
create or replace function public.set_purchase_return_vendor_total(p_return_id uuid, p_total_paise bigint)
returns void
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_user uuid := auth.uid();
  v_return public.purchase_returns;
  v_total bigint := p_total_paise;
begin
  select * into v_return from public.purchase_returns where id = p_return_id;
  if not found or not public.has_perm(v_return.business_id, 'purchases.post')
     or not public.can_access_outlet(v_return.outlet_id) then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select * into v_return from public.purchase_returns where id = p_return_id for update;
  if v_return.status <> 'posted' then
    raise exception 'This debit note is cancelled' using hint = 'cancelled';
  end if;
  if v_total = v_return.total_paise then
    v_total := null;
  end if;
  if v_total is not null and (v_total < 0 or abs(v_total - v_return.total_paise) > 100) then
    raise exception 'The supplier''s credit note differs from this debit note by more than ₹1. Check the items, or note the difference with the supplier.'
      using hint = 'invalid_amount';
  end if;
  if v_total is not distinct from v_return.vendor_total_paise then
    return;
  end if;
  update public.purchase_returns set vendor_total_paise = v_total where id = v_return.id;
  perform public.refresh_purchase_bill_balance(v_return.purchase_bill_id);
  perform public.write_audit(v_return.business_id, v_user, 'purchase.return_rounded', 'purchase_returns', v_return.id,
    jsonb_build_object('vendor_total_paise', v_return.vendor_total_paise),
    jsonb_build_object('vendor_total_paise', v_total, 'total_paise', v_return.total_paise,
                       'document_number', v_return.document_number));
end;
$$;
revoke execute on function public.set_purchase_return_vendor_total(uuid, bigint) from public, anon, authenticated;
grant execute on function public.set_purchase_return_vendor_total(uuid, bigint) to authenticated;
