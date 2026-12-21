"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Check, Loader2, Smartphone, X } from "lucide-react";
import { toast } from "sonner";
import { OrderCreditCapField, type OrderCapChoice } from "@/components/advances/order-credit-cap-field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { setOrderCreditCapAction } from "@/lib/advances/credit-cap-actions";
import { APPROVAL_KIND_LABELS } from "@/lib/approvals/types";
import { decideRequestAction, pendingRequestsAction } from "@/lib/controls/actions";
import { alertPermission, askAlertPermission, type AlertPermission } from "@/lib/controls/notify";
import { approvalCapPaise, normaliseLineKeys, type PendingRequest } from "@/lib/controls/types";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";

const REFRESH_MS = 8000;
const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

/**
 * Requests from cashiers waiting for this approver (owner or manager), on any phone: approve
 * in one tap, or lower the % and untick items ("bakery items only") first. The cashier's
 * screen carries on by itself.
 */
export function ApprovalsInbox() {
  const [requests, setRequests] = useState<PendingRequest[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const r = await pendingRequestsAction().catch(() => null);
    if (!r) return setError("Could not reach the server. Check your connection.");
    if (!r.ok) return setError(r.error);
    setError(null);
    setRequests(r.data);
  }, []);

  useEffect(() => {
    let live = true;
    const tick = () => {
      if (live && document.visibilityState !== "hidden") void load();
    };
    tick();
    const timer = window.setInterval(tick, REFRESH_MS);
    document.addEventListener("visibilitychange", tick);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", tick);
    };
  }, [load]);

  if (requests === null && !error) {
    return (
      <p className="flex items-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="size-4 animate-spin" aria-hidden /> Checking for requests…
      </p>
    );
  }
  return (
    <section aria-labelledby="inbox-title" className="grid gap-3">
      <h2 id="inbox-title" className="flex items-center gap-2 font-semibold">
        <Smartphone className="size-4 text-navy" aria-hidden /> Waiting for you
        {requests && requests.length > 0 ? <span className="rounded-full bg-red-600 px-2 text-xs font-bold text-white">{requests.length}</span> : null}
        <AlertsToggle />
      </h2>
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      {requests && requests.length === 0 ? (
        <p className="rounded-xl border border-dashed px-3 py-4 text-sm text-muted-foreground">
          Nothing waiting. When a cashier taps &quot;Ask on their phone&quot;, it shows here and on the shield at the top.
        </p>
      ) : null}
      {requests?.map((r) => <RequestCard key={r.id} request={r} onDone={() => void load()} />)}
    </section>
  );
}

/** "Turn on alerts on this phone": a notification when a cashier asks, while the app is open (wave 3). */
function AlertsToggle() {
  const [permission, setPermission] = useState<AlertPermission>("unsupported");
  useEffect(() => {
    const t = setTimeout(() => setPermission(alertPermission()), 0);
    return () => clearTimeout(t);
  }, []);
  if (permission === "unsupported" || permission === "granted") return null;
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="ml-auto font-normal"
      disabled={permission === "denied"}
      title={permission === "denied" ? "Alerts are blocked for this site in the browser settings" : undefined}
      onClick={async () => {
        const next = await askAlertPermission();
        setPermission(next);
        if (next === "granted") toast.success("Alerts are on: this phone will ping when a cashier asks.");
      }}
    >
      {permission === "denied" ? "Alerts blocked in the browser" : "Turn on alerts on this phone"}
    </Button>
  );
}

