-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Stock operations 4/7 · Purchase lines: free goods, short supply,
-- GST credit, batch and expiry; supplier credit days; batch-tracked products
-- ════════════════════════════════════════════════════════════════════════════
-- Additive only: new nullable / defaulted columns and one new table. Existing
-- rows and the current app keep working (every new column defaults to "as
-- before": nothing free, nothing short, GST credit claimable, no batch).
--
-- purchase_bill_items
--   free_quantity   scheme goods at zero cost ("10 + 1 free"). They go into
--                   stock and lower the cost per unit; the amount payable does
--                   not change.
--   short_quantity  billed but not received (48 billed, 44 arrived → 4 short).
--                   Stock goes up by what arrived; a shortage claim (debit note
--                   of kind 'shortage') is raised against the supplier when the
--                   bill is posted (20261219070400).
--   itc_eligible    GST input tax credit can be claimed on this line. False for
--                   blocked credit (s.17(5): food, staff welfare, personal use…)
--                   and for anything the owner marks "no credit". GSTR-3B: all
--                   purchase tax shows in 4(A)(5) "All other ITC"; the tax of
--                   lines with false is reversed in 4(B)(1) ("rules 38, 42, 43
--                   and section 17(5)"), so 4(C) net ITC leaves it out. The tax
--                   is still part of the bill total either way.
--   batch_no, expiry_date, mrp_paise
--                   the batch printed on the pack. Each posted line with any of
--                   them becomes a row in stock_batches.
--
-- purchase_bills
--   due_date        when the supplier must be paid (bill date + credit days).
--   returned_paise  total of posted debit notes against this bill (returns and
--                   shortage claims). Kept by the debit-note functions. The
--                   amount still to pay is total − paid − returned.
--
-- vendors.credit_days       default credit period for new bills from them.
-- products.track_batches    ask for batch / expiry / MRP when buying it and list
--                           it on the near-expiry screen.

alter table public.purchase_bill_items
  add column if not exists free_quantity numeric(12,3) not null default 0,
  add column if not exists short_quantity numeric(12,3) not null default 0,
  add column if not exists itc_eligible boolean not null default true,
  add column if not exists batch_no text,
  add column if not exists expiry_date date,
  add column if not exists mrp_paise bigint;

alter table public.purchase_bill_items
  add constraint purchase_bill_items_free_qty_check check (free_quantity >= 0),
  add constraint purchase_bill_items_short_qty_check check (short_quantity >= 0 and short_quantity <= quantity),
  add constraint purchase_bill_items_batch_no_check check (batch_no is null or length(trim(batch_no)) between 1 and 40),
  add constraint purchase_bill_items_mrp_check check (mrp_paise is null or mrp_paise >= 0);

alter table public.purchase_bills
  add column if not exists due_date date,
  add column if not exists returned_paise bigint not null default 0;

-- No upper bound: with a negative round-off on the bill, returning every line
-- can come to a few paise more than the bill total.
alter table public.purchase_bills
  add constraint purchase_bills_returned_check check (returned_paise >= 0);

create index if not exists purchase_bills_due_idx on public.purchase_bills (business_id, due_date)
  where status = 'posted' and payment_status <> 'paid';

alter table public.vendors
  add column if not exists credit_days integer;
alter table public.vendors
  add constraint vendors_credit_days_check check (credit_days is null or credit_days between 0 and 365);

alter table public.products
  add column if not exists track_batches boolean not null default false;

-- ── Batches ─────────────────────────────────────────────────────────────────
-- One row per posted purchase line that names a batch, expiry or MRP. How much
-- of a batch is left is worked out oldest-first from the stock level (the shop
-- sells the oldest batch first): see batch_stock() below. No till change is
-- needed to keep it.

create table public.stock_batches (
  id                     uuid primary key default gen_random_uuid(),
  business_id            uuid not null references public.businesses (id) on delete cascade,
  outlet_id              uuid not null references public.outlets (id) on delete restrict,
  product_id             uuid not null references public.products (id) on delete restrict,
  purchase_bill_id       uuid references public.purchase_bills (id) on delete cascade,
  purchase_bill_item_id  uuid references public.purchase_bill_items (id) on delete cascade,
  batch_no               text check (batch_no is null or length(trim(batch_no)) between 1 and 40),
  expiry_date            date,
  mrp_paise              bigint check (mrp_paise is null or mrp_paise >= 0),
  -- What arrived (billed − short + free). No cost here: stock_batches is readable
  -- with inventory.view (cashiers), and purchase prices stay in product_costs.
  received_qty           numeric(12,3) not null check (received_qty > 0),
  received_on            date not null default public.ist_today(),
  created_at             timestamptz not null default now()
);

create index stock_batches_product_idx on public.stock_batches (product_id, outlet_id, received_on, created_at);
create index stock_batches_expiry_idx on public.stock_batches (business_id, expiry_date) where expiry_date is not null;
create index stock_batches_bill_idx on public.stock_batches (purchase_bill_id);
create index stock_batches_outlet_idx on public.stock_batches (outlet_id);
create index stock_batches_bill_item_idx on public.stock_batches (purchase_bill_item_id);

create trigger stock_batches_immutable before update or delete on public.stock_batches
  for each row execute function public.forbid_change();

alter table public.stock_batches enable row level security;
-- Batch numbers, dates and MRPs are not secret: anyone who sees stock sees them.
create policy stock_batches_select on public.stock_batches for select to authenticated
  using (public.has_perm(business_id, 'inventory.view') and public.can_access_outlet(outlet_id));

revoke all on public.stock_batches from public, anon, authenticated;
grant select on public.stock_batches to authenticated;
grant all on public.stock_batches to service_role;

-- How much of each batch of a product at an outlet is still on the shelf,
-- oldest-first: the current stock is assumed to be the NEWEST batches (the
-- oldest were sold first), so the oldest batch is used up first. Batches of
-- cancelled bills are left out.
create or replace function public.batch_stock(p_business_id uuid, p_outlet_id uuid)
returns table (
  batch_id uuid, product_id uuid, batch_no text, expiry_date date, mrp_paise bigint,
  received_qty numeric, received_on date, remaining_qty numeric,
  purchase_bill_id uuid, purchase_bill_item_id uuid
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  with allowed as (
    select public.has_perm(p_business_id, 'inventory.view') and public.can_access_outlet(p_outlet_id) as ok
  ),
  b as (
    select sb.*,
           -- received in this batch and every NEWER batch of the product
           sum(sb.received_qty) over (partition by sb.product_id
                                      order by sb.received_on desc, sb.created_at desc, sb.id desc
                                      rows between unbounded preceding and current row) as newer_incl
    from public.stock_batches sb
    left join public.purchase_bills pb on pb.id = sb.purchase_bill_id
    where sb.business_id = p_business_id and sb.outlet_id = p_outlet_id
      and (pb.id is null or pb.status = 'posted')
  )
  select b.id, b.product_id, b.batch_no, b.expiry_date, b.mrp_paise, b.received_qty, b.received_on,
         greatest(0, least(b.received_qty, coalesce(sl.quantity, 0) - (b.newer_incl - b.received_qty)))::numeric(12,3),
         b.purchase_bill_id, b.purchase_bill_item_id
  from b
  cross join allowed
  left join public.stock_levels sl on sl.product_id = b.product_id and sl.outlet_id = p_outlet_id
  where allowed.ok;
$$;

revoke execute on function public.batch_stock(uuid, uuid) from public, anon, authenticated;
grant execute on function public.batch_stock(uuid, uuid) to authenticated;
