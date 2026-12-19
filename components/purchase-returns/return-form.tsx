"use client";

import { useRef, useState } from "react";
import { Loader2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Decimal, formatINR, formatQty } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { postPurchaseReturnAction } from "@/lib/purchase-returns/actions";
import { RETURN_REASONS } from "@/lib/purchase-returns/schema";
import { returnValue, totalOf, type LineAmounts } from "@/lib/purchases/scheme";
import { unitShort } from "@/lib/recipes/units";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

export interface ReturnLine {
  id: string;
  description: string;
  unitCode: string;
  billed: string;
  free: string;
  short: string;
  /** Already sent back on earlier debit notes. */
  returned: string;
  /** What can still go back. */
  returnable: string;
  amounts: LineAmounts;
  alreadyAmounts: LineAmounts;
  batch: { id: string; batchNo: string | null; expiry: string | null } | null;
  /** Stock at the bill's outlet now; null when the user may not see stock. */
  stock: string | null;
}

const validQty = (text: string) => /^\d+(\.\d{1,3})?$/.test(text.trim()) && Number(text) > 0;

/**
 * One screen to send goods back: each line of the bill with how many can still
 * go back, a box for how many go now ("All" fills it), a reason, and the value
 * of the debit note as you type. Saving makes the numbered debit note, takes the
 * goods out of stock and lowers what you owe the supplier.
 */
