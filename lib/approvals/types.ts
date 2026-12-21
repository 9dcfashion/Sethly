/**
 * Manager approval by PIN (docs: supabase/migrations/20261219060000_controls_approvals.sql).
 *
 * The seam for any feature that needs "ask the manager on the spot":
 *   client  const approval = useApproval();  …  const ok = await approval.request("discount", {...});
 *           → shows "Needs manager approval": the manager picks their name and types the PIN
 *           → resolves to { id, approverName } (or null when the cashier gives up)
 *   server  pass `ok.id` to your action; the action calls a `*_approved` RPC (or
 *           `use_approval()` inside your own SQL function) which checks the approval and
 *           lets exactly that action through, once.
 */

export const APPROVAL_KINDS = [
  "discount",
  "void_item",
  "comp_item",
  "cancel_order",
  "cancel_bill",
  "reprint",
  "payment_mode",
  "cash_pickup",
  "cash_variance",
  "day_unlock",
  "other",
  "return_override",
  "credit_limit",
  "backdated_bill",
] as const;

export type ApprovalKind = (typeof APPROVAL_KINDS)[number];

export const APPROVAL_DOCUMENT_TYPES = ["bill", "order", "order_item", "cart", "payment", "shift", "cash_movement", "day", "customer"] as const;
export type ApprovalDocumentType = (typeof APPROVAL_DOCUMENT_TYPES)[number];

/** What the manager is asked to approve. */
export interface ApprovalRequest {
  outletId: string;
  /** Discount asked for, in percent of the bill before discount. */
  percent?: number | null;
  amountPaise?: number | null;
  reason?: string | null;
  documentType?: ApprovalDocumentType | null;
  documentId?: string | null;
  /** A POS cart's client_uuid (the bill does not exist yet). */
  documentRef?: string | null;
  /** Shown to the manager and in the log: "Bill A/0012", "2 × Veg biryani". */
  documentLabel?: string | null;
  /** One line for the manager: what happens when they approve. */
  summary: string;
  /**
   * A discount: the bill's lines it may cover. The owner approving from her phone can
   * narrow it ("bakery items only"); the rupee cap is then worked out from those lines.
   */
  lines?: ApprovalLine[] | null;
  /** Open straight on "Ask on their phone" (wave 3: one tap at the till when the manager is away). */
  startRemote?: boolean;
}

/** A line of the bill a discount may cover. amountPaise: what the line comes to before the discount. */
export interface ApprovalLine {
  key: string;
  label: string;
  amountPaise: number;
}

/** A granted approval, valid for 10 minutes and for one action. */
export interface GrantedApproval {
  id: string;
  approverName: string;
  kind: ApprovalKind;
  percent: number | null;
  amountPaise: number | null;
  /** The lines the discount is for (approved from the phone); null or missing = the whole bill. */
  lineKeys?: string[] | null;
  /** "PIN typed while that manager was on another device" and the like (shown in the log). */
  flags?: string[];
  /** "pin" (typed here) or "remote" (approved on their phone). */
  via?: "pin" | "remote";
}

/** Someone who can approve, for the list on the cashier's screen. */
export interface ApproverOption {
  userId: string;
  name: string;
  roleName: string;
  hasPin: boolean;
  /** May approve this request (for a discount: their own limit covers it). */
  can: boolean;
  maxDiscountPercent: number;
  /** Has the app open on a device right now (approvals bell, last 5 minutes). */
  online?: boolean;
}

/** Plain words for each kind, for the log and the dialog title. */
export const APPROVAL_KIND_LABELS: Record<ApprovalKind, string> = {
  discount: "Discount over the limit",
  void_item: "Dish cancelled after KOT",
  comp_item: "Dish given free",
  cancel_order: "Order cancelled after KOT",
  cancel_bill: "Bill cancelled",
  reprint: "Bill reprinted",
  payment_mode: "Payment mode fixed",
  cash_pickup: "Cash taken out",
  cash_variance: "Cash difference",
  day_unlock: "Closed day changed",
  other: "Approval",
  return_override: "Return or refund needs a manager",
  credit_limit: "Khata over the credit limit",
  backdated_bill: "Back-dated offline bill",
};

/** Messages for the hints the approval RPCs raise. */
export const APPROVAL_HINT_MESSAGES: Record<string, string> = {
  approval_invalid: "This approval is for something else. Ask the manager again.",
  approval_used: "This approval has already been used. Ask the manager again.",
  approval_expired: "The manager's approval has run out (10 minutes). Ask again.",
  day_locked: "This day has been closed. A manager has to approve this.",
  not_approver: "Only people who can approve need a PIN. Give their role \"Approve with a PIN\" first.",
  request_closed: "This request has already been answered or withdrawn.",
  request_expired: "This request has run out (10 minutes). The cashier can ask again.",
  no_approver: "Nobody at this outlet can approve this. The owner can give a manager the \"Approve with a PIN\" permission.",
  too_many: "Too many requests. Wait a few minutes and try again.",
};

/** What the grant RPC answers when it does not approve, in words for the PIN pad. */
export function grantErrorMessage(error: string, extra: { attemptsLeft?: number | null; lockedUntil?: string | null } = {}): string {
  switch (error) {
    case "wrong_pin": {
      const left = extra.attemptsLeft ?? null;
      return left !== null && left <= 2
        ? `Wrong PIN. ${left} ${left === 1 ? "try" : "tries"} left before it locks for 15 minutes.`
        : "Wrong PIN. Try again.";
    }
    case "locked": {
      const until = extra.lockedUntil ? new Date(extra.lockedUntil) : null;
      const minutes = until ? Math.max(1, Math.ceil((until.getTime() - Date.now()) / 60000)) : 15;
      return `Too many wrong PINs. This PIN is locked for ${minutes} more ${minutes === 1 ? "minute" : "minutes"}.`;
    }
    case "no_pin":
      return "This person has not set a PIN yet. They can set one under Approvals.";
    case "not_allowed":
      return "This person cannot approve this. Pick someone else.";
    case "too_many":
      return "Too many tries. Wait a few minutes and try again.";
    default:
      return "Could not check the PIN. Please try again.";
  }
}

/** 4 to 6 digits. */
export function isValidPin(pin: string): boolean {
  return /^\d{4,6}$/.test(pin);
}

/** PINs nobody should use: all one digit, or a straight run (1234, 9876). */
export function isWeakPin(pin: string): boolean {
  if (!isValidPin(pin)) return true;
  if (/^(\d)\1+$/.test(pin)) return true;
  const digits = pin.split("").map(Number);
  const up = digits.every((d, i) => i === 0 || d === (digits[i - 1] + 1) % 10);
  const down = digits.every((d, i) => i === 0 || d === (digits[i - 1] + 9) % 10);
  return up || down;
}
