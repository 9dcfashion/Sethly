-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · wave 3 (coupons, D01): coupon codes typed or scanned at the till
-- ════════════════════════════════════════════════════════════════════════════
-- "LOYAL50: ₹50 off a bill of ₹500 or more, cashier may apply."
--   * public.coupons: code, ₹ or % off (with an optional cap), minimum bill, valid
--     from/to (IST dates), outlets, total uses, uses per customer, where it may be used
--     (shop counter, café table bills, or both). Managed with products.manage like offers.
--   * public.coupon_redemptions: one row per bill that used a coupon (append-only).
--   * The app server works out the coupon, spreads it over the bill's lines like a bill
--     discount (in proportion to their value, so GST is charged on the discounted value)
--     and posts it through the wave-2 meta seam:
--       p -> 'meta'  {coupon_id, coupon_code, coupon_paise}
--       p -> 'items' -> i -> 'meta' {coupon_paise}   (the line's share)
--     It also counts each line's share in items[i].offer_discount_paise: a listed coupon
--     is the shop's own offer, not the cashier's discount (post_sales_invoice step 7).
--   * coupon_on_invoice (AFTER INSERT on sales_invoices) is the authority on the limits:
--     it locks the coupon row, so two tills applying the same single-use code at once are
--     served one after the other and the second is refused; switched off, not started,
--     ended, wrong outlet, used up, already used by this customer: refused (online) or
--     recorded with the problem (an offline bill is already printed). A cancelled bill
--     gives its use back. Change buyer (reissue) moves the use without checking again.
-- Additive only: two new tables, one new trigger on sales_invoices that does nothing for
-- a bill without meta.coupon_id (every bill the live code posts today).

-- ── Coupons ─────────────────────────────────────────────────────────────────

create table public.coupons (
  id                  uuid primary key default gen_random_uuid(),
  business_id         uuid not null references public.businesses (id) on delete cascade,
  -- What the customer types or the scanner reads: capitals and digits (LOYAL50).
  code                text not null check (code ~ '^[A-Z0-9][A-Z0-9_-]{2,23}$'),
  -- Optional words for staff ("Loyalty card holders").
  name                text check (name is null or length(trim(name)) between 1 and 80),
  kind                text not null check (kind in ('amount', 'percent')),
  amount_paise        bigint check (amount_paise is null or amount_paise > 0),
  percent             numeric(5,2) check (percent is null or (percent > 0 and percent <= 100)),
  -- percent: never more than this off one bill.
  max_discount_paise  bigint check (max_discount_paise is null or max_discount_paise > 0),
  -- The bill (after offers, before the coupon) must reach this. 0 = any bill.
  min_bill_paise      bigint not null default 0 check (min_bill_paise >= 0),
  starts_on           date,
  ends_on             date,
  -- Empty = every outlet.
  outlet_ids          uuid[] not null default '{}',
  -- 'shop' = counter bills, 'cafe' = table / order bills, 'any' = both.
  applies_to          text not null default 'any' check (applies_to in ('any', 'shop', 'cafe')),
  -- Null = no limit.
  total_uses          integer check (total_uses is null or total_uses between 1 and 1000000),
  uses_per_customer   integer check (uses_per_customer is null or uses_per_customer between 1 and 1000),
  is_active           boolean not null default true,
  created_by          uuid references auth.users (id) on delete set null,
  created_at          timestamptz not null default now(),
  updated_at          timestamptz not null default now(),
  constraint coupons_dates check (starts_on is null or ends_on is null or ends_on >= starts_on),
  constraint coupons_kind check ((kind = 'amount' and amount_paise is not null and percent is null)
                                 or (kind = 'percent' and percent is not null and amount_paise is null))
);

create unique index coupons_code_uniq on public.coupons (business_id, code);
create trigger coupons_set_updated_at before update on public.coupons
  for each row execute function public.set_updated_at();

create or replace function public.guard_coupons()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.code := upper(regexp_replace(coalesce(new.code, ''), '\s', '', 'g'));
  if new.kind = 'amount' then
    new.max_discount_paise := null;
  end if;
  if exists (select 1 from unnest(new.outlet_ids) o
             where not exists (select 1 from public.outlets x where x.id = o and x.business_id = new.business_id)) then
    raise exception 'An outlet of the coupon is not in this business';
  end if;
  if tg_op = 'UPDATE' and new.business_id <> old.business_id then
    raise exception 'A coupon cannot move to another business';
  end if;
  return new;
end;
$$;

create trigger coupons_guard before insert or update on public.coupons
  for each row execute function public.guard_coupons();

create or replace function public.audit_coupons()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old jsonb := case when tg_op = 'UPDATE' then to_jsonb(old) - 'updated_at' - 'created_at' end;
  v_new jsonb := to_jsonb(new) - 'updated_at' - 'created_at';
begin
  if tg_op = 'UPDATE' and v_old = v_new then
    return null;
  end if;
  perform public.write_audit(new.business_id, auth.uid(),
    case when tg_op = 'INSERT' then 'offer.coupon_added' else 'offer.coupon_changed' end,
    'coupons', new.id, v_old, v_new);
  return null;
end;
$$;

create trigger coupons_audit after insert or update on public.coupons
  for each row execute function public.audit_coupons();

-- ── Redemptions: which bill used which coupon ───────────────────────────────

create table public.coupon_redemptions (
  id              uuid primary key default gen_random_uuid(),
  business_id     uuid not null references public.businesses (id) on delete cascade,
  coupon_id       uuid not null references public.coupons (id) on delete cascade,
  invoice_id      uuid not null unique references public.sales_invoices (id) on delete cascade,
  outlet_id       uuid not null references public.outlets (id) on delete cascade,
  customer_id     uuid references public.customers (id) on delete set null,
  customer_phone  text,
  -- The code as it was when used (the coupon's code may be changed later).
  code            text not null,
  discount_paise  bigint not null check (discount_paise >= 0),
  -- An offline bill that used the coupon past a limit (it was already printed): what was wrong.
  problem         text,
  created_by      uuid references auth.users (id) on delete set null,
  created_at      timestamptz not null default now()
);

create index coupon_redemptions_coupon_idx on public.coupon_redemptions (coupon_id);
create index coupon_redemptions_business_idx on public.coupon_redemptions (business_id, created_at desc);
create index coupon_redemptions_customer_idx on public.coupon_redemptions (coupon_id, customer_id) where customer_id is not null;
create index coupon_redemptions_phone_idx on public.coupon_redemptions (coupon_id, customer_phone) where customer_phone is not null;
create index coupon_redemptions_customer_fk_idx on public.coupon_redemptions (customer_id);
create index coupon_redemptions_outlet_idx on public.coupon_redemptions (outlet_id);
create trigger coupon_redemptions_immutable before update or delete on public.coupon_redemptions
  for each row execute function public.forbid_change();

-- Uses that count: bills not cancelled.
create or replace function public.coupon_uses(p_coupon_id uuid, p_customer_id uuid default null, p_phone text default null)
returns integer
language sql
stable
security definer
set search_path = ''
as $$
  select count(*)::integer
  from public.coupon_redemptions r
  join public.sales_invoices s on s.id = r.invoice_id
  where r.coupon_id = p_coupon_id
    and s.status <> 'cancelled'
    and (
      (p_customer_id is null and p_phone is null)
      or (p_customer_id is not null and r.customer_id = p_customer_id)
      or (p_phone is not null and r.customer_phone = p_phone)
    );
$$;

-- ── The authority: record the use, enforce the limits ───────────────────────

create or replace function public.coupon_on_invoice()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_reissue text := coalesce(current_setting('sethly.reissue', true), '');
  v_offline boolean := new.source = 'pos_offline';
  v_raw text;
  v_coupon public.coupons;
  v_paise bigint;
  v_phone text := nullif(trim(coalesce(new.customer_phone, '')), '');
  v_problem text;
  v_used integer;
begin
  if jsonb_typeof(new.meta) is distinct from 'object' or not (new.meta ? 'coupon_id') then
    return null;
  end if;
  -- Change buyer through a credit note: the old bill stays and keeps its use.
  if v_reissue like 'credit_note:%' then
    return null;
  end if;

  v_raw := coalesce(new.meta ->> 'coupon_id', '');
  if v_raw !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    if v_offline or v_reissue <> '' then
      return null;
    end if;
    raise exception 'This coupon is not valid. Remove it and apply it again.' using hint = 'coupon_invalid';
  end if;

  -- One bill at a time per coupon: two tills with the same code wait here, and the second
  -- one sees the first one's use when it counts below.
  select * into v_coupon from public.coupons where id = v_raw::uuid and business_id = new.business_id for update;
  if not found then
    if v_offline or v_reissue <> '' then
      return null;
    end if;
    raise exception 'This coupon is not in your list any more. Remove it from the bill.' using hint = 'coupon_invalid';
  end if;

  v_paise := case when coalesce(new.meta ->> 'coupon_paise', '') ~ '^[0-9]{1,13}$' then (new.meta ->> 'coupon_paise')::bigint else 0 end;

  -- A reissue (Change buyer, cancel route) moves the use: the old bill is cancelled, so it
  -- no longer counts, and nothing is checked again.
  if v_reissue = '' then
    if not v_coupon.is_active then
      v_problem := format('Coupon %s is switched off.', v_coupon.code);
    elsif v_coupon.starts_on is not null and new.invoice_date < v_coupon.starts_on then
      v_problem := format('Coupon %s starts on %s.', v_coupon.code, to_char(v_coupon.starts_on, 'DD/MM/YYYY'));
    elsif v_coupon.ends_on is not null and new.invoice_date > v_coupon.ends_on then
      v_problem := format('Coupon %s ended on %s.', v_coupon.code, to_char(v_coupon.ends_on, 'DD/MM/YYYY'));
    elsif cardinality(v_coupon.outlet_ids) > 0 and not (new.outlet_id = any (v_coupon.outlet_ids)) then
      v_problem := format('Coupon %s is not for this outlet.', v_coupon.code);
    elsif v_paise <= 0 or v_paise > new.discount_paise
          or (v_coupon.kind = 'amount' and v_paise > v_coupon.amount_paise)
          or (v_coupon.max_discount_paise is not null and v_paise > v_coupon.max_discount_paise) then
      v_problem := format('The amount off for coupon %s is not right. Remove it and apply it again.', v_coupon.code);
    elsif new.subtotal_paise < v_coupon.min_bill_paise then
      v_problem := format('Coupon %s is for bills of ₹%s or more.', v_coupon.code, to_char(v_coupon.min_bill_paise / 100.0, 'FM999999999990.00'));
    else
      if v_coupon.total_uses is not null then
        v_used := public.coupon_uses(v_coupon.id);
        if v_used >= v_coupon.total_uses then
          v_problem := case when v_coupon.total_uses = 1
                            then format('Coupon %s has already been used.', v_coupon.code)
                            else format('Coupon %s has been used %s times, its limit.', v_coupon.code, v_used) end;
        end if;
      end if;
      if v_problem is null and v_coupon.uses_per_customer is not null then
        if new.customer_id is null and v_phone is null then
          v_problem := format('Coupon %s is once per customer: add the customer''s mobile number to the bill.', v_coupon.code);
        elsif public.coupon_uses(v_coupon.id, new.customer_id, v_phone) >= v_coupon.uses_per_customer then
          v_problem := case when v_coupon.uses_per_customer = 1
                            then format('This customer has already used coupon %s.', v_coupon.code)
                            else format('This customer has already used coupon %s %s times.', v_coupon.code, v_coupon.uses_per_customer) end;
        end if;
      end if;
    end if;
    if v_problem is not null and not v_offline then
      raise exception '%', v_problem using hint = 'coupon_invalid';
    end if;
  end if;

  insert into public.coupon_redemptions (business_id, coupon_id, invoice_id, outlet_id, customer_id, customer_phone,
                                         code, discount_paise, problem, created_by)
  values (new.business_id, v_coupon.id, new.id, new.outlet_id, new.customer_id, v_phone,
          coalesce(nullif(new.meta ->> 'coupon_code', ''), v_coupon.code), v_paise, v_problem, new.created_by);
  return null;
end;
$$;

create trigger sales_invoices_coupon after insert on public.sales_invoices
  for each row execute function public.coupon_on_invoice();

-- ── Row Level Security and privileges ───────────────────────────────────────

alter table public.coupons            enable row level security;
alter table public.coupon_redemptions enable row level security;

-- Everyone who bills must be able to look a code up; only products.manage changes coupons.
-- No delete: a coupon is switched off (its uses stay on the bills).
create policy coupons_select on public.coupons for select to authenticated
  using (public.has_perm(business_id, 'products.view') or public.has_perm(business_id, 'sales.create'));
create policy coupons_insert on public.coupons for insert to authenticated
  with check (public.has_perm(business_id, 'products.manage'));
create policy coupons_update on public.coupons for update to authenticated
  using (public.has_perm(business_id, 'products.manage'))
  with check (public.has_perm(business_id, 'products.manage'));

-- Uses: whoever manages coupons, or with the bill they belong to (the bill's own policy applies inside).
create policy coupon_redemptions_select on public.coupon_redemptions for select to authenticated
  using (public.has_perm(business_id, 'products.manage')
         or exists (select 1 from public.sales_invoices i where i.id = invoice_id));

revoke all on public.coupons, public.coupon_redemptions from public, anon, authenticated;
grant select, insert, update on public.coupons to authenticated;
grant select on public.coupon_redemptions to authenticated;
grant all on public.coupons, public.coupon_redemptions to service_role;

revoke execute on function public.guard_coupons() from public, anon, authenticated;
revoke execute on function public.audit_coupons() from public, anon, authenticated;
revoke execute on function public.coupon_on_invoice() from public, anon, authenticated;
revoke execute on function public.coupon_uses(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.coupon_uses(uuid, uuid, text) to service_role;
