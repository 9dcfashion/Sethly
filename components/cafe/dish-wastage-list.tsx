import { UtensilsCrossed } from "lucide-react";
import { MobileListItem } from "@/components/shared/mobile-list";
import type { AppContext } from "@/lib/auth/context";
import { loadDishWastage } from "@/lib/cafe/queries";
import { formatDateTime } from "@/lib/dates";
import { formatINR, formatQty } from "@/lib/money";

/**
 * Dishes cancelled after the kitchen made them (Wastage page): the dish, why,
 * who cancelled it and the manager who approved, what the guest would have paid
 * and what it cost to make. Their ingredients are in the stock list above.
 */
export async function DishWastageList({
  ctx,
  outletId,
  from,
  to,
  showCost,
}: {
  ctx: AppContext;
  outletId: string | null;
  /** IST dates (YYYY-MM-DD), both included. */
  from: string;
  to: string;
  showCost: boolean;
}) {
  const end = new Date(`${to}T00:00:00Z`);
  end.setUTCDate(end.getUTCDate() + 1);
  const rows = await loadDishWastage(ctx, { outletId, since: `${from}T00:00:00+05:30`, until: `${end.toISOString().slice(0, 10)}T00:00:00+05:30` });
  if (rows.length === 0) return null;
  const menuValue = rows.reduce((s, r) => s + r.menu_value_paise, 0);
  const cost = rows.reduce((s, r) => s + (r.cost_paise ?? 0), 0);
  return (
    <section aria-label="Dishes cancelled after cooking" className="mt-8">
      <h2 className="mb-1 flex items-center gap-2 text-base font-semibold">
        <UtensilsCrossed className="size-4 text-muted-foreground" aria-hidden />
        Dishes cancelled after cooking
      </h2>
      <p className="mb-3 text-sm text-muted-foreground">
        {rows.length === 1 ? "1 dish" : `${rows.length} dishes`} · menu value <span className="tabular font-semibold text-foreground">{formatINR(menuValue)}</span>
        {showCost ? (
          <>
            {" "}
            · cost to make <span className="tabular font-semibold text-foreground">{formatINR(cost)}</span>
          </>
        ) : null}
        . Not billed; their ingredients left stock as wastage.
      </p>
      <ul aria-label="Dishes cancelled after cooking" className="grid gap-2">
        {rows.map((r) => (
          <MobileListItem
            key={r.id}
            title={`${formatQty(r.quantity)} × ${r.name}`}
            subtitle={[formatDateTime(r.created_at), r.reason, r.voided_by ? `by ${r.voided_by}` : null, r.approved_by ? `approved by ${r.approved_by}` : null]
              .filter(Boolean)
              .join(" · ")}
            value={formatINR(r.menu_value_paise)}
            valueHint={showCost && r.cost_paise !== null ? `cost ${formatINR(r.cost_paise)}` : undefined}
          />
        ))}
      </ul>
    </section>
  );
}
