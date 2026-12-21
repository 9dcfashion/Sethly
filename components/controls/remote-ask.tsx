"use client";

import { useEffect, useRef, useState } from "react";
import { CheckCircle2, Loader2, Smartphone, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { ApprovalKind, ApprovalRequest, GrantedApproval } from "@/lib/approvals/types";
import { approvalRequestStatusAction, cancelApprovalRequestAction, requestRemoteApprovalAction } from "@/lib/controls/actions";
import { deviceInfo } from "@/lib/controls/device";
import { grantedFromState } from "@/lib/controls/types";
import { formatINR } from "@/lib/money";

const POLL_MS = 3000;

type State =
  | { step: "sending" }
  | { step: "waiting"; requestId: string; approvers: string[] }
  | { step: "denied"; by: string | null; note: string | null }
  | { step: "expired" }
  | { step: "error"; message: string };

/**
 * "Ask on their phone": sends the request to the approvers' inbox (Approvals, with a badge
 * on the bell), then waits. The cashier's screen carries on by itself when the owner
 * approves (her % and the lines she ticked come back with it) or shows her "no".
 */
export function RemoteAsk({
  kind,
  request,
  onRefusedByServer,
  onApproved,
  onClose,
  onBack,
}: {
  kind: ApprovalKind;
  request: ApprovalRequest;
  /** The owner said no, or nobody answered in 10 minutes: the server logged it as a refused attempt. */
  onRefusedByServer?: () => void;
  onApproved: (approval: GrantedApproval) => void;
  onClose: () => void;
  onBack: () => void;
}) {
  const [state, setState] = useState<State>({ step: "sending" });
  const done = useRef(false);
  const refused = useRef(onRefusedByServer);
  useEffect(() => {
    refused.current = onRefusedByServer;
  }, [onRefusedByServer]);

  // Send once when shown.
  useEffect(() => {
    let live = true;
    requestRemoteApprovalAction({
      outlet_id: request.outletId,
      kind,
      percent: request.percent ?? null,
      amount_paise: request.amountPaise ?? null,
      reason: request.reason ?? null,
      summary: request.summary.slice(0, 300),
      document_type: request.documentType ?? null,
      document_id: request.documentId ?? null,
      document_ref: request.documentRef ?? null,
      document_label: request.documentLabel ?? null,
      lines: request.lines?.map((l) => ({ key: l.key, label: l.label.slice(0, 120), amount_paise: Math.max(0, Math.round(l.amountPaise)) })) ?? null,
      ...deviceInfo(),
    })
      .then((r) => {
        if (!live) return;
        if (!r.ok) return setState({ step: "error", message: r.error });
        setState({ step: "waiting", requestId: r.data.requestId, approvers: r.data.approvers });
      })
      .catch(() => live && setState({ step: "error", message: "Could not reach the server. Check your connection." }));
    return () => {
      live = false;
    };
    // Sent once per request shown.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Poll while waiting.
  const requestId = state.step === "waiting" ? state.requestId : null;

  // Closed with the X (or the page left) while still waiting: withdraw the request so the
  // owner is not asked about a bill nobody is waiting on.
  const waitingId = useRef<string | null>(null);
  useEffect(() => {
    waitingId.current = requestId;
  }, [requestId]);
  useEffect(
    () => () => {
      if (!done.current && waitingId.current) void cancelApprovalRequestAction({ request_id: waitingId.current }).catch(() => undefined);
    },
    [],
  );

  useEffect(() => {
    if (!requestId) return;
    let live = true;
    const tick = async () => {
      if (!live || done.current || document.visibilityState === "hidden") return;
      const r = await approvalRequestStatusAction({ request_id: requestId }).catch(() => null);
      if (!live || !r || !r.ok || done.current) return;
      const s = r.data;
      if (s.status === "approved") {
        const granted = grantedFromState(s, kind);
        if (granted) {
          done.current = true;
          onApproved(granted);
        }
      } else if (s.status === "denied") {
        done.current = true;
        refused.current?.();
        setState({ step: "denied", by: s.decidedByName, note: s.note });
      } else if (s.status === "expired" || s.status === "cancelled") {
        done.current = true;
        if (s.status === "expired") refused.current?.();
        setState({ step: "expired" });
      }
    };
    const timer = window.setInterval(() => void tick(), POLL_MS);
    const onVisible = () => void tick();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      live = false;
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [requestId, kind, onApproved]);

  async function stopWaiting(then: () => void) {
    done.current = true;
    if (requestId) await cancelApprovalRequestAction({ request_id: requestId }).catch(() => undefined);
    then();
  }

  return (
    <div className="grid gap-4" aria-live="polite">
      {state.step === "sending" ? (
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" aria-hidden /> Sending…
        </p>
      ) : state.step === "waiting" ? (
        <div className="grid gap-2 rounded-xl border bg-muted/40 p-4 text-sm">
          <p className="flex items-center gap-2 font-semibold">
            <Smartphone className="size-4 text-navy" aria-hidden /> Sent to {state.approvers.join(", ") || "the owner"}
          </p>
          <p className="flex items-center gap-2 text-muted-foreground">
            <Loader2 className="size-4 animate-spin" aria-hidden /> Waiting for an answer. This screen carries on by itself.
          </p>
          {request.amountPaise ? (
            <p className="text-xs text-muted-foreground">
              Asked: {request.percent != null ? `${request.percent}% · ` : ""}
              {formatINR(request.amountPaise)}
            </p>
          ) : null}
        </div>
      ) : state.step === "denied" ? (
        <p className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-800" role="alert">
          <XCircle className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            {state.by ?? "The owner"} said no{state.note ? `: ${state.note}` : "."}
          </span>
        </p>
      ) : state.step === "expired" ? (
        <p className="rounded-xl border p-4 text-sm text-muted-foreground">No answer in 10 minutes. Ask again, or ask the manager here with their PIN.</p>
      ) : (
        <p className="text-sm text-destructive" role="alert">
          {state.message}
        </p>
      )}

      <div className="flex flex-wrap justify-end gap-2">
        {state.step === "waiting" ? (
          <>
            <Button type="button" variant="ghost" onClick={() => void stopWaiting(onBack)}>
              Use a PIN instead
            </Button>
            <Button type="button" variant="outline" onClick={() => void stopWaiting(onClose)}>
              Stop waiting
            </Button>
          </>
        ) : state.step === "denied" ? (
          <Button type="button" onClick={onClose}>
            <CheckCircle2 aria-hidden /> OK
          </Button>
        ) : (
          <>
            <Button type="button" variant="ghost" onClick={onBack}>
              Use a PIN instead
            </Button>
            <Button type="button" variant="outline" onClick={onClose}>
              Close
            </Button>
          </>
        )}
      </div>
    </div>
  );
}
