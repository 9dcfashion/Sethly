/**
 * Wave 2 controls: approval from the owner's phone, borrowed-PIN signals, the business
 * day, payment attempts and the "needs attention" list. The database does the work
 * (supabase/migrations/20261221040000 to 20261221040400); this file has the shapes and
 * the small pure rules the screens share. No server or browser code here.
 */
import type { ApprovalKind, ApprovalLine, GrantedApproval } from "@/lib/approvals/types";
import { formatDate } from "@/lib/dates";
import { percentOf } from "@/lib/gst/engine";

export type { ApprovalLine };

/** A request waiting in the approver's inbox. */
export interface PendingRequest {
  id: string;
  kind: ApprovalKind;
  outletName: string | null;
  requestedByName: string | null;
  percent: number | null;
  amountPaise: number | null;
  reason: string | null;
  summary: string | null;
  documentType: string | null;
  documentId: string | null;
  documentLabel: string | null;
  lines: ApprovalLine[] | null;
  deviceLabel: string | null;
  createdAt: string;
  expiresAt: string;
  /** This approver may approve it (for a discount: up to their own limit). */
  can: boolean;
  maxDiscountPercent: number;
}

export type RequestStatus = "pending" | "approved" | "denied" | "cancelled" | "expired";

export interface RequestState {
  status: RequestStatus;
  decidedByName: string | null;
  note: string | null;
  approval: {
    id: string;
    approverName: string;
    percent: number | null;
    amountPaise: number | null;
    /** Keys of the lines the discount is for; null = the whole bill. */
    lineKeys: string[] | null;
  } | null;
}

/** The approval the asking feature continues with, once the request is approved. */
export function grantedFromState(state: RequestState, kind: ApprovalKind): GrantedApproval | null {
  if (state.status !== "approved" || !state.approval) return null;
  return {
    id: state.approval.id,
    approverName: state.approval.approverName,
    kind,
    percent: state.approval.percent,
    amountPaise: state.approval.amountPaise,
    lineKeys: state.approval.lineKeys,
    flags: [],
    via: "remote",
  };
}

/**
 * The rupee cap an approver agrees to: their % of each line they ticked (null = every line),
 * rounded line by line like the till rounds each line's discount (decide_approval_request).
 */
export function approvalCapPaise(lines: readonly ApprovalLine[], keys: readonly string[] | null, percent: number): number {
  const picked = keys === null ? lines : lines.filter((l) => keys.includes(l.key));
  if (percent <= 0) return 0;
  return picked.reduce((sum, l) => sum + percentOf(Math.max(0, Math.round(l.amountPaise)), percent), 0);
}

/** Ticking every line is the same as the whole bill. */
export function normaliseLineKeys(lines: readonly ApprovalLine[], keys: readonly string[]): string[] | null {
  const set = new Set(keys);
  return lines.every((l) => set.has(l.key)) ? null : lines.filter((l) => set.has(l.key)).map((l) => l.key);
}

/** "15% off · ₹273" style headline for a request. */
export function requestHeadline(r: Pick<PendingRequest, "kind" | "percent" | "amountPaise">, inr: (paise: number) => string): string {
  if (r.kind === "discount" && r.percent !== null) return `${r.percent}% off${r.amountPaise !== null ? ` · ${inr(r.amountPaise)}` : ""}`;
  return r.amountPaise !== null ? inr(r.amountPaise) : "";
}

// ── Payment attempts ─────────────────────────────────────────────────────────

export type AttemptStatus =
  | "pending"
  | "failed"
  | "success"
  | "late_success"
  | "refunded"
  | "kept_as_credit"
  | "to_verify"
  | "verified"
  | "not_received";

export const ATTEMPT_STATUS_WORDS: Record<AttemptStatus, string> = {
  pending: "Waiting",
  failed: "Did not come",
  success: "Received",
  late_success: "Came in late: give it back",
  refunded: "Given back",
  kept_as_credit: "Kept as the customer's credit",
  to_verify: "To verify",
  verified: "Received",
  not_received: "Not received",
};

