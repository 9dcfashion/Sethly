"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Delete, Loader2, ShieldCheck } from "lucide-react";
import { RemoteAsk } from "@/components/controls/remote-ask";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { grantApprovalAction, listApproversAction } from "@/lib/approvals/actions";
import type { ApprovalKind, ApprovalRequest, ApproverOption, GrantedApproval } from "@/lib/approvals/types";
import { deviceInfo } from "@/lib/controls/device";
import { logBackedOut, markRefusalLogged } from "@/lib/controls/log-refusal";
import { cn } from "@/lib/utils";

interface Pending {
  kind: ApprovalKind;
  request: ApprovalRequest;
  resolve: (approval: GrantedApproval | null) => void;
  /** The server already logged this attempt as refused (a wrong PIN, the owner's no, no answer in time). */
  serverLogged?: boolean;
}

/**
 * "Needs manager approval" on the same screen. Any feature can use it:
 *
 *   const approval = useApproval();
 *   …
 *   const ok = await approval.request("discount", { outletId, percent: 15, documentType: "cart", documentRef: cart.clientUuid,
 *                                                   summary: "15% off this bill (₹300)" });
 *   if (ok) await myAction({ ..., approval_id: ok.id });
 *   …
 *   return <>{…}{approval.dialog}</>;
 *
 * The manager picks their name and types their PIN on this device, or (wave 2) the
 * cashier taps "Ask on their phone" and the owner approves from anywhere: the screen
 * carries on by itself. Resolves to the approval, or null when the cashier closes the
 * dialog. Closing it for a sensitive action (cancel a bill, a reprint, a refund …, not a
 * discount) is a refused attempt (wave 3 rule, lib/controls/refusal.ts): two in 10 minutes
 * alert the owner. `startRemote` opens straight on "Ask on their phone" (one tap at the till).
 */
export function useApproval() {
  const [pending, setPending] = useState<Pending | null>(null);
  const pendingRef = useRef<Pending | null>(null);

  const request = useCallback((kind: ApprovalKind, req: ApprovalRequest) => {
    // A second request while one is open answers the first one with "no".
    pendingRef.current?.resolve(null);
    return new Promise<GrantedApproval | null>((resolve) => {
      const next = { kind, request: req, resolve };
      pendingRef.current = next;
      setPending(next);
    });
  }, []);

  const finish = useCallback((approval: GrantedApproval | null) => {
    const current = pendingRef.current;
    if (current && !approval) {
      const r = current.request;
      const attempt = {
        outletId: r.outletId,
        action: current.kind,
        documentType: r.documentType ?? null,
        documentId: r.documentId ?? null,
        documentRef: r.documentRef ?? null,
        documentLabel: r.documentLabel ?? r.summary.slice(0, 200),
      };
      // Counted once: by the server (wrong PIN, the owner's no, no answer) or here (backed out).
      if (current.serverLogged) markRefusalLogged(attempt);
      else logBackedOut(attempt);
    }
    current?.resolve(approval);
    pendingRef.current = null;
    setPending(null);
  }, []);

  const markServerLogged = useCallback(() => {
    if (pendingRef.current) pendingRef.current.serverLogged = true;
  }, []);

  const dialog = (
    <AskManagerDialog
      open={pending !== null}
      kind={pending?.kind ?? "other"}
      request={pending?.request ?? null}
      onDone={finish}
      onServerRefusal={markServerLogged}
    />
  );

  return { request, dialog };
}

function AskManagerDialog({
  open,
  kind,
  request,
  onDone,
  onServerRefusal,
}: {
  open: boolean;
  kind: ApprovalKind;
  request: ApprovalRequest | null;
  onDone: (approval: GrantedApproval | null) => void;
  onServerRefusal: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onDone(null)}>
      <DialogContent className="sm:max-w-sm">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <ShieldCheck className="size-5 text-saffron" aria-hidden />
            Needs manager approval
          </DialogTitle>
          <DialogDescription>{request?.summary ?? ""}</DialogDescription>
        </DialogHeader>
        {/* A fresh form for every request: no PIN or name carries over. */}
        {open && request ? <ApprovalForm kind={kind} request={request} onDone={onDone} onServerRefusal={onServerRefusal} /> : null}
      </DialogContent>
    </Dialog>
  );
}

const KEYS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "", "0", "del"] as const;

