"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { CheckCircle2, MessageCircle, Plus, Printer, Trash2 } from "lucide-react";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { KhataCreditNote } from "@/components/khata/khata-credit-note";
import { MoneyInput } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { billAdvanceOrderAction, type BilledResult } from "@/lib/advances/actions";
import { billLines, planBill, type BillContext, type BillLine } from "@/lib/advances/bill";
import { MONEY_MODE_LABELS, MONEY_MODES, unitWord } from "@/lib/advances/format";
import { lineAmount, percentOfAdvance } from "@/lib/advances/money";
import { describeSplit, packWord, splitBillPacks, splitQuantity, type PackMap } from "@/lib/advances/packs";
import { cancellationChargeLine, nothingLeftAfter, quantityToBill, shipToGroups, shipToKey, type LineLeft } from "@/lib/advances/sales-order";
import type { AdvanceItemRow, AdvanceKind, MoneyMode, SupplyKind } from "@/lib/advances/types";
import { stateName } from "@/lib/gst";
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
const SKIP = (q: string) => q.trim() === "" || Number(q) === 0;

/**
 * Pickup, delivery or "settle the booking", one screen: the order's lines with
 * the weight and price as finally made (or only what goes now: the rest stays
 * on the order), the advance taken off, the balance and how it is paid. Also:
 * bill at another outlet, an old item in exchange, a cancellation charge kept
 * from the advance (manager PIN), and a refund that failed paid another way.
 */
