"use client";

import { useState } from "react";
import { ShieldCheck } from "lucide-react";
import { toast } from "sonner";
import { MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { setOrderCreditCapAction } from "@/lib/advances/credit-cap-actions";
import { formatDateTime } from "@/lib/dates";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

export interface OrderCreditCapView {
  capPaise: number;
  approvedByName: string | null;
  at: string;
  viaPhone: boolean;
}

/**
 * "Credit for this order" on the order page (D12): the khata limit, and the
 * extra the owner allowed for this order's bills ("up to ₹90,000"). The owner
 * or a manager who approves khata over the limit can set it or take it back;
 * every bill of this order within it then goes through for the cashier.
 */
export function OrderCreditCapCard({
  orderId,
  customerName,
  limitPaise,
  cap,
  canSet,
}: {
  orderId: string;
  customerName: string;
  limitPaise: number | null;
  cap: OrderCreditCapView | null;
  canSet: boolean;
}) {
  const router = useRouter();
  const [amount, setAmount] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!cap && !canSet) return null;

  async function save(capPaise: number) {
    setBusy(true);
    setError(null);
    try {
      const r = await setOrderCreditCapAction({ order_id: orderId, cap_paise: capPaise });
      if (!r.ok) return setError(r.error);
      toast.success(capPaise > 0 ? `This order may take the khata up to ${formatINR(capPaise)}` : "Extra credit taken back");
      setAmount("");
      router.refresh();
    } catch {
      setError("Could not reach the server. Check your connection.");
    } finally {
      setBusy(false);
    }
  }

  const typed = rupeesToPaise(amount) ?? 0;
  return (
    <section className="grid gap-2 rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="order-credit-heading">
      <h2 id="order-credit-heading" className="text-sm font-semibold">
        Credit for this order
      </h2>
      <p className="tabular text-sm text-muted-foreground">
        {customerName}&apos;s khata limit: {limitPaise === null ? "none" : formatINR(limitPaise)}
      </p>
      {cap ? (
        <p className="flex items-start gap-2 rounded-lg bg-emerald-50 px-3 py-2 text-sm text-emerald-900">
          <ShieldCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span className="tabular">
            This order&apos;s bills may take the khata up to <span className="font-semibold">{formatINR(cap.capPaise)}</span>. Allowed by{" "}
            {cap.approvedByName ?? "the owner"}
            {cap.viaPhone ? " from their phone" : ""}, {formatDateTime(cap.at)}.
          </span>
        </p>
      ) : null}
      {canSet ? (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed <= 0) return setError("Enter how far the khata may go for this order");
            void save(typed);
          }}
        >
          <label className="grid gap-1 text-xs text-muted-foreground">
            {cap ? "Change to" : "Allow the khata up to"}
            <MoneyInput className="h-11 w-36" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label="Khata may go up to" />
          </label>
          <Button type="submit" variant="outline" className="h-11" disabled={busy}>
            Allow for this order
          </Button>
          {cap ? (
            <Button type="button" variant="ghost" className="h-11" disabled={busy} onClick={() => void save(0)}>
              Take back
            </Button>
          ) : null}
          <p className="w-full text-xs text-muted-foreground">Only this order&apos;s bills, only for {customerName}. Other bills keep the normal limit.</p>
        </form>
      ) : null}
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </section>
  );
}
