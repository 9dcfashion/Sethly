"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, MessageCircle, Plus, Printer, Trash2 } from "lucide-react";
import { MoneyInput } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { billAdvanceOrderAction, type BilledResult } from "@/lib/advances/actions";
import { billLines, planBill, type BillContext, type BillLine } from "@/lib/advances/bill";
import { MONEY_MODE_LABELS, MONEY_MODES, unitWord } from "@/lib/advances/format";
import { lineAmount } from "@/lib/advances/money";
import type { AdvanceItemRow, MoneyMode, SupplyKind } from "@/lib/advances/types";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { billLink, billShareText, whatsappUrl } from "@/lib/pos/share";
import { newClientUuid } from "@/lib/pos/uuid";
import { useAction } from "@/lib/use-action";
import { Chips } from "./mode-chips";

type BalanceMode = MoneyMode | "credit";

interface EditLine {
  line_no: number;
  description: string;
  note: string | null;
  unit_code: string;
  quantity: string;
  price: string;
}

interface ExtraLine {
  key: string;
  description: string;
  price: string;
}

const rupees = (paise: number) => paiseToRupees(paise).replace(/\.00$/, "");

/**
 * Pickup or delivery, one screen: the order's lines with the weight and price
 * as finally made, the advance taken off, the balance and how it is paid.
 * C18: 1.6 kg at ₹1,600 = ₹2,560 − advance ₹1,000 → collect ₹1,560.
 */