export function AdvanceBillForm({
  order,
  items,
  billCtx,
  availablePaise,
  voucherNumber,
  canCredit,
  canRefund,
  canApprove = false,
  defaultGstRate,
  defaultHsn = null,
  businessName,
  left = [],
  outlets = [],
  shipToCustomers = {},
  allowExchange = false,
  packs = {},
  creditCap = null,
  defaultCredit = false,
  refundTo = {},
  refundDefault = "cash",
}: {
  order: {
    id: string;
    order_no: number;
    kind?: AdvanceKind;
    customer_phone: string | null;
    customer_gstin: string | null;
    customer_id?: string | null;
    supply_kind: SupplyKind;
    service_gst_rate?: number;
    fulfilment: string;
    outlet_id?: string;
  };
  items: AdvanceItemRow[];
  billCtx: BillContext;
  availablePaise: number;
  voucherNumber: string | null;
  /** The order has a saved customer, so the balance may go on credit (khata). */
  canCredit: boolean;
  canRefund: boolean;
  /** May approve a cancellation charge / another refund way without asking a manager. */
  canApprove?: boolean;
  defaultGstRate: number;
  /** HSN/SAC for lines added at billing (delivery, decoration): part of the same supply, so the first line's code. */
  defaultHsn?: string | null;
  businessName: string;
  /** What is left to deliver per line (deliveries in parts). */
  left?: LineLeft[];
  /** Outlets of the same GSTIN this user may bill at (state code for the tax). */
  outlets?: Array<{ id: string; name: string; gstin: string | null; state_code: string }>;
  /** Customers a line can go to (group members): name and GSTIN. */
  shipToCustomers?: Record<string, { name: string; gstin: string | null }>;
  /** Show "Old item in exchange" (goods). */
  allowExchange?: boolean;
  /** Coil / box sizes of the order's products: a line in metres is billed with full coils first, like the POS (D12). */
  packs?: PackMap;
  /** The owner allowed this order's bills to take the khata up to this much (D12). */
  creditCap?: { capPaise: number; approvedByName: string | null } | null;
  /** A business customer who buys on khata: the balance goes on credit unless the cashier picks another way. */
  defaultCredit?: boolean;
  /** The card / UPI the advance came on ("••1234, the card of RV/…"): a refund goes back there (D16). */
  refundTo?: Partial<Record<MoneyMode, string | null>>;
  /** Advance refunds go back the way the money came: card first, then UPI, else cash. */
  refundDefault?: MoneyMode;
}) {
  const { run, pending } = useAction();
  const approval = useApproval();
  const groups = shipToGroups(left);
  const [place, setPlace] = useState<string | null>(groups.length > 1 ? groups[0].key : (groups[0]?.key ?? null));
  const [outletId, setOutletId] = useState(order.outlet_id ?? outlets[0]?.id ?? "");
  const [lines, setLines] = useState<EditLine[]>(() =>
    items.map((i) => ({
      line_no: i.line_no,
      description: i.description,
      note: i.note,
      unit_code: i.unit_code,
      quantity: quantityToBill(i, left),
      price: rupees(Number(i.unit_price_paise)),
    })),
  );
  const [extra, setExtra] = useState<ExtraLine[]>(() =>
    order.fulfilment === "delivery"
      ? [{ key: newClientUuid(), description: "Home delivery", price: "" }]
      : items.length === 0
        ? [{ key: newClientUuid(), description: order.kind === "booking" ? "Food and drinks (à la carte)" : "", price: "" }]
        : [],
  );
  const [mode, setMode] = useState<BalanceMode>(defaultCredit && canCredit ? "credit" : "upi");
  const [reference, setReference] = useState("");
  const [refundMode, setRefundMode] = useState<MoneyMode>(refundDefault);
  const [refundFailed, setRefundFailed] = useState<{ mode: MoneyMode; reason: string } | null>(null);
  const [refundLater, setRefundLater] = useState(false);
  const [chargeOn, setChargeOn] = useState(false);
  const [charge, setCharge] = useState("");
  const [exchangeOn, setExchangeOn] = useState(false);
  const [exchangeText, setExchangeText] = useState("");
  const [exchangeValue, setExchangeValue] = useState("");
  const [restLaterChoice, setRestLaterChoice] = useState<boolean | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<BilledResult | null>(null);
  const request = useRef<string | null>(null);
  const granted = useRef<{ charge?: { id: string; amount: number }; refund?: string }>({});

  const group = groups.find((g) => g.key === place) ?? null;
  // The bill goes on this customer's khata: the branch the goods go to, else the order's customer.
  const creditCustomerId = group?.customerId ?? order.customer_id ?? null;
  const inPlace = (i: AdvanceItemRow) => !group || shipToKey(i.ship_to_customer_id ?? null, i.ship_to_state ?? null) === group.key;
  const visible = lines.filter((l) => {
    const item = items.find((i) => i.line_no === l.line_no);
    return item ? inPlace(item) : true;
  });
  const billedLines = visible.filter((l) => !SKIP(l.quantity));
  const skipLines = lines.filter((l) => !billedLines.includes(l)).map((l) => l.line_no);
  const edits = billedLines.map((l) => ({ line_no: l.line_no, quantity: l.quantity.trim(), unit_price_paise: rupeesToPaise(l.price) ?? 0 }));
  const billedItems = items.filter((i) => billedLines.some((l) => l.line_no === i.line_no));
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
  const chargePaise = chargeOn ? (rupeesToPaise(charge) ?? 0) : 0;
  const exchangePaise = exchangeOn ? (rupeesToPaise(exchangeValue) ?? 0) : 0;
  const chargeLine =
    chargePaise > 0
      ? cancellationChargeLine(
          { id: order.id, kind: order.kind ?? "preorder", supply_kind: order.supply_kind, service_gst_rate: order.service_gst_rate ?? 0 },
          items,
          chargePaise,
          null,
          "996331",
        )
      : null;

  const shipCustomer = group?.customerId ? (shipToCustomers[group.customerId] ?? null) : null;
  const party = { supply_kind: order.supply_kind, customer_gstin: shipCustomer ? shipCustomer.gstin : order.customer_gstin };
  const outlet = outlets.find((o) => o.id === outletId);
  const ctxForPlan: BillContext = outlet ? { ...billCtx, outlet: { gstin: outlet.gstin, state_code: outlet.state_code } } : billCtx;
  const billed = new Map(billedLines.map((l) => [l.line_no, Number(l.quantity)]));
  const finished = left.length === 0 || nothingLeftAfter(left, billed);
  // Less than ordered: the rest comes later (bags, boxes, a line marked "Not now", another place),
  // or that was all of it (a cake that came out lighter). Weight lines default to "that was all".
  const shortWeightOnly =
    groups.length <= 1 &&
    billedLines.length === visible.length &&
    billedLines.every((l) => {
      const ll = left.find((x) => x.line_no === l.line_no);
      return !ll || Number(l.quantity) >= ll.remaining || ["KGS", "GMS", "LTR", "MLT"].includes(l.unit_code);
    });
  // A booking or a service is never delivered in parts by default (12 of 40 plates is the final bill).
  const partsByDefault = order.kind !== "booking" && order.supply_kind === "goods" && !shortWeightOnly;
  const restLater = !finished && (restLaterChoice ?? partsByDefault);
  const closeRest = !finished && !restLater;
  const orderDone = finished || closeRest;

  let plan: ReturnType<typeof planBill> | null = null;
  let planError: string | null = null;
  try {
    plan = planBill(ctxForPlan, party, [...splitBillPacks(billLines(billedItems, edits), packs), ...extraLines, ...(chargeLine ? [chargeLine] : [])], availablePaise, {
      deliveryStateCode: order.supply_kind === "goods" ? (group?.state ?? null) : null,
      exchangePaise,
    });
  } catch (e) {
    planError = e instanceof Error ? e.message : "Check the weights and prices";
  }
  // A cashier who may not refund gives it back here too, with a manager's PIN (D04).
  const refundNow = !!plan && plan.extraPaise > 0 && orderDone && !refundLater;

  async function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!plan) return setError(planError ?? "Check the weights and prices");
    if (chargePaise > availablePaise) return setError(`The charge can be at most the advance (${formatINR(availablePaise)})`);
    if (exchangeOn && (!exchangeText.trim() || exchangePaise <= 0)) return setError("Describe the old item and its value");
    if (refundNow && refundFailed && refundFailed.mode === refundMode) return setError("Pick another way to give it back");
    if (refundNow && refundFailed && refundFailed.reason.trim().length < 3) return setError("Say why the refund failed");
    setError(null);
    request.current ??= newClientUuid();
    const ticket = request.current;
    const outletForApproval = outletId || order.outlet_id || "";

    let chargeApproval: string | null = null;
    if (chargePaise > 0 && !canApprove) {
      const had = granted.current.charge;
      if (had && had.amount >= chargePaise) chargeApproval = had.id;
      else {
        const ok = await approval.request("other", {
          outletId: outletForApproval,
          amountPaise: chargePaise,
          reason: `Cancellation charge on ${order.kind === "booking" ? "booking" : "order"} #${order.order_no}`,
          documentType: "cart",
          documentRef: ticket,
          documentLabel: `${order.kind === "booking" ? "Booking" : "Order"} #${order.order_no}`,
          summary: `Keep ${formatINR(chargePaise)} of the advance as a cancellation charge (billed with GST).`,
        });
        if (!ok) return;
        granted.current.charge = { id: ok.id, amount: chargePaise };
        chargeApproval = ok.id;
      }
    }
    let refundApproval: string | null = null;
    if (refundNow && (!canRefund || (refundFailed && !canApprove))) {
      refundApproval = granted.current.refund ?? null;
      if (!refundApproval) {
        const ok = await approval.request("payment_mode", {
          outletId: outletForApproval,
          amountPaise: plan.extraPaise,
          reason: refundFailed ? `${MONEY_MODE_LABELS[refundFailed.mode]} refund failed: ${refundFailed.reason}` : `Advance left after the bill on ${order.kind === "booking" ? "booking" : "order"} #${order.order_no}`,
          documentType: "cart",
          documentRef: ticket,
          summary: refundFailed
            ? `Give back ${formatINR(plan.extraPaise)} by ${MONEY_MODE_LABELS[refundMode]} instead of ${MONEY_MODE_LABELS[refundFailed.mode]}.`
            : `Give back ${formatINR(plan.extraPaise)} of the advance by ${MONEY_MODE_LABELS[refundMode]}.`,
        });
        if (!ok) return;
        granted.current.refund = ok.id;
        refundApproval = ok.id;
      }
    }

    const balance = plan.balancePaise;
    const total = plan.totals.totalPaise;
    const extraNow = plan.extraPaise;
    run(
      () =>
        billAdvanceOrderAction({
          order_id: order.id,
          client_uuid: ticket,
          lines: edits,
          extra: extraLines.map(({ meta: _meta, ...l }) => {
            void _meta;
            return { ...l };
          }),
          expected_total_paise: total,
          payments: balance > 0 ? [{ mode, amount_paise: balance, reference: reference || null }] : [],
          refund_extra_mode: extraNow > 0 && (canRefund || refundApproval) && !refundLater ? refundMode : null,
          notify_whatsapp: false,
          outlet_id: outletId && outletId !== order.outlet_id ? outletId : undefined,
          skip_lines: skipLines,
          ship_to: group && (group.customerId || group.state) ? { customer_id: group.customerId, state: group.state } : null,
          charge: chargePaise > 0 ? { amount_paise: chargePaise, approval_id: chargeApproval } : null,
          exchange: exchangeOn && exchangePaise > 0 ? { description: exchangeText.trim(), amount_paise: exchangePaise } : null,
          refund_failed: refundNow && refundFailed ? refundFailed : null,
          refund_approval_id: refundApproval,
          refund_later: refundLater,
          close_rest: !finished && closeRest,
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
            {formatINR(done.totalPaise)}
            {done.advancePaise > 0 ? ` · advance ${formatINR(done.advancePaise)}` : ""}
            {done.balancePaise > 0
              ? mode === "credit"
                ? ` · ${formatINR(done.balancePaise)} on credit (khata)`
                : ` · collected ${formatINR(done.balancePaise)}`
              : " · nothing more to collect"}
          </p>
          {done.orderOpen ? <p className="mt-1 text-sm font-medium">The rest of the order is still open for the next delivery.</p> : null}
          {done.extraPaise > 0 && done.extraRefunded ? (
            <p className="mt-1 text-sm font-medium text-amber-800">Give back {formatINR(done.extraPaise)} (refund voucher made).</p>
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

  const placeLabel = (g: (typeof groups)[number]) =>
    [g.customerId ? (shipToCustomers[g.customerId]?.name ?? "Branch") : null, g.state ? stateName(g.state) : null].filter(Boolean).join(", ") || "This customer";

  return (
    <form noValidate onSubmit={submit} className="grid max-w-2xl gap-4 pb-24 sm:pb-6">
      {groups.length > 1 || outlets.length > 1 ? (
        <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-5" aria-label="Where">
          {groups.length > 1 ? (
            <div className="grid gap-1.5">
              <p className="text-sm font-medium">Deliver to (one bill per place, with its own GST)</p>
              <Chips label="Deliver to" value={place ?? groups[0].key} onChange={(v) => setPlace(v)} options={groups.map((g) => ({ value: g.key, label: placeLabel(g) }))} />
            </div>
          ) : null}
          {outlets.length > 1 ? (
            <div className="grid gap-1.5">
              <p className="text-sm font-medium">Bill at (the stock leaves this outlet)</p>
              <Chips label="Bill at" value={outletId} onChange={setOutletId} options={outlets.map((o) => ({ value: o.id, label: o.name }))} />
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="grid gap-2 rounded-xl border bg-card p-4 sm:p-5" aria-label="Bill">
        <ul className="grid gap-2">
          {visible.map((l, i) => {
            const linePrice = rupeesToPaise(l.price) ?? 0;
            const item = items.find((x) => x.line_no === l.line_no);
            const packInfo = item?.product_id ? packs[item.product_id] : undefined;
            const split = !SKIP(l.quantity) && packInfo && l.unit_code === packInfo.baseUnit ? splitQuantity(l.quantity.trim(), packInfo.packs, linePrice) : null;
            const amount = SKIP(l.quantity)
              ? 0
              : split
                ? split.parts.reduce((sum, p) => sum + p.count * p.pack.pricePaise, 0) + lineAmount(split.rest, linePrice)
                : lineAmount(l.quantity, linePrice);
            const unit = unitWord(l.unit_code) ?? (packInfo && l.unit_code !== packInfo.baseUnit ? packWord(l.unit_code).toLowerCase() : null);
            const lineLeft = left.find((x) => x.line_no === l.line_no);
            return (
              <li key={l.line_no} className="grid gap-2 rounded-lg border bg-background p-3">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <p className="font-medium">{l.description}</p>
                    {lineLeft && (lineLeft.delivered > 0 || groups.length > 1) ? (
                      <p className="tabular text-xs text-muted-foreground">
                        Ordered {lineLeft.ordered}
                        {lineLeft.delivered > 0 ? ` · delivered ${lineLeft.delivered} · left ${lineLeft.remaining}` : ""}
                      </p>
                    ) : null}
                    {l.note ? <p className="text-xs text-muted-foreground">{l.note}</p> : null}
                    {split && packInfo ? (
                      <p className="tabular text-xs text-muted-foreground" data-testid="pack-split">
                        Billed as {describeSplit(split, packInfo.baseUnit, (p) => formatINR(p))}
                      </p>
                    ) : null}
                  </div>
                  <span className="tabular shrink-0 font-semibold">{amount > 0 ? formatINR(amount) : SKIP(l.quantity) ? "Not now" : "–"}</span>
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <label className="grid gap-1 text-xs text-muted-foreground">
                    {unit === "kg" ? "Final weight (kg)" : `${lineLeft && (lineLeft.delivered > 0 || groups.length > 1) ? "Going now" : "Quantity"}${unit ? ` (${unit})` : ""}`}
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
                  {(visible.length > 1 || (lineLeft?.delivered ?? 0) > 0) && !SKIP(l.quantity) ? (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-11"
                      onClick={() => setLines((ls) => ls.map((x) => (x.line_no === l.line_no ? { ...x, quantity: "0" } : x)))}
                    >
                      Not now
                    </Button>
                  ) : null}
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
                placeholder={order.kind === "booking" ? "Food and drinks, extra plates…" : "Delivery, candles, extra decoration…"}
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
            <Plus aria-hidden /> {order.kind === "booking" ? "Add a line" : "Add extra (delivery, decoration)"}
          </Button>
        ) : null}
        {!finished ? (
          <label className="flex items-center gap-2 text-sm">
            <Checkbox checked={restLater} onCheckedChange={(v) => setRestLaterChoice(v === true)} />
            Deliver the rest later (it stays open on the order)
          </label>
        ) : null}
      </section>

      {availablePaise > 0 || allowExchange ? (
        <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-5" aria-label="Advance and exchange">
          {availablePaise > 0 ? (
            <div className="grid gap-2">
              <label className="flex items-center gap-2 text-sm font-medium">
                <Checkbox checked={chargeOn} onCheckedChange={(v) => setChargeOn(v === true)} />
                Keep part of the advance as a cancellation charge{canApprove ? "" : " (manager PIN)"}
              </label>
              {chargeOn ? (
                <div className="flex flex-wrap items-end gap-2">
                  <MoneyInput aria-label="Cancellation charge" className="h-11 w-32" value={charge} onChange={(e) => setCharge(e.target.value)} />
                  {[10, 20, 50].map((p) => (
                    <Button key={p} type="button" variant="outline" className="h-11" onClick={() => setCharge(rupees(percentOfAdvance(availablePaise, p)))}>
                      {p}% · {formatINR(percentOfAdvance(availablePaise, p))}
                    </Button>
                  ))}
                  <p className="w-full text-xs text-muted-foreground">Billed on this bill with the same GST as the {order.supply_kind === "service" ? "service" : "goods"}.</p>
                </div>
              ) : null}
            </div>
          ) : null}
          {allowExchange ? (
            <div className="grid gap-2">
              <label className="flex items-center gap-2 text-sm font-medium">
                <Checkbox checked={exchangeOn} onCheckedChange={(v) => setExchangeOn(v === true)} />
                Old item taken in exchange
              </label>
              {exchangeOn ? (
                <div className="flex flex-wrap items-end gap-2">
                  <Input aria-label="Old item" className="h-11 min-w-0 flex-1" placeholder="Old fridge (Whirlpool 250 L)" value={exchangeText} onChange={(e) => setExchangeText(e.target.value)} />
                  <MoneyInput aria-label="Value" className="h-11 w-32" value={exchangeValue} onChange={(e) => setExchangeValue(e.target.value)} />
                  <p className="w-full text-xs text-muted-foreground">Paid like money: the GST on the bill stays on the full price.</p>
                </div>
              ) : null}
            </div>
          ) : null}
        </section>
      ) : null}

      <section className="grid gap-2 rounded-xl border bg-card p-4 sm:p-5" aria-label="Payment">
        {plan ? (
          <dl className="tabular grid gap-1.5 text-sm">
            <div className="flex justify-between">
              <dt>Bill total{plan.totals.taxPaise > 0 ? ` (GST ${formatINR(plan.totals.taxPaise)} incl.)` : ""}</dt>
              <dd className="font-semibold">{formatINR(plan.totals.totalPaise)}</dd>
            </div>
            {exchangePaise > 0 ? (
              <div className="flex justify-between text-emerald-800">
                <dt>Old item in exchange</dt>
                <dd>−{formatINR(Math.min(exchangePaise, plan.totals.totalPaise))}</dd>
              </div>
            ) : null}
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
            {/* Khata before/after and the limit, with "Ask manager" (PIN here or on their phone) when a cashier's bill goes over it. */}
            {mode === "credit" && creditCustomerId ? (
              <KhataCreditNote
                customerId={creditCustomerId}
                creditPaise={plan.balancePaise}
                outletId={outletId || null}
                orderRef={creditCustomerId === order.customer_id ? { id: order.id, label: `${order.kind === "booking" ? "Booking" : "Order"} #${order.order_no}` } : null}
                allowance={creditCap && creditCustomerId === order.customer_id ? { upToPaise: creditCap.capPaise, byName: creditCap.approvedByName } : null}
              />
            ) : null}
          </>
        ) : null}
        {plan && plan.extraPaise > 0 ? (
          orderDone ? (
            <div className="grid gap-2 rounded-lg bg-amber-50 p-3 text-sm text-amber-900">
              <p>
                The advance is {formatINR(plan.extraPaise)} more than the bill. Give it back by{canRefund ? "" : " (manager PIN)"}:
              </p>
              {plan.extraPaise > 0 ? (
                <>
                  <Chips label="Give back by" value={refundMode} onChange={setRefundMode} options={MONEY_MODES.map((m) => ({ value: m, label: MONEY_MODE_LABELS[m] }))} />
                  {!refundFailed && refundTo[refundMode] ? <p className="text-xs">Back to {refundTo[refundMode]}.</p> : null}
                  {refundFailed ? (
                    <div className="grid gap-2 rounded-md border border-amber-300 bg-white/60 p-2">
                      <p className="text-xs font-medium">The refund was tried by</p>
                      <Chips
                        label="The refund failed by"
                        value={refundFailed.mode}
                        onChange={(m) => setRefundFailed({ ...refundFailed, mode: m })}
                        options={MONEY_MODES.filter((m) => m !== "cash").map((m) => ({ value: m, label: MONEY_MODE_LABELS[m] }))}
                      />
                      <Input
                        aria-label="Why it failed"
                        placeholder="Beneficiary account closed"
                        maxLength={300}
                        value={refundFailed.reason}
                        onChange={(e) => setRefundFailed({ ...refundFailed, reason: e.target.value })}
                      />
                      <p className="text-xs">It is recorded, and the money goes back by {MONEY_MODE_LABELS[refundMode]} on the refund voucher{canApprove ? "" : " (manager PIN)"}.</p>
                    </div>
                  ) : null}
                  <div className="flex flex-wrap gap-3">
                    <button
                      type="button"
                      className="text-sm font-medium text-amber-900 underline"
                      onClick={() => {
                        if (refundFailed) return setRefundFailed(null);
                        setRefundFailed({ mode: refundMode === "cash" ? "upi" : refundMode, reason: "" });
                        if (refundMode !== "cash") setRefundMode("cash");
                      }}
                    >
                      {refundFailed ? "The refund went through" : "Refund failed? Pay another way"}
                    </button>
                    <label className="flex items-center gap-1.5 text-sm">
                      <Checkbox checked={refundLater} onCheckedChange={(v) => setRefundLater(v === true)} /> Give it back later
                    </label>
                  </div>
                </>
              ) : null}
            </div>
          ) : (
            <p className="rounded-lg bg-muted/60 p-3 text-sm">{formatINR(plan.extraPaise)} of the advance stays on the order for the rest of the delivery.</p>
          )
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
                ? `Bill ${formatINR(plan.totals.totalPaise)} · paid${plan.advancePaise > 0 ? " by advance" : ""}`
                : mode === "credit"
                  ? `Bill · ${formatINR(plan.balancePaise)} on credit`
                  : `${MONEY_MODE_LABELS[mode]} received ${formatINR(plan.balancePaise)} · bill`}
          </SubmitButton>
        </div>
      </div>
      {approval.dialog}
    </form>
  );
}
