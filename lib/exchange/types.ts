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
