import Link from "next/link";
import { BarChart3, Plus, Tag, TicketPercent } from "lucide-react";
import { OfferActiveSwitch } from "@/components/retail/offer-row-actions";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { buildLookup, loadPickCategories, loadProductsById, offerProductIds } from "@/lib/retail/offer-data";
import { offerState, offerSummary, offerWhen, type OfferState } from "@/lib/retail/offer-describe";
import { OFFER_COLUMNS, rowToOffer, type OfferRow } from "@/lib/retail/queries";

export const metadata = { title: "Offers" };

const GROUPS: Array<{ title: string; states: OfferState[] }> = [
  { title: "Running now", states: ["running"] },
  { title: "Starting later", states: ["later"] },
  { title: "Ended or switched off", states: ["ended", "off"] },
];

/** Every offer, grouped by whether it applies today. The till applies running ones by itself. */
export default async function OffersPage() {
  const ctx = await requirePage("products.view");
  const canManage = ctx.can("products.manage");
  const today = istDateString();

  const { data, error } = await ctx.supabase
    .from("offers")
    .select(OFFER_COLUMNS)
    .eq("business_id", ctx.business.id)
    .order("name", { ascending: true })
    .limit(1000);
  if (error) throw new Error(`Could not load offers: ${error.message}`);
  const rows = (data ?? []) as OfferRow[];
  const [products, categories] = await Promise.all([loadProductsById(ctx, rows.flatMap(offerProductIds)), loadPickCategories(ctx)]);
  const lookup = buildLookup(products, categories);
  const outletName = new Map(ctx.outlets.map((o) => [o.id, o.name]));
  const showOutlets = ctx.outlets.length > 1;

  const items = rows.map((row) => {
    const offer = rowToOffer(row);
    return { row, offer, state: offerState({ isActive: row.is_active, startsOn: row.starts_on, endsOn: row.ends_on }, today) };
  });

  return (
    <>
      <PageHeader
        title="Offers"
        description="Buy 2 Get 1, combos, % off and spend-more offers. Billing applies them by itself as items go on the bill."
        actions={
          <>
            {/* Wave 3: coupon codes typed or scanned at the till. */}
            <Button variant="outline" asChild>
              <Link href="/app/offers/coupons">
                <TicketPercent aria-hidden /> Coupon codes
              </Link>
            </Button>
            {ctx.can(["reports.view", "products.manage"]) ? (
              <Button variant="outline" asChild>
                <Link href="/app/offers/report">
                  <BarChart3 aria-hidden /> Offer report
                </Link>
              </Button>
            ) : null}
            {canManage ? (
              <Button asChild>
                <Link href="/app/offers/new">
                  <Plus aria-hidden /> New offer
                </Link>
              </Button>
            ) : null}
          </>
        }
      />

      {items.length === 0 ? (
        <EmptyState
          icon={Tag}
          title="No offers yet"
          description="Add an offer once: the bill gives it whenever a customer's items qualify, and takes it back if they don't."
          action={
            canManage ? (
              <Button asChild>
                <Link href="/app/offers/new">
                  <Plus aria-hidden /> New offer
                </Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <div className="grid gap-6">
          {GROUPS.map((group) => {
            const list = items.filter((i) => group.states.includes(i.state));
            if (list.length === 0) return null;
            return (
              <section key={group.title} aria-label={group.title}>
                <h2 className="mb-2 text-sm font-semibold text-muted-foreground">
                  {group.title} <span className="tabular font-normal">({list.length})</span>
                </h2>
                <ul className="grid gap-2">
                  {list.map(({ row, offer, state }) => (
                    <li key={row.id} className="flex items-center gap-3 rounded-xl border bg-card p-3">
                      <Link href={`/app/offers/${row.id}`} className="min-w-0 flex-1 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                        <p className="truncate font-medium">{row.name}</p>
                        <p className="mt-0.5 text-sm text-muted-foreground [overflow-wrap:anywhere]">{offerSummary(offer, lookup)}</p>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                          <span>{offerWhen(offer, today)}</span>
                          {showOutlets ? (
                            <span>
                              {offer.outletIds.length === 0
                                ? "All outlets"
                                : offer.outletIds.map((id) => outletName.get(id) ?? "Other outlet").join(", ")}
                            </span>
                          ) : null}
                          {offer.fundedBy === "supplier" ? <StatusBadge tone="indigo" label="Paid by supplier" /> : null}
                          {state === "off" ? <StatusBadge tone="gray" label="Switched off" /> : null}
                        </div>
                      </Link>
                      {canManage && state !== "ended" ? <OfferActiveSwitch id={row.id} name={row.name} isActive={row.is_active} /> : null}
                    </li>
                  ))}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
