"use client";

import { useEffect, useMemo, useRef, useState, useTransition } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, CheckCircle2, FileText, Loader2, Printer, RotateCcw, ScanBarcode, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { DiscountDialog } from "@/components/pos/discount-dialog";
import { PaymentDialog, type PayError, type PaymentConfirmation } from "@/components/pos/payment-dialog";
import { RefundRows } from "@/components/refunds/refund-rows";
import type { RefundFailedContext } from "@/components/refunds/refund-failed-dialog";
import { MoneyInput } from "@/components/shared/field";
import { SerialPickDialog } from "@/components/trade/serial-pick-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { GrantedApproval } from "@/lib/approvals/types";
import { loadReturnBillAction, outletStockAction, postExchangeAction } from "@/lib/exchange/actions";
import {
  buildExchangeInput,
  cartForBill,
  exchangeView,
  noReturnPicks,
  picksOf,
  batchMismatch,
  type ExchangeView,
  type GiveBackMode,
  type Handover,
  type PayMode,
  type ReturnChoice,
} from "@/lib/exchange/build";
import { GIVE_BACK_LABELS, cashOverLimit, defaultRefundMode, remainingQuantity, windowWarning, type GiveBackWay } from "@/lib/exchange/math";
import type { ExchangeResult, FoundBill, ReturnBill } from "@/lib/exchange/types";
import { formatDate } from "@/lib/dates";
import { formatMobile } from "@/lib/gst";
import { Decimal, formatINR, formatQty, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { addProduct, computeCart, emptyCart, setBillDiscount, setLineDiscount } from "@/lib/pos/cart";
import { buildCatalogIndex } from "@/lib/pos/search";
import type { CartDiscountApproval, CartLine, CartState, CatalogProduct, Discount, PosContext, PosSettings } from "@/lib/pos/types";
import { newClientUuid } from "@/lib/pos/uuid";
import { addSerialPiece } from "@/lib/trade/pos";
import { hasTool } from "@/lib/trade/tools";
import type { PrintFormat } from "@/lib/types/db";
import { cn } from "@/lib/utils";
import { BillFinder } from "./bill-finder";
import { ChoiceChips } from "./choice-chips";
import { NewItems } from "./new-items";
import { ReturnLines } from "./return-lines";

type PayChoice = PayMode | "split";
interface OutletStock {
  outletId: string;
  outletName: string;
  productId: string;
  quantity: number;
}

/** A one-line bill with one piece left: that piece is what is coming back, so it starts ticked. */
function startingChoices(bill: ReturnBill): Record<string, ReturnChoice> {
  const open = bill.lines.filter((l) => remainingQuantity(l).greaterThan(0));
  if (open.length === 1 && remainingQuantity(open[0]).equals(1)) {
    return { [open[0].id]: { quantity: "1", reason: null, restock: true } };
  }
  return {};
}

function Section({ title, hint, action, children }: { title: string; hint?: string; action?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="grid gap-2" aria-label={title}>
      <div className="flex items-end justify-between gap-2">
        <div>
          <h2 className="text-sm font-semibold">{title}</h2>
          {hint ? <p className="text-xs text-muted-foreground">{hint}</p> : null}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

const wayLabel = (w: GiveBackWay | null) => (w ? GIVE_BACK_LABELS[w] : "");

export function ExchangeScreen({
  catalog,
  context,
  settings,
  recentBills,
  initialBill,
  canSell,
  canOverrideWindow,
  cashRefundLimitPaise,
  printFormat,
}: {
  catalog: CatalogProduct[];
  context: PosContext;
  /** The POS settings: the payment dialog (UPI QR, old item / bank offer / finance tenders) and serial numbers. */
  settings: PosSettings;
  recentBills: FoundBill[];
  initialBill: ReturnBill | null;
  /** May bill new items (sales.create + products.view). */
  canSell: boolean;
  /** May take a return after the return window or of an item that cannot be returned (sales.return_override). */
  canOverrideWindow: boolean;
  /** Most cash this person may give back without a manager (null = no limit). */
  cashRefundLimitPaise: number | null;
  printFormat: PrintFormat;
}) {
  const index = useMemo(() => buildCatalogIndex(catalog), [catalog]);
  const serialsOn = !!settings.trade && hasTool(settings.trade.tools, "serials");
  const [clientUuid, setClientUuid] = useState(newClientUuid);
  const [bill, setBill] = useState<ReturnBill | null>(initialBill);
  const [choices, setChoices] = useState<Record<string, ReturnChoice | undefined>>(() => (initialBill ? startingChoices(initialBill) : {}));
  const [cart, setCart] = useState<CartState>(() => (initialBill ? cartForBill(emptyCart(clientUuid), initialBill) : emptyCart(clientUuid)));
  const [payMode, setPayMode] = useState<PayChoice>("cash");
  const [giveBack, setGiveBack] = useState<GiveBackMode>(() => (initialBill ? defaultRefundMode(initialBill.payments) : "cash"));
  // Store credit part of the money going back, as typed; null = the default (what the bill used in store credit).
  const [storeCreditText, setStoreCreditText] = useState<string | null>(null);
  const [refundRef, setRefundRef] = useState("");
  const [overrideReason, setOverrideReason] = useState("");
  // A manager's PIN: late return, an item that cannot be returned, cash above the limit, store credit paid out.
  const [granted, setGranted] = useState<GrantedApproval | null>(null);
  const approval = useApproval();
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExchangeResult | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();
  const [payOpen, setPayOpen] = useState(false);
  const [payError, setPayError] = useState<PayError | null>(null);
  const [discountOpen, setDiscountOpen] = useState(false);
  const [serialFor, setSerialFor] = useState<CatalogProduct | null>(null);
  // Other outlets' stock of the new items, and where each is handed over ("here" = this outlet).
  const [elsewhere, setElsewhere] = useState<Record<string, OutletStock[]>>({});
  const [handoverChoice, setHandoverChoice] = useState<Record<string, string>>({});
  const asked = useRef(new Set<string>());

  // A new item short here: how many the other outlets have (once per product).
  useEffect(() => {
    const need = [
      ...new Set(
        cart.lines
          .filter((l) => {
            const here = l.ownStock ?? l.stock;
            return (
              !!l.productId &&
              l.trackInventory &&
              here !== null &&
              here !== undefined &&
              new Decimal(l.quantity).times(l.unitFactor ?? 1).greaterThan(Math.max(here, 0)) &&
              !asked.current.has(l.productId)
            );
          })
          .map((l) => l.productId as string),
      ),
    ];
    if (need.length === 0) return;
    need.forEach((id) => asked.current.add(id));
    outletStockAction({ product_ids: need }).then(
      (r) => {
        if (!r.ok) return;
        setElsewhere((prev) => {
          const next = { ...prev };
          for (const id of need) next[id] = r.data.filter((o) => o.productId === id);
          return next;
        });
      },
      () => undefined,
    );
  }, [cart.lines]);

  function resetMoney(nextBill: ReturnBill | null) {
    setPayMode("cash");
    setGiveBack(nextBill ? defaultRefundMode(nextBill.payments) : "cash");
    setStoreCreditText(null);
    setRefundRef("");
    setOverrideReason("");
    setGranted(null);
    setPayError(null);
  }

  function openBill(found: FoundBill) {
    setOpening(found.id);
    setError(null);
    loadReturnBillAction({ invoice_id: found.id }).then(
      (r) => {
        setOpening(null);
        if (!r.ok) return toast.error(r.error);
        setBill(r.data);
        setChoices(startingChoices(r.data));
        setCart(cartForBill(emptyCart(clientUuid), r.data));
        resetMoney(r.data);
      },
      () => {
        setOpening(null);
        toast.error("Could not reach the server. Check your connection and try again.");
      },
    );
  }

  function startOver() {
    const next = newClientUuid();
    setClientUuid(next);
    setBill(null);
    setChoices({});
    setCart(emptyCart(next));
    resetMoney(null);
    setError(null);
    setResult(null);
    setElsewhere({});
    setHandoverChoice({});
    asked.current = new Set();
  }

  function changeCart(next: CartState) {
    setCart(next);
    setError(null);
  }

  // ── New items: serials, other outlets' stock, discounts ───────────────────
  function addNew(product: CatalogProduct): boolean {
    if (serialsOn && product.track_serials) {
      setSerialFor(product);
      return true;
    }
    const r = addProduct(cart, product, context);
    if (r.ok) {
      changeCart(r.cart);
      return true;
    }
    if (product.track_inventory && /stock/i.test(r.error)) {
      void addFromOtherOutlet(product, r.error);
      return true;
    }
    toast.error(r.error);
    return false;
  }

  /** Not in stock here (and the shop refuses negative stock): hand it over at the outlet that has it. */
  async function addFromOtherOutlet(product: CatalogProduct, fallback: string) {
    const res = await outletStockAction({ product_ids: [product.id] }).catch(() => null);
    const rows = res?.ok ? res.data : [];
    const best = rows.filter((o) => o.outletId !== context.outletId && o.quantity >= 1).sort((a, b) => b.quantity - a.quantity)[0];
    if (!best) return void toast.error(fallback);
    asked.current.add(product.id);
    setElsewhere((prev) => ({ ...prev, [product.id]: rows }));
    setCart((current) => {
      const r = addProduct(current, { ...product, stock: best.quantity }, context);
      return r.ok ? r.cart : current;
    });
    setHandoverChoice((prev) => ({ ...prev, [product.id]: best.outletId }));
    toast(`Not in stock here. ${best.outletName} has ${formatQty(String(best.quantity))}: it is handed over there.`);
  }

  function addSerial(product: CatalogProduct, serial: string): string | null {
    const r = addSerialPiece(cart, product, serial, context);
    if (!r.ok) return r.error;
    changeCart(r.cart);
    return null;
  }

  function setDiscount(key: string, discount: Discount): boolean {
    const r = setLineDiscount(cart, key, discount, context);
    if (r.ok) {
      changeCart(r.cart);
      return true;
    }
    if (/limit|not allowed to give discounts|manager approved/i.test(r.error)) {
      void askDiscount(key, discount);
      return false;
    }
    toast.error(r.error);
    return false;
  }

  /** Over the cashier's limit: the manager approves the % and the rupees it comes to now, like the POS. */
  async function askDiscount(key: string, discount: Discount) {
    const trial: CartState = { ...cart, lines: cart.lines.map((l) => (l.key === key ? { ...l, discount } : l)) };
    let s: ReturnType<typeof computeCart>;
    try {
      s = computeCart(trial, context);
    } catch (e) {
      return void toast.error(e instanceof Error ? e.message : "Enter a valid discount");
    }
    const line = cart.lines.find((l) => l.key === key);
    const ok = await approval.request("discount", {
      outletId: context.outletId,
      percent: s.limitDiscountPercent,
      amountPaise: s.limitDiscountPaise,
      documentType: "cart",
      documentRef: cart.clientUuid,
      documentLabel: bill ? `Exchange on ${bill.invoiceNumber}` : "Exchange",
      summary: `${s.limitDiscountPercent}% off the new items (${formatINR(s.limitDiscountPaise)}${line ? `, on ${line.name}` : ""}). Your limit is ${context.canDiscount ? context.maxDiscountPercent : 0}%.`,
    });
    if (!ok) return;
    const withApproval: CartState = {
      ...cart,
      discountApproval: { id: ok.id, percent: s.limitDiscountPercent, approverName: ok.approverName, amountPaise: s.limitDiscountPaise },
    };
    const r = setLineDiscount(withApproval, key, discount, context);
    if (r.ok) changeCart(r.cart);
    else toast.error(r.error);
  }

  function applyBillDiscount(discount: Discount, granted2?: CartDiscountApproval): string | null {
    const r = setBillDiscount(granted2 ? { ...cart, discountApproval: granted2 } : cart, discount, context);
    if (!r.ok) return r.error;
    changeCart(r.cart);
    return null;
  }

  /** Where each new line is handed over: the outlet picked, or (short here) the outlet that has enough. */
  function handoverFor(line: CartLine): Handover | null {
    if (!line.productId || !line.trackInventory) return null;
    const choice = handoverChoice[line.key];
    if (choice === "here") return null;
    const others = (elsewhere[line.productId] ?? []).filter((o) => o.outletId !== context.outletId);
    const need = new Decimal(line.quantity).times(line.unitFactor ?? 1).toNumber();
    const here = line.ownStock ?? line.stock;
    const pick = choice
      ? others.find((o) => o.outletId === choice)
      : here !== null && here !== undefined && here < need
        ? others.find((o) => o.quantity >= need)
        : undefined;
    return pick ? { outletId: pick.outletId, outletName: pick.outletName, stock: pick.quantity } : null;
  }

  function lineExtra(line: CartLine) {
    if (!line.productId) return null;
    const rows = elsewhere[line.productId] ?? [];
    const others = rows.filter((o) => o.outletId !== context.outletId && o.quantity > 0);
    const need = new Decimal(line.quantity).times(line.unitFactor ?? 1).toNumber();
    const here = line.ownStock ?? line.stock ?? 0;
    if (others.length === 0 || (here >= need && !handoverChoice[line.key])) return null;
    const h = handoverFor(line);
    const hereQty = rows.find((o) => o.outletId === context.outletId)?.quantity ?? Math.max(here, 0);
    return (
      <div className="grid gap-1.5 rounded-lg bg-muted/60 px-2 py-1.5 text-xs">
        <p className="tabular">
          {formatQty(String(Math.max(hereQty, 0)))} here · {others.map((o) => `${formatQty(String(o.quantity))} at ${o.outletName}`).join(" · ")}
        </p>
        <ChoiceChips
          size="sm"
          label={`Where ${line.name} is handed over`}
          value={h ? h.outletId : "here"}
          options={[...others.map((o) => ({ value: o.outletId, label: `Hand over at ${o.outletName}` })), { value: "here", label: "From this outlet" }]}
          onChange={(v) => v && setHandoverChoice((prev) => ({ ...prev, [line.key]: v }))}
        />
        {h ? (
          <p className="text-muted-foreground">
            Taken from {h.outletName}&apos;s stock, so this outlet does not go below zero. The bill says &quot;Hand over at {h.outletName}&quot;.
          </p>
        ) : null}
      </div>
    );
  }

  if (result) {
    const context2: RefundFailedContext | null = bill
      ? {
          creditNoteId: result.creditNoteId,
          creditNoteNumber: result.creditNoteNumber,
          invoiceId: bill.id,
          invoiceNumber: bill.invoiceNumber,
          outletId: context.outletId,
          cashRefundLimitPaise,
          hasStoreCredit: !!result.storeCreditCode,
        }
      : null;
    return <Done result={result} refundContext={context2} printFormat={printFormat} onAgain={startOver} />;
  }

  const storeCreditPaise = storeCreditText === null ? null : storeCreditText.trim() === "" ? 0 : rupeesToPaise(storeCreditText.trim());
  const storeCreditInvalid = storeCreditText !== null && (storeCreditPaise === null || storeCreditPaise < 0);

  let view: ExchangeView | null = null;
  let viewError: string | null = null;
  if (bill) {
    try {
      view = exchangeView({ bill, choices, cart, ctx: context, giveBack, storeCreditPaise: storeCreditInvalid ? null : storeCreditPaise });
    } catch (e) {
      viewError = e instanceof Error ? e.message : "Check the quantities";
    }
  }
  const handover: Record<string, Handover | null> = Object.fromEntries(cart.lines.map((l) => [l.key, handoverFor(l)]));
  const warning = bill ? windowWarning(bill.daysSinceSale, bill.windowDays) : null;
  const noReturns = bill ? noReturnPicks(bill, choices) : [];
  const split = view?.split ?? null;
  const cashOver = split ? cashOverLimit(split, cashRefundLimitPaise) : false;
  const storeCreditShort = !!view && !!split && split.moneyPaise > 0 && split.storeCreditPaise < view.restorePaise;

  // One manager's PIN covers everything this return needs.
  const reasons: string[] = [];
  if (warning && !canOverrideWindow) reasons.push(warning);
  if (noReturns.length > 0 && !canOverrideWindow) reasons.push(`${noReturns.map((p) => p.line.description).join(", ")} cannot normally be returned.`);
  if (storeCreditShort && !canOverrideWindow && view && split) {
    reasons.push(`${formatINR(view.restorePaise - split.storeCreditPaise)} of store credit paid back as ${wayLabel(split.moneyMode)}.`);
  }
  if (cashOver && split) reasons.push(`${formatINR(split.moneyPaise)} in cash (your limit is ${formatINR(cashRefundLimitPaise ?? 0)}).`);
  const grantCovers = !!granted && (!cashOver || (granted.amountPaise ?? 0) >= (split?.moneyPaise ?? 0));
  const needsManager = reasons.length > 0 && !grantCovers;
  const needsReason = !!warning || noReturns.length > 0;
  const blockedByReason = needsReason && overrideReason.trim().length < 3;
  // A ticked line whose quantity is still being typed must not be dropped silently.
  const typingQty = Object.values(choices).some((c) => !!c && !(/^\d+(\.\d{1,3})?$/.test(c.quantity.trim()) && Number(c.quantity) > 0));
  const wrongBatch = bill ? picksOf(bill, choices).some((p) => !!batchMismatch(p.line, p.choice)) : false;
  const canConfirm = !!bill && !!view && view.returning > 0 && !typingQty && !blockedByReason && !wrongBatch && !storeCreditInvalid && !saving;
  const customerOnBill = !!cart.customer?.id;
  const customerPays = view?.settlement.customerPaysPaise ?? 0;

  async function confirm(paid?: PaymentConfirmation) {
    if (!bill || saving) return;
    let approvalId = grantCovers ? (granted?.id ?? null) : null;
    if (needsManager) {
      const ok = await approval.request("return_override", {
        outletId: context.outletId,
        reason: overrideReason.trim() || reasons.join(" "),
        amountPaise: cashOver && split ? split.moneyPaise : null,
        documentType: "bill",
        documentId: bill.id,
        documentLabel: bill.invoiceNumber,
        summary: `Take back items on bill ${bill.invoiceNumber}. ${reasons.join(" ")}`,
      });
      if (!ok) return;
      setGranted(ok);
      approvalId = ok.id;
    }
    // Several ways to pay (cash + UPI, old item, bank offer …): the payment dialog, whose Save confirms.
    if (customerPays > 0 && payMode === "split" && !paid) {
      setPayError(null);
      setPayOpen(true);
      return;
    }
    const built = buildExchangeInput({
      clientUuid,
      bill,
      choices,
      cart: { ...cart, clientUuid },
      ctx: context,
      giveBack,
      storeCreditPaise: storeCreditInvalid ? null : storeCreditPaise,
      refundReference: refundRef,
      pay: paid ? { payments: paid.payments, options: paid.options } : { mode: payMode === "split" ? "cash" : payMode },
      overrideReason: needsReason || reasons.length > 0 ? overrideReason : undefined,
      handover,
    });
    if (!built.ok) {
      if (paid) setPayError({ code: "invalid", message: built.error });
      return setError(built.error);
    }
    setError(null);
    const input = approvalId ? { ...built.input, approval_id: approvalId } : built.input;
    startSaving(async () => {
      try {
        const r = await postExchangeAction(input);
        if (r.ok) {
          setPayOpen(false);
          setResult(r.data);
        } else {
          setError(r.error);
          if (paid) setPayError({ code: "invalid", message: r.error });
          // An approval that ran out, was used or no longer covers it: the next confirm asks the manager again.
          if (/approv|manager/i.test(r.error)) setGranted(null);
        }
      } catch {
        setError("Could not reach the server. Nothing is lost: press Confirm again. It cannot be saved twice.");
        if (paid) setPayError({ code: "network", message: "Could not reach the server." });
      }
    });
  }

  const net = view?.settlement;
  const backTotal = split ? split.storeCreditPaise + split.moneyPaise : 0;
  const headline = !view || view.returning === 0
    ? { label: "Tick what is coming back", amount: null as number | null, tone: "muted" as const }
    : customerPays > 0
      ? { label: "Customer pays", amount: customerPays, tone: "pay" as const }
      : split && backTotal > 0
        ? {
            label: split.moneyPaise > 0 ? `Give back by ${wayLabel(split.moneyMode)}` : "Kept as store credit",
            amount: split.moneyPaise > 0 ? split.moneyPaise : split.storeCreditPaise,
            tone: "back" as const,
          }
        : { label: "Even exchange: nothing to pay", amount: 0, tone: "even" as const };
  const confirmLabel = saving
    ? "Saving…"
    : needsManager && view && view.returning > 0
      ? "Ask manager and confirm"
      : !view || view.returning === 0
        ? "Confirm"
        : customerPays > 0 && payMode === "split"
          ? `Take payment · ${formatINR(customerPays)}`
          : view.newItems > 0
            ? `Confirm exchange${headline.amount ? ` · ${formatINR(headline.amount)}` : ""}`
            : `Confirm return${backTotal ? ` · ${formatINR(backTotal)}` : ""}`;

  const summary = bill && view ? (
    <div className="grid gap-3">
      <dl className="grid gap-1 text-sm">
        <Row label={`Coming back (${view.returning} ${view.returning === 1 ? "item" : "items"})`} value={formatINR(view.note.subtotalPaise)} />
        {view.note.roundOffPaise !== 0 ? <Row label="Round-off" value={signed(view.note.roundOffPaise)} muted /> : null}
        {net && net.setAgainstDuePaise > 0 ? <Row label="Takes off what they owe on this bill" value={`− ${formatINR(net.setAgainstDuePaise)}`} /> : null}
        {view.newItems > 0 ? <Row label={`New items (${view.newItems})`} value={formatINR(view.newBillPaise)} /> : null}
        {net && net.appliedPaise > 0 ? <Row label="Paid by the credit note" value={`− ${formatINR(net.appliedPaise)}`} muted /> : null}
      </dl>
      <div
        className={cn(
          "rounded-xl px-3 py-2.5",
          headline.tone === "pay" && "bg-primary/10",
          headline.tone === "back" && "bg-amber-50 text-amber-900",
          headline.tone === "even" && "bg-emerald-50 text-emerald-900",
          headline.tone === "muted" && "bg-muted",
        )}
        aria-live="polite"
      >
        <p className="text-xs font-medium">{headline.label}</p>
        {headline.amount !== null ? <p className="tabular text-3xl leading-tight font-semibold tracking-tight">{formatINR(headline.amount)}</p> : null}
        {split && split.moneyPaise > 0 && split.storeCreditPaise > 0 ? (
          <p className="tabular text-xs font-medium">+ {formatINR(split.storeCreditPaise)} as store credit</p>
        ) : null}
      </div>

      {customerPays > 0 ? (
        <ChoiceChips
          label="How the customer pays"
          value={payMode}
          onChange={(v) => {
            if (!v) return;
            setPayMode(v);
            // Split opens the payment dialog straight away (its Confirm saves): one tap less.
            if (v === "split" && canConfirm) {
              setPayError(null);
              setPayOpen(true);
            }
          }}
          options={[
            { value: "cash", label: "Cash" },
            { value: "upi", label: "UPI" },
            { value: "card", label: "Card" },
            { value: "credit", label: "Khata", disabled: !customerOnBill, title: customerOnBill ? undefined : "Only for a saved customer" },
            { value: "split", label: settings.trade ? "Split / old item / offer" : "Split" },
          ]}
        />
      ) : null}

      {split && backTotal > 0 ? (
        <div className="grid gap-2">
          <ChoiceChips
            label="How the money goes back"
            value={giveBack}
            onChange={(v) => {
              if (!v) return;
              setGiveBack(v);
              setGranted(null);
            }}
            options={[
              { value: "cash", label: "Cash" },
              { value: "upi", label: "UPI" },
              { value: "card", label: "Card" },
              { value: "store_credit", label: "All as store credit" },
            ]}
          />
          {giveBack === "store_credit" ? (
            <p className="text-xs text-muted-foreground">
              The credit note number becomes the code. The customer can use it on any later bill, in part or in full.
            </p>
          ) : view.restorePaise > 0 || storeCreditText !== null ? (
            <div className="grid gap-1.5 rounded-lg border bg-background p-2">
              <div className="grid grid-cols-[minmax(0,1fr)_8rem] items-center gap-2 text-sm">
                <label htmlFor="exchange-store-credit">Store credit</label>
                <MoneyInput
                  id="exchange-store-credit"
                  inputMode="decimal"
                  value={storeCreditText ?? paiseToRupees(split.storeCreditPaise)}
                  aria-invalid={storeCreditInvalid ? true : undefined}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => {
                    setStoreCreditText(e.target.value);
                    setGranted(null);
                  }}
                  className="h-9 text-right"
                />
                <span>{wayLabel(giveBack)}</span>
                <span className="tabular pr-1 text-right font-medium">{formatINR(split.moneyPaise)}</span>
              </div>
              {view.restorePaise > 0 ? (
                <p className="text-xs text-muted-foreground">
                  {formatINR(view.restorePaise)} of this bill was paid with store credit, so that much goes back as store credit first.
                </p>
              ) : null}
              {storeCreditShort ? (
                <p className="text-xs text-amber-800">Paying store credit back as money {canOverrideWindow ? "is logged" : "needs a manager"}.</p>
              ) : null}
              {storeCreditInvalid ? <p className="text-xs text-destructive">Enter a valid amount</p> : null}
            </div>
          ) : (
            <Button type="button" variant="link" size="sm" className="h-auto justify-self-start px-0 text-xs" onClick={() => setStoreCreditText("0")}>
              Give part back as store credit
            </Button>
          )}
          {split.moneyPaise > 0 && (giveBack === "upi" || giveBack === "card") ? (
            <Input
              aria-label={`${wayLabel(giveBack)} reference for the refund`}
              placeholder={giveBack === "upi" ? "UPI reference (optional)" : "Card slip number (optional)"}
              value={refundRef}
              maxLength={100}
              onChange={(e) => setRefundRef(e.target.value)}
              className="h-9"
            />
          ) : null}
          {cashOver ? (
            <p className="flex items-start gap-1.5 text-xs text-amber-800">
              <ShieldCheck className="mt-0.5 size-3.5 shrink-0" aria-hidden />
              Cash refunds above {formatINR(cashRefundLimitPaise ?? 0)} need a manager&apos;s PIN when you confirm.
            </p>
          ) : null}
        </div>
      ) : null}

      {needsReason || reasons.length > 0 ? (
        <div className="grid gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" role="alert">
          {warning ? (
            <p className="flex items-start gap-2 font-medium">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              {warning}
            </p>
          ) : null}
          {noReturns.length > 0 ? (
            <p className="flex items-start gap-2 font-medium">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              {noReturns.map((p) => p.line.description).join(", ")} cannot normally be returned
              {noReturns[0].line.noReturnReason ? ` (${noReturns[0].line.noReturnReason.toLowerCase()})` : ""}.
            </p>
          ) : null}
          <Input
            aria-label="Why this return is accepted"
            placeholder={needsReason ? "Why you are accepting it (saved in the log)" : "Reason (optional, saved in the log)"}
            value={overrideReason}
            maxLength={200}
            onChange={(e) => setOverrideReason(e.target.value)}
            className="bg-background"
          />
          {reasons.length === 0 ? null : grantCovers && granted ? (
            <p className="flex items-center gap-1.5 text-xs font-medium">
              <ShieldCheck className="size-3.5" aria-hidden /> Approved by {granted.approverName}
            </p>
          ) : (
            <p className="text-xs">A manager approves it with their PIN on this screen when you confirm.</p>
          )}
        </div>
      ) : null}
    </div>
  ) : null;

  const confirmButton = (className?: string) => (
    <Button type="button" size="lg" className={cn("h-12 w-full text-base", className)} disabled={!canConfirm} onClick={() => void confirm()} aria-busy={saving}>
      {saving ? <Loader2 className="animate-spin" aria-hidden /> : needsManager && canConfirm ? <ShieldCheck aria-hidden /> : null}
      {confirmLabel}
    </Button>
  );
  // For the payment and discount dialogs (a line the tax engine refuses already shows as the screen's error).
  let cartSummary: ReturnType<typeof computeCart> | null = null;
  try {
    cartSummary = cart.lines.length > 0 ? computeCart(cart, context) : null;
  } catch {
    cartSummary = null;
  }

  return (
    <div className="h-full overflow-y-auto lg:overflow-hidden">
      <div className="mx-auto grid max-w-6xl gap-4 p-3 pb-32 sm:p-4 sm:pb-32 lg:h-full lg:grid-cols-[minmax(0,1fr)_22rem] lg:pb-4">
        <div className="grid min-w-0 content-start gap-5 lg:overflow-y-auto lg:pr-1">
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-lg font-semibold tracking-tight">Return or exchange</h1>
            <Button variant="ghost" size="sm" asChild>
              <Link href="/app/pos">
                <ArrowLeft aria-hidden /> Billing
              </Link>
            </Button>
          </div>

          {!bill ? (
            <BillFinder recent={recentBills} opening={opening} onOpen={openBill} />
          ) : (
            <>
              <Section
                title="Bill"
                action={
                  <Button variant="ghost" size="sm" onClick={startOver}>
                    <RotateCcw aria-hidden /> Another bill
                  </Button>
                }
              >
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border bg-card px-3 py-2.5 text-sm">
                  <span className="tabular font-semibold">{bill.invoiceNumber}</span>
                  <span className="text-muted-foreground">
                    {formatDate(bill.invoiceDate)} · {bill.daysSinceSale === 0 ? "today" : bill.daysSinceSale === 1 ? "yesterday" : `${bill.daysSinceSale} days ago`}
                  </span>
                  <span className="min-w-0 truncate text-muted-foreground">
                    {[bill.customer.name, bill.customer.phone ? formatMobile(bill.customer.phone) : null].filter(Boolean).join(" · ") || "Walk-in customer"}
                  </span>
                  <span className="tabular ml-auto font-semibold">{formatINR(bill.totalPaise)}</span>
                  {bill.payments.length > 0 ? (
                    <span className="w-full text-xs text-muted-foreground">
                      Paid by {bill.payments.map((p) => `${modeName(p.mode)} ${formatINR(p.amountPaise)}`).join(" + ")}
                    </span>
                  ) : null}
                  {bill.amountDuePaise > 0 ? <span className="w-full text-xs text-amber-700">{formatINR(bill.amountDuePaise)} still owed on this bill: the return takes it off first.</span> : null}
                </div>
              </Section>

              <Section title="Coming back" hint="Valued at what the customer paid, after discounts and offers.">
                <ReturnLines
                  lines={bill.lines}
                  choices={choices}
                  onChange={(lineId, choice) => {
                    setChoices((prev) => ({ ...prev, [lineId]: choice }));
                    setError(null);
                  }}
                />
              </Section>

              {canSell ? (
                <Section title="Taking instead" hint="Scan or search, like a bill. Stock at your other outlets shows when it is short here.">
                  <NewItems
                    index={index}
                    cart={cart}
                    ctx={context}
                    onChange={changeCart}
                    onAdd={addNew}
                    onSetDiscount={setDiscount}
                    onBillDiscount={() => setDiscountOpen(true)}
                    lineExtra={lineExtra}
                  />
                </Section>
              ) : null}

              <div className="rounded-xl border bg-card p-3 lg:hidden">{summary}</div>
            </>
          )}
        </div>

        <aside aria-label="Total and confirm" className="hidden min-h-0 flex-col gap-3 overflow-y-auto rounded-xl border bg-muted/30 p-3 lg:flex">
          {bill ? (
            <>
              {summary}
              {viewError || error ? <ErrorLine text={viewError ?? error ?? ""} /> : null}
              <div className="mt-auto">{confirmButton()}</div>
            </>
          ) : (
            <div className="grid gap-2 p-2 text-sm text-muted-foreground">
              <ScanBarcode className="size-8" aria-hidden />
              <p className="font-medium text-foreground">Find the bill first</p>
              <p>Scan the bill&apos;s number, or type the customer&apos;s mobile number. Then tick what is coming back and scan what they take instead.</p>
              <p>One confirm makes the credit note and the new bill, and the credit note pays for the new items.</p>
            </div>
          )}
        </aside>
      </div>

      {bill ? (
        <div className="fixed inset-x-0 bottom-0 z-10 grid gap-2 border-t bg-background p-3 lg:hidden">
          {viewError || error ? <ErrorLine text={viewError ?? error ?? ""} /> : null}
          {confirmButton()}
        </div>
      ) : null}
      {approval.dialog}
      {cartSummary ? (
        <>
          <PaymentDialog
            open={payOpen}
            onOpenChange={(o) => {
              setPayOpen(o);
              if (!o) setPayError(null);
            }}
            onClosed={() => false}
            cart={cart}
            summary={cartSummary}
            settings={settings}
            posting={saving}
            error={payError}
            amountPaise={customerPays}
            description="The new items less the credit note. Split across modes, or take an old item or a bank offer."
            submitLabel="Confirm exchange"
            outletId={context.outletId}
            onConfirm={(c) => void confirm(c)}
          />
          <DiscountDialog
            open={discountOpen}
            onOpenChange={setDiscountOpen}
            cart={cart}
            summary={cartSummary}
            ctx={context}
            onApply={applyBillDiscount}
            onClosed={() => false}
          />
        </>
      ) : null}
      <SerialPickDialog
        product={serialFor}
        outletId={context.outletId}
        onSerial={addSerial}
        onOpenChange={(open) => !open && setSerialFor(null)}
        onClosed={() => false}
        taken={cart.lines.flatMap((l) => l.serials ?? [])}
      />
    </div>
  );
}

function modeName(mode: string): string {
  return mode === "store_credit" ? "credit note" : mode === "credit" ? "khata" : (GIVE_BACK_LABELS[mode as GiveBackWay] ?? mode);
}

function signed(paise: number): string {
  return paise < 0 ? `− ${formatINR(-paise)}` : `+ ${formatINR(paise)}`;
}

function Row({ label, value, muted }: { label: string; value: string; muted?: boolean }) {
  return (
    <div className={cn("flex justify-between gap-4", muted && "text-muted-foreground")}>
      <dt className={muted ? undefined : "text-muted-foreground"}>{label}</dt>
      <dd className="tabular">{value}</dd>
    </div>
  );
}

function ErrorLine({ text }: { text: string }) {
  return (
    <p className="flex items-start gap-2 text-sm text-destructive" role="alert">
      <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
      {text}
    </p>
  );
}

/** After the one confirm: what was made, and what to hand over. */
function Done({
  result,
  refundContext,
  printFormat,
  onAgain,
}: {
  result: ExchangeResult;
  refundContext: RefundFailedContext | null;
  printFormat: PrintFormat;
  onAgain: () => void;
}) {
  const money = result.refunds.filter((r) => r.mode !== "store_credit" && r.status === "paid");
  const moneyTotal = money.reduce((sum, r) => sum + r.amountPaise, 0);
  return (
    <div className="h-full overflow-y-auto">
      <div className="mx-auto grid max-w-xl gap-4 p-4">
        <div className="flex items-center gap-3">
          <CheckCircle2 className="size-8 shrink-0 text-emerald-600" aria-hidden />
          <div>
            <h1 className="text-lg font-semibold">{result.invoiceId ? "Exchange saved" : "Return saved"}</h1>
            {result.duplicate ? <p className="text-sm text-muted-foreground">This was already saved. Nothing was charged twice.</p> : null}
          </div>
        </div>

        {moneyTotal > 0 ? (
          <div className="rounded-xl bg-amber-50 px-4 py-3 text-amber-900">
            <p className="text-sm font-medium">Give back by {money.map((r) => GIVE_BACK_LABELS[r.mode as GiveBackWay] ?? r.mode).join(" + ")}</p>
            <p className="tabular text-3xl font-semibold">{formatINR(moneyTotal)}</p>
          </div>
        ) : result.customerPaysPaise > 0 ? (
          <div className="rounded-xl bg-primary/10 px-4 py-3">
            <p className="text-sm font-medium">Collected</p>
            <p className="tabular text-3xl font-semibold">{formatINR(result.customerPaysPaise)}</p>
          </div>
        ) : null}

        <dl className="grid gap-1.5 rounded-xl border bg-card p-4 text-sm">
          <Row label={`Credit note ${result.creditNoteNumber}`} value={formatINR(result.returnPaise)} />
          {result.setAgainstDuePaise > 0 ? <Row label="Taken off what they owed" value={formatINR(result.setAgainstDuePaise)} muted /> : null}
          {result.invoiceNumber ? <Row label={`New bill ${result.invoiceNumber}`} value={formatINR(result.newBillPaise)} /> : null}
          {result.appliedPaise > 0 ? <Row label={`Paid by credit note ${result.creditNoteNumber}`} value={formatINR(result.appliedPaise)} muted /> : null}
        </dl>
        {result.refunds.length > 0 ? (
          <div className="grid gap-1.5 rounded-xl border bg-card p-4">
            <h2 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">How the money goes back</h2>
            <RefundRows rows={result.refunds} context={refundContext} />
          </div>
        ) : null}
        {result.keptPaise > 0 ? (
          <p className="text-sm text-muted-foreground">
            Give the customer the credit note. At billing, choose &quot;Credit note&quot; and type <span className="font-medium text-foreground">{result.storeCreditCode}</span>.
          </p>
        ) : null}
        {result.warnings.map((w) => (
          <p key={w.code + w.message} className="text-sm text-amber-800">
            {w.message}
          </p>
        ))}

        <div className="grid gap-2 sm:grid-cols-2">
          {result.invoiceId ? (
            <Button variant="outline" size="lg" asChild>
              <a href={`/app/sales/${result.invoiceId}/print?format=${printFormat}`} target="_blank" rel="noopener">
                <Printer aria-hidden /> Print new bill
              </a>
            </Button>
          ) : null}
          <Button variant="outline" size="lg" asChild>
            <Link href={`/app/sales/credit-notes/${result.creditNoteId}`}>
              <FileText aria-hidden /> Credit note
            </Link>
          </Button>
          <Button size="lg" onClick={onAgain} autoFocus>
            <RotateCcw aria-hidden /> Next return or exchange
          </Button>
          <Button variant="outline" size="lg" asChild>
            <Link href="/app/pos">
              <ArrowLeft aria-hidden /> Back to billing
            </Link>
          </Button>
        </div>
      </div>
    </div>
  );
}
