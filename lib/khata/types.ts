/**
 * Shapes returned by the khata SQL functions (supabase/migrations/20261219020*_khata_*.sql).
 * Money is integer paise. Dates are "YYYY-MM-DD" (IST).
 */

export const RECEIPT_MODES = ["cash", "upi", "card", "cheque", "bank_transfer"] as const;
export type ReceiptMode = (typeof RECEIPT_MODES)[number];

export const RECEIPT_MODE_LABELS: Record<ReceiptMode, string> = {
  cash: "Cash",
  upi: "UPI",
  card: "Card",
  cheque: "Cheque",
  bank_transfer: "Bank transfer",
};

/** An unpaid item a payment can settle: a bill, the opening balance or a debit correction. */
export type OpenItemKind = "invoice" | "opening" | "debit";

export interface OpenItem {
  kind: OpenItemKind;
  id: string;
  date: string;
  /** Bill number, "Opening balance", or the note of a debit correction. */
  label: string;
  amount_paise: number;
  due_paise: number;
  /** Part of it the customer disputes: "oldest first" skips the item (wave 2). */
  disputed_paise?: number;
}

/** Another group member's unpaid item (a branch's bill a head office may pay). */
export interface GroupOpenItem extends OpenItem {
  customer_id: string;
  customer_name: string;
}

export interface PendingCheque {
  id: string;
  number: string;
  date: string;
  amount_paise: number;
  reference: string | null;
}

export interface BouncedCheque {
  id: string;
  number: string;
  bounced_on: string;
  amount_paise: number;
  reference: string | null;
}

export interface KhataDispute {
  id: string;
  kind: OpenItemKind;
  item_id: string;
  label: string;
  date: string;
  amount_paise: number;
  reason: string;
  opened_at: string;
}

export interface KhataGroup {
  id: string;
  name: string;
  head_customer_id: string;
  members: Array<{ id: string; name: string; gstin: string | null; balance_paise: number }>;
}

export interface KhataSummary {
  customer_id: string;
  name: string;
  phone: string | null;
  /** What the customer owes now. Below zero: an advance they have with you. */
  balance_paise: number;
  advance_paise: number;
  credit_limit_paise: number | null;
  block_over_limit: boolean;
  opening: { id: string; amount_paise: number; date: string; note: string | null } | null;
  last_receipt: { id: string; number: string; date: string; amount_paise: number; mode: ReceiptMode } | null;
  /** Oldest first: the order a payment settles them. */
  open_items: OpenItem[];
  // ── wave 2 (absent before 20261221060000) ──
  /** Cheques received but not cleared: shown, not counted. */
  pending_cheques?: PendingCheque[];
  pending_cheque_paise?: number;
  /** Cheques returned unpaid in the last 180 days. */
  bounced_cheques?: BouncedCheque[];
  disputes?: KhataDispute[];
  disputed_paise?: number;
  group?: KhataGroup | null;
  group_open_items?: GroupOpenItem[];
  /** Last bounce charge used (pre-fills the bounce screen). */
  cheque_bounce_charge_paise?: number | null;
}

export type StatementKind =
  | "opening"
  | "debit"
  | "credit"
  | "bill"
  | "return"
  | "bill_payment"
  | "receipt"
  /** Store credit made from the customer's return (exchange): used on the new bill or kept. */
  | "store_credit"
  /** A bill paid with store credit. */
  | "store_credit_used"
  /** A cheque that has not cleared (or came back before clearing): shown, no money. */
  | "cheque_pending"
  /** A cheque returned unpaid (debit when it had been counted). */
  | "cheque_bounced"
  /** This customer's payment settled another group member's bill. */
  | "paid_for_member"
  /** Another group member's payment settled this customer's bill. */
  | "paid_by_member"
  /** A bill moved to another customer (posted by mistake), on the day it moved. */
  | "bill_moved";

export interface ChequeInfo {
  status: "pending" | "cleared" | "bounced" | "counted";
  reference?: string | null;
  received_on?: string;
  cleared_on?: string;
  bounced_on?: string;
  amount_paise?: number;
  was_counted?: boolean;
}

export interface StatementRow {
  date: string;
  kind: StatementKind;
  id: string;
  /** Bill, credit note or receipt number; the payment reference for a bill payment. */
  ref: string | null;
  /** Correction note, return reason or receipt note. */
  note: string | null;
  debit_paise: number;
  credit_paise: number;
  balance_paise: number;
  /** Bill: modes paid at the counter ("cash,upi"). Return: refund mode. Payment/receipt: mode. */
  modes: string | null;
  /** Return / bill payment: the bill number. Receipt: who handed the money over. */
  against: string | null;
  /** Bills (and returns, negative): taxable value and GST, for business customers. */
  taxable_paise: number | null;
  tax_paise: number | null;
  /** Receipt: what it settled. */
  settles: Array<{ label: string; amount_paise: number }> | null;
  // ── wave 2 extras (present only where they apply) ──
  /** cheque_pending: the amount waiting to clear (0 once it came back). */
  pending_paise?: number;
  cheque?: ChequeInfo;
  /** An open dispute on this bill or entry. */
  dispute?: { amount_paise: number; reason: string };
  /** Who on the family/office khata bought it. */
  bought_by?: string;
  /** This bill replaced one posted to another customer by mistake. */
  moved_from?: string;
  /** This (cancelled) bill moved to another customer. */
  moved?: boolean;
  /** bill_moved: the new bill's number. */
  moved_to?: string;
  /** paid_for_member / paid_by_member: the other member. */
  member_id?: string;
  /** paid_for_member: the payer's receipt number. */
  receipt?: string;
}