function RequestCard({ request, onDone }: { request: PendingRequest; onDone: () => void }) {
  const isDiscount = request.kind === "discount" && request.percent !== null;
  const [percentText, setPercentText] = useState(isDiscount ? String(request.percent) : "");
  const [keys, setKeys] = useState<string[]>(request.lines?.map((l) => l.key) ?? []);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<"approve" | "deny" | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Orders (D12): "allow this order up to ₹90,000" with the approval.
  const [orderCap, setOrderCap] = useState<OrderCapChoice | null>(null);

  const percent = Number(percentText);
  const percentOk = !isDiscount || (Number.isFinite(percent) && percent > 0 && percent <= (request.percent ?? 0));
  const lineKeys = request.lines ? normaliseLineKeys(request.lines, keys) : null;
  const cap = !isDiscount
    ? request.amountPaise
    : request.lines && lineKeys
      ? approvalCapPaise(request.lines, lineKeys, percent)
      : request.amountPaise !== null && request.percent
        ? Math.round((request.amountPaise * percent) / request.percent)
        : null;
  const overOwnLimit = isDiscount && percent > request.maxDiscountPercent;

  async function decide(approve: boolean) {
    if (approve && !percentOk) return setError(`Approve at most ${request.percent}%`);
    if (approve && request.lines && keys.length === 0) return setError("Tick at least one item");
    setBusy(approve ? "approve" : "deny");
    setError(null);
    try {
      const r = await decideRequestAction({
        request_id: request.id,
        approve,
        percent: approve && isDiscount ? percent : null,
        lines: approve && lineKeys ? lineKeys : null,
        note: note.trim() || null,
      });
      if (!r.ok) return setError(r.error);
      if (approve && orderCap) {
        const c = await setOrderCreditCapAction({ order_id: orderCap.orderId, cap_paise: orderCap.capPaise, request_id: request.id, note: note.trim() || null });
        if (!c.ok) toast.error(`Approved this bill, but not the order: ${c.error}`);
        else toast.success(`Approved. This order may take the khata up to ${formatINR(c.data.capPaise)}`);
        return onDone();
      }
      toast.success(approve ? `Approved${r.data.amountPaise !== null ? ` up to ${formatINR(r.data.amountPaise)}` : ""}` : "Said no");
      onDone();
    } catch {
      setError("Could not reach the server. Check your connection.");
    } finally {
      setBusy(null);
    }
  }

  return (
    <article className="grid gap-3 rounded-2xl border bg-card p-4 shadow-xs">
      <header className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h3 className="font-semibold">
          {APPROVAL_KIND_LABELS[request.kind] ?? request.kind}
          {isDiscount ? ` · ${request.percent}%` : request.amountPaise !== null ? ` · ${formatINR(request.amountPaise)}` : ""}
        </h3>
        <span className="text-xs text-muted-foreground">
          {request.requestedByName ?? "Someone"}
          {request.deviceLabel ? ` on ${request.deviceLabel}` : ""}
          {request.outletName ? ` · ${request.outletName}` : ""} · {time(request.createdAt)}
        </span>
      </header>
      {request.summary ? <p className="text-sm">{request.summary}</p> : null}
      {request.documentLabel ? (
        <p className="text-xs text-muted-foreground">
          {request.documentType === "bill" && request.documentId ? (
            <Link href={`/app/sales/${request.documentId}`} className="text-primary underline-offset-4 hover:underline">
              {request.documentLabel}
            </Link>
          ) : (
            request.documentLabel
          )}
          {request.reason ? ` · ${request.reason}` : ""}
        </p>
      ) : null}

      {isDiscount ? (
        <div className="grid gap-2">
          <label className="flex items-center gap-2 text-sm">
            <span className="w-28 shrink-0 text-muted-foreground">Approve</span>
            <Input
              inputMode="decimal"
              value={percentText}
              onChange={(e) => {
                setPercentText(e.target.value);
                setError(null);
              }}
              className="tabular h-10 w-20 text-right"
              aria-label="Discount to approve, percent"
            />
            <span>%</span>
            {cap !== null && percentOk ? <span className="tabular ml-auto font-semibold">up to {formatINR(cap)}</span> : null}
          </label>
          {request.lines && request.lines.length > 1 ? (
            <fieldset className="grid gap-1">
              <legend className="mb-1 text-xs text-muted-foreground">On these items (untick to leave one out)</legend>
              {request.lines.map((l) => {
                const on = keys.includes(l.key);
                return (
                  <label key={l.key} className={cn("flex min-h-10 items-center gap-2 rounded-lg border px-3 text-sm", on ? "bg-background" : "bg-muted/50 text-muted-foreground")}>
                    <input
                      type="checkbox"
                      className="size-4"
                      checked={on}
                      onChange={() => setKeys(on ? keys.filter((k) => k !== l.key) : [...keys, l.key])}
                    />
                    <span className="min-w-0 flex-1 truncate">{l.label}</span>
                    <span className="tabular text-xs">{formatINR(l.amountPaise)}</span>
                  </label>
                );
              })}
            </fieldset>
          ) : null}
          {overOwnLimit ? <p className="text-xs text-amber-700">Your own limit is {request.maxDiscountPercent}%. Lower it, or the owner approves.</p> : null}
        </div>
      ) : null}

      {request.kind === "credit_limit" ? <OrderCreditCapField requestId={request.id} askedPaise={request.amountPaise} onChange={setOrderCap} /> : null}

      <Input value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} placeholder="Note for the cashier (optional)" aria-label="Note for the cashier" />

      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <div className="flex gap-2">
        <Button type="button" variant="outline" className="h-11 flex-1" disabled={busy !== null} onClick={() => void decide(false)}>
          {busy === "deny" ? <Loader2 className="animate-spin" aria-hidden /> : <X aria-hidden />} Say no
        </Button>
        <Button type="button" className="h-11 flex-[2]" disabled={busy !== null || (isDiscount ? overOwnLimit : !request.can)} onClick={() => void decide(true)}>
          {busy === "approve" ? <Loader2 className="animate-spin" aria-hidden /> : <Check aria-hidden />}
          Approve{cap !== null && percentOk ? ` ${formatINR(cap)}` : ""}
        </Button>
      </div>
    </article>
  );
}
