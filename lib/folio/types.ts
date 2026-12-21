/** Shapes returned by the folio database functions (20261223030000_folio.sql). Money is paise. */

export type FolioStatus = "open" | "checked_out" | "cancelled";

/** One stay in the rooms list (folio_list). */
export interface FolioRow {
  id: string;
  folio_no: number;
  outlet_id: string;
  outlet_name: string;
  room_no: string;
  guest_name: string;
  guest_phone: string | null;
  guest_gstin: string | null;
  guest_company: string | null;
  customer_id: string;
  status: FolioStatus;
  check_in_at: string;
  check_in_date: string;
  expected_check_out: string | null;
  checked_out_at: string | null;
  nightly_rate_paise: number;
  nights: number | null;
  bill_count: number;
  charged_paise: number;
  owed_paise: number;
}

export interface FolioRecord {
  id: string;
  business_id: string;
  outlet_id: string;
  outlet_name: string;
  folio_no: number;
  room_no: string;
  guest_name: string;
  guest_phone: string | null;
  guest_gstin: string | null;
  guest_company: string | null;
  guest_address: string | null;
  guest_state_code: string | null;
  customer_id: string;
  nightly_rate_paise: number;
  room_gst_rate: number;
  check_in_at: string;
  check_in_date: string;
  expected_check_out: string | null;
  status: FolioStatus;
  nights: number | null;
  checked_out_at: string | null;
  room_invoice_id: string | null;
  room_client_uuid: string;
  notes: string | null;
}

export interface FolioLine {
  description: string;
  hsn_code: string | null;
  quantity: number | string;
  unit_code: string;
  unit_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number | string;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  total_paise: number;
}

export interface FolioBill {
  invoice_id: string;
  invoice_number: string;
  invoice_date: string;
  created_at: string;
  kind: "charge" | "room";
  status: string;
  outlet_name: string;
  document_type: string;
  customer_name: string | null;
  customer_gstin: string | null;
  taxable_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  igst_paise: number;
  cess_paise: number;
  round_off_paise: number;
  total_paise: number;
  charged_paise: number;
  owed_paise: number;
  lines: FolioLine[];
  credit_notes: Array<{ number: string; date: string; total_paise: number; taken_off_paise: number; refund_paise: number }>;
}

export interface FolioPayment {
  received_on: string;
  created_at: string;
  mode: string;
  amount_paise: number;
  reference: string | null;
  invoice_number: string;
  at_check_out: boolean;
}

export interface FolioStatement {
  folio: FolioRecord;
  bills: FolioBill[];
  payments: FolioPayment[];
  owed_paise: number;
}

/** A room the till can charge to (open stays at the outlet). */
export interface OpenRoom {
  folioId: string;
  roomNo: string;
  guestName: string;
  guestPhone: string | null;
  customerId: string;
  owedPaise: number;
}
