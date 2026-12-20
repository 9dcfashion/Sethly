/** What "Change buyer" will do (reissue_plan in 20261221020000_corrections.sql). */
export interface ReissuePlan {
  invoice_id: string;
  invoice_number: string;
  /** Why the buyer cannot be changed here, in plain words (null: it can). */
  blocked: string | null;
  method: "cancel" | "credit_note";
  why: string;
  month_locked: boolean;
  month_label: string;
  /** The bill is from an earlier month that is not locked: if its GSTR-1 is filed, lock it first. */
  earlier_month_open: boolean;
  irn: { irn: string; ack_no: string; ack_date: string; within_24h: boolean } | null;
  /** Money already paid that moves to the new bill. */
  paid_paise: number;
  /** Unpaid (khata) part that the new buyer will owe. */
  due_paise: number;
  old_customer_id: string | null;
  khata: { customer_id: string; balance_paise: number; limit_paise: number | null; after_paise: number; over: boolean } | null;
  needs_approval: boolean;
  day_closed: boolean;
}

export interface ReissueResult {
  reissue_id: string;
  new_invoice_id: string;
  new_invoice_number: string;
  method: "cancel" | "credit_note";
  credit_note_id: string | null;
  credit_note_number: string | null;
  irn_cancel_due: boolean;
  moved_paise: number;
  due_paise: number;
  over_limit: { limit_paise: number; balance_paise: number; over_paise: number } | null;
  old_customer_id: string | null;
  new_customer_id: string | null;
  duplicate: boolean;
}

export type ReissueOutcome = { done: true; result: ReissueResult } | { done: false; needsApproval: true; message: string };

export interface InvoiceIrn {
  irn: string;
  ack_no: string;
  ack_date: string;
  signed_qr: string | null;
  source: "manual" | "irp_json";
  status: "active" | "cancelled";
  cancel_reason_code: number | null;
  cancelled_at: string | null;
}

export interface ValueNoteResult {
  credit_note_id: string;
  credit_note_number: string;
  total_paise: number;
  adjusted_paise: number;
  refund_paise: number;
  duplicate: boolean;
}

export interface CommercialNoteResult {
  id: string;
  note_number: string;
  khata_paise: number;
  refund_paise: number;
  duplicate: boolean;
}

/** A bill line as the "Credit by amount" screen needs it. */
export interface CreditableLine {
  id: string;
  lineNo: number;
  description: string;
  gstRate: number;
  cessRate: number;
  taxFree: boolean;
  totalPaise: number;
  /** What is left after returns and earlier value notes. */
  leftPaise: number;
}
