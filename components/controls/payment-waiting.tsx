"use client";

import { useState } from "react";
import { Clock, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { recordAttemptAction, updateAttemptAction } from "@/lib/controls/actions";
import { formatINR } from "@/lib/money";

type Mode = "upi" | "card";

/**
 * At the till, only when the UPI or card payment is slow: "Waiting" records the try; then
 * "Came in" (take payment as usual) or "Did not come" (pick another mode). If a UPI marked
 * "did not come" arrives later, Day close lists it to give back: never a second payment of
 * the bill. Nothing changes for the cashier when the payment is quick.
 */
export function PaymentWaiting({ outletId, clientRef, tries }: { outletId: string; clientRef: string; tries: Array<{ mode: Mode; amountPaise: number }> }) {
  return (
    <div className="grid gap-1">
      {tries.map((t) => (
        <WaitingRow key={t.mode} outletId={outletId} clientRef={clientRef} mode={t.mode} amountPaise={t.amountPaise} />
      ))}
    </div>
  );
}

function WaitingRow({ outletId, clientRef, mode, amountPaise }: { outletId: string; clientRef: string; mode: Mode; amountPaise: number }) {
  const [attempt, setAttempt] = useState<{ id: string; amountPaise: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const word = mode === "upi" ? "UPI" : "Card";

  async function start() {
    setBusy(true);
    try {
      const r = await recordAttemptAction({ outlet_id: outletId, mode, amount_paise: amountPaise, client_ref: clientRef, status: "pending" });
      if (!r.ok) return void toast.error(r.error);
      setAttempt({ id: r.data.id, amountPaise });
    } catch {
      toast.error("Could not reach the server. Take payment as usual.");
    } finally {
      setBusy(false);
    }
  }

  async function finish(status: "success" | "failed") {
    if (!attempt) return;
    setBusy(true);
    try {
      const r = await updateAttemptAction({ attempt_id: attempt.id, status });
      if (!r.ok) return void toast.error(r.error);
      setAttempt(null);
      toast.success(status === "success" ? `${word} came in. Take payment.` : `${word} marked as not received. Take it another way.`);
    } catch {
      toast.error("Could not reach the server.");
    } finally {
      setBusy(false);
    }
  }

  if (!attempt) {
    return (
      <Button type="button" variant="ghost" size="sm" className="h-8 justify-start px-2 text-xs text-muted-foreground" disabled={busy} onClick={() => void start()}>
        {busy ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : <Clock className="size-3.5" aria-hidden />} {word} slow? Mark waiting
      </Button>
    );
  }
  return (
    <div className="grid gap-1 rounded-lg border border-amber-200 bg-amber-50 p-2 text-xs text-amber-900" aria-live="polite">
      <p className="font-medium">
        Waiting for {formatINR(attempt.amountPaise)} {word}
      </p>
      <div className="flex gap-1">
        <Button type="button" size="sm" className="h-8 flex-1 px-2 text-xs" disabled={busy} onClick={() => void finish("success")}>
          Came in
        </Button>
        <Button type="button" variant="outline" size="sm" className="h-8 flex-1 px-2 text-xs" disabled={busy} onClick={() => void finish("failed")}>
          Did not come
        </Button>
      </div>
    </div>
  );
}
