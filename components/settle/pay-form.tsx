"use client";

import { useState } from "react";
import { AlertCircle, Banknote, BookUser, CreditCard, Loader2, Smartphone, SplitSquareHorizontal, WifiOff } from "lucide-react";
import { PaymentWaiting } from "@/components/controls/payment-waiting";
import { UpiQr } from "@/components/pos/payment-dialog";
import { CompanyBillFields, companyInput, companyProblem, emptyCompany, type CompanyDraft } from "@/components/table-bills/company-bill-fields";
import { TipFields, emptyTip, tipInput, tipPaise, type TipDraft } from "@/components/table-bills/tip-fields";
import { MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { isValidMobile, normaliseMobile, upiPaymentUri } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { shortINR } from "@/lib/pos/quick-bill";
import { settleOrderBillAction, settleOrderToRoomAction } from "@/lib/settle/actions";
import { ChargeToRoom } from "@/components/folio/charge-to-room";
import {
  REFERENCE_HINTS,
  SETTLE_MODES,
  SETTLE_MODE_LABELS,
  cashSuggestions,
  chooseMethod,
  emptyDraft,
  fillBalance,
  planPayments,
  restFor,
  rupeesInput,
  typeSplitAmount,
  type PayMethod,
  type PaymentDraft,
  type SettleMode,
} from "@/lib/settle/payments";
import type { SettleResult } from "@/lib/settle/sale";
import type { SettleOrderBillInput } from "@/lib/settle/schema";
import { defaultTipMode } from "@/lib/table-bills/tips";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { KhataCreditNote } from "@/components/khata/khata-credit-note";
import type { SettlePerms, SettleSettings } from "./types";

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const METHODS: Array<{ method: PayMethod; label: string; icon: typeof Banknote }> = [
  { method: "cash", label: "Cash", icon: Banknote },
  { method: "upi", label: "UPI", icon: Smartphone },
  { method: "card", label: "Card", icon: CreditCard },
  { method: "credit", label: "Tab", icon: BookUser },
  { method: "split", label: "Split", icon: SplitSquareHorizontal },
];

/** The 10 digits of an Indian mobile, from whatever was typed or pasted. */
function mobileDigits(text: string | null | undefined): string {
  const e164 = normaliseMobile(text);
  if (e164) return e164.slice(3);
  return (text ?? "").replace(/\D/g, "").slice(0, 10);
}

export interface PayFormDefaults {
  name: string;
  phone: string;
  email: string;
  /** The saved guest already gets bills on WhatsApp. */
  whatsappOptIn: boolean;
  /** The saved guest already gets offers on WhatsApp. */
  marketingOptIn: boolean;
}

function CheckRow({
  checked,
  onChange,
  disabled,
  children,
  hint,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  children: React.ReactNode;
  hint?: React.ReactNode;
}) {
  return (
    <label className={cn("flex min-h-11 cursor-pointer items-start gap-3 py-1.5", disabled && "cursor-not-allowed opacity-60")}>
      <input
        type="checkbox"
        className="mt-0.5 size-5 shrink-0 accent-[var(--primary)]"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      <span className="min-w-0">
        <span className="block text-sm font-medium">{children}</span>
        {hint ? <span className="block text-xs text-muted-foreground">{hint}</span> : null}
      </span>
    </label>
  );
}

/**
 * Guest details, how the guest pays, and the Pay button for one bill. The
 * server prices the bill again and refuses it when the total changed, so the
 * cashier never charges a different amount from the one on screen.
 */
export function PayForm({
  orderId,
  billNo,
  totalPaise,
  advancePaise = 0,
  upiNote,
  defaults,
  defaultMethod = "cash",
  settings,
  perms,
  online,
  blockedReason,
  onPaid,
  companyBill = false,
  sellerState = null,
  tips = false,
  tipWaiters,
  outletId = null,
  couponCode = null,
}: {
  orderId: string;
  billNo: number;
  /** What the guest pays now (the bill total less any advance). */
  totalPaise: number;
  /** Advance taken off the bill (a booking's advance); the bill total is totalPaise + advancePaise. */
  advancePaise?: number;
  /** Shown in the guest's UPI app ("Order 12"). */
  upiNote: string;
  defaults: PayFormDefaults;
  /** How the guest pays when the form opens (UPI once the guest says they paid by UPI). */
  defaultMethod?: PayMethod;
  settings: SettleSettings;
  perms: SettlePerms;
  online: boolean;
  /** Why this user cannot take this payment at all (a discount above their limit), or null. */
  blockedReason: string | null;
  onPaid: (result: SettleResult, changePaise: number) => void;
  /** Offer "GST bill for a company" (a GST-registered seller). */
  companyBill?: boolean;
  /** The outlet's state code (explains the tax on another state's GSTIN). */
  sellerState?: string | null;
  /** Offer an optional tip, kept off the bill. */
  tips?: boolean;
  /** Café: the waiters of this bill and what each served (the tip is split by it). */
  tipWaiters?: Array<{ name: string; valuePaise: number }>;
  /** The order's outlet: offers "UPI slow? Mark waiting" (D01 late UPI) when set. */
  outletId?: string | null;
  /** Wave 3: the coupon applied on this bill (its amount is already in totalPaise). */
  couponCode?: string | null;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [draft, setDraft] = useState<PaymentDraft>(() => emptyDraft(defaultMethod));
  const [phone, setPhone] = useState(defaults.phone);
  const [name, setName] = useState(defaults.name);
  const [email, setEmail] = useState(defaults.email);
  const [sendWhatsapp, setSendWhatsapp] = useState(defaults.whatsappOptIn && isValidMobile(defaults.phone) && settings.whatsappEnabled);
  const [offers, setOffers] = useState(false);
  const [sendEmail, setSendEmail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [company, setCompany] = useState<CompanyDraft>(emptyCompany);
  const [tip, setTip] = useState<TipDraft>(emptyTip);

  const total = totalPaise;
  const nothingToPay = total <= 0;
  const phoneValid = isValidMobile(phone);
  const phoneTyped = phone.trim() !== "";
  // A tab needs the guest's name and mobile, or a company bill (the company's record takes the tab).
  const tabAllowed = (phoneValid && name.trim() !== "") || (company.on && !companyProblem(company));
  const plan = planPayments(total, draft, { tabAllowed });
  // A tip is paid the way the bill is (the card machine for a card bill) unless the cashier picks another way.
  const tipMode = defaultTipMode(plan.payments);
  const tipAmount = tipPaise(tip);
  const tipCash = tipAmount > 0 && (tip.mode ?? tipMode) === "cash" ? tipAmount : 0;
  const changeAfterTip = Math.max(plan.changePaise - tipCash, 0);
  const method = draft.method;
  // WhatsApp needs a valid number: a ticked box simply does nothing without one.
  const wantWhatsapp = sendWhatsapp && phoneValid && settings.whatsappEnabled;
  const wantOffers = offers && phoneValid && perms.manageGuests && !defaults.marketingOptIn;
  const wantEmail = sendEmail && settings.emailEnabled;

  function update(next: PaymentDraft) {
    setDraft(next);
    setError(null);
  }

  const amountOf = (mode: SettleMode) => plan.payments.find((p) => p.mode === mode)?.amount_paise ?? 0;
  const upiPaise = method === "split" ? amountOf("upi") : method === "upi" ? total : 0;
  const cardPaise = method === "split" ? amountOf("card") : method === "card" ? total : 0;
  const upiUri =
    settings.upiId && upiPaise > 0
      ? upiPaymentUri({ upiId: settings.upiId, payeeName: settings.businessName, amountPaise: upiPaise, note: upiNote })
      : null;
  const showCash = method === "cash" || (method === "split" && plan.cashPaise > 0);

  function submit() {
    if (pending) return;
    if (!online) return setError("You are offline. Connect to the internet to take payment.");
    if (blockedReason) return setError(blockedReason);
    if (phoneTyped && !phoneValid) return setError("Enter a valid 10-digit mobile number, or leave it blank");
    if (wantEmail && !EMAIL_PATTERN.test(email.trim())) return setError("Enter a valid email address to send the bill to");
    const companyError = companyProblem(company);
    if (companyError) return setError(companyError);
    if (!plan.ok) return setError(plan.error);
    setError(null);

    const input: SettleOrderBillInput = {
      order_id: orderId,
      bill_no: billNo,
      expected_total_paise: Math.max(total, 0) + advancePaise,
      payments: plan.payments,
      advance_paise: advancePaise,
      customer: { name: name.trim() || null, phone: phoneValid ? phone : null },
      email: wantEmail ? email.trim() : null,
      notify: { whatsapp: wantWhatsapp, email: wantEmail },
      whatsapp_opt_in: wantWhatsapp,
      marketing_opt_in: wantOffers,
      company: companyInput(company),
      tip: tips ? tipInput(tip, tipMode) : null,
      ...(couponCode ? { coupon_code: couponCode } : {}),
    };
    const change = changeAfterTip;
    run(() => settleOrderBillAction(input), {
      silentError: true,
      onSuccess: (result) => onPaid(result, change),
      onError: (message) => {
        setError(message);
        // The bill may have changed (or been paid) on another device: show it as it is now.
        router.refresh();
      },
    });
  }

  /** Room service at a hotel (lib/folio): two taps, no money now; paid at the guest's check-out. */
  const roomsOutletId = settings.roomsOutletId && online && !nothingToPay && advancePaise === 0 ? settings.roomsOutletId : null;
  function chargeToRoom(folioId: string) {
    if (pending) return;
    if (blockedReason) return setError(blockedReason);
    setError(null);
    run(() => settleOrderToRoomAction({ order_id: orderId, bill_no: billNo, expected_total_paise: total, folio_id: folioId }), {
      silentError: true,
      onSuccess: (result) => onPaid(result, 0),
      onError: (message) => {
        setError(message);
        router.refresh();
      },
    });
  }

  const payLabel = nothingToPay
    ? "Close bill · nothing to pay"
    : method === "cash"
      ? `Cash received · ${formatINR(total)}`
      : method === "upi"
        ? `UPI received · ${formatINR(total)}`
        : method === "card"
          ? `Card paid · ${formatINR(total)}`
          : method === "credit"
            ? `Put ${formatINR(total)} on tab`
            : `Take ${formatINR(total)}`;
  const tipNote = tipAmount > 0 && !nothingToPay ? ` + ${formatINR(tipAmount)} tip` : "";

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="grid gap-4"
    >
      <fieldset disabled={pending} className="grid gap-4">
        {/* ── Guest ─────────────────────────────────────────────── */}
        <section className="rounded-xl border bg-card p-4" aria-labelledby="settle-guest">
          <h2 id="settle-guest" className="mb-3 text-sm font-semibold">
            Guest <span className="font-normal text-muted-foreground">(optional)</span>
          </h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <label htmlFor="settle-phone" className="text-sm font-medium">
                Mobile number
              </label>
              <div className="relative">
                <span className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-sm text-muted-foreground">+91</span>
                <Input
                  id="settle-phone"
                  type="tel"
                  inputMode="numeric"
                  autoComplete="off"
                  placeholder="98765 43210"
                  className="tabular h-11 pl-11"
                  value={phone}
                  aria-invalid={phoneTyped && !phoneValid ? true : undefined}
                  onChange={(e) => {
                    setPhone(mobileDigits(e.target.value));
                    setError(null);
                  }}
                />
              </div>
              {phoneTyped && !phoneValid ? <p className="text-xs text-destructive">Enter a 10-digit mobile number</p> : null}
            </div>
            <div className="grid gap-1.5">
              <label htmlFor="settle-name" className="text-sm font-medium">
                Name
              </label>
              <Input
                id="settle-name"
                autoComplete="off"
                maxLength={100}
                placeholder="Guest's name"
                className="h-11"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setError(null);
                }}
              />
            </div>
          </div>

          {companyBill ? (
            <CompanyBillFields
              value={company}
              onChange={(next) => {
                setCompany(next);
                setError(null);
              }}
              sellerState={sellerState}
            />
          ) : null}

          <div className="mt-2 grid">
            {settings.whatsappEnabled ? (
              <CheckRow
                checked={sendWhatsapp && phoneValid}
                onChange={(v) => {
                  setSendWhatsapp(v);
                  setError(null);
                }}
                disabled={!phoneValid}
                hint={
                  !phoneValid
                    ? "Enter the mobile number first."
                    : defaults.whatsappOptIn
                      ? "The guest already gets bills on WhatsApp."
                      : "Ask the guest first. Ticking this records their yes."
                }
              >
                Send bill on WhatsApp
              </CheckRow>
            ) : null}
            {perms.manageGuests ? (
              defaults.marketingOptIn ? (
                <p className="py-1.5 text-sm text-muted-foreground">This guest gets offers on WhatsApp.</p>
              ) : (
                <CheckRow
                  checked={offers && phoneValid}
                  onChange={(v) => {
                    setOffers(v);
                    setError(null);
                  }}
                  disabled={!phoneValid}
                  hint="Only if the guest says yes. Every offer has a way to stop them."
                >
                  Send offers on WhatsApp
                </CheckRow>
              )
            ) : null}
            {settings.emailEnabled ? (
              <>
                <CheckRow
                  checked={sendEmail}
                  onChange={(v) => {
                    setSendEmail(v);
                    setError(null);
                  }}
                >
                  Email the bill
                </CheckRow>
                {sendEmail ? (
                  <Input
                    type="email"
                    inputMode="email"
                    autoComplete="off"
                    aria-label="Email address for the bill"
                    placeholder="guest@example.com"
                    className="ml-8 h-11 w-auto"
                    value={email}
                    onChange={(e) => {
                      setEmail(e.target.value);
                      setError(null);
                    }}
                  />
                ) : null}
              </>
            ) : null}
          </div>
        </section>

        {/* ── Payment ───────────────────────────────────────────── */}
        <section className="rounded-xl border bg-card p-4" aria-labelledby="settle-pay">
          <div className="mb-3 flex items-baseline justify-between gap-3">
            <h2 id="settle-pay" className="text-sm font-semibold">
              Payment
            </h2>
            <p className="tabular text-lg font-bold">{formatINR(Math.max(total, 0))}</p>
          </div>

          {nothingToPay ? (
            <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-sm text-muted-foreground">
              Everything on this bill is free. Close the bill to record it.
            </p>
          ) : (
            <>
              <div className="grid grid-cols-5 gap-1.5" role="radiogroup" aria-label="How the guest pays">
                {METHODS.map(({ method: m, label, icon: Icon }) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={method === m}
                    onClick={() => update(chooseMethod(draft, m, total))}
                    className={cn(
                      "flex h-16 flex-col items-center justify-center gap-1 rounded-lg border text-xs font-semibold transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                      method === m ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
                    )}
                  >
                    <Icon className="size-5" aria-hidden />
                    {label}
                  </button>
                ))}
              </div>

              {roomsOutletId ? (
                <ChargeToRoom
                  className="mt-3"
                  outletId={roomsOutletId}
                  totalPaise={total}
                  busy={pending}
                  disabled={!!blockedReason}
                  disabledReason={blockedReason}
                  onPick={(room) => chargeToRoom(room.folioId)}
                />
              ) : null}

              <div className="mt-4 grid gap-4">
                {method === "split" ? (
                  <div className="grid gap-2">
                    {SETTLE_MODES.map((mode) => {
                      const disabled = mode === "credit" && !tabAllowed;
                      const hint = REFERENCE_HINTS[mode];
                      return (
                        <div key={mode} className="grid gap-1.5">
                          <div className="grid grid-cols-[4.5rem_minmax(0,1fr)_auto] items-center gap-2">
                            <label htmlFor={`settle-split-${mode}`} className={cn("text-sm font-medium", disabled && "text-muted-foreground")}>
                              {SETTLE_MODE_LABELS[mode]}
                            </label>
                            <MoneyInput
                              id={`settle-split-${mode}`}
                              disabled={disabled}
                              placeholder="0"
                              className="h-11 text-right"
                              value={draft.amounts[mode]}
                              onFocus={(e) => e.target.select()}
                              onChange={(e) => update(typeSplitAmount(draft, mode, e.target.value, total))}
                            />
                            <Button
                              type="button"
                              variant="ghost"
                              className="h-11"
                              disabled={disabled || restFor(draft, mode, total) <= 0}
                              onClick={() => update(fillBalance(draft, mode, total))}
                              aria-label={`Put the rest on ${SETTLE_MODE_LABELS[mode]}`}
                            >
                              Rest
                            </Button>
                          </div>
                          {hint && amountOf(mode) > 0 ? (
                            <Input
                              aria-label={`${SETTLE_MODE_LABELS[mode]}: ${hint}`}
                              placeholder={mode === "store_credit" ? hint : `${hint} (optional)`}
                              maxLength={100}
                              className="ml-[5rem] h-10 w-auto"
                              value={draft.references[mode]}
                              onChange={(e) => update({ ...draft, references: { ...draft.references, [mode]: e.target.value } })}
                            />
                          ) : null}
                          {mode === "credit" && disabled ? (
                            <p className="ml-[5rem] text-xs text-muted-foreground">Enter the guest&apos;s name and mobile to use a tab.</p>
                          ) : null}
                        </div>
                      );
                    })}
                    <p
                      className={cn("tabular text-right text-sm font-medium", plan.remainingPaise === 0 ? "text-emerald-700" : "text-destructive")}
                      aria-live="polite"
                    >
                      {plan.remainingPaise === 0
                        ? "Fully covered"
                        : plan.remainingPaise > 0
                          ? `${formatINR(plan.remainingPaise)} still to collect`
                          : `${formatINR(-plan.remainingPaise)} more than the bill`}
                    </p>
                  </div>
                ) : null}

                {showCash ? (
                  <div className="grid gap-2">
                    <label htmlFor="settle-tendered" className="text-sm font-medium">
                      Cash received
                    </label>
                    <MoneyInput
                      id="settle-tendered"
                      placeholder={rupeesInput(plan.cashPaise) || "0"}
                      className="h-12 text-lg"
                      value={draft.tendered}
                      onFocus={(e) => e.target.select()}
                      onChange={(e) => update({ ...draft, tendered: e.target.value })}
                    />
                    {method === "cash" ? (
                      <div className="flex flex-wrap gap-1.5">
                        {cashSuggestions(total).map((paise) => (
                          <Button
                            key={paise}
                            type="button"
                            variant="outline"
                            className="h-11 min-w-20"
                            onClick={() => update({ ...draft, tendered: rupeesInput(paise) })}
                          >
                            {paise === total ? "Exact" : shortINR(paise)}
                          </Button>
                        ))}
                      </div>
                    ) : null}
                    <div className="flex items-baseline justify-between gap-3 rounded-lg bg-muted/60 px-3 py-2.5" aria-live="polite">
                      <span className="text-sm text-muted-foreground">
                        {plan.shortPaise > 0 ? "Short by" : tipCash > 0 ? "Change to give back (after the tip)" : "Change to give back"}
                      </span>
                      <span className={cn("tabular text-2xl font-bold", plan.shortPaise > 0 && "text-destructive")}>
                        {formatINR(plan.shortPaise > 0 ? plan.shortPaise : changeAfterTip)}
                      </span>
                    </div>
                  </div>
                ) : null}

                {method === "upi" || (method === "split" && upiPaise > 0) ? (
                  settings.upiId ? (
                    <div className="flex flex-col items-center gap-3 sm:flex-row sm:items-start">
                      <UpiQr uri={upiUri} large={method === "upi"} />
                      <div className="grid min-w-0 flex-1 gap-2 text-sm">
                        <p>
                          Ask the guest to scan and pay <span className="tabular font-semibold">{formatINR(upiPaise)}</span>. The amount is already filled in.
                        </p>
                        <p className="text-muted-foreground">Check that the money reached {settings.upiId} before you tap the button.</p>
                        {method === "upi" ? (
                          <Input
                            aria-label="UPI reference"
                            placeholder="UPI reference (optional)"
                            maxLength={100}
                            className="h-11"
                            value={draft.references.upi}
                            onChange={(e) => update({ ...draft, references: { ...draft.references, upi: e.target.value } })}
                          />
                        ) : null}
                      </div>
                    </div>
                  ) : (
                    <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-sm text-muted-foreground">
                      Add your UPI ID in Settings → Bank and UPI to show a QR code with the amount filled in.
                    </p>
                  )
                ) : null}

                {method === "card" ? (
                  <Input
                    aria-label="Card: last 4 digits or slip number"
                    placeholder="Last 4 digits or slip number (optional)"
                    maxLength={100}
                    className="h-11"
                    value={draft.references.card}
                    onChange={(e) => update({ ...draft, references: { ...draft.references, card: e.target.value } })}
                  />
                ) : null}

                {outletId && online && (upiPaise > 0 || cardPaise > 0) ? (
                  <PaymentWaiting
                    outletId={outletId}
                    clientRef={`order:${orderId}:${billNo}`}
                    tries={[
                      ...(upiPaise > 0 ? [{ mode: "upi" as const, amountPaise: upiPaise }] : []),
                      ...(cardPaise > 0 ? [{ mode: "card" as const, amountPaise: cardPaise }] : []),
                    ]}
                  />
                ) : null}

                {tips ? (
                  <TipFields
                    value={tip}
                    onChange={(next) => {
                      setTip(next);
                      setError(null);
                    }}
                    billPaise={total}
                    billMode={tipMode}
                    billPartOnMode={(mode) => plan.payments.find((p) => p.mode === mode)?.amount_paise ?? 0}
                    changePaise={tipCash > 0 ? 0 : plan.changePaise}
                    split={tipWaiters}
                  />
                ) : null}

                {tabAllowed && (method === "credit" ? total : method === "split" ? amountOf("credit") : 0) > 0 ? (
                  <KhataCreditNote phone={phone} creditPaise={method === "credit" ? total : amountOf("credit")} />
                ) : null}
                {method === "credit" ? (
                  tabAllowed ? (
                    <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-sm">
                      <span className="tabular font-semibold">{formatINR(total)}</span> goes on {company.on && company.name.trim() ? company.name.trim() : name.trim()}&apos;s tab (khata). Collect it later from their khata in Customers or from the bill in
                      Sales.
                    </p>
                  ) : (
                    <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2.5 text-sm text-amber-900">
                      Enter the guest&apos;s name and mobile number above to put this bill on their tab.
                    </p>
                  )
                ) : null}
              </div>
            </>
          )}
        </section>
      </fieldset>

      {/* ── Pay ─────────────────────────────────────────────────── */}
      <div className="sticky bottom-0 z-10 -mx-4 grid gap-2 border-t bg-background/95 px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))] backdrop-blur sm:mx-0 sm:rounded-xl sm:border">
        {!online ? (
          <p className="flex items-center gap-2 text-sm text-amber-800" role="status">
            <WifiOff className="size-4 shrink-0" aria-hidden /> You are offline. Taking payment needs the internet.
          </p>
        ) : null}
        {blockedReason ? (
          <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="status">
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {blockedReason}
          </p>
        ) : null}
        {error && error !== blockedReason ? (
          <p className="flex items-start gap-2 text-sm text-destructive" role="alert">
            <AlertCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
            {error}
          </p>
        ) : !plan.ok && plan.error && method !== "split" && !nothingToPay && (plan.shortPaise > 0 || method === "credit") ? (
          <p className="text-sm text-muted-foreground" aria-live="polite">
            {plan.error}
          </p>
        ) : null}
        <Button type="submit" variant="brand" size="lg" className="h-14 w-full text-base" disabled={pending || !online || !!blockedReason} aria-busy={pending}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          {pending ? "Saving the bill…" : `${payLabel}${tipNote}`}
        </Button>
      </div>
    </form>
  );
}
