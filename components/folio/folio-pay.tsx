"use client";

import { Banknote, Clock, CreditCard, Smartphone, SplitSquareHorizontal } from "lucide-react";
import { MoneyInput } from "@/components/shared/field";
import { Input } from "@/components/ui/input";
import { FOLIO_PAY_MODE_LABELS, type FolioPayMode, type Tender } from "@/lib/folio/money";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { cn } from "@/lib/utils";

export type FolioMethod = "card" | "cash" | "upi" | "split" | "later";

const METHODS: Array<{ method: FolioMethod; label: string; icon: typeof Banknote }> = [
  { method: "card", label: "Card", icon: CreditCard },
  { method: "cash", label: "Cash", icon: Banknote },
  { method: "upi", label: "UPI", icon: Smartphone },
  { method: "split", label: "Split", icon: SplitSquareHorizontal },
  { method: "later", label: "Pay later", icon: Clock },
];

const SPLIT_MODES: FolioPayMode[] = ["card", "cash", "upi", "bank_transfer"];

export interface FolioPayState {
  method: FolioMethod | null;
  amounts: Record<FolioPayMode, string>;
  reference: string;
}

export const emptyPay = (): FolioPayState => ({ method: null, amounts: { card: "", cash: "", upi: "", bank_transfer: "" }, reference: "" });

export interface FolioPayPlan {
  ok: boolean;
  tenders: Tender[];
  paidPaise: number;
  /** Left owed after this payment. */
  leftPaise: number;
  error: string | null;
}

/** What the chosen way of paying takes, and what stays owed. */
export function planFolioPay(state: FolioPayState, totalPaise: number, allowLater: boolean): FolioPayPlan {
  const fail = (error: string): FolioPayPlan => ({ ok: false, tenders: [], paidPaise: 0, leftPaise: totalPaise, error });
  if (!state.method) return fail("Choose how the guest pays");
  if (state.method === "later") {
    return allowLater ? { ok: true, tenders: [], paidPaise: 0, leftPaise: totalPaise, error: null } : fail("Choose how the guest pays");
  }
  const reference = state.reference.trim() || null;
  if (state.method !== "split") {
    if (totalPaise <= 0) return { ok: true, tenders: [], paidPaise: 0, leftPaise: 0, error: null };
    return { ok: true, tenders: [{ mode: state.method, amount_paise: totalPaise, reference: state.method === "cash" ? null : reference }], paidPaise: totalPaise, leftPaise: 0, error: null };
  }
  const tenders: Tender[] = [];
  for (const mode of SPLIT_MODES) {
    const text = state.amounts[mode].trim();
    if (!text) continue;
    const paise = rupeesToPaise(text);
    if (paise === null || paise < 0) return fail(`Enter a valid ${FOLIO_PAY_MODE_LABELS[mode]} amount`);
    if (paise > 0) tenders.push({ mode, amount_paise: paise, reference: mode === "cash" ? null : reference });
  }
  const paid = tenders.reduce((s, t) => s + t.amount_paise, 0);
  if (paid > totalPaise) return { ...fail(`That is ${formatINR(paid - totalPaise)} more than the bill`), tenders, paidPaise: paid };
  if (paid === 0) return fail("Enter the amounts received");
  if (paid < totalPaise && !allowLater) return { ...fail(`${formatINR(totalPaise - paid)} still to add`), tenders, paidPaise: paid };
  return { ok: true, tenders, paidPaise: paid, leftPaise: totalPaise - paid, error: null };
}

/** Card / Cash / UPI / Split / Pay later, for check-out and for money taken later. */
export function FolioPayFields({
  state,
  onChange,
  totalPaise,
  allowLater,
  partial = false,
  idPrefix,
}: {
  state: FolioPayState;
  onChange: (next: FolioPayState) => void;
  totalPaise: number;
  /** Offer "Pay later" (check-out). */
  allowLater: boolean;
  /** A split may take less than the total (the rest stays owed). */
  partial?: boolean;
  idPrefix: string;
}) {
  const methods = METHODS.filter((m) => allowLater || m.method !== "later");
  const plan = planFolioPay(state, totalPaise, allowLater || partial);

  return (
    <div className="grid gap-3">
      <div className={cn("grid gap-1.5", methods.length === 5 ? "grid-cols-5" : "grid-cols-4")} role="radiogroup" aria-label="How the guest pays">
        {methods.map(({ method, label, icon: Icon }) => (
          <button
            key={method}
            type="button"
            role="radio"
            aria-checked={state.method === method}
            onClick={() => {
              onChange({ ...state, method, amounts: method === "split" ? { ...state.amounts, card: state.amounts.card || paiseToRupees(totalPaise) } : state.amounts });
            }}
            className={cn(
              "flex h-16 flex-col items-center justify-center gap-1 rounded-lg border text-xs font-semibold transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              state.method === method ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
            )}
          >
            <Icon className="size-5" aria-hidden />
            {label}
          </button>
        ))}
      </div>

      {state.method === "split" ? (
        <div className="grid gap-2">
          {SPLIT_MODES.map((mode) => (
            <div key={mode} className="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-2">
              <label htmlFor={`${idPrefix}-${mode}`} className="text-sm font-medium">
                {FOLIO_PAY_MODE_LABELS[mode]}
              </label>
              <MoneyInput
                id={`${idPrefix}-${mode}`}
                placeholder="0.00"
                value={state.amounts[mode]}
                onFocus={(e) => e.target.select()}
                onChange={(e) => onChange({ ...state, amounts: { ...state.amounts, [mode]: e.target.value } })}
                className="h-10 text-right"
              />
            </div>
          ))}
          <p className={cn("tabular text-right text-sm font-medium", plan.ok && plan.leftPaise === 0 ? "text-emerald-700" : "text-muted-foreground")} aria-live="polite">
            {plan.paidPaise > totalPaise
              ? `${formatINR(plan.paidPaise - totalPaise)} too much`
              : plan.paidPaise === totalPaise
                ? "Fully paid"
                : allowLater || partial
                  ? `${formatINR(totalPaise - plan.paidPaise)} stays owed`
                  : `${formatINR(totalPaise - plan.paidPaise)} still to add`}
          </p>
        </div>
      ) : null}

      {state.method === "card" || state.method === "upi" || state.method === "split" ? (
        <Input
          aria-label="Card slip or UPI reference (optional)"
          placeholder="Card slip / UPI reference (optional)"
          maxLength={100}
          value={state.reference}
          onChange={(e) => onChange({ ...state, reference: e.target.value })}
          className="h-10"
        />
      ) : null}
      {state.method === "later" ? (
        <p className="text-sm text-muted-foreground">The room is freed and the bill stays owed. Take the money later from Rooms.</p>
      ) : null}
    </div>
  );
}
