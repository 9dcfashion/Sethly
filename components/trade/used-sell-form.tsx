"use client";

import { useState } from "react";
import Link from "next/link";
import { CheckCircle2, Printer } from "lucide-react";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { sellUsedItemAction } from "@/lib/trade/actions";
import { marginLines } from "@/lib/trade/money";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

const MODES = [
  { value: "cash", label: "Cash" },
  { value: "upi", label: "UPI" },
  { value: "card", label: "Card" },
  { value: "bank_transfer", label: "Bank" },
] as const;

/**
 * Sell one second-hand piece on one screen: price, (customer), how paid. GST is worked out
 * on the margin only (Rule 32(5)) and the bill shows no tax.
 */
export function UsedSellForm({
  piece,
  outletId,
  chargeTax,
}: {
  piece: { id: string; serial: string; description: string; hsn_code: string | null; gst_rate: number; cost_paise: number };
  outletId: string;
  chargeTax: boolean;
}) {
  const [clientUuid] = useState(newClientUuid);
  const [price, setPrice] = useState("");
  const [name, setName] = useState("");
  const [phone, setPhone] = useState("");
  const [mode, setMode] = useState<(typeof MODES)[number]["value"]>("cash");
  const [reference, setReference] = useState("");
  const [done, setDone] = useState<{ invoiceId: string; invoiceNumber: string; totalPaise: number } | null>(null);
  const { run, pending } = useAction();

  const salePaise = rupeesToPaise(price.trim() || "0") ?? 0;
  let plan: ReturnType<typeof marginLines> | null = null;
  try {
    plan = salePaise > 0 ? marginLines({ serialId: piece.id, serial: piece.serial, description: piece.description, hsnCode: piece.hsn_code, gstRate: piece.gst_rate, costPaise: piece.cost_paise }, salePaise, { chargeTax, isInterState: false }) : null;
  } catch {
    plan = null;
  }

  if (done) {
    return (
      <div className="grid max-w-xl gap-3 rounded-xl border bg-card p-4">
        <p className="flex items-center gap-2 text-base font-semibold text-emerald-700">
          <CheckCircle2 className="size-5" aria-hidden /> Sold on bill {done.invoiceNumber} · {formatINR(done.totalPaise)}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button asChild>
            <Link href={`/app/sales/${done.invoiceId}/print`}>
              <Printer aria-hidden /> Print bill
            </Link>
          </Button>
          <Button asChild variant="outline">
            <Link href="/app/trade/used">Back to old items</Link>
          </Button>
        </div>
      </div>
    );
  }

  return (
    <form
      className="grid max-w-xl gap-4 rounded-xl border bg-card p-3 sm:p-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!plan) return;
        run(
          () =>
            sellUsedItemAction({
              client_uuid: clientUuid,
              outlet_id: outletId,
              serial_id: piece.id,
              sale_paise: salePaise,
              customer: { name, phone },
              mode,
              reference,
            }),
          { success: "Sold", onSuccess: (r) => setDone(r) },
        );
      }}
    >
      <Field label="Selling price (₹)" htmlFor="used-price" hint={`Bought for ${formatINR(piece.cost_paise)}`} required>
        <MoneyInput id="used-price" autoFocus value={price} onChange={(e) => setPrice(e.target.value)} className="h-11 text-right text-lg" />
      </Field>
      {plan ? (
        <div className="rounded-lg bg-muted/60 px-3 py-2 text-sm" aria-live="polite">
          {plan.marginPaise > 0 ? (
            <p>
              Margin {formatINR(plan.marginPaise)} · GST {piece.gst_rate}% inside it: <span className="font-semibold">{formatINR(plan.taxPaise)}</span>
            </p>
          ) : (
            <p>Sold at or below what you paid: no GST.</p>
          )}
          <p className="text-xs text-muted-foreground">
            {plan.marginPaise > 0
              ? `The bill shows two lines: ${formatINR(piece.cost_paise)} with no tax (what you paid) and the margin with its GST, and the margin-scheme note.`
              : "The bill shows one line with no tax and the margin-scheme note."}
          </p>
        </div>
      ) : null}
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Buyer (optional)" htmlFor="used-name">
          <Input id="used-name" maxLength={150} value={name} onChange={(e) => setName(e.target.value)} />
        </Field>
        <Field label="Mobile (optional)" htmlFor="used-phone">
          <Input id="used-phone" inputMode="tel" maxLength={15} value={phone} onChange={(e) => setPhone(e.target.value)} />
        </Field>
      </div>
      <div className="grid gap-1.5">
        <span className="text-sm font-medium">Paid by</span>
        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Paid by">
          {MODES.map((m) => (
            <button
              key={m.value}
              type="button"
              role="radio"
              aria-checked={mode === m.value}
              onClick={() => setMode(m.value)}
              className={cn("h-10 rounded-full border px-4 text-sm font-medium", mode === m.value ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted")}
            >
              {m.label}
            </button>
          ))}
        </div>
        {mode !== "cash" ? <Input aria-label="Reference (optional)" placeholder="Reference (optional)" maxLength={100} value={reference} onChange={(e) => setReference(e.target.value)} /> : null}
      </div>
      <Button type="submit" size="lg" className="h-11" disabled={pending || !plan}>
        {plan ? `Sell for ${formatINR(salePaise)}` : "Enter the price"}
      </Button>
    </form>
  );
}
