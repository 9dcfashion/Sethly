import Link from "next/link";
import { Repeat2 } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { loadUsedPieces } from "@/lib/trade/queries";

export const metadata = { title: "Old items in stock" };

/** Second-hand pieces (taken in exchange) at this outlet, each sold on its own bill under the margin scheme. */
export default async function UsedItemsPage() {
  const ctx = await requirePage(["sales.create", "products.manage"]);
  const pieces = await loadUsedPieces(ctx, ctx.outlet?.id ?? null);
  const canSell = ctx.can("sales.create");

  return (
    <>
      <PageHeader backHref="/app/trade" title="Old items in stock" description="Taken in exchange. Resold with GST only on your margin (margin scheme)." />
      {pieces.length === 0 ? (
        <EmptyState icon={Repeat2} title="No old items in stock" description="An old TV or phone taken in exchange on a bill shows here, ready to sell again." />
      ) : (
        <ul className="grid gap-2" aria-label="Old items">
          {pieces.map((p) => (
            <li key={p.id} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold">{p.description ?? "Second-hand item"}</p>
                <p className="text-xs text-muted-foreground">
                  <Link href={`/app/trade/serials/${p.id}`} className="font-mono underline-offset-4 hover:underline">
                    {p.serial}
                  </Link>{" "}
                  · taken {formatDate(p.created_at)} · GST {p.gst_rate}% on the margin
                </p>
              </div>
              <p className="tabular text-sm">Bought for {formatINR(p.cost_paise)}</p>
              {canSell ? (
                <Button asChild variant="brand">
                  <Link href={`/app/trade/used/${p.id}`}>Sell</Link>
                </Button>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