/** What can be done next with an attempt, in order of how often it is the answer. */
export function attemptNextSteps(status: AttemptStatus, opts: { approver: boolean; onPaidBill: boolean }): AttemptStatus[] {
  switch (status) {
    case "pending":
      return opts.onPaidBill ? ["failed", "late_success"] : ["success", "failed"];
    case "failed":
      return ["late_success"];
    case "late_success":
      return opts.approver ? ["refunded", "kept_as_credit"] : ["refunded"];
    case "to_verify":
      return opts.approver ? ["verified", "not_received"] : [];
    case "not_received":
      return opts.approver ? ["verified"] : [];
    default:
      return [];
  }
}

// ── Needs attention ──────────────────────────────────────────────────────────

export interface Attention {
  upi_to_verify: Array<{ id: string; invoice_id: string | null; invoice_number: string | null; amount_paise: number; reference: string | null; created_at: string }>;
  late_payments: Array<{ id: string; invoice_id: string | null; invoice_number: string | null; mode: string; amount_paise: number; reference: string | null; created_at: string }>;
  waiting: Array<{ id: string; invoice_id: string | null; invoice_number: string | null; mode: string; amount_paise: number; created_at: string; by_name: string | null }>;
  duplicates: Array<{ a_id: string; a_number: string; b_id: string; b_number: string; total_paise: number; a_at: string; b_at: string; later_id: string; later_number: string }>;
  negative_stock: Array<{ product_id: string; name: string; quantity: number | string; unit_code: string }>;
  events: Array<{ id: string; kind: string; action: string | null; by_name: string | null; document_id: string | null; document_label: string | null; detail: Record<string, unknown>; created_at: string }>;
  /** Marked "did not come" in the last 3 hours (not in the count): one tap if it came in late. */
  recent_failed: Array<{ id: string; invoice_id: string; invoice_number: string; mode: string; amount_paise: number; created_at: string; by_name: string | null }>;
  reprints_today: number;
  count: number;
}

export const EMPTY_ATTENTION: Attention = {
  upi_to_verify: [],
  late_payments: [],
  waiting: [],
  duplicates: [],
  negative_stock: [],
  events: [],
  recent_failed: [],
  reprints_today: 0,
  count: 0,
};

/** Back-dating flags in plain words. */
export const BACKDATE_FLAG_WORDS: Record<string, string> = {
  dated_before_last_bill: "dated before a bill this tablet made earlier",
  clock_moved_back: "made before the tablet's own last sync (clock set back)",
  too_old: "older than the hours allowed",
};

/** One line for a control event in the list. */
export function eventLine(e: Pick<Attention["events"][number], "kind" | "action" | "by_name" | "document_label" | "detail">, inr: (paise: number) => string): string {
  const d = e.detail ?? {};
  const doc = e.document_label ?? "a bill";
  switch (e.kind) {
    case "backdated": {
      const flags = Array.isArray(d.flags) ? (d.flags as string[]).map((f) => BACKDATE_FLAG_WORDS[f] ?? f) : [];
      const how =
        d.accepted === "approved"
          ? `accepted with ${String(d.approved_by ?? "the manager")}'s OK`
          : d.accepted === "own_ok"
            ? `accepted on ${String(e.by_name ?? "the maker")}'s own OK (owner or manager)`
            : d.accepted === "manager_ok"
              ? `accepted by ${String(d.approved_by ?? "the manager")} on the till`
              : d.closed_day
                ? "dated a closed day (sent by an old till)"
                : "accepted from an old till";
      const when = d.redated_from ? `, first dated ${formatDate(String(d.redated_from))}` : d.invoice_date ? ` dated ${formatDate(String(d.invoice_date))}` : "";
      // Wave 3: who made it on the till and whose login synced it.
      const who =
        typeof d.billed_by_name === "string" && d.billed_by_name
          ? `, billed offline by ${d.billed_by_name}${typeof d.synced_by_name === "string" && d.synced_by_name !== d.billed_by_name ? ` · synced by ${d.synced_by_name}` : ""}`
          : "";
      return `Offline bill ${doc}${when}${who}: ${how}${flags.length ? ` (${flags.join("; ")})` : ""}`;
    }
    case "after_close":
      return `Bill ${doc}${typeof d.total_paise === "number" ? ` ${inr(d.total_paise)}` : ""} made after ${d.closed_date ? formatDate(String(d.closed_date)) : "the day"} was closed: counted on ${d.business_date ? formatDate(String(d.business_date)) : "the next day"}`;
    case "alert":
      // Wave 3: who, what and when ("3:31 pm cancelling a bill (A/2627/00002), backed out; …").
      return typeof d.summary === "string" && d.summary
        ? `${String(d.name ?? e.by_name ?? "Someone")} was refused ${String(d.count ?? 2)} times in 10 minutes: ${d.summary}`
        : `${String(d.name ?? e.by_name ?? "Someone")} was refused ${String(d.count ?? 2)} times in 10 minutes (last: ${e.document_label ?? e.action ?? "an action"})`;
    case "order_cancelled":
      // Wave 3 (D23 16:05): a pre-order cancelled after it went for making.
      return `${doc} cancelled after it went for making${typeof d.items === "string" && d.items ? ` (${d.items})` : ""} by ${e.by_name ?? "someone"}${
        d.approved_via === "own" ? "" : `, approved by ${String(d.approved_by ?? "a manager")}${d.approved_via === "remote" ? " from their phone" : ""}`
      }`;
    case "pin_borrowed":
      return `${String(d.approver ?? "A manager")}'s PIN typed on ${String(d.typed_on ?? "a till")} for ${String(d.requested_by ?? e.by_name ?? "a cashier")} while ${String(d.approver ?? "they")} had the app open on ${String(d.approver_on ?? "another device")}`;
    default:
      return `${e.kind}: ${doc}`;
  }
}

