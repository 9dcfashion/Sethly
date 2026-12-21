/**
 * Wave 3 controls (D23): what counts as a refused attempt, on the till's side.
 *
 * The owner's rule: a refused attempt is logged when an action that needs approval does not get
 * it. The server logs three of the four cases itself (the approver says no, a wrong PIN, a phone
 * request that runs out: 20261223050000). The fourth is only seen here: the cashier backs out of
 * the approval prompt for a SENSITIVE action (cancel / void a paid bill, a dish or order after
 * KOT, a reprint after payment, a paid bill's payment mode, a refund or return, an edit). Backing
 * out of a discount request does not count.
 *
 * One attempt is logged once: the same action on the same bill within a minute (the cancel box,
 * then the PIN pad inside it) is one attempt. No server or React code here, so it is unit tested.
 */
import type { ApprovalKind } from "@/lib/approvals/types";

/** Actions whose prompt, closed without approval, is a refused attempt. Same list as controls_sensitive_action(). */
export const SENSITIVE_ACTIONS = ["cancel_bill", "reprint", "payment_mode", "void_item", "cancel_order", "return_override", "refund", "edit", "delete"] as const;
export type SensitiveAction = (typeof SENSITIVE_ACTIONS)[number];

export function isSensitiveAction(action: ApprovalKind | string | null | undefined): action is SensitiveAction {
  return !!action && (SENSITIVE_ACTIONS as readonly string[]).includes(action);
}

/** How long one attempt lasts: a second back-out of the same thing within this is the same attempt. */
export const ATTEMPT_WINDOW_MS = 60_000;

export interface AttemptKey {
  action: string;
  /** The bill / order / cart it was about (id or ref), if any. */
  document?: string | null;
}

const keyOf = (k: AttemptKey) => `${k.action}:${k.document ?? ""}`;

/**
 * Remembers the attempts already counted on this screen. `claim` says whether this one still
 * has to be logged (and marks it); `mark` records one the server logged itself.
 */
export class AttemptLog {
  private seen = new Map<string, number>();

  constructor(private readonly now: () => number = Date.now) {}

  mark(key: AttemptKey): void {
    this.seen.set(keyOf(key), this.now());
  }

  /** True the first time within the window; false for the same attempt again. */
  claim(key: AttemptKey): boolean {
    const at = this.seen.get(keyOf(key));
    const now = this.now();
    if (at !== undefined && now - at < ATTEMPT_WINDOW_MS) return false;
    this.seen.set(keyOf(key), now);
    return true;
  }
}

/** The one log of this browser tab. */
export const attemptLog = new AttemptLog();

/** "Why" words for a refused attempt in the logs. */
export const REFUSAL_WHY_WORDS: Record<string, string> = {
  backed_out: "backed out without a manager",
  expired: "no answer from the owner in 10 minutes",
  denied: "the owner said no",
};
