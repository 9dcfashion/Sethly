/**
 * Browser side of the D23 rule (lib/controls/refusal.ts): log the cashier backing out of the
 * approval prompt for a sensitive action, once per attempt. Never throws, never blocks the screen.
 */
import { logRefusalAction } from "@/lib/controls/actions";
import { deviceInfo } from "@/lib/controls/device";
import { attemptLog, isSensitiveAction } from "@/lib/controls/refusal";

export interface RefusedAttempt {
  outletId: string;
  /** An approval kind (cancel_bill, reprint …) or refund / edit. */
  action: string;
  documentType?: string | null;
  documentId?: string | null;
  /** A cart's client_uuid when the bill is not saved yet. */
  documentRef?: string | null;
  documentLabel?: string | null;
}

/** The cashier closed the prompt without a manager. Ignored for a non-sensitive action (a discount). */
export function logBackedOut(a: RefusedAttempt): void {
  if (!isSensitiveAction(a.action)) return;
  if (!attemptLog.claim({ action: a.action, document: a.documentId ?? a.documentRef ?? null })) return;
  void logRefusalAction({
    outlet_id: a.outletId,
    action: a.action,
    document_type: a.documentType ?? null,
    document_id: a.documentId ?? null,
    document_label: a.documentLabel?.slice(0, 200) ?? null,
    device_key: deviceInfo().device_key,
    detail: { why: "backed_out" },
  }).catch(() => undefined);
}

/** The server already logged this attempt (a wrong PIN, the owner's no, no answer): do not count it again. */
export function markRefusalLogged(a: Pick<RefusedAttempt, "action" | "documentId" | "documentRef">): void {
  attemptLog.mark({ action: a.action, document: a.documentId ?? a.documentRef ?? null });
}

/**
 * Same as logBackedOut, for a page being closed (pagehide): a beacon, which the browser still
 * sends after the tab is gone (app/api/controls/refusal).
 */
export function beaconBackedOut(a: RefusedAttempt): void {
  if (!isSensitiveAction(a.action) || typeof navigator === "undefined" || typeof navigator.sendBeacon !== "function") return;
  if (!attemptLog.claim({ action: a.action, document: a.documentId ?? a.documentRef ?? null })) return;
  const body = JSON.stringify({
    outlet_id: a.outletId,
    action: a.action,
    document_type: a.documentType ?? null,
    document_id: a.documentId ?? null,
    document_label: a.documentLabel?.slice(0, 200) ?? null,
    device_key: deviceInfo().device_key,
    detail: { why: "backed_out" },
  });
  try {
    navigator.sendBeacon("/api/controls/refusal", new Blob([body], { type: "application/json" }));
  } catch {
    // Best effort: the page is closing.
  }
}
