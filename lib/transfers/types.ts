/** Stock transfers between outlets (table `stock_transfers`, migration 20261208001100). */

export type TransferStatus = "posted" | "cancelled";

export interface TransferRow {
  id: string;
  business_id: string;
  /** Counts from 1 per business. Cancelled transfers keep their number. */
  transfer_no: number;
  from_outlet_id: string;
  to_outlet_id: string;
  /** Outlet names as they were when the transfer was made. */
  from_outlet_name: string;
  to_outlet_name: string;
  status: TransferStatus;
  note: string | null;
  created_by: string | null;
  created_at: string;
  cancelled_at: string | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  // Wave 2 (20261221070200). Optional: older rows read before the migration have none.
  /** move (old instant transfer) | challan (same GSTIN) | tax_invoice (another GSTIN). */
  doc_kind?: "move" | "challan" | "tax_invoice";
  /** Sent, not yet received at the other outlet. */
  in_transit?: boolean;
  dispatched_on?: string | null;
  received_at?: string | null;
  receive_note?: string | null;
  sales_invoice_id?: string | null;
  vehicle_no?: string | null;
  from_gstin?: string | null;
  to_gstin?: string | null;
}

export interface TransferItemRow {
  id: string;
  line_no: number;
  product_id: string;
  /** Product name as it was when the transfer was made. */
  product_name: string;
  /** numeric(12,3) as a decimal string. */
  quantity: string;
  unit_code: string;
  /** Value per unit on the document (cost on a challan, transfer price before GST on an invoice). */
  rate_paise?: number | null;
  gst_rate?: number | null;
  /** What the other outlet accepted, and what was damaged / missing on the way (after receiving). */
  received?: string | null;
  damaged?: string | null;
  damage_reason?: string | null;
}

/** One row of the transfers list. */
export interface TransferListRow extends Omit<TransferRow, "business_id" | "cancelled_by" | "created_by"> {
  itemCount: number;
  /** "Milk 4 LTR, Bread 2.5 PCS and 3 more". */
  summary: string;
}

export interface TransferDetail {
  transfer: TransferRow;
  items: TransferItemRow[];
  /** The tax invoice's number (tax-invoice transfers). */
  invoiceNumber?: string | null;
  receivedByName?: string | null;
  createdByName: string | null;
  cancelledByName: string | null;
}

/** A stock-tracked product offered by the transfer form's search. */
export interface TransferProductOption {
  id: string;
  name: string;
  sku: string | null;
  unit_code: string;
  /** Stock at the source outlet, as a decimal string ("0" when none was ever recorded). */
  stock: string;
  /** For a tax-invoice transfer: the product's GST rate and its cost before tax (null when unknown or hidden). */
  gst_rate?: number;
  cost_paise?: number | null;
}

/** A line the form starts with (when sending a past transfer again). */
export interface TransferDraftLine {
  product: TransferProductOption;
  quantity: string;
}