/** What a refused attempt was, in words. */
export const REFUSED_ACTION_WORDS: Record<string, string> = {
  discount: "a discount over the limit",
  void_item: "cancelling a dish after KOT",
  comp_item: "giving a dish free",
  cancel_order: "cancelling an order after KOT",
  cancel_bill: "cancelling (voiding) a bill",
  reprint: "a reprint",
  payment_mode: "changing a payment mode",
  cash_pickup: "taking cash out",
  return_override: "a return or refund",
  credit_limit: "khata over the limit",
  backdated_bill: "a back-dated bill",
  page: "opening a page their role cannot use",
  refund: "a refund",
  edit: "editing a paid bill",
  delete: "deleting",
};

/** "tried a reprint without a manager (backed out)" — the why of a refused attempt (wave 3). */
export function refusedLine(e: { kind: string; action: string | null; detail?: Record<string, unknown> | null }, who: string): string {
  const what = REFUSED_ACTION_WORDS[e.action ?? ""] ?? e.action ?? "something";
  if (e.kind === "pin_wrong") return `${who} typed a wrong PIN${e.detail?.approver ? ` for ${String(e.detail.approver)}` : ""}`;
  if (e.kind === "denied") return `${String(e.detail?.by ?? "The owner")} said no to ${who} (${what})${e.detail?.note ? `: ${String(e.detail.note)}` : ""}`;
  const why = e.detail?.why === "expired" ? " (no answer in 10 minutes)" : e.detail?.why === "backed_out" ? " (backed out)" : "";
  return `${who} tried ${what} without a manager${why}`;
}

// ── Business day ─────────────────────────────────────────────────────────────

/** "5:00 am" from "05:00"; "midnight" for "00:00". */
export function dayEndLabel(hhmm: string): string {
  const [h, m] = hhmm.split(":").map(Number);
  if (!Number.isFinite(h) || !Number.isFinite(m)) return hhmm;
  if (h === 0 && m === 0) return "midnight";
  const hour = h % 12 === 0 ? 12 : h % 12;
  return `${hour}:${String(m).padStart(2, "0")} ${h < 12 ? "am" : "pm"}`;
}

/** The choices offered for "the day ends at": midnight to 8 am, every half hour. */
export const DAY_END_CHOICES: string[] = Array.from({ length: 17 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);

/**
 * The discount to save after an approval: what was asked, or less when the owner approved a
 * lower % from her phone (an amount discount shrinks to the rupees she approved).
 */
export function approvedDiscount<D extends { kind: "percent"; percent: number } | { kind: "amount"; paise: number }>(
  asked: D,
  askedPercent: number,
  granted: { percent: number | null; amountPaise: number | null },
): D | { kind: "percent"; percent: number } | { kind: "amount"; paise: number } {
  if (granted.percent === null || granted.percent >= askedPercent) return asked;
  if (asked.kind === "percent") return { kind: "percent", percent: granted.percent };
  const paise = granted.amountPaise ?? Math.round((asked.paise * granted.percent) / Math.max(askedPercent, 0.01));
  return { kind: "amount", paise: Math.min(paise, asked.paise) };
}
