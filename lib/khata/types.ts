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
  | "store_credit_used";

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
