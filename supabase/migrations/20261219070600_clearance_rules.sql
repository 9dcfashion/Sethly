-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Stock operations 7/7 · Timed clearance price ("50 % off after 8:30 pm")
-- ════════════════════════════════════════════════════════════════════════════
-- Set once: from a time of day (India time) until closing, chosen items or
-- categories sell at a percentage off. The billing screen reads the rules and
-- puts the discount on the line by itself, named "Clearance 50 %", so the bill
-- shows it. Nothing here changes a price stored on a product.
--
--   * outlet_id null = every outlet.
--   * An item matches when it is listed, or its category is listed. A size
--     matches through its main item.
--   * Everyone in the business can read the rules (the till needs them);
--     products.manage writes them.

create table public.clearance_rules (
  id            uuid primary key default gen_random_uuid(),
  business_id   uuid not null references public.businesses (id) on delete cascade,
  outlet_id     uuid references public.outlets (id) on delete cascade,
  name          text not null check (length(trim(name)) between 1 and 60),
  percent_off   numeric(5,2) not null check (percent_off > 0 and percent_off <= 90),
  -- India time of day. ends_at after starts_at (a rule does not run past midnight).
  starts_at     time not null,
  ends_at       time not null default '23:59:59',
  product_ids   uuid[] not null default '{}',
  category_ids  uuid[] not null default '{}',
  is_active     boolean not null default true,
  created_by    uuid references auth.users (id) on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  constraint clearance_rules_window check (ends_at > starts_at),
  constraint clearance_rules_has_items check (cardinality(product_ids) + cardinality(category_ids) > 0),
  constraint clearance_rules_size check (cardinality(product_ids) <= 500 and cardinality(category_ids) <= 100)
);

create index clearance_rules_business_idx on public.clearance_rules (business_id) where is_active;
create index clearance_rules_outlet_idx on public.clearance_rules (outlet_id);
create trigger clearance_rules_set_updated_at before update on public.clearance_rules
  for each row execute function public.set_updated_at();

-- The outlet must be the business's.
create or replace function public.guard_clearance_rules()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  if new.outlet_id is not null and not exists (
    select 1 from public.outlets o where o.id = new.outlet_id and o.business_id = new.business_id
  ) then
    raise exception 'Outlet does not belong to this business';
  end if;
  if tg_op = 'UPDATE' and new.business_id <> old.business_id then
    raise exception 'A rule cannot move to another business';
  end if;
  return new;
end;
$$;

create trigger clearance_rules_guard before insert or update on public.clearance_rules
  for each row execute function public.guard_clearance_rules();
revoke execute on function public.guard_clearance_rules() from public, anon, authenticated;

alter table public.clearance_rules enable row level security;

create policy clearance_rules_select on public.clearance_rules for select to authenticated
  using (public.is_member(business_id));
create policy clearance_rules_insert on public.clearance_rules for insert to authenticated
  with check (public.has_perm(business_id, 'products.manage'));
create policy clearance_rules_update on public.clearance_rules for update to authenticated
  using (public.has_perm(business_id, 'products.manage')) with check (public.has_perm(business_id, 'products.manage'));
create policy clearance_rules_delete on public.clearance_rules for delete to authenticated
  using (public.has_perm(business_id, 'products.manage'));

revoke all on public.clearance_rules from public, anon, authenticated;
grant select, insert, update, delete on public.clearance_rules to authenticated;
grant all on public.clearance_rules to service_role;

-- ── Seam for post_sales_invoice ─────────────────────────────────────────────
-- How much of a bill's line discounts the active clearance rules account for
-- at p_at: on each covered line, the line discount up to the rule's percentage
-- of quantity × unit price (the biggest rule wins). The same maths as
-- lib/clearance/rules.ts → clearanceAllowancePaise, at minute resolution.
-- p_items is the items array post_sales_invoice receives.
--
-- MERGE NOTE: post_sales_invoice (step 7, "Discount limit for the cashier's
-- role") should compare (v_discount - clearance_allowance_paise(...)) with the
-- role's limit, so a cashier with a 0 % limit can bill clearance items. This
-- branch does not replace post_sales_invoice (other branches change it too).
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
    select x.n, (x.i ->> 'product_id')::uuid as product_id,
           coalesce((x.i ->> 'discount_paise')::bigint, 0) as disc,
           round((x.i ->> 'quantity')::numeric * (x.i ->> 'unit_price_paise')::bigint) as gross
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
