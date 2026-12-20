"use client";

import { Ban, Check, Minus, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { batchMismatch, type ReturnChoice } from "@/lib/exchange/build";
import { formatDate } from "@/lib/dates";
import { RETURN_REASONS, RETURN_REASON_LABELS, paidEach, remainingQuantity, returnShare } from "@/lib/exchange/math";
import type { ReturnBillLine } from "@/lib/exchange/types";
import { Decimal, formatINR, formatQty } from "@/lib/money";
import { cn } from "@/lib/utils";
import { ChoiceChips } from "./choice-chips";

const REASONS = RETURN_REASONS.map((r) => ({ value: r, label: RETURN_REASON_LABELS[r] }));
const CONDITIONS = [
  { value: "restock", label: "Back to stock" },
  { value: "damaged", label: "Damaged" },
] as const;

/** "1 × ₹1,299.00 − ₹259.80 off = ₹1,039.20" or "3 × ₹799.00 − ₹799.00 off = ₹1,598.00 · ₹532.67 each". */
export function paidText(line: ReturnBillLine): string {
  const parts = [`${formatQty(line.quantity)} × ${formatINR(line.unitPricePaise)}`];
  if (line.discountPaise > 0) parts.push(`− ${formatINR(line.discountPaise)} off`);
  let text = `${parts.join(" ")} = ${formatINR(line.totalPaise)}`;
  if (new Decimal(line.quantity).greaterThan(1)) text += ` · ${formatINR(paidEach(line))} each`;
  return text;
}

function validQty(text: string): Decimal | null {
  return /^\d+(\.\d{1,3})?$/.test(text.trim()) ? new Decimal(text.trim()) : null;
}

/**
 * Step 2: tick what is coming back. Each line shows what the customer actually
 * paid (offers and bill discounts already spread over it), and once ticked asks
 * why (one tap, optional) and whether it can be sold again.
 */
export function ReturnLines({
  lines,
  choices,
  onChange,
}: {
  lines: ReturnBillLine[];
  choices: Record<string, ReturnChoice | undefined>;
  onChange: (lineId: string, choice: ReturnChoice | undefined) => void;
}) {
  return (
    <ul className="grid gap-2">
      {lines.map((line) => {
        const remaining = remainingQuantity(line);
        const done = remaining.lessThanOrEqualTo(0);
        const choice = choices[line.id];
        const qty = choice ? validQty(choice.quantity) : null;
        // Ticked while a quantity is being typed (a weighed line can be "0." for a moment).
        const ticked = !!choice;
        const tooMany = !!qty && qty.greaterThan(remaining);
        const noQty = ticked && (!qty || qty.lessThanOrEqualTo(0));
        let back: number | null = null;
        if (ticked && qty && !noQty && !tooMany) {
          try {
            back = returnShare(line, qty).totalPaise;
          } catch {
            back = null;
          }
        }
        const whole = !line.allowDecimal;
        const step = (delta: number) => {
          const current = qty ?? new Decimal(0);
          const next = Decimal.min(Decimal.max(current.plus(delta), 0), remaining);
          onChange(line.id, next.lessThanOrEqualTo(0) ? undefined : { reason: choice?.reason ?? null, restock: choice?.restock ?? true, batchNo: choice?.batchNo, quantity: next.toString() });
        };
        const toggle = () => {
          if (done) return;
          if (ticked) onChange(line.id, undefined);
          else onChange(line.id, { quantity: whole ? (remaining.greaterThanOrEqualTo(1) ? "1" : remaining.toString()) : remaining.toString(), reason: null, restock: true });
        };

        return (
          <li key={line.id} className={cn("rounded-xl border bg-card", ticked && "border-primary/60 ring-1 ring-primary/30", done && "opacity-60")}>
            <div className="flex items-start gap-3 p-3">
              <button
                type="button"
                role="checkbox"
                aria-checked={ticked}
                aria-label={`${line.description} is coming back`}
                disabled={done}
                onClick={toggle}
                className={cn(
                  "mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md border-2 outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                  ticked ? "border-primary bg-primary text-primary-foreground" : "border-input bg-background",
                )}
              >
                {ticked ? <Check className="size-4" aria-hidden /> : null}
              </button>
              <button type="button" onClick={toggle} disabled={done} className="min-w-0 flex-1 text-left outline-none">
                <span className="block font-medium">{line.description}</span>
                <span className="tabular block text-xs text-muted-foreground">{paidText(line)}</span>
                {line.noReturn ? (
                  <span className="mt-0.5 inline-flex items-center gap-1 rounded-md bg-red-50 px-1.5 py-0.5 text-xs font-medium text-red-800">
                    <Ban className="size-3" aria-hidden />
                    Cannot be returned{line.noReturnReason ? `: ${line.noReturnReason.toLowerCase()}` : ""}
                  </span>
                ) : null}
                {line.batch ? (
                  <span className="tabular block text-xs text-muted-foreground">
                    Sold from batch {line.batch.batchNo ?? "?"}
                    {line.batch.expiryDate ? ` · exp ${formatDate(line.batch.expiryDate)}` : ""}
                  </span>
                ) : null}
                {new Decimal(line.returned.quantity).greaterThan(0) ? (
                  <span className="block text-xs text-amber-700">
                    {done ? "Already returned in full" : `${formatQty(line.returned.quantity)} already returned, ${formatQty(remaining.toString())} left`}
                  </span>
                ) : null}
              </button>
              <div className="shrink-0 text-right">
                {back !== null ? (
                  <>
                    <span className="block text-xs text-muted-foreground">Back</span>
                    <span className="tabular font-semibold">{formatINR(back)}</span>
                  </>
                ) : null}
              </div>
            </div>

            {ticked ? (
              <div className="grid gap-2.5 border-t px-3 pt-2.5 pb-3 sm:pl-12">
                {remaining.greaterThan(1) || line.allowDecimal ? (
                  <div className="flex items-center gap-2">
                    <span className="w-16 text-xs text-muted-foreground">How many</span>
                    {whole ? (
                      <div className="flex items-center gap-1">
                        <Button type="button" variant="outline" size="icon-sm" aria-label="One less" onClick={() => step(-1)}>
                          <Minus aria-hidden />
                        </Button>
                        <span className="tabular w-10 text-center font-semibold" aria-live="polite">
                          {formatQty(choice?.quantity ?? "0")}
                        </span>
                        <Button type="button" variant="outline" size="icon-sm" aria-label="One more" onClick={() => step(1)} disabled={!!qty && qty.greaterThanOrEqualTo(remaining)}>
                          <Plus aria-hidden />
                        </Button>
                      </div>
                    ) : (
                      <input
                        type="text"
                        inputMode="decimal"
                        aria-label={`Quantity of ${line.description} coming back`}
                        aria-invalid={tooMany ? true : undefined}
                        value={choice?.quantity ?? ""}
                        onChange={(e) => onChange(line.id, { reason: choice?.reason ?? null, restock: choice?.restock ?? true, batchNo: choice?.batchNo, quantity: e.target.value })}
                        className="tabular h-9 w-24 rounded-lg border border-input bg-background px-2.5 text-right text-base outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive md:text-sm"
                      />
                    )}
                    <span className="text-xs text-muted-foreground">of {formatQty(remaining.toString())} {line.unitCode.toLowerCase()}</span>
                  </div>
                ) : null}
                {tooMany ? (
                  <p className="text-xs text-destructive" role="alert">
                    Only {formatQty(remaining.toString())} left to return
                  </p>
                ) : noQty ? (
                  <p className="text-xs text-destructive" role="alert">
                    Enter how much is coming back
                  </p>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-16 text-xs text-muted-foreground">Why</span>
                  <ChoiceChips
                    label={`Why ${line.description} is coming back`}
                    size="sm"
                    allowNone
                    value={choice?.reason ?? null}
                    options={REASONS}
                    onChange={(reason) => choice && onChange(line.id, { ...choice, reason })}
                  />
                </div>
                {line.noReturn ? (
                  <p className="text-xs text-red-800" role="note">
                    This item is not normally taken back. Give the reason below; a manager allows it with their PIN.
                  </p>
                ) : null}
                {line.batch?.batchNo ? (
                  <div className="grid gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="w-16 text-xs text-muted-foreground">Batch</span>
                      <input
                        type="text"
                        autoCapitalize="characters"
                        aria-label={`Batch printed on the ${line.description} coming back`}
                        placeholder={`On the strip (sold ${line.batch.batchNo})`}
                        value={choice?.batchNo ?? ""}
                        maxLength={40}
                        aria-invalid={batchMismatch(line, choice) ? true : undefined}
                        onChange={(e) => choice && onChange(line.id, { ...choice, batchNo: e.target.value })}
                        className="h-8 w-44 rounded-lg border border-input bg-background px-2.5 text-sm uppercase outline-none focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 aria-invalid:border-destructive"
                      />
                    </div>
                    {batchMismatch(line, choice) ? (
                      <p className="text-xs text-destructive" role="alert">
                        {batchMismatch(line, choice)}
                      </p>
                    ) : null}
                  </div>
                ) : null}
                <div className="flex flex-wrap items-center gap-2">
                  <span className="w-16 text-xs text-muted-foreground">Item is</span>
                  <ChoiceChips
                    label={`Can ${line.description} be sold again`}
                    size="sm"
                    value={choice?.restock === false ? "damaged" : "restock"}
                    options={CONDITIONS}
                    onChange={(v) => choice && onChange(line.id, { ...choice, restock: v !== "damaged" })}
                  />
                </div>
              </div>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}
