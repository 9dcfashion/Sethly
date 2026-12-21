"use client";

import { useEffect, useState } from "react";
import Image from "next/image";
import { toDataURL } from "qrcode";
import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import { StoreCreditTender } from "@/components/exchange/store-credit-tender";
import { useOnline } from "@/components/settle/use-online";
import { MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { isValidMobile, upiPaymentUri } from "@/lib/gst";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { cashSettlement, checkPayments, type BuildSaleOptions, type CartSummary } from "@/lib/pos/cart";
import type { CartState, PaymentEntry, PosCustomer, PosSettings } from "@/lib/pos/types";
import type { PaymentMode } from "@/lib/types/db";
import { cn } from "@/lib/utils";
import { KhataCreditNote } from "@/components/khata/khata-credit-note";
import { Kbd } from "./shortcut-legend";
import { ExtraTenders } from "@/components/trade/extra-tenders";
import { cashLimitWarning } from "@/lib/trade/money";
import { PaymentWaiting } from "@/components/controls/payment-waiting";
import { CompositionSwitchInline } from "@/components/gst/composition-switch-inline";
import { ChargeToRoom, roomGuest } from "@/components/folio/charge-to-room";

const MODES: Array<{ mode: PaymentMode; label: string; reference?: string }> = [
  { mode: "cash", label: "Cash" },
  { mode: "upi", label: "UPI", reference: "UPI reference" },
  { mode: "card", label: "Card", reference: "Last 4 digits or slip number" },
  { mode: "bank_transfer", label: "Bank transfer", reference: "Transfer reference" },
  { mode: "credit", label: "Credit (pay later)" },
];

/** The row list plus "Credit note" (store credit), which has its own row below them. */
const ALL_MODES: Array<{ mode: PaymentMode; label: string }> = [...MODES, { mode: "store_credit", label: "Credit note" }];

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface PaymentConfirmation {
  payments: PaymentEntry[];
  options: BuildSaleOptions;
  /** Email typed in the dialog (saved on the bill when a receipt is requested). */
  email: string;
  changePaise: number;
  /**
   * Phone pay screen only: the customer to put on the bill as it is saved.
   * `record`: a saved customer found by mobile number (or just added). `phone`: the number only, on this bill.
   */
  customer?: CustomerChoice;
  /** "Charge to room" (lib/folio): the bill goes on this hotel guest's room, paid at check-out. */
  folio?: { folioId: string; roomNo: string; customer: PosCustomer };
}

export type CustomerChoice = { kind: "record"; record: PosCustomer } | { kind: "phone"; phone: string };

export interface PayError {
  code: string;
  message: string;
}

const blank = (): Record<PaymentMode, string> => ({
  cash: "", upi: "", card: "", bank_transfer: "", credit: "", advance: "", store_credit: "", exchange: "", finance: "", bank_offer: "", voucher: "", channel: "",
});

export function errorHelp(code: string): { hint: string; refresh?: boolean } {
  switch (code) {
    case "totals_mismatch":
      return { hint: "A price or tax rate may have changed since this screen was opened. Refresh the catalog, review the bill and try again.", refresh: true };
    case "price_override_denied":
      return { hint: "The price of an item may have changed since this screen was opened. Refresh the catalog and try again.", refresh: true };
    case "insufficient_stock":
      return { hint: "Reduce the quantity or remove the item, then try again.", refresh: true };
    case "discount_over_limit":
      return { hint: "Lower the discount, or ask someone with a higher limit to make this bill." };
    case "composition_limit":
      return { hint: "Nothing is lost: once the owner switches to regular GST, this same bill is saved as the first tax invoice." };
    case "series_missing":
      return { hint: "Bill numbers are not set up for this outlet. Ask the owner to add a series in Settings." };
    case "offline_unavailable":
      return { hint: "The bill is still on screen. Nothing was saved." };
    case "network":
      return { hint: "Nothing is lost. Press Enter to try again. The bill cannot be saved twice." };
    case "server_error":
    case "number_conflict":
      return { hint: "Nothing is lost. Try again. The bill cannot be saved twice." };
    default:
      return { hint: "Fix this and try again." };
  }
}

/** QR for the exact UPI amount. The box has a fixed size, so the dialog never jumps. `large` for the phone pay screen. */
export function UpiQr({ uri, large = false }: { uri: string | null; large?: boolean }) {
  const [qr, setQr] = useState<{ uri: string; dataUrl: string } | null>(null);

  useEffect(() => {
    if (!uri) return;
    let cancelled = false;
    toDataURL(uri, { margin: 1, width: 320, errorCorrectionLevel: "M" }).then(
      (dataUrl) => !cancelled && setQr({ uri, dataUrl }),
      () => undefined,
    );
    return () => {
      cancelled = true;
    };
  }, [uri]);

  const ready = uri && qr?.uri === uri ? qr.dataUrl : null;
  return (
    <div className={cn("flex shrink-0 items-center justify-center overflow-hidden rounded-lg border bg-white", large ? "size-60" : "size-40")}>
      {ready ? (
        <Image src={ready} alt="UPI QR code for the exact amount" width={large ? 240 : 160} height={large ? 240 : 160} unoptimized />
      ) : (
        <p className="px-3 text-center text-xs text-muted-foreground">{uri ? "Making the QR code…" : "Enter a UPI amount to show the QR code"}</p>
      )}
    </div>
  );
}

function PaymentForm({
  cart,
  summary,
  settings,
  posting,
  error,
  onConfirm,
  onCancel,
  onRefreshCatalog,
  amountPaise,
  submitLabel,
  outletId,
}: {
  cart: CartState;
  summary: CartSummary;
  settings: PosSettings;
  posting: boolean;
  error: PayError | null;
  onConfirm: (confirmation: PaymentConfirmation) => void;
  onCancel: () => void;
  onRefreshCatalog?: () => void;
  /** What to collect when it is not the bill total (an exchange: the bill less the credit note). */
  amountPaise?: number;
  submitLabel?: string;
  /** Wave 2: "UPI / card still waiting?" records the try (lib/controls). */
  outletId?: string;
}) {
  const total = amountPaise ?? summary.totals.totalPaise;
  const customer = cart.customer;
  const hasRecord = !!customer?.id;
  const phoneOk = hasRecord && isValidMobile(customer.phone);
  const alreadyOptedIn = !!customer?.whatsapp_opt_in;

  const [amounts, setAmounts] = useState<Record<PaymentMode, string>>(() => ({ ...blank(), cash: total > 0 ? paiseToRupees(total) : "" }));
  // True while Cash holds the amount filled in for the cashier (not one they typed): it then
  // shrinks to whatever the other modes leave, so "₹1,000 UPI, rest on credit" needs no clearing first.
  const [cashAuto, setCashAuto] = useState(total > 0);
  const [references, setReferences] = useState<Record<PaymentMode, string>>(blank);
  const [tendered, setTendered] = useState("");
  const [sendEmail, setSendEmail] = useState(false);
  const [email, setEmail] = useState(customer?.email ?? "");
  const [sendWhatsapp, setSendWhatsapp] = useState(false);
  const [consent, setConsent] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const online = useOnline();
  const [showCreditNote, setShowCreditNote] = useState(false);
  // Specialist trades (components/trade): old item, finance, bank offer, gift voucher.
  const [extras, setExtras] = useState<PaymentEntry[]>([]);
  const [extrasProblem, setExtrasProblem] = useState<string | null>(null);
  const extrasPaise = extras.reduce((sum, e) => sum + e.amountPaise, 0);

  const parsed = ALL_MODES.map(({ mode }) => {
    const text = amounts[mode].trim();
    const paise = text === "" ? 0 : rupeesToPaise(text);
    return { mode, paise, valid: paise !== null && paise >= 0 };
  });
  const invalidAmount = parsed.some((p) => !p.valid);
  const entries: PaymentEntry[] = [...parsed.map((p) => ({ mode: p.mode, amountPaise: p.paise ?? 0, reference: references[p.mode] })), ...extras];
  const check = checkPayments(total, entries, { hasCustomerRecord: hasRecord });
  const paiseOf = (mode: PaymentMode) => entries.find((e) => e.mode === mode)?.amountPaise ?? 0;

  const cashPaise = paiseOf("cash");
  const tenderedPaise = tendered.trim() === "" ? cashPaise : rupeesToPaise(tendered);
  const tenderedInvalid = tenderedPaise === null || tenderedPaise < 0;
  const settlement = cashSettlement(cashPaise, tenderedInvalid ? 0 : tenderedPaise);

  const upiPaise = paiseOf("upi");
  const upiUri =
    settings.upiId && upiPaise > 0 && !invalidAmount
      ? upiPaymentUri({ upiId: settings.upiId, payeeName: settings.businessName, amountPaise: upiPaise, note: "Bill payment" })
      : null;

  function setOnly(mode: PaymentMode) {
    const rest = total - extrasPaise;
    setAmounts({ ...blank(), [mode]: rest > 0 ? paiseToRupees(rest) : "" });
    setCashAuto(mode === "cash" && rest > 0);
    setTendered("");
    setFormError(null);
  }

  /** What "Balance" puts on a mode: what is left, plus the cash we filled in (it is not the cashier's). */
  const balanceFor = (mode: PaymentMode) => check.remainingPaise + (cashAuto && mode !== "cash" ? cashPaise : 0);

  function addBalance(mode: PaymentMode) {
    const rest = balanceFor(mode);
    if (rest <= 0) return;
    const fromCash = cashAuto && mode !== "cash" && cashPaise > 0;
    setAmounts({ ...amounts, ...(fromCash ? { cash: "" } : {}), [mode]: paiseToRupees(paiseOf(mode) + rest) });
    if (fromCash) setCashAuto(false);
    setFormError(null);
  }

  /** Put store credit on the bill; cash filled in for the cashier shrinks to what is left. */
  function putStoreCredit(code: string, amountPaise: number) {
    const next = { ...amounts, store_credit: paiseToRupees(amountPaise) };
    if (cashAuto) {
      const others = ALL_MODES.reduce((sum, m) => (m.mode === "cash" ? sum : sum + (rupeesToPaise(next[m.mode].trim() || "0") ?? 0)), extrasPaise);
      next.cash = total - others > 0 ? paiseToRupees(total - others) : "";
    }
    setAmounts(next);
    setReferences({ ...references, store_credit: code });
    setFormError(null);
  }

  function submit() {
    if (posting) return;
    if (invalidAmount) return setFormError("Enter valid payment amounts");
    if (paiseOf("store_credit") > 0 && !references.store_credit.trim()) return setFormError("Enter the credit note number");
    if (extrasProblem) return setFormError(extrasProblem);
    // Jewellers: s.269ST, no cash of ₹2 lakh or more for one sale.
    if (settings.trade?.tools.includes("jewellery") && cashLimitWarning(cashPaise)) return setFormError(cashLimitWarning(cashPaise));
    if (!check.ok) return setFormError(check.error);
    if (cashPaise > 0 && tenderedInvalid) return setFormError("Enter a valid cash amount received");
    if (cashPaise > 0 && settlement.shortPaise > 0) return setFormError(`Cash received is short by ${formatINR(settlement.shortPaise)}`);
    if (sendEmail && !EMAIL_PATTERN.test(email.trim())) return setFormError("Enter a valid email address to send the bill to");
    if (sendWhatsapp && !alreadyOptedIn && !consent) return setFormError("Tick the consent box to send the bill on WhatsApp");
    setFormError(null);
    onConfirm({
      payments: entries.filter((e) => e.amountPaise > 0),
      options: { notifyEmail: sendEmail, notifyWhatsapp: sendWhatsapp && phoneOk, whatsappOptIn: sendWhatsapp && !alreadyOptedIn && consent },
      email: sendEmail ? email.trim() : "",
      changePaise: cashPaise > 0 ? settlement.changePaise : 0,
    });
  }

  /** Two taps: "Charge to room", then the room. No money now; the guest pays at check-out. */
  const roomsOutletId = settings.roomsOutletId && online && amountPaise === undefined && total > 0 ? settings.roomsOutletId : null;
  function chargeToRoom(room: { folioId: string; roomNo: string; guestName: string; guestPhone: string | null; customerId: string }) {
    if (posting) return;
    setFormError(null);
    onConfirm({
      payments: [{ mode: "credit", amountPaise: total, reference: `Room ${room.roomNo}` }],
      options: { notifyEmail: false, notifyWhatsapp: false, whatsappOptIn: false },
      email: "",
      changePaise: 0,
      folio: { folioId: room.folioId, roomNo: room.roomNo, customer: roomGuest(room) },
    });
  }

  const help = error ? errorHelp(error.code) : null;
  const balanceText =
    check.remainingPaise === 0 ? "Fully covered" : check.remainingPaise > 0 ? `${formatINR(check.remainingPaise)} still to add` : `${formatINR(-check.remainingPaise)} too much`;

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <fieldset disabled={posting} className="grid gap-4">
        <div className="flex flex-wrap items-end justify-between gap-3 rounded-lg bg-muted/60 px-3 py-2.5">
          <div>
            <p className="text-xs text-muted-foreground">To collect</p>
            <p className="tabular text-3xl leading-tight font-semibold tracking-tight">{formatINR(total)}</p>
          </div>
          <div className="flex flex-wrap gap-1.5">
            <Button type="button" variant="outline" onClick={() => setOnly("cash")}>
              Exact cash
            </Button>
            <Button type="button" variant="outline" onClick={() => setOnly("upi")}>
              Full UPI
            </Button>
            <Button type="button" variant="outline" onClick={() => setOnly("card")}>
              Full card
            </Button>
            {hasRecord ? (
              <Button type="button" variant="outline" onClick={() => setOnly("credit")}>
                Full credit
              </Button>
            ) : null}
          </div>
        </div>

        {roomsOutletId ? <ChargeToRoom outletId={roomsOutletId} totalPaise={total} busy={posting} onPick={chargeToRoom} /> : null}

        <div className="grid gap-4 md:grid-cols-[minmax(0,1fr)_auto]">
          <div className="grid content-start gap-2">
            {MODES.map(({ mode, label, reference }) => {
              const disabled = mode === "credit" && !hasRecord;
              const row = parsed.find((p) => p.mode === mode);
              return (
                <div key={mode} className="grid grid-cols-[6.5rem_minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[7.5rem_8rem_minmax(0,1fr)_auto]">
                  <label htmlFor={`pos-pay-${mode}`} className={cn("text-sm font-medium", disabled && "text-muted-foreground")}>
                    {label}
                  </label>
                  <MoneyInput
                    id={`pos-pay-${mode}`}
                    disabled={disabled}
                    placeholder="0.00"
                    aria-invalid={row && !row.valid ? true : undefined}
                    value={amounts[mode]}
                    onFocus={(e) => e.target.select()}
                    onChange={(e) => {
                      const next = { ...amounts, [mode]: e.target.value };
                      if (mode === "cash") setCashAuto(false);
                      else if (cashAuto) {
                        const others = ALL_MODES.reduce((sum, m) => (m.mode === "cash" ? sum : sum + (rupeesToPaise(next[m.mode].trim() || "0") ?? 0)), extrasPaise);
                        next.cash = total - others > 0 ? paiseToRupees(total - others) : "";
                      }
                      setAmounts(next);
                      setFormError(null);
                    }}
                    className="h-9 text-right"
                  />
                  <div className="col-span-3 col-start-1 row-start-2 sm:col-span-1 sm:col-start-3 sm:row-start-1">
                    {reference ? (
                      <Input
                        aria-label={`${label}: ${reference}`}
                        placeholder={`${reference} (optional)`}
                        maxLength={100}
                        value={references[mode]}
                        onChange={(e) => setReferences({ ...references, [mode]: e.target.value })}
                        className={cn("h-9", paiseOf(mode) > 0 ? "" : "hidden sm:invisible sm:block")}
                        tabIndex={paiseOf(mode) > 0 ? 0 : -1}
                      />
                    ) : disabled ? (
                      <p className="text-xs text-muted-foreground">Add a saved customer to give credit.</p>
                    ) : mode === "credit" ? (
                      <p className="truncate text-xs text-muted-foreground">Due from {customer?.name || "the customer"}</p>
                    ) : null}
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    tabIndex={-1}
                    disabled={disabled || balanceFor(mode) <= 0}
                    onClick={() => addBalance(mode)}
                    aria-label={`Put the remaining amount on ${label}`}
                    className="col-start-3 row-start-1 sm:col-start-4"
                  >
                    Balance
                  </Button>
                </div>
              );
            })}
            {showCreditNote || paiseOf("store_credit") > 0 ? (
              <div className="grid grid-cols-[6.5rem_minmax(0,1fr)_auto] items-start gap-2 sm:grid-cols-[7.5rem_8rem_minmax(0,1fr)_auto]">
                <label htmlFor="pos-pay-store_credit" className="pt-2 text-sm font-medium">
                  Credit note
                </label>
                <MoneyInput
                  id="pos-pay-store_credit"
                  disabled={!online}
                  placeholder="0.00"
                  value={amounts.store_credit}
                  onFocus={(e) => e.target.select()}
                  onChange={(e) => {
                    const next = { ...amounts, store_credit: e.target.value };
                    if (cashAuto) {
                      const others = ALL_MODES.reduce((sum, m) => (m.mode === "cash" ? sum : sum + (rupeesToPaise(next[m.mode].trim() || "0") ?? 0)), extrasPaise);
                      next.cash = total - others > 0 ? paiseToRupees(total - others) : "";
                    }
                    setAmounts(next);
                    setFormError(null);
                  }}
                  className="h-9 text-right"
                />
                <div className="col-span-3 col-start-1 row-start-2 sm:col-span-1 sm:col-start-3 sm:row-start-1">
                  <StoreCreditTender
                    code={references.store_credit}
                    onCode={(code) => setReferences({ ...references, store_credit: code })}
                    onUse={putStoreCredit}
                    customerId={customer?.id || null}
                    phone={customer?.phone || null}
                    online={online}
                    stillToPayPaise={balanceFor("store_credit") + paiseOf("store_credit")}
                  />
                </div>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  tabIndex={-1}
                  disabled={!online || balanceFor("store_credit") <= 0}
                  onClick={() => addBalance("store_credit")}
                  aria-label="Put the remaining amount on the credit note"
                  className="col-start-3 row-start-1 sm:col-start-4"
                >
                  Balance
                </Button>
              </div>
            ) : (
              <Button type="button" variant="link" size="sm" className="justify-self-start px-0" onClick={() => setShowCreditNote(true)}>
                Pay with a credit note (store credit)
              </Button>
            )}
            {settings.trade ? (
              <ExtraTenders
                trade={settings.trade}
                defaultHsn={mainHsn(cart)}
                remainingPaise={check.remainingPaise + (cashAuto ? cashPaise : 0)}
                onChange={(next, problem) => {
                  setExtras(next);
                  setExtrasProblem(problem);
                  setFormError(null);
                  if (cashAuto) {
                    const others = ALL_MODES.reduce((sum, m) => (m.mode === "cash" ? sum : sum + (rupeesToPaise(amounts[m.mode].trim() || "0") ?? 0)), 0);
                    const rest = total - others - next.reduce((sum, e) => sum + e.amountPaise, 0);
                    setAmounts({ ...amounts, cash: rest > 0 ? paiseToRupees(rest) : "" });
                  }
                }}
              />
            ) : null}
            <p
              className={cn("tabular h-5 text-right text-sm font-medium", check.remainingPaise === 0 ? "text-emerald-700" : "text-destructive")}
              aria-live="polite"
            >
              {balanceText}
            </p>
            {hasRecord && paiseOf("credit") > 0 ? <KhataCreditNote customerId={customer?.id} creditPaise={paiseOf("credit")} /> : null}
          </div>

          <div className="flex flex-row gap-3 md:w-40 md:flex-col">
            {settings.upiId ? <UpiQr uri={upiUri} /> : null}
            {outletId && online && (upiPaise > 0 || paiseOf("card") > 0) ? (
              <PaymentWaiting
                outletId={outletId}
                clientRef={cart.clientUuid}
                tries={[
                  ...(upiPaise > 0 ? [{ mode: "upi" as const, amountPaise: upiPaise }] : []),
                  ...(paiseOf("card") > 0 ? [{ mode: "card" as const, amountPaise: paiseOf("card") }] : []),
                ]}
              />
            ) : null}
            <div className="grid min-w-0 flex-1 content-start gap-1.5">
              <label htmlFor="pos-tendered" className="text-sm font-medium">
                Cash received
              </label>
              <MoneyInput
                id="pos-tendered"
                autoFocus
                disabled={cashPaise <= 0}
                placeholder={cashPaise > 0 ? paiseToRupees(cashPaise) : "0.00"}
                aria-invalid={cashPaise > 0 && (tenderedInvalid || settlement.shortPaise > 0) ? true : undefined}
                value={tendered}
                onFocus={(e) => e.target.select()}
                onChange={(e) => {
                  setTendered(e.target.value);
                  setFormError(null);
                }}
                className="h-9 text-right"
              />
              <p className="text-xs text-muted-foreground">Change to give back</p>
              <p className={cn("tabular text-2xl leading-none font-semibold", settlement.shortPaise > 0 && cashPaise > 0 && "text-destructive")} aria-live="polite">
                {cashPaise > 0 && settlement.shortPaise > 0 ? `Short ${formatINR(settlement.shortPaise)}` : formatINR(cashPaise > 0 ? settlement.changePaise : 0)}
              </p>
            </div>
          </div>
        </div>

        {settings.emailReceiptsEnabled || settings.whatsappReceiptsEnabled ? (
          <div className="grid gap-2 rounded-lg border bg-card p-3">
            <p className="text-xs font-medium text-muted-foreground">Send the bill</p>
            {settings.whatsappReceiptsEnabled ? (
              <div className="grid gap-1.5">
                <label className={cn("flex items-center gap-2 text-sm", !phoneOk && "text-muted-foreground")}>
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--primary)]"
                    disabled={!phoneOk}
                    checked={sendWhatsapp && phoneOk}
                    onChange={(e) => {
                      setSendWhatsapp(e.target.checked);
                      setFormError(null);
                    }}
                  />
                  Send on WhatsApp
                  {!phoneOk ? <span className="text-xs">(needs a saved customer with a mobile number)</span> : null}
                </label>
                {phoneOk && !alreadyOptedIn && sendWhatsapp ? (
                  <label className="ml-6 flex items-center gap-2 text-sm">
                    <input
                      type="checkbox"
                      className="size-4 accent-[var(--primary)]"
                      checked={consent}
                      onChange={(e) => {
                        setConsent(e.target.checked);
                        setFormError(null);
                      }}
                    />
                    Customer agrees to receive bills on WhatsApp
                  </label>
                ) : null}
              </div>
            ) : null}
            {settings.emailReceiptsEnabled ? (
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex shrink-0 items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-[var(--primary)]"
                    checked={sendEmail}
                    onChange={(e) => {
                      setSendEmail(e.target.checked);
                      setFormError(null);
                    }}
                  />
                  Send by email
                </label>
                <Input
                  type="email"
                  inputMode="email"
                  aria-label="Email address for the bill"
                  placeholder="customer@example.com"
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value);
                    setSendEmail(e.target.value.trim() !== "");
                    setFormError(null);
                  }}
                  className="h-8 min-w-0 flex-1"
                />
              </div>
            ) : null}
          </div>
        ) : null}
      </fieldset>

      {/* Fixed-height message area: errors never push the buttons around. */}
      <div className="mt-3 min-h-14" aria-live="assertive">
        {formError ? (
          <p className="flex items-start gap-2 text-sm text-destructive" role="alert">
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {formError}
          </p>
        ) : error && help ? (
          <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-2.5 text-sm" role="alert">
            <AlertCircle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />
            <div className="min-w-0 flex-1">
              <p className="font-medium text-destructive">{error.message}</p>
              <p className="text-muted-foreground">{help.hint}</p>
              {error.code === "composition_limit" ? <CompositionSwitchInline canSwitch={!!settings.canSwitchScheme} taxOn={summary.chargeTax} onReady={submit} /> : null}
            </div>
            {help.refresh && onRefreshCatalog ? (
              <Button type="button" variant="outline" size="sm" onClick={onRefreshCatalog} disabled={posting}>
                <RefreshCw aria-hidden /> Refresh catalog
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      <div className="mt-1 flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" size="lg" className="h-11" onClick={onCancel} disabled={posting}>
          Back to bill
        </Button>
        <Button type="submit" size="lg" className="h-11 min-w-44 text-base" disabled={posting} aria-busy={posting}>
          {posting ? <Loader2 className="animate-spin" aria-hidden /> : null}
          {posting ? "Saving the bill…" : error ? "Try again" : (submitLabel ?? "Save bill")}
          {!posting ? <Kbd>Enter</Kbd> : null}
        </Button>
      </div>
    </form>
  );
}

/** Take payment (F9): split modes, cash change, UPI QR, credit and receipt options. */
export function PaymentDialog({
  open,
  onOpenChange,
  onClosed,
  ...form
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** After closing. Return false to let focus go back to the button that opened it (phones). */
  onClosed: () => boolean | void;
  cart: CartState;
  summary: CartSummary;
  settings: PosSettings;
  posting: boolean;
  error: PayError | null;
  onConfirm: (confirmation: PaymentConfirmation) => void;
  onRefreshCatalog?: () => void;
  amountPaise?: number;
  submitLabel?: string;
  description?: string;
  outletId?: string;
}) {
  const { description, ...formProps } = form;
  return (
    <Dialog open={open} onOpenChange={(next) => (form.posting ? undefined : onOpenChange(next))}>
      <DialogContent
        showCloseButton={!form.posting}
        className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-2xl"
        onCloseAutoFocus={(e) => {
          if (onClosed() !== false) e.preventDefault();
        }}
        onInteractOutside={(e) => e.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle>Take payment</DialogTitle>
          <DialogDescription>{description ?? "Split across modes if needed. The amounts must add up to the bill total."}</DialogDescription>
        </DialogHeader>
        {open ? <PaymentForm {...formProps} onCancel={() => onOpenChange(false)} /> : null}
      </DialogContent>
    </Dialog>
  );
}

/** HSN of the bill's biggest line: an old TV taken against a new TV is the same kind of goods. */
function mainHsn(cart: CartState): string | null {
  let best: { hsn: string; value: number } | null = null;
  for (const l of cart.lines) {
    const value = l.unitPricePaise * Number(l.quantity);
    if (l.hsnCode && (!best || value > best.value)) best = { hsn: l.hsnCode, value };
  }
  return best?.hsn ?? null;
}
