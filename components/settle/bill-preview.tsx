import { Gift, Package } from "lucide-react";
import { formatRate } from "@/lib/gst";
import { VegMark } from "@/components/restaurant/veg-mark";
import { formatINR, formatQty } from "@/lib/money";
import type { OrderBill } from "@/lib/restaurant/bill";
import type { OrderDiscount } from "@/lib/restaurant/types";
import { billBreakdown, billDisplayLines, discountLabel, serviceChargeLabel } from "@/lib/settle/breakdown";
import { shelfLineLabels } from "@/lib/cafe/shelf-label";
import type { FoodType } from "@/lib/types/db";
import { cn } from "@/lib/utils";
import type { SettleItem } from "./types";

function signed(paise: number): string {
  return `${paise > 0 ? "+" : "−"}${formatINR(Math.abs(paise))}`;
}

function SummaryRow({
  label,
  value,
  hint,
  action,
  strong,
  tone,
}: {
  label: React.ReactNode;
  value: React.ReactNode;
  hint?: React.ReactNode;
  action?: React.ReactNode;
  strong?: boolean;
  tone?: "good" | "muted";
}) {
  return (
    <div className="flex min-h-9 items-center justify-between gap-3">
      <div className="min-w-0">
        <p className={cn("text-sm", strong ? "font-semibold" : "text-muted-foreground")}>{label}</p>
        {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {action}
        <span
          className={cn(
            "tabular text-sm",
            strong && "font-semibold",
            tone === "good" && "text-emerald-700",
            tone === "muted" && "text-muted-foreground",
          )}
        >
          {value}
        </span>
      </div>
    </div>
  );
}

/**
 * One bill as the guest will pay it: dishes with add-ons, free dishes at ₹0,
 * discount, the optional service charge, GST and the total. The numbers are
 * the ones the settle action posts (computeOrderBill).
 */
export function BillPreview({
  bill,
  items,
  foodTypes,
  discount,
  serviceChargePercent,
  discountAction,
  serviceAction,
  serviceOffer,
  couponRow,
  className,
}: {
  bill: OrderBill;
  items: readonly SettleItem[];
  foodTypes: Record<string, FoodType | null>;
  discount: OrderDiscount | null;
  serviceChargePercent: number;
  /** "Add discount" / "Change" button, when this user may change it. */
  discountAction?: React.ReactNode;
  /** "Remove" next to the service charge. */
  serviceAction?: React.ReactNode;
  /** Shown when there is no service charge but the outlet has one ("Add 10%"). */
  serviceOffer?: React.ReactNode;
  /** Wave 3: the coupon code box, or the coupon applied with its amount (components/coupons). */
  couponRow?: React.ReactNode;
  className?: string;
}) {
  const lines = billDisplayLines(bill, items);
  const b = billBreakdown(bill);
  // Shelf goods (shop-and-café counter): handed over at their own GST rate, or served at the table as
  // restaurant service. The label says which, with the rate the bill really charges (lib/cafe/shelf-label).
  const shelfLabels = shelfLineLabels(bill, items);

  return (
    <section className={cn("overflow-hidden rounded-xl border bg-card", className)} aria-label="Bill">
      <ul className="divide-y">
        {lines.map((line) => {
          const type = line.productId ? foodTypes[line.productId] : null;
          return (
            <li key={line.itemId} className="px-4 py-3">
              <div className="flex items-start gap-2.5">
                <span className="mt-1 flex w-4 shrink-0 justify-center">
                  <VegMark type={type} />
                </span>
                <div className="min-w-0 flex-1">
                  <p className="leading-snug font-medium">{line.name}</p>
                  <p className="tabular text-xs text-muted-foreground">
                    {formatQty(line.quantity)} × {formatINR(line.unitPricePaise)}
                  </p>
                  {line.freeAddons.length > 0 ? <p className="text-xs text-muted-foreground">{line.freeAddons.join(", ")}</p> : null}
                  {line.note ? <p className="text-xs text-muted-foreground italic">“{line.note}”</p> : null}
                  {shelfLabels.has(line.itemId) ? (
                    <p className="inline-flex items-center gap-1 text-xs text-muted-foreground">
                      <Package className="size-3.5" aria-hidden />
                      {shelfLabels.get(line.itemId)}
                    </p>
                  ) : null}
                  {line.free ? (
                    <p className="mt-0.5 inline-flex items-center gap-1 text-xs font-medium text-emerald-700">
                      <Gift className="size-3.5" aria-hidden />
                      Free{line.compReason ? ` · ${line.compReason}` : ""}
                    </p>
                  ) : null}
                </div>
                <div className="shrink-0 text-right">
                  {line.free ? (
                    <>
                      <p className="tabular text-xs text-muted-foreground line-through">{formatINR(line.freeValuePaise)}</p>
                      <p className="tabular text-sm font-medium">{formatINR(0)}</p>
                    </>
                  ) : (
                    <p className="tabular text-sm font-medium">{formatINR(line.grossPaise)}</p>
                  )}
                </div>
              </div>
              {line.addons.map((addon, i) => (
                <div key={`${addon.name}-${i}`} className="mt-1 flex justify-between gap-3 pl-6.5 text-sm text-muted-foreground">
                  <span className="min-w-0">
                    + {addon.name}{" "}
                    <span className="tabular text-xs">
                      ({formatQty(line.quantity)} × {formatINR(addon.unitPricePaise)})
                    </span>
                  </span>
                  <span className="tabular shrink-0">{formatINR(addon.grossPaise)}</span>
                </div>
              ))}
            </li>
          );
        })}
      </ul>

      <div className="grid gap-0.5 border-t px-4 py-2.5">
        <SummaryRow label="Items" value={formatINR(b.itemsPaise)} />
        {b.discountPaise > 0 || discountAction ? (
          <SummaryRow
            label={discountLabel(discount)}
            value={b.discountPaise > 0 ? `−${formatINR(b.discountPaise)}` : "None"}
            tone={b.discountPaise > 0 ? "good" : "muted"}
            action={discountAction}
          />
        ) : null}
        {couponRow}
        {b.serviceChargePaise > 0 ? (
          <SummaryRow
            label={serviceChargeLabel(serviceChargePercent)}
            hint="Optional. Remove it if the guest asks."
            value={formatINR(b.serviceChargePaise)}
            action={serviceAction}
          />
        ) : serviceOffer ? (
          <SummaryRow label="Service charge" value="Not added" tone="muted" action={serviceOffer} />
        ) : null}
        {b.chargesPaise > 0 ? <SummaryRow label="Packing / delivery charge" value={formatINR(b.chargesPaise)} /> : null}
        {b.taxAddedPaise > 0 ? <SummaryRow label="GST added" value={formatINR(b.taxAddedPaise)} /> : null}
        {b.roundOffPaise !== 0 ? <SummaryRow label="Round off" value={signed(b.roundOffPaise)} tone="muted" /> : null}
      </div>

      <div className="flex items-baseline justify-between gap-3 border-t bg-muted/40 px-4 py-3">
        <span className="text-base font-semibold">Total</span>
        <span className="tabular text-2xl font-bold tracking-tight">{formatINR(b.totalPaise)}</span>
      </div>
      {b.operatorTaxedPaise > 0 ? (
        <p className="border-t px-4 py-2 text-xs text-muted-foreground">
          No GST charged on the food: the app pays it under section 9(5). Packed goods keep their GST.
        </p>
      ) : null}
      {b.taxPaise > 0 || b.compCount > 0 ? (
        <div className="grid gap-0.5 border-t px-4 py-2 text-xs text-muted-foreground">
          {b.taxPaise > 0 ? (
            <p className="tabular">
              GST in this bill {formatINR(b.taxPaise)}
              {b.igstPaise > 0
                ? ` (IGST ${formatINR(b.igstPaise)})`
                : ` (CGST ${formatINR(b.cgstPaise)} + SGST ${formatINR(b.sgstPaise)})`}
              {b.taxIncludedPaise > 0 ? ". Menu prices already include GST." : "."}
            </p>
          ) : null}
          {b.rates.length > 1 ? (
            <p className="tabular">GST by rate: {b.rates.map((r) => `${formatRate(r.gstRate)} ${formatINR(r.cgstPaise + r.sgstPaise + r.igstPaise + r.cessPaise)}`).join(" · ")}</p>
          ) : null}
          {b.compCount > 0 ? (
            <p className="tabular">
              {b.compCount === 1 ? "1 dish" : `${b.compCount} dishes`} given free, worth {formatINR(b.compValuePaise)}.
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