export function AdvanceBillForm({
  order,
  items,
  billCtx,
  availablePaise,
  voucherNumber,
  canCredit,
  canRefund,
  defaultGstRate,
  defaultHsn = null,
  businessName,
}: {
  order: { id: string; order_no: number; customer_phone: string | null; customer_gstin: string | null; supply_kind: SupplyKind; fulfilment: string };
  items: AdvanceItemRow[];
  billCtx: BillContext;
  availablePaise: number;
  voucherNumber: string | null;
  /** The order has a saved customer, so the balance may go on credit (khata). */
  canCredit: boolean;
  canRefund: boolean;
  defaultGstRate: number;
  /** HSN/SAC for lines added at billing (delivery, decoration): part of the same supply, so the first line's code. */
  defaultHsn?: string | null;
  businessName: string;
}) {
  const { run, pending } = useAction();
  const [lines, setLines] = useState<EditLine[]>(() =>
    items.map((i) => ({
      line_no: i.line_no,
      description: i.description,
      note: i.note,
      unit_code: i.unit_code,
      quantity: String(Number(i.quantity)),
      price: rupees(Number(i.unit_price_paise)),
    })),
  );
  const [extra, setExtra] = useState<ExtraLine[]>(() =>
    order.fulfilment === "delivery" ? [{ key: newClientUuid(), description: "Home delivery", price: "" }] : [],
  );
  const [mode, setMode] = useState<BalanceMode>("upi");
  const [reference, setReference] = useState("");
  const [refundMode, setRefundMode] = useState<MoneyMode>("cash");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<BilledResult | null>(null);
  const request = useRef<string | null>(null);

  const edits = lines.map((l) => ({ line_no: l.line_no, quantity: l.quantity.trim(), unit_price_paise: rupeesToPaise(l.price) ?? 0 }));
  const extraLines: BillLine[] = extra
    .filter((e) => e.description.trim() && (rupeesToPaise(e.price) ?? 0) > 0)
    .map((e) => ({
      product_id: null,
      description: e.description.trim(),
      hsn_code: defaultHsn,
      quantity: "1",
      unit_code: "PCS",
      unit_price_paise: rupeesToPaise(e.price) ?? 0,
      price_includes_tax: true,
      gst_rate: defaultGstRate,
    }));

  let plan: ReturnType<typeof planBill> | null = null;
  let planError: string | null = null;
  try {
    plan = planBill(billCtx, order, billLines(items, edits, extraLines), availablePaise);
  } catch (e) {
    planError = e instanceof Error ? e.message : "Check the weights and prices";
  }

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!plan) return setError(planError ?? "Check the weights and prices");
    setError(null);
    request.current ??= newClientUuid();
    const balance = plan.balancePaise;
    run(
      () =>
        billAdvanceOrderAction({
          order_id: order.id,
          client_uuid: request.current,
          lines: edits,
          extra: extraLines.map((l) => ({ ...l })),
          expected_total_paise: plan.totals.totalPaise,
          payments: balance > 0 ? [{ mode, amount_paise: balance, reference: reference || null }] : [],
          refund_extra_mode: plan.extraPaise > 0 && canRefund ? refundMode : null,
          notify_whatsapp: false,
        }),
      {
        silentError: true,
        onSuccess: (r) => setDone(r),
        onError: (m) => setError(m),
      },
    );
  }

  if (done) {
    const link = done.publicToken ? billLink(window.location.origin, done.publicToken) : null;
    return (
      <section className="mx-auto grid w-full max-w-lg gap-3">
        <div className="flex flex-col items-center gap-1 rounded-xl border bg-card px-4 py-6 text-center">
          <CheckCircle2 className="size-12 text-emerald-600" aria-hidden />
          <p className="mt-1 text-lg font-semibold">Bill {done.invoiceNumber} saved</p>
          <p className="tabular text-sm text-muted-foreground">
            {formatINR(done.totalPaise)} · advance {formatINR(done.advancePaise)}
            {done.balancePaise > 0 ? ` · collected ${formatINR(done.balancePaise)}` : " · nothing more to collect"}
          </p>
          {done.extraPaise > 0 ? (
            <p className="mt-1 text-sm font-medium text-amber-800">
              {done.extraRefunded ? `Give back ${formatINR(done.extraPaise)} (refund voucher made).` : `${formatINR(done.extraPaise)} of the advance is left to refund.`}
            </p>
          ) : null}
          {done.warnings.map((w) => (
            <p key={w} className="text-xs text-muted-foreground">
              {w}
            </p>
          ))}
        </div>
        <div className="grid gap-2 sm:grid-cols-2">
          <Button type="button" size="lg" variant="brand" className="h-12" onClick={() => window.open(`/app/sales/${done.invoiceId}/print`, "_blank", "noopener,width=480,height=720")}>
            <Printer aria-hidden /> Print bill
          </Button>
          <Button asChild size="lg" variant="outline" className="h-12">
            <a
              href={whatsappUrl(billShareText({ businessName, invoiceNumber: done.invoiceNumber, totalPaise: done.totalPaise, link }), order.customer_phone)}
              target="_blank"
              rel="noopener noreferrer"
            >
              <MessageCircle aria-hidden /> WhatsApp
            </a>
          </Button>
        </div>
        <Button asChild variant="ghost" className="h-11">
          <Link href={`/app/preorders/${order.id}`}>Back to the order</Link>
        </Button>
      </section>
    );
  }

  return (
    <form noValidate onSubmit={submit} className="grid max-w-2xl gap-4 pb-24 sm:pb-6">
      <section className="grid gap-2 rounded-xl border bg-card p-4 sm:p-5" aria-label="Bill">
        <ul className="grid gap-2">
          {lines.map((l, i) => {
            const amount = lineAmount(l.quantity, rupeesToPaise(l.price) ?? 0);
            const unit = unitWord(l.unit_code);
            return (
              <li key={l.line_no} className="grid gap-2 rounded-lg border bg-background p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium">{l.description}</p>
                    {l.note ? <p className="text-xs text-muted-foreground">{l.note}</p> : null}
                  </div>
                  <span className="tabular shrink-0 font-semibold">{amount > 0 ? formatINR(amount) : "–"}</span>
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <label className="grid gap-1 text-xs text-muted-foreground">
                    {unit === "kg" ? "Final weight (kg)" : `Quantity${unit ? ` (${unit})` : ""}`}
                    <Input
                      className="tabular h-11 w-28 text-right"
                      inputMode="decimal"
                      value={l.quantity}
                      autoFocus={i === 0 && unit === "kg"}
                      onChange={(e) => setLines((ls) => ls.map((x) => (x.line_no === l.line_no ? { ...x, quantity: e.target.value } : x)))}
                    />
                  </label>
                  <label className="grid gap-1 text-xs text-muted-foreground">
                    {unit === "kg" ? "Price per kg" : "Price each"}
                    <MoneyInput
                      className="h-11 w-32"
                      value={l.price}
                      onChange={(e) => setLines((ls) => ls.map((x) => (x.line_no === l.line_no ? { ...x, price: e.target.value } : x)))}
                    />
                  </label>
                </div>
              </li>
            );
          })}
          {extra.map((x) => (
            <li key={x.key} className="flex flex-wrap items-end gap-2 rounded-lg border border-dashed bg-background p-3">
              <Input
                aria-label="Extra item"
                className="h-11 min-w-0 flex-1"
                value={x.description}
                placeholder="Delivery, candles, extra decoration…"
                onChange={(e) => setExtra((xs) => xs.map((y) => (y.key === x.key ? { ...y, description: e.target.value } : y)))}
              />
              <MoneyInput
                aria-label="Price"
                className="h-11 w-28"
                value={x.price}
                onChange={(e) => setExtra((xs) => xs.map((y) => (y.key === x.key ? { ...y, price: e.target.value } : y)))}
              />
              <Button type="button" variant="ghost" size="icon" aria-label="Remove" onClick={() => setExtra((xs) => xs.filter((y) => y.key !== x.key))}>
                <Trash2 aria-hidden />
              </Button>
            </li>
          ))}
        </ul>
        {extra.length < 5 ? (
          <Button type="button" variant="outline" className="h-11 w-fit" onClick={() => setExtra((xs) => [...xs, { key: newClientUuid(), description: "", price: "" }])}>
            <Plus aria-hidden /> Add extra (delivery, decoration)
          </Button>
        ) : null}
      </section>

      <section className="grid gap-2 rounded-xl border bg-card p-4 sm:p-5" aria-label="Payment">
        {plan ? (
          <dl className="tabular grid gap-1.5 text-sm">
            <div className="flex justify-between">
              <dt>Bill total{plan.totals.taxPaise > 0 ? ` (GST ${formatINR(plan.totals.taxPaise)} incl.)` : ""}</dt>
              <dd className="font-semibold">{formatINR(plan.totals.totalPaise)}</dd>
            </div>
            {plan.advancePaise > 0 ? (
              <div className="flex justify-between text-emerald-800">
                <dt>Advance paid{voucherNumber ? ` (${voucherNumber})` : ""}</dt>
                <dd>−{formatINR(plan.advancePaise)}</dd>
              </div>
            ) : null}
            <div className="flex justify-between border-t pt-1.5 text-base">
              <dt className="font-semibold">To collect</dt>
              <dd className="text-lg font-bold">{formatINR(plan.balancePaise)}</dd>
            </div>
          </dl>
        ) : (
          <p className="text-sm text-destructive">{planError}</p>
        )}
        {plan && plan.balancePaise > 0 ? (
          <>
            <Chips
              label="Paid by"
              value={mode}
              onChange={setMode}
              options={[...MONEY_MODES.map((m) => ({ value: m as BalanceMode, label: MONEY_MODE_LABELS[m] })), ...(canCredit ? [{ value: "credit" as BalanceMode, label: "Credit (pay later)" }] : [])]}
            />
            {mode !== "cash" && mode !== "credit" ? (
              <Input className="h-10 max-w-xs" placeholder="Reference (optional)" value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} />
            ) : null}
          </>
        ) : null}
        {plan && plan.extraPaise > 0 ? (
          <div className="grid gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
            <p>
              The advance is {formatINR(plan.extraPaise)} more than the bill.{" "}
              {canRefund ? "Give it back by:" : "A manager can refund it from the order."}
            </p>
            {canRefund ? (
              <Chips label="Give back by" value={refundMode} onChange={setRefundMode} options={MONEY_MODES.map((m) => ({ value: m, label: MONEY_MODE_LABELS[m] }))} />
            ) : null}
          </div>
        ) : null}
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
      </section>

      <div className="fixed inset-x-0 bottom-0 z-20 border-t bg-background/95 p-3 backdrop-blur sm:static sm:border-0 sm:bg-transparent sm:p-0">
        <div className="mx-auto flex max-w-2xl justify-end">
          <SubmitButton size="lg" variant="brand" className="h-12 w-full sm:w-auto" pending={pending} pendingText="Saving the bill…" disabled={!plan}>
            {!plan
              ? "Bill"
              : plan.balancePaise === 0
                ? `Bill ${formatINR(plan.totals.totalPaise)} · paid by advance`
                : mode === "credit"
                  ? `Bill · ${formatINR(plan.balancePaise)} on credit`
                  : `${MONEY_MODE_LABELS[mode]} received ${formatINR(plan.balancePaise)} · bill`}
          </SubmitButton>
        </div>
      </div>
    </form>
  );
}
