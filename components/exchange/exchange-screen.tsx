"use client";

import { useMemo, useState, useTransition } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, CheckCircle2, FileText, Loader2, Printer, RotateCcw, ScanBarcode, ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { GrantedApproval } from "@/lib/approvals/types";
import { loadReturnBillAction, postExchangeAction } from "@/lib/exchange/actions";
import { buildExchangeInput, cartForBill, exchangeView, type ExchangeView, type GiveBackMode, type PayMode, type ReturnChoice } from "@/lib/exchange/build";
import { remainingQuantity, windowWarning } from "@/lib/exchange/math";
import type { ExchangeResult, FoundBill, ReturnBill } from "@/lib/exchange/types";
import { formatDate } from "@/lib/dates";
import { formatMobile } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { emptyCart } from "@/lib/pos/cart";
import { buildCatalogIndex } from "@/lib/pos/search";
import type { CartState, CatalogProduct, PosContext } from "@/lib/pos/types";
import { newClientUuid } from "@/lib/pos/uuid";
import type { PrintFormat } from "@/lib/types/db";
import { cn } from "@/lib/utils";
import { BillFinder } from "./bill-finder";
import { ChoiceChips } from "./choice-chips";
import { NewItems } from "./new-items";
import { ReturnLines } from "./return-lines";

const MODE_LABELS: Record<string, string> = { cash: "Cash", upi: "UPI", card: "Card", credit: "Khata", bank_transfer: "Bank transfer" };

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

