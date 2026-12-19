"use client";

import { Gift, Tag } from "lucide-react";
import { StatusBadge } from "@/components/shared/status-badge";
import { formatINR, formatQty } from "@/lib/money";
import type { CartLine, CartState, Discount } from "@/lib/pos/types";
import { SLAB_LOW_CEILING_PAISE, slabHint } from "@/lib/retail/slab";
import { cn } from "@/lib/utils";

/**
 * What the retail extras did to a bill line: the offer it got, why its GST
 * rate is 5 % or 18 % (clothing slab, with a one-tap ₹2,625 price in the band
 * where 5 % cannot apply), and the container weight taken off.
 */
export function RetailLineInfo({
  line,
  canDiscount,
  onSetDiscount,
  className,
}: {
  line: CartLine;
  canDiscount: boolean;
  onSetDiscount: (discount: Discount) => boolean | void;
  className?: string;
}) {
  const offer = line.offerDiscountPaise ?? 0;
  const tare = line.tareKg && Number(line.tareKg) > 0 ? line.tareKg : null;
  if (offer <= 0 && !line.slab && !tare && !(line.unitFactor && line.unitFactor !== 1)) return null;
  return (
    <div className={cn("mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground", className)}>
      {offer > 0 ? (
        <span className="inline-flex items-center gap-1 font-medium text-[#0b7f76]">
          <Gift className="size-3.5" aria-hidden />
          {(line.offerNames ?? []).join(" + ") || "Offer"} −{formatINR(offer)}
        </span>
      ) : null}
      {line.unitFactor && line.unitFactor !== 1 ? <span>= {formatQty(Number(line.quantity) * line.unitFactor)} in stock units</span> : null}
      {tare ? <span>Container {formatQty(tare)} kg not charged</span> : null}
      {line.slab ? (
        line.slab.deadZone ? (
          <>
            <StatusBadge tone="amber" label="18%: price is between ₹2,625 and ₹2,950" />
            {canDiscount && line.slabFixPaise != null ? (
              <button
                type="button"
                onClick={() => onSetDiscount({ kind: "amount", paise: line.slabFixPaise as number })}
                className="inline-flex h-7 items-center gap-1 rounded-md border border-input bg-background px-2 font-medium text-primary outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
                title="Gives a discount so one piece costs ₹2,625 with GST: then 5% applies"
              >
                <Tag className="size-3.5" aria-hidden /> Make it {formatINR(SLAB_LOW_CEILING_PAISE)} (5%)
              </button>
            ) : null}
          </>
        ) : (
          <span>{slabHint(line.slab)}</span>
        )
      ) : null}
    </div>
  );
}

/** Offers on the bill and offers nearly earned ("add ₹113 more for sugar at ₹1"). */
export function OfferStrip({ cart, className }: { cart: CartState; className?: string }) {
  const given = (cart.offerApplications ?? []).reduce((sum, a) => sum + a.discountPaise, 0);
  const hints = cart.offerHints ?? [];
  if (given <= 0 && hints.length === 0) return null;
  const names = [...new Set((cart.offerApplications ?? []).map((a) => a.name))];
  return (
    <div className={cn("flex flex-wrap items-center gap-x-3 gap-y-1 text-sm", className)} aria-live="polite">
      {given > 0 ? (
        <span className="inline-flex items-center gap-1 font-medium text-[#0b7f76]">
          <Gift className="size-4" aria-hidden /> Offers −{formatINR(given)}
          <span className="font-normal text-muted-foreground">({names.join(", ")})</span>
        </span>
      ) : null}
      {hints.map((h) => (
        <span key={h.offerId} className={cn("inline-flex items-center gap-1", h.tone === "on" ? "font-medium text-primary" : "text-muted-foreground")}>
          <Tag className="size-3.5" aria-hidden /> {h.message}
        </span>
      ))}
    </div>
  );
}
