"use client";

import { useState } from "react";
import Link from "next/link";
import { AlertTriangle, CheckCircle2, Copy, IndianRupee, PackageMinus, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { CancelDuplicateButton } from "@/components/cafe/cancel-duplicate-button";
import { reviewDuplicateAction, reviewEventAction, updateAttemptAction } from "@/lib/controls/actions";
import { eventLine, type Attention } from "@/lib/controls/types";
import { formatINR } from "@/lib/money";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

/**
 * "Needs attention" after an offline sync (and any time): one list, each item fixed in
 * one or two taps. UPI to verify (received / not received), late payments to give back,
 * payments left waiting, the same order billed on two tablets, stock below zero, bills
 * accepted back-dated or made after Day close, alerts.
 */
export function AttentionCard({ outletId, attention: a, canApprove }: { outletId: string; attention: Attention; canApprove: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState<string | null>(null);

  async function run(key: string, fn: () => Promise<{ ok: true } | { ok: false; error: string }>, done: string) {
    setBusy(key);
    try {
      const r = await fn();
      if (!r.ok) return void toast.error(r.error);
      toast.success(done);
      router.refresh();
    } catch {
      toast.error("Could not reach the server. Check your connection.");
    } finally {
      setBusy(null);
    }
  }

  const attempt = (id: string, status: "verified" | "not_received" | "refunded" | "failed" | "late_success", extra: Record<string, unknown> = {}) =>
    run(id, () => updateAttemptAction({ attempt_id: id, status, ...extra }), "Saved");

  const failed = a.recent_failed ?? [];
  const lateAfterAll =
    failed.length > 0 ? (
      <div className="mt-3 grid gap-1.5">
        <p className="text-xs text-muted-foreground">Marked &quot;did not come&quot; in the last 3 hours. If one came in after all:</p>
        <ul className="divide-y overflow-hidden rounded-xl border bg-card text-sm">
          {failed.map((f) => (
            <Item key={`failed-${f.id}`} icon={<Smartphone className="size-4 text-muted-foreground" aria-hidden />}>
              <span className="min-w-0 flex-1">
                {formatINR(f.amount_paise)} {f.mode.toUpperCase()} on <BillLink id={f.invoice_id} number={f.invoice_number} /> at {time(f.created_at)}
              </span>
              <Button size="sm" variant="outline" className="h-9" disabled={busy !== null} onClick={() => void attempt(f.id, "late_success")}>
                It came in late
              </Button>
            </Item>
          ))}
        </ul>
      </div>
    ) : null;

  if (a.count === 0) {
    return (
      <section className="rounded-2xl border bg-card p-4 text-sm text-muted-foreground shadow-xs">
        <p className="flex items-center gap-2">
          <CheckCircle2 className="size-4 text-emerald-600" aria-hidden /> Nothing needs attention.
          {a.reprints_today > 0 ? ` ${a.reprints_today} reprint${a.reprints_today === 1 ? "" : "s"} today (see Exceptions).` : ""}
        </p>
        {lateAfterAll}
      </section>
    );
  }

  return (
    <section aria-labelledby="attention-title" className="rounded-2xl border border-amber-300 bg-amber-50/40 p-4 shadow-xs sm:p-5">
      <h2 id="attention-title" className="mb-3 flex items-center gap-2 font-semibold">
        <AlertTriangle className="size-4 text-amber-600" aria-hidden /> Needs attention
        <span className="rounded-full bg-amber-600 px-2 text-xs font-bold text-white">{a.count}</span>
      </h2>
      <ul className="divide-y overflow-hidden rounded-xl border bg-card text-sm">
        {a.upi_to_verify.map((u) => (
          <Item key={`upi-${u.id}`} icon={<Smartphone className="size-4 text-sky-700" aria-hidden />}>
            <span className="min-w-0 flex-1">
              UPI {formatINR(u.amount_paise)} taken offline on{" "}
              {u.invoice_id ? <BillLink id={u.invoice_id} number={u.invoice_number} /> : "a bill"}: did it come in?
              {u.reference ? <span className="block text-xs text-muted-foreground">Ref {u.reference}</span> : null}
            </span>
            {canApprove ? (
              <span className="flex gap-1.5">
                <Button size="sm" className="h-9" disabled={busy !== null} onClick={() => void attempt(u.id, "verified")}>
                  Received
                </Button>
                <Button size="sm" variant="outline" className="h-9 text-red-700" disabled={busy !== null} onClick={() => void attempt(u.id, "not_received")}>
                  Not received
                </Button>
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">The owner or a manager checks it</span>
            )}
          </Item>
        ))}
        {a.late_payments.map((l) => (
          <Item key={`late-${l.id}`} icon={<IndianRupee className="size-4 text-amber-700" aria-hidden />}>
            <span className="min-w-0 flex-1">
              {formatINR(l.amount_paise)} {l.mode.toUpperCase()} came in late for{" "}
              {l.invoice_id ? <BillLink id={l.invoice_id} number={l.invoice_number} /> : "a bill"}, already paid another way: give it back.
            </span>
            <span className="flex gap-1.5">
              <Button size="sm" className="h-9" disabled={busy !== null} onClick={() => void attempt(l.id, "refunded", { refund_mode: l.mode })}>
                Given back by {l.mode === "upi" ? "UPI" : l.mode}
              </Button>
              {canApprove ? (
                <Button size="sm" variant="outline" className="h-9" disabled={busy !== null} onClick={() => void attempt(l.id, "refunded", { refund_mode: "cash" })}>
                  In cash
                </Button>
              ) : null}
            </span>
          </Item>
        ))}
        {a.waiting.map((w) => (
          <Item key={`wait-${w.id}`} icon={<Smartphone className="size-4 text-muted-foreground" aria-hidden />}>
            <span className="min-w-0 flex-1">
              {formatINR(w.amount_paise)} {w.mode.toUpperCase()} marked waiting by {w.by_name ?? "the cashier"} at {time(w.created_at)}
              {w.invoice_id ? (
                <>
                  ; <BillLink id={w.invoice_id} number={w.invoice_number} /> was paid another way
                </>
              ) : null}
              . Did it come in?
            </span>
            <span className="flex gap-1.5">
              {w.invoice_id ? (
                <Button size="sm" variant="outline" className="h-9" disabled={busy !== null} onClick={() => void attempt(w.id, "late_success")}>
                  It came: give back
                </Button>
              ) : null}
              <Button size="sm" variant="outline" className="h-9" disabled={busy !== null} onClick={() => void attempt(w.id, "failed")}>
                It did not
              </Button>
            </span>
          </Item>
        ))}
        {a.duplicates.map((d) => (
          <Item key={`dup-${d.a_id}-${d.b_id}`} icon={<Copy className="size-4 text-red-700" aria-hidden />}>
            <span className="min-w-0 flex-1">
              <BillLink id={d.a_id} number={d.a_number} /> and <BillLink id={d.b_id} number={d.b_number} /> have the same items ({formatINR(d.total_paise)}) within 2
              minutes, on two tills. Same order punched twice?
            </span>
            <span className="flex gap-1.5">
              {/* Café wave 3 (D20): cancelled from here in 2 taps, the reason filled in. */}
              <CancelDuplicateButton
                invoiceId={d.later_id}
                invoiceNumber={d.later_number}
                otherNumber={d.later_id === d.a_id ? d.b_number : d.a_number}
                disabled={busy !== null}
              />
              <Button
                size="sm"
                variant="outline"
                className="h-9"
                disabled={busy !== null}
                onClick={() => void run(`dup-${d.a_id}`, () => reviewDuplicateAction({ outlet_id: outletId, a: d.a_id, b: d.b_id }), "Marked as two real orders")}
              >
                Not a duplicate
              </Button>
            </span>
          </Item>
        ))}
        {a.negative_stock.map((p) => (
          <Item key={`stock-${p.product_id}`} icon={<PackageMinus className="size-4 text-red-700" aria-hidden />}>
            <span className="min-w-0 flex-1">
              {p.name}: stock is {Number(p.quantity)} {p.unit_code.toLowerCase()}. Sold more than the system had: enter what was made or received.
            </span>
            <span className="flex gap-1.5">
              <Button asChild size="sm" variant="outline" className="h-9">
                <Link href={`/app/inventory/production?product=${p.product_id}`}>Made today</Link>
              </Button>
              <Button asChild size="sm" variant="outline" className="h-9">
                <Link href={`/app/inventory/${p.product_id}`}>Fix stock</Link>
              </Button>
            </span>
          </Item>
        ))}
        {a.events.map((e) => (
          <Item key={`ev-${e.id}`} icon={<AlertTriangle className={cn("size-4", e.kind === "alert" || e.kind === "pin_borrowed" ? "text-red-700" : "text-amber-700")} aria-hidden />}>
            <span className="min-w-0 flex-1">
              {e.document_id && (e.kind === "backdated" || e.kind === "after_close") ? (
                <Link href={`/app/sales/${e.document_id}`} className="underline-offset-4 hover:underline">
                  {eventLine(e, formatINR)}
                </Link>
              ) : (
                eventLine(e, formatINR)
              )}
              <span className="block text-xs text-muted-foreground">{time(e.created_at)}</span>
            </span>
            {canApprove || e.kind === "backdated" || e.kind === "after_close" ? (
              <Button
                size="sm"
                variant="outline"
                className="h-9"
                disabled={busy !== null}
                onClick={() => void run(`ev-${e.id}`, () => reviewEventAction({ event_id: e.id }), "Ticked off")}
              >
                Seen
              </Button>
            ) : null}
          </Item>
        ))}
      </ul>
      {lateAfterAll}
    </section>
  );
}

function Item({ icon, children }: { icon: React.ReactNode; children: React.ReactNode }) {
  return (
    <li className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2.5">
      <span className="shrink-0">{icon}</span>
      {children}
    </li>
  );
}

function BillLink({ id, number }: { id: string; number: string | null }) {
  return (
    <Link href={`/app/sales/${id}`} className="font-medium text-primary underline-offset-4 hover:underline">
      {number ?? "bill"}
    </Link>
  );
}
