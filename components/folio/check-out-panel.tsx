"use client";

import { useRef, useState } from "react";
import { Loader2, LogOut, Minus, Plus, Wallet } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { checkOutAction, collectFolioAction } from "@/lib/folio/actions";
import { MAX_NIGHTS, roomBillTotals, roomGstRate } from "@/lib/folio/money";
import { formatINR } from "@/lib/money";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { FolioPayFields, emptyPay, planFolioPay } from "./folio-pay";

/**
 * Check-out on one card: nights (counted from the dates, − / + to change), the room bill,
 * what is already on the room, how the guest pays, then one tap. The folio summary prints
 * straight after. "Pay later" frees the room and keeps the bill owed.
 */
export function CheckOutPanel({
  folioId,
  roomNo,
  nightlyRatePaise,
  defaultNights,
  earlierOwedPaise,
  chargeTax,
  roundOff,
}: {
  folioId: string;
  roomNo: string;
  nightlyRatePaise: number;
  defaultNights: number;
  earlierOwedPaise: number;
  chargeTax: boolean;
  roundOff: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [nights, setNights] = useState(defaultNights);
  const [pay, setPay] = useState(emptyPay);
  const [error, setError] = useState<string | null>(null);

  const room = nights > 0 ? roomBillTotals(nightlyRatePaise, nights, { chargeTax, roundOff }) : null;
  const roomTotal = room?.totalPaise ?? 0;
  const total = earlierOwedPaise + roomTotal;
  const plan = planFolioPay(pay, total, true);

  function submit() {
    if (pending) return;
    // Nothing to pay (no night, nothing on the room): just free the room.
    if (total > 0 && !plan.ok) return setError(plan.error);
    setError(null);
    const payments = total > 0 ? plan.tenders : [];
    run(() => checkOutAction({ folio_id: folioId, nights, expected_total_paise: total, payments }), {
      silentError: true,
      onSuccess: (r) => {
        toast.success(r.owedPaise > 0 ? `Room ${roomNo} checked out. ${formatINR(r.owedPaise)} still owed.` : `Room ${roomNo} checked out and paid.`);
        for (const w of r.warnings) toast.warning(w);
        router.push(`/app/rooms/${folioId}/print?print=1`);
      },
      onError: (message) => {
        setError(message);
        router.refresh();
      },
    });
  }

  const label =
    pay.method === "later"
      ? `Check out · ${formatINR(total)} owed`
      : plan.ok && plan.leftPaise > 0
        ? `Check out · take ${formatINR(plan.paidPaise)}`
        : `Check out · ${formatINR(total)}`;

  return (
    <section className="rounded-xl border bg-card p-4" aria-labelledby="checkout-title">
      <h2 id="checkout-title" className="mb-3 text-base font-semibold">
        Check out
      </h2>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="grid gap-4"
      >
        <fieldset disabled={pending} className="grid gap-4">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className="text-sm font-medium">Nights</p>
              <p className="text-xs text-muted-foreground">
                {nights === 0 ? "No night (day use)" : `${formatINR(nightlyRatePaise)} × ${nights} + ${chargeTax ? `${roomGstRate(nightlyRatePaise)}% GST` : "no GST"}`}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <Button type="button" size="icon" variant="outline" aria-label="One night less" disabled={nights <= 0} onClick={() => setNights((n) => Math.max(n - 1, 0))}>
                <Minus aria-hidden />
              </Button>
              <span className="tabular w-8 text-center text-lg font-semibold" aria-live="polite">
                {nights}
              </span>
              <Button type="button" size="icon" variant="outline" aria-label="One night more" disabled={nights >= MAX_NIGHTS} onClick={() => setNights((n) => Math.min(n + 1, MAX_NIGHTS))}>
                <Plus aria-hidden />
              </Button>
            </div>
          </div>

          <dl className="grid gap-1 rounded-lg bg-muted/50 p-3 text-sm">
            {room ? (
              <>
                <div className="flex justify-between gap-3">
                  <dt>Room {roomNo} · {nights} {nights === 1 ? "night" : "nights"}</dt>
                  <dd className="tabular">{formatINR(room.taxablePaise)}</dd>
                </div>
                {room.cgstPaise > 0 ? (
                  <div className="flex justify-between gap-3 text-muted-foreground">
                    <dt>CGST + SGST</dt>
                    <dd className="tabular">
                      {formatINR(room.cgstPaise)} + {formatINR(room.sgstPaise)}
                    </dd>
                  </div>
                ) : null}
                {room.roundOffPaise !== 0 ? (
                  <div className="flex justify-between gap-3 text-muted-foreground">
                    <dt>Round off</dt>
                    <dd className="tabular">{formatINR(room.roundOffPaise)}</dd>
                  </div>
                ) : null}
              </>
            ) : null}
            <div className="flex justify-between gap-3">
              <dt>Already on the room (room service)</dt>
              <dd className="tabular">{formatINR(earlierOwedPaise)}</dd>
            </div>
            <div className="mt-1 flex justify-between gap-3 border-t pt-1.5 text-base font-semibold">
              <dt>To pay</dt>
              <dd className="tabular">{formatINR(total)}</dd>
            </div>
          </dl>

          {total > 0 ? <FolioPayFields state={pay} onChange={(next) => { setPay(next); setError(null); }} totalPaise={total} allowLater idPrefix="checkout" /> : null}
        </fieldset>
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <Button type="submit" size="lg" className="h-12" disabled={pending || (total > 0 && !pay.method)}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : <LogOut aria-hidden />}
          {total > 0 ? label : `Check out room ${roomNo}`}
        </Button>
      </form>
    </section>
  );
}