export function ReturnForm({
  billId,
  lines,
  initialItemId,
  vendorName,
}: {
  billId: string;
  lines: ReturnLine[];
  /** Opened from the near-expiry list: that line starts filled with everything left. */
  initialItemId: string | null;
  vendorName: string;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [qty, setQty] = useState<Record<string, string>>(() => {
    const first = lines.find((l) => l.id === initialItemId && Number(l.returnable) > 0);
    return first ? { [first.id]: new Decimal(first.returnable).toString() } : {};
  });
  const [reason, setReason] = useState<string>(initialItemId ? RETURN_REASONS[0] : "");
  const [otherReason, setOtherReason] = useState("");
  const requestId = useRef<string | null>(null);

  const rows = lines.map((line) => {
    const text = qty[line.id] ?? "";
    const typed = text.trim() !== "";
    const valid = typed && validQty(text);
    const tooMany = valid && new Decimal(text).gt(line.returnable);
    const value = valid && !tooMany
      ? returnValue({
          line: line.amounts,
          billed: line.billed,
          short: line.short,
          free: line.free,
          qty: text,
          already: { qty: line.returned, amounts: line.alreadyAmounts },
        })
      : null;
    return { line, text, typed, valid, tooMany, value };
  });
  const chosen = rows.filter((r) => r.valid && !r.tooMany);
  const problems = rows.filter((r) => r.typed && (!r.valid || r.tooMany));
  const total = chosen.reduce((sum, r) => sum + (r.value ? totalOf(r.value) : 0), 0);
  const taxable = chosen.reduce((sum, r) => sum + (r.value?.taxablePaise ?? 0), 0);
  const finalReason = reason === "Other" ? otherReason.trim() : reason;

  function save() {
    if (problems.length > 0) {
      toast.error("Fix the quantities marked in red first.");
      return;
    }
    if (chosen.length === 0) {
      toast.error("Type how many go back for at least one item.");
      return;
    }
    requestId.current ??= newClientUuid();
    run(
      () =>
        postPurchaseReturnAction({
          client_uuid: requestId.current,
          purchase_bill_id: billId,
          reason: finalReason,
          items: chosen.map((r) => ({ purchase_bill_item_id: r.line.id, quantity: new Decimal(r.text).toString(), batch_id: r.line.batch?.id ?? null })),
        }),
      {
        success: (r) => `Debit note ${r.document_number} made for ${formatINR(r.total_paise)}`,
        onSuccess: (r) => {
          requestId.current = null;
          router.push(`/app/purchases/returns/${r.id}`);
        },
      },
    );
  }

  return (
    <div className="grid gap-4 pb-24 md:pb-0">
      <ul className="grid gap-2">
        {rows.map(({ line, text, typed, valid, tooMany, value }) => {
          const unit = unitShort(line.unitCode);
          const none = Number(line.returnable) <= 0;
          return (
            <li key={line.id} className={cn("rounded-xl border bg-card p-3", typed && valid && !tooMany && "border-primary/40 bg-primary/[0.03]", none && "opacity-60")}>
              <div className="flex flex-wrap items-start gap-3">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">{line.description}</p>
                  <p className="text-sm text-muted-foreground">
                    Received {formatQty(new Decimal(line.billed).minus(line.short).plus(line.free).toString())} {unit}
                    {Number(line.free) > 0 ? ` (incl. ${formatQty(line.free)} free)` : ""}
                    {Number(line.returned) > 0 ? ` · ${formatQty(line.returned)} already returned` : ""}
                    {line.stock !== null ? ` · ${formatQty(line.stock)} in stock now` : ""}
                  </p>
                  {line.batch ? (
                    <p className="text-sm text-muted-foreground">
                      Batch {line.batch.batchNo ?? "–"}
                      {line.batch.expiry ? ` · expires ${line.batch.expiry}` : ""}
                    </p>
                  ) : null}
                </div>
                {none ? (
                  <p className="text-sm text-muted-foreground">All sent back</p>
                ) : (
                  <div className="flex items-center gap-2">
                    <Input
                      value={text}
                      onChange={(e) => setQty((q) => ({ ...q, [line.id]: e.target.value.replace(/[^\d.]/g, "") }))}
                      onFocus={(e) => e.currentTarget.select()}
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder="0"
                      aria-label={`How many ${line.description} go back, in ${unit}`}
                      aria-invalid={(typed && (!valid || tooMany)) || undefined}
                      className="tabular h-11 w-24 text-right text-base font-semibold"
                    />
                    <Button type="button" variant="outline" className="h-11" onClick={() => setQty((q) => ({ ...q, [line.id]: new Decimal(line.returnable).toString() }))}>
                      All {formatQty(line.returnable)}
                    </Button>
                  </div>
                )}
              </div>
              {typed && !valid ? <p className="mt-1 text-sm text-destructive">Enter a quantity more than zero (up to 3 decimals).</p> : null}
              {tooMany ? <p className="mt-1 text-sm text-destructive">Only {formatQty(line.returnable)} {unit} can still go back.</p> : null}
              {value ? (
                <p className="tabular mt-1 text-right text-sm">
                  {formatINR(value.taxablePaise)} + GST {formatINR(totalOf(value) - value.taxablePaise)} = <span className="font-semibold">{formatINR(totalOf(value))}</span>
                </p>
              ) : null}
            </li>
          );
        })}
      </ul>

      <fieldset className="rounded-xl border bg-card p-3">
        <legend className="px-1 text-sm font-medium">Why are they going back?</legend>
        <div className="mt-1 flex flex-wrap gap-1.5">
          {RETURN_REASONS.map((r) => (
            <button
              key={r}
              type="button"
              aria-pressed={reason === r}
              onClick={() => setReason(reason === r ? "" : r)}
              className={cn(
                "min-h-11 rounded-lg border px-3 text-sm transition-colors",
                reason === r ? "border-primary bg-primary/10 font-medium text-primary" : "bg-background text-muted-foreground hover:bg-muted",
              )}
            >
              {r}
            </button>
          ))}
        </div>
        {reason === "Other" ? (
          <Input value={otherReason} onChange={(e) => setOtherReason(e.target.value)} maxLength={300} placeholder="What is wrong with them?" className="mt-2 h-11" aria-label="Reason" />
        ) : null}
      </fieldset>

      <div className="no-print fixed inset-x-0 bottom-0 z-[45] border-t bg-background/95 px-4 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgb(0_0_0/0.06)] backdrop-blur md:sticky md:rounded-xl md:border md:px-3 md:pb-2.5">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-medium">{chosen.length === 0 ? "Nothing chosen yet" : `Debit note ${formatINR(total)}`}</p>
            <p className="truncate text-xs text-muted-foreground">
              {chosen.length === 0 ? `Goods go back to ${vendorName}; what you owe them goes down.` : `${formatINR(taxable)} + GST ${formatINR(total - taxable)} · you owe ${vendorName} this much less`}
            </p>
          </div>
          <Button type="button" className="h-12 min-w-36 text-base sm:h-11" disabled={pending || chosen.length === 0} onClick={save}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Undo2 aria-hidden />}
            Return goods
          </Button>
        </div>
      </div>
    </div>
  );
}