function ApprovalForm({
  kind,
  request,
  onDone,
  onServerRefusal,
}: {
  kind: ApprovalKind;
  request: ApprovalRequest;
  onDone: (approval: GrantedApproval | null) => void;
  /** The server logged a refused attempt for this request (wrong PIN, the owner's no, no answer). */
  onServerRefusal: () => void;
}) {
  const [remote, setRemote] = useState(!!request.startRemote);
  const [approvers, setApprovers] = useState<ApproverOption[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [approverId, setApproverId] = useState<string | null>(null);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let live = true;
    listApproversAction({ outlet_id: request.outletId, kind, percent: request.percent ?? null })
      .then((result) => {
        if (!live) return;
        if (!result.ok) return setLoadError(result.error);
        setApprovers(result.data);
        const usable = result.data.filter((a) => a.can && a.hasPin);
        if (usable.length === 1) setApproverId(usable[0].userId);
      })
      .catch(() => live && setLoadError("Could not reach the server. Check your connection."));
    return () => {
      live = false;
    };
  }, [kind, request.outletId, request.percent]);

  useEffect(() => {
    if (approverId) inputRef.current?.focus();
  }, [approverId]);

  async function submit() {
    if (!approverId) return setError("Tap the name of the person approving");
    if (!/^\d{4,6}$/.test(pin)) return setError("The PIN is 4 to 6 digits");
    setBusy(true);
    setError(null);
    try {
      const result = await grantApprovalAction({
        outlet_id: request.outletId,
        approver_id: approverId,
        pin,
        kind,
        percent: request.percent ?? null,
        amount_paise: request.amountPaise ?? null,
        reason: request.reason ?? null,
        document_type: request.documentType ?? null,
        document_id: request.documentId ?? null,
        document_ref: request.documentRef ?? null,
        document_label: request.documentLabel ?? null,
        ...deviceInfo(),
        lines: request.lines?.map((l) => ({ key: l.key, label: l.label, amount_paise: l.amountPaise })) ?? null,
      });
      if (result.ok) return onDone(result.data);
      // A wrong PIN is logged by the server as a refused attempt (grant_manager_approval).
      if (/^Wrong PIN/.test(result.error)) onServerRefusal();
      setError(result.error);
      setPin("");
      inputRef.current?.focus();
    } catch {
      setError("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  function press(key: (typeof KEYS)[number]) {
    setError(null);
    if (key === "del") return setPin((p) => p.slice(0, -1));
    if (key) setPin((p) => (p.length < 6 ? p + key : p));
  }

  const usable = (approvers ?? []).filter((a) => a.can && a.hasPin);
  const canAskRemote = (approvers ?? []).some((a) => a.can);

  if (remote) {
    return (
      <RemoteAsk
        kind={kind}
        request={request}
        onRefusedByServer={onServerRefusal}
        onApproved={onDone}
        onClose={() => onDone(null)}
        onBack={() => setRemote(false)}
      />
    );
  }

  return (
    <form
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        // The dialog is portalled, but React events still bubble to the form that opened it.
        e.stopPropagation();
        void submit();
      }}
    >
      {request.reason ? <p className="rounded-lg bg-muted/60 px-3 py-2 text-sm">Reason: {request.reason}</p> : null}

      <div className="grid gap-2">
        <p className="text-sm font-medium">Who is approving?</p>
        {loadError ? (
          <p className="text-sm text-destructive" role="alert">
            {loadError}
          </p>
        ) : approvers === null ? (
          <p className="flex items-center gap-2 text-sm text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Loading…
          </p>
        ) : approvers.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            Nobody else at this outlet can approve this (nobody approves their own request). The owner can set their own PIN
            under Approvals, or give a manager the &quot;Approve with a PIN&quot; permission.
          </p>
        ) : (
          <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Person approving">
            {approvers.map((a) => {
              const disabled = !a.can || !a.hasPin;
              const note = !a.hasPin ? "no PIN yet" : !a.can ? (kind === "discount" ? `up to ${a.maxDiscountPercent}%` : "cannot approve this") : a.roleName;
              return (
                <button
                  key={a.userId}
                  type="button"
                  role="radio"
                  aria-checked={approverId === a.userId}
                  disabled={disabled}
                  onClick={() => {
                    setApproverId(a.userId);
                    setError(null);
                  }}
                  className={cn(
                    "flex min-h-11 flex-col items-start rounded-lg border px-3 py-1.5 text-left text-sm transition-colors",
                    approverId === a.userId ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
                    disabled && "cursor-not-allowed opacity-50",
                  )}
                >
                  <span className="flex items-center gap-1.5 font-semibold">
                    {a.name}
                    {a.online ? <span className="size-2 rounded-full bg-emerald-500" aria-label="has the app open" /> : null}
                  </span>
                  <span className={cn("text-xs", approverId === a.userId ? "text-white/80" : "text-muted-foreground")}>{note}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      {usable.length > 0 ? (
        <div className="grid gap-2">
          <label htmlFor="approval-pin" className="text-sm font-medium">
            PIN
          </label>
          <Input
            ref={inputRef}
            id="approval-pin"
            type="password"
            inputMode="numeric"
            autoComplete="off"
            pattern="[0-9]*"
            maxLength={6}
            value={pin}
            disabled={!approverId || busy}
            placeholder={approverId ? "4 to 6 digits" : "Tap a name first"}
            aria-invalid={!!error}
            onChange={(e) => {
              setPin(e.target.value.replace(/\D/g, "").slice(0, 6));
              setError(null);
            }}
            className="tabular h-12 text-center text-2xl tracking-[0.5em]"
          />
          {/* Phones: a big keypad so the manager does not wait for the keyboard. */}
          <div className="grid grid-cols-3 gap-2 sm:hidden">
            {KEYS.map((key, i) =>
              key === "" ? (
                <span key={i} />
              ) : (
                <Button
                  key={key}
                  type="button"
                  variant="outline"
                  className="h-12 text-lg"
                  disabled={!approverId || busy}
                  aria-label={key === "del" ? "Delete" : key}
                  onClick={() => press(key)}
                >
                  {key === "del" ? <Delete aria-hidden /> : key}
                </Button>
              ),
            )}
          </div>
        </div>
      ) : null}

      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      {canAskRemote ? (
        <Button
          type="button"
          variant="outline"
          className="h-11"
          disabled={busy}
          onClick={() => setRemote(true)}
        >
          Not here? Ask on their phone
        </Button>
      ) : null}

      <DialogFooter className="gap-2">
        <Button type="button" variant="outline" onClick={() => onDone(null)} disabled={busy}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !approverId || pin.length < 4}>
          {busy ? <Loader2 className="animate-spin" aria-hidden /> : null}
          Approve
        </Button>
      </DialogFooter>
    </form>
  );
}