/** Money for a stay that is still owed: one tap per way of paying, part payments allowed. */
export function CollectPanel({ folioId, owedPaise }: { folioId: string; owedPaise: number }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [pay, setPay] = useState(emptyPay);
  const [error, setError] = useState<string | null>(null);
  // One id per payment taken: a retried tap after a lost reply never takes the money twice.
  const tap = useRef<string | null>(null);
  const plan = planFolioPay(pay, owedPaise, false);
  const splitPlan = pay.method === "split" ? planFolioPay(pay, owedPaise, true) : plan;

  function submit() {
    if (pending) return;
    const use = pay.method === "split" ? splitPlan : plan;
    if (!use.ok || use.tenders.length === 0) return setError(use.error ?? "Enter the amount received");
    setError(null);
    tap.current ??= crypto.randomUUID();
    const clientUuid = tap.current;
    run(() => collectFolioAction({ folio_id: folioId, client_uuid: clientUuid, payments: use.tenders }), {
      silentError: true,
      onSuccess: (r) => {
        toast.success(r.owedPaise > 0 ? `Saved. ${formatINR(r.owedPaise)} still owed.` : "Paid in full.");
        tap.current = null;
        setPay(emptyPay());
        router.refresh();
      },
      onError: (message) => {
        setError(message);
        router.refresh();
      },
    });
  }

  return (
    <section className="rounded-xl border bg-card p-4" aria-labelledby="collect-title">
      <h2 id="collect-title" className="mb-1 text-base font-semibold">
        Take payment
      </h2>
      <p className="mb-3 text-sm text-muted-foreground">{formatINR(owedPaise)} is still owed on this stay. Part payments are fine (Split).</p>
      <form
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
        className="grid gap-3"
      >
        <fieldset disabled={pending} className="grid gap-3">
          <FolioPayFields state={pay} onChange={(next) => { setPay(next); setError(null); }} totalPaise={owedPaise} allowLater={false} partial idPrefix="collect" />
        </fieldset>
        {error ? (
          <p className="text-sm text-destructive" role="alert">
            {error}
          </p>
        ) : null}
        <Button type="submit" size="lg" className="h-12" disabled={pending || !pay.method}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Wallet aria-hidden />}
          {pay.method === "split" && splitPlan.ok ? `Take ${formatINR(splitPlan.paidPaise)}` : `Take ${formatINR(owedPaise)}`}
        </Button>
      </form>
    </section>
  );
}
