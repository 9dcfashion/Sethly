import type { BillLine, RefundMode } from "./math";

/** A bill found by number, phone or name on the return screen. */
export interface FoundBill {
  id: string;
  invoiceNumber: string;
  invoiceDate: string;
  customerName: string | null;
  customerPhone: string | null;
  totalPaise: number;
  status: "posted" | "cancelled";
  itemCount: number;
  fullyReturned: boolean;
}

export interface ReturnBillLine extends BillLine {
  lineNo: number;
  productId: string | null;
  description: string;
  hsnCode: string | null;
  unitCode: string;
  unitPricePaise: number;
  /** Line discount plus its share of any bill discount. */
  discountPaise: number;
  gstRate: number;
  trackInventory: boolean;
  allowDecimal: boolean;
  /** "Cannot be returned" (made to order, tinted, cut to length): a manager has to allow it. */
  noReturn: boolean;
  noReturnReason: string | null;
  /** The batch this line was sold from (pharmacy batch pick), checked when it comes back. */
  batch: { id: string; batchNo: string | null; expiryDate: string | null } | null;
}

export interface ReturnBillCustomer {
  id: string | null;
  name: string | null;
  phone: string | null;
  email: string | null;
  gstin: string | null;
  address: string | null;
  pincode: string | null;
  stateCode: string | null;
}

/** Everything the return screen needs about the original bill. */
export interface ReturnBill {
  id: string;
  invoiceNumber: string;
  invoiceDate: string;
  outletId: string;
  status: "posted" | "cancelled";
  supplyType: "b2b" | "b2c";
  customer: ReturnBillCustomer;
  totalPaise: number;
  roundOffPaise: number;
  amountDuePaise: number;
  returnedRoundOffPaise: number;
  daysSinceSale: number;
  /** Null: any age is accepted. */
  windowDays: number | null;
  lines: ReturnBillLine[];
  creditNotes: Array<{ id: string; number: string; date: string; totalPaise: number }>;
  /** How the bill was paid, biggest first (store credit, card, UPI ...). */
  payments: Array<{ mode: string; amountPaise: number }>;
  /** Store credit the bill was paid with, and how much of it earlier returns already gave back as credit. */
  storeCreditPaidPaise: number;
  storeCreditBackPaise: number;
}

/** One way the money of a credit note went back (or a refund the bank rejected). */
export interface RefundRow {
  id: string;
  mode: RefundMode | "store_credit";
  amountPaise: number;
  status: "paid" | "failed";
  reference: string | null;
  storeCreditCode: string | null;
  replacesId: string | null;
  note: string | null;
  failedAt: string | null;
  failureNote: string | null;
  failedByName: string | null;
  approvedByName: string | null;
  createdAt: string;
  createdByName: string | null;
}

export interface ExchangeResult {
  exchangeId: string;
  creditNoteId: string;
  creditNoteNumber: string;
  returnPaise: number;
  invoiceId: string | null;
  invoiceNumber: string | null;
  setAgainstDuePaise: number;
  appliedPaise: number;
  newBillPaise: number;
  customerPaysPaise: number;
  refundPaise: number;
  refundMode: RefundMode | null;
  keptPaise: number;
  storeCreditCode: string | null;
  outsideWindow: boolean;
  duplicate: boolean;
  warnings: Array<{ code: string; message: string }>;
  /** Every way the money went back (store credit, cash, UPI ...). */
  refunds: RefundRow[];
}

/** Store credit that can pay for a bill. */
export interface StoreCredit {
  id: string;
  code: string;
  balancePaise: number;
  originalPaise: number;
  customerName: string | null;
  customerPhone: string | null;
  createdAt: string;
}
