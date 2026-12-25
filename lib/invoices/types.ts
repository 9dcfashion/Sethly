import type { Business, Outlet, SalesInvoice, SalesInvoiceItem, SalesPayment } from "@/lib/types/db";
import type { InvoiceTradeExtras } from "@/lib/trade/invoice";

/**
 * Only the business columns an invoice document prints (plus the two delivery switches the worker reads).
 * `invoice_tagline`, `signatory_label` and `fssai_number` are optional so a seller snapshot saved on a POS
 * device before they existed still prints (with no tagline, "Authorised Signatory" and no FSSAI line).
 */
export type InvoiceBusiness = Pick<
  Business,
  | "id"
  | "legal_name"
  | "trade_name"
  | "gst_scheme"
  | "state_code"
  | "address_line1"
  | "address_line2"
  | "city"
  | "pincode"
  | "phone"
  | "email"
  | "logo_path"
  | "brand_color"
  | "bank_name"
  | "bank_account_name"
  | "bank_account_number"
  | "ifsc"
  | "upi_id"
  | "invoice_terms"
  | "invoice_footer"
  | "hsn_digits"
> &
  Partial<
    Pick<
      Business,
      | "invoice_tagline"
      | "signatory_label"
      | "default_print_format"
      | "notify_email_enabled"
      | "notify_whatsapp_enabled"
      | "fssai_number"
    >
  >;

/**
 * The outlet the bill was issued from. `kind` (shop / restaurant) shapes the thermal slip and
 * `fssai_number` is the outlet's own FSSAI licence (the business number applies when it is null).
 * Both are optional for the same reason as above: POS seller snapshots made before they existed.
 */
export type InvoiceOutlet = Pick<
  Outlet,
  "id" | "name" | "address_line1" | "address_line2" | "city" | "pincode" | "state_code" | "phone"
> &
  Partial<Pick<Outlet, "kind" | "fssai_number">>;

export type InvoiceItemRow = Pick<
  SalesInvoiceItem,
  | "id"
  | "line_no"
  | "description"
  | "hsn_code"
  | "quantity"
  | "unit_code"
  | "unit_price_paise"
  | "price_includes_tax"
  | "discount_paise"
  | "taxable_paise"
  | "gst_rate"
  | "cess_rate"
  | "cgst_paise"
  | "sgst_paise"
  | "igst_paise"
  | "cess_paise"
  | "total_paise"
  | "mrp_paise"
  | "unit_price_exact_paise"
> &
  Partial<Pick<SalesInvoiceItem, "product_id">> & {
    /**
     * The product's category name, looked up when the bill is loaded (not stored on the line).
     * Groups the line on the category page; a typed line without one groups by its own name.
     */
    category?: string | null;
  };

export type InvoicePaymentRow = Pick<
  SalesPayment,
  "id" | "mode" | "amount_paise" | "reference" | "is_collection" | "received_on"
>;

/** Everything needed to render one invoice, in any format. */
export interface InvoiceBundle {
  invoice: SalesInvoice;
  items: InvoiceItemRow[];
  payments: InvoicePaymentRow[];
  business: InvoiceBusiness;
  outlet: InvoiceOutlet | null;
  /** Serials, second-hand margin lines and kit contents (lib/trade). Absent on POS-device snapshots. */
  trade?: InvoiceTradeExtras | null;
  /** The e-invoice IRN, when one is saved and not cancelled (lib/corrections). */
  irn?: { irn: string; ack_no: string; ack_date: string; signed_qr: string | null } | null;
  /** A bill of supply made while the business was under composition (it has switched to regular since). */
  madeUnderComposition?: boolean;
}