export function ExchangeScreen({
  catalog,
  context,
  recentBills,
  initialBill,
  canSell,
  canOverrideWindow,
  printFormat,
}: {
  catalog: CatalogProduct[];
  context: PosContext;
  recentBills: FoundBill[];
  initialBill: ReturnBill | null;
  /** May bill new items (sales.create + products.view). */
  canSell: boolean;
  /** May take a return after the return window (sales.return_override). */
  canOverrideWindow: boolean;
  printFormat: PrintFormat;
}) {
  const index = useMemo(() => buildCatalogIndex(catalog), [catalog]);
  const [clientUuid, setClientUuid] = useState(newClientUuid);
  const [bill, setBill] = useState<ReturnBill | null>(initialBill);
  const [choices, setChoices] = useState<Record<string, ReturnChoice | undefined>>(() => (initialBill ? startingChoices(initialBill) : {}));
  const [cart, setCart] = useState<CartState>(() => (initialBill ? cartForBill(emptyCart(clientUuid), initialBill) : emptyCart(clientUuid)));
  const [payMode, setPayMode] = useState<PayMode>("cash");
  const [giveBack, setGiveBack] = useState<GiveBackMode>("cash");
  const [overrideReason, setOverrideReason] = useState("");
  // A manager's PIN for a bill past the return window (cashiers without sales.return_override).
  const [granted, setGranted] = useState<GrantedApproval | null>(null);
  const approval = useApproval();
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExchangeResult | null>(null);
  const [opening, setOpening] = useState<string | null>(null);
  const [saving, startSaving] = useTransition();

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
        setOverrideReason("");
        setGranted(null);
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
    setPayMode("cash");
    setGiveBack("cash");
    setOverrideReason("");
    setGranted(null);
    setError(null);
    setResult(null);
  }

  if (result) return <Done result={result} printFormat={printFormat} onAgain={startOver} />;

  let view: ExchangeView | null = null;
  let viewError: string | null = null;
  if (bill) {
    try {
      view = exchangeView({ bill, choices, cart, ctx: context, giveBack });
    } catch (e) {
      viewError = e instanceof Error ? e.message : "Check the quantities";
    }
  }
  const warning = bill ? windowWarning(bill.daysSinceSale, bill.windowDays) : null;
  // Past the window a reason is needed; a cashier's confirm then asks a manager for their PIN.
  const blockedByWindow = !!warning && overrideReason.trim().length < 3;
  const needsManager = !!warning && !canOverrideWindow && !granted;
  // A ticked line whose quantity is still being typed must not be dropped silently.
  const typingQty = Object.values(choices).some((c) => !!c && !(/^\d+(\.\d{1,3})?$/.test(c.quantity.trim()) && Number(c.quantity) > 0));
  const canConfirm = !!bill && !!view && view.returning > 0 && !typingQty && !blockedByWindow && !saving;
  const customerOnBill = !!cart.customer?.id;

  async function confirm() {
    if (!bill || saving) return;
    let approvalId = granted?.id ?? null;
    if (warning && !canOverrideWindow && !approvalId) {
      const ok = await approval.request("return_override", {
        outletId: context.outletId,
        reason: overrideReason.trim(),
        documentType: "bill",
        documentId: bill.id,
        documentLabel: bill.invoiceNumber,
        summary: `Take back items on bill ${bill.invoiceNumber}. ${warning}`,
      });
      if (!ok) return;
      setGranted(ok);
      approvalId = ok.id;
    }
    const built = buildExchangeInput({
      clientUuid,
      bill,
      choices,
      cart: { ...cart, clientUuid },
      ctx: context,
      giveBack,
      pay: { mode: payMode },
      overrideReason: warning ? overrideReason : undefined,
    });
    if (!built.ok) return setError(built.error);
    setError(null);
    const input = approvalId ? { ...built.input, approval_id: approvalId } : built.input;
    startSaving(async () => {
      try {
        const r = await postExchangeAction(input);
        if (r.ok) setResult(r.data);
        else {
          setError(r.error);
          // An approval that ran out or was used: the next confirm asks the manager again.
          if (/approv/i.test(r.error)) setGranted(null);
        }
      } catch {
        setError("Could not reach the server. Nothing is lost: press Confirm again. It cannot be saved twice.");
      }
    });
  }

  const net = view?.settlement;
  const headline = !view || view.returning === 0
    ? { label: "Tick what is coming back", amount: null as number | null, tone: "muted" as const }
    : net && net.customerPaysPaise > 0
      ? { label: "Customer pays", amount: net.customerPaysPaise, tone: "pay" as const }
      : net && (net.giveBackPaise > 0 || net.keptPaise > 0)
        ? { label: net.keptPaise > 0 ? "Kept as store credit" : "Give back", amount: net.giveBackPaise + net.keptPaise, tone: "back" as const }
        : { label: "Even exchange: nothing to pay", amount: 0, tone: "even" as const };
  const confirmLabel = saving
    ? "Saving…"
    : needsManager && view && view.returning > 0
      ? "Ask manager and confirm"
    : !view || view.returning === 0
      ? "Confirm"
      : view.newItems > 0
        ? `Confirm exchange${headline.amount ? ` · ${formatINR(headline.amount)}` : ""}`
        : `Confirm return${headline.amount ? ` · ${formatINR(headline.amount)}` : ""}`;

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
      </div>

      {net && net.customerPaysPaise > 0 ? (
        <ChoiceChips
          label="How the customer pays"
          value={payMode}
          onChange={(v) => v && setPayMode(v)}
          options={[
            { value: "cash", label: "Cash" },
            { value: "upi", label: "UPI" },
            { value: "card", label: "Card" },
            { value: "credit", label: "Khata", disabled: !customerOnBill, title: customerOnBill ? undefined : "Only for a saved customer" },
          ]}
        />
      ) : null}
      {net && net.giveBackPaise + net.keptPaise > 0 ? (
        <div className="grid gap-1.5">
          <ChoiceChips
            label="How the money goes back"
            value={giveBack}
            onChange={(v) => v && setGiveBack(v)}
            options={[
              { value: "cash", label: "Cash" },
              { value: "upi", label: "UPI" },
              // Back to the card it was paid with (a card refund); the database already takes it.
              { value: "card", label: "Card" },
              { value: "store_credit", label: "Keep as store credit" },
            ]}
          />
          {giveBack === "store_credit" ? (
            <p className="text-xs text-muted-foreground">
              The credit note number becomes the code. The customer can use it on any later bill, in part or in full.
            </p>
          ) : null}
        </div>
      ) : null}

      {warning ? (
        <div className="grid gap-2 rounded-xl border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900" role="alert">
          <p className="flex items-start gap-2 font-medium">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {warning}
          </p>
          <Input
            aria-label="Why this return is accepted after the return window"
            placeholder="Why you are accepting it (saved in the log)"
            value={overrideReason}
            maxLength={200}
            onChange={(e) => setOverrideReason(e.target.value)}
            className="bg-background"
          />
          {canOverrideWindow ? null : granted ? (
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
                <Section title="Taking instead" hint="Scan or search, like a bill. Leave empty for a plain return.">
                  <NewItems
                    index={index}
                    cart={cart}
                    ctx={context}
                    onChange={(next) => {
                      setCart(next);
                      setError(null);
                    }}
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
    </div>
  );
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
function Done({ result, printFormat, onAgain }: { result: ExchangeResult; printFormat: PrintFormat; onAgain: () => void }) {
  const refundLabel = result.refundMode ? MODE_LABELS[result.refundMode] ?? result.refundMode : "";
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

        {result.refundPaise > 0 ? (
          <div className="rounded-xl bg-amber-50 px-4 py-3 text-amber-900">
            <p className="text-sm font-medium">Give back by {refundLabel === "UPI" ? refundLabel : refundLabel.toLowerCase()}</p>
            <p className="tabular text-3xl font-semibold">{formatINR(result.refundPaise)}</p>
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
          {result.keptPaise > 0 ? (
            <Row label={`Store credit kept on ${result.storeCreditCode ?? result.creditNoteNumber}`} value={formatINR(result.keptPaise)} />
          ) : null}
        </dl>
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