export interface Statement {
  customer: { id: string; name: string; phone: string | null; gstin: string | null; address: string | null };
  from: string;
  to: string;
  opening_paise: number;
  debit_paise: number;
  credit_paise: number;
  closing_paise: number;
  balance_now_paise: number;
  /** Cheques received and not cleared yet (not in the balance). */
  pending_cheque_paise?: number;
  rows: StatementRow[];
}

/** khata_public_statement adds the shop's details for the public page and PDF. */
export interface PublicStatement extends Statement {
  business: {
    name: string;
    legal_name: string;
    gstin: string | null;
    phone: string | null;
    upi_id: string | null;
    logo_path: string | null;
    brand_color: string | null;
    address: string | null;
  };
}

export interface DuesRow {
  customer_id: string;
  name: string;
  phone: string | null;
  balance_paise: number;
  age_0_30_paise: number;
  age_31_60_paise: number;
  age_61_90_paise: number;
  age_90_plus_paise: number;
  oldest_due_date: string | null;
  last_receipt_date: string | null;
  credit_limit_paise: number | null;
}

export interface ReceiptDetail {
  id: string;
  number: string;
  date: string;
  created_at: string;
  mode: ReceiptMode;
  amount_paise: number;
  /** Still not set against any bill (the advance from this receipt). */
  advance_paise: number;
  balance_after_paise: number;
  reference: string | null;
  payer_name: string | null;
  note: string | null;
  outlet: { id: string; name: string } | null;
  received_by: string | null;
  customer: { id: string; name: string; phone: string | null; gstin: string | null };
  balance_now_paise: number;
  /** Wave 2: a cheque's status (null: not a cheque, or one counted at once). */
  cheque_status?: "pending" | "cleared" | "bounced" | null;
  cheque_cleared_on?: string | null;
  cheque_bounced_on?: string | null;
  settled: Array<{
    kind: OpenItemKind;
    id: string;
    label: string;
    date: string;
    amount_paise: number;
    /** The bill was cancelled later and this money went back to the account. */
    reversed: boolean;
    due_now_paise: number;
  }>;
}

export interface ReceivePaymentResult {
  receiptId: string;
  receiptNumber: string;
  duplicate: boolean;
  advancePaise: number;
  balanceAfterPaise: number;
  /** A cheque kept "not cleared": nothing settled yet. */
  chequePending?: boolean;
}

/** khata_dues_flags: what "Who owes me" marks next to a customer. */
export interface DuesFlags {
  customer_id: string;
  pending_cheque_paise: number;
  bounced_cheques: number;
  last_bounced_on: string | null;
  disputed_paise: number;
  group_id: string | null;
  group_name: string | null;
}

/** Money that came in with no name, waiting to be matched to a customer. */
export interface UnmatchedReceipt {
  id: string;
  outlet_id: string;
  received_on: string;
  mode: ReceiptMode;
  amount_paise: number;
  payer_name: string | null;
  reference: string | null;
  note: string | null;
  created_at: string;
}

/** A cheque not cleared yet, across the business (for depositing / clearing). */
export interface PendingChequeRow extends PendingCheque {
  customer_id: string;
  customer_name: string;
}

/** khata_bill_move_notice: facts for "your entry was posted by mistake" (corrections seam). */
export interface BillMoveNotice {
  moved: boolean;
  cancelled: boolean;
  customer: { id: string; name: string; phone: string | null } | null;
  invoice_number: string;
  invoice_date: string;
  /** What the bill had put on this khata. */
  khata_paise: number;
  moved_on: string | null;
  to_invoice_number: string | null;
  reason: string | null;
  balance_now_paise: number | null;
}

/** What billing (POS, table settle) shows when khata/credit is chosen. */
export interface KhataStatus {
  customerId: string;
  name: string;
  balancePaise: number;
  advancePaise: number;
  limitPaise: number | null;
  blockOverLimit: boolean;
  /** This user may put a bill over the limit even when the business blocks it. */
  canOverride: boolean;
  /** The outlet this user bills at: a manager approves a bill over the limit there (PIN). */
  outletId?: string | null;
  /** For the receipt message when money is received from billing. */
  shopName: string;
}

export interface LinkedPayer {
  id: string;
  name: string;
  phone: string;
}
