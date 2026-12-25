import { formatDate } from "@/lib/dates";
import { COMPOSITION_DECLARATION, DOCUMENT_TITLES, type DocumentType } from "@/lib/gst/config";
import { upiPaymentUri } from "@/lib/gst/document";
import { formatRate, summariseByRate, type RateSummaryRow } from "@/lib/gst/engine";
import { getState, stateLabel, stateTaxName } from "@/lib/gst/states";
import { displayHsn, maskAccountNumber } from "@/lib/gst/validators";
import { amountInWords } from "@/lib/gst/words";
import { Decimal, formatQty, fractionalPaise, roundPaise } from "@/lib/money";
import { invoiceCoupon } from "@/lib/coupons/rules";
import type { PaymentMode } from "@/lib/types/db";
import { lineSavingPaise, mrpSavingsPaise } from "./savings";
import { invoiceOperatorNote } from "@/lib/channels/gst";
import type { InvoiceBundle } from "./types";
import { applyTradeExtras } from "@/lib/trade/invoice";

export interface InvoiceViewParty {
  name: string | null;
  phone: string | null;
  email: string | null;
  addressLines: string[];
  gstin: string | null;
  /** "Maharashtra (27)" on GST documents, "Maharashtra" on a cash memo, null when unknown. */
  state: string | null;
}

/**
 * How a line prints. A restaurant bill posts every part of the order as an ordinary line
 * (docs/RESTAURANTS.md §1): the dish ("Cappuccino (Large)"), each priced add-on as its own line
 * ("+ Extra shot"), a free dish at ₹0 ("Masala Dosa (complimentary)") and the service charge
 * ("Service charge (10%)"). The renderers draw each kind so the bill reads cleanly:
 *
 * - `item`: a normal line.
 * - `addon`: an add-on of the line above it ("+ " in front). Not numbered on the A4 bill; one row on the slip.
 * - `free`: priced at ₹0 (a complimentary dish, a free gift). Its amount prints as "Free".
 * - `charge`: one service / packing / delivery charge. Printed as a charge, not as "1 x price".
 */
export type InvoiceLineKind = "item" | "addon" | "free" | "charge";

/** What prints before the FSSAI licence number on every bill format. */
export const FSSAI_LABEL = "FSSAI Lic. No.";
/** The word printed instead of 0.00 for a line that costs nothing. */
export const FREE_LABEL = "Free";

const FSSAI_PATTERN = /^[0-9]{14}$/;
const ADDON_PATTERN = /^\+\s/;
const CHARGE_PATTERN = /^(service|packing|packaging|parcel|delivery|container) charges?\b/i;
/** Count units: a bare number says the same thing ("2" = 2 pieces = 2 numbers). */
const COUNT_UNITS = new Set(["PCS", "NOS"]);

export interface InvoiceViewLine {
  lineNo: number;
  /**
   * How the line prints (see InvoiceLineKind). Optional only because a slip saved on a POS
   * device before line kinds existed has none: treat a missing kind as "item".
   */
  kind?: InvoiceLineKind;
  description: string;
  /** Trimmed to the business's HSN digits. Empty on a cash memo. */
  hsn: string;
  quantity: string;
  unit: string;
  unitPricePaise: number;
  priceIncludesTax: boolean;
  discountPaise: number;
  /** Price per unit before GST: the Rate column of the A4 bill (see `preTaxPricing`). */
  ratePaise: number;
  /** Discount before GST: the Disc. column of the A4 bill. */
  preTaxDiscountPaise: number;
  taxablePaise: number;
  /** "18%". Empty when tax columns are hidden. */
  gstRate: string;
  cessRate: string;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
  totalPaise: number;
  /** Printed MRP per unit, only when the line sold below it ("MRP 520.00" under the item). */
  mrpPaise?: number | null;
  /** D01: on a bill with both, "service" (restaurant service, SAC 9963) or "goods". Absent otherwise. */
  part?: InvoicePart;
  /** The product's category, when the line has a product in one (the category page groups by it). */
  category?: string | null;
}

/** D01: the two parts of a mixed café bill, in print order. */
export type InvoicePart = "service" | "goods";
export const INVOICE_PART_LABELS: Record<InvoicePart, string> = { service: "Restaurant service", goods: "Goods" };

/**
 * D01 "one tax invoice with two parts": when a bill has restaurant service (SAC 9963…) and goods
 * (any other code), every line is marked with its part and the lines print service first, then
 * goods (in their own order within each part). A bill with only one kind, or a line without a
 * code, prints as before.
 */
export function withInvoiceParts(lines: InvoiceViewLine[]): InvoiceViewLine[] {
  if (lines.length < 2 || lines.some((l) => !l.hsn)) return lines;
  const partOf = (l: InvoiceViewLine): InvoicePart => (l.hsn.startsWith("9963") ? "service" : "goods");
  const parts = new Set(lines.map(partOf));
  if (parts.size < 2) return lines;
  const marked = lines.map((l) => ({ ...l, part: partOf(l) }));
  return [...marked.filter((l) => l.part === "service"), ...marked.filter((l) => l.part === "goods")];
}

export interface InvoiceViewPayment {
  mode: PaymentMode;
  label: string;
  amountPaise: number;
  reference: string | null;
  date: string;
  /** Collected later against a credit sale. */
  isCollection: boolean;
}

export interface InvoiceView {
  id: string;
  documentType: DocumentType;
  title: string;
  number: string;
  /** DD/MM/YYYY */
  date: string;
  cancelled: boolean;
  cancelReason: string | null;
  brandColor: string;
  logoPath: string | null;
  /** The line under the shop name, e.g. "Wholesale Dealer in: Fancy Jewellery". */
  tagline: string | null;
  /**
   * "FSSAI Lic. No. 12345678901234": the outlet's own licence, else the business's. Null when
   * neither has one. Printed on every format (FSSAI requires it on the bills of food businesses).
   * Optional only because a slip saved on a POS device before it existed has none.
   */
  fssai?: string | null;
  /**
   * Issued by a restaurant outlet. The thermal slip is then compact: the order number and table
   * (the bill's note) print large, counted items show no unit, and HSN/SAC and GST print once for
   * the bill instead of under every dish when the whole bill shares them. Optional like `fssai`.
   */
  restaurant?: boolean;

  /** GST documents only (tax invoice, bill of supply). False for a cash memo. */
  showGstFields: boolean;
  /** Tax rate and tax amount columns: tax invoices only. */
  showTax: boolean;
  showHsn: boolean;
  interState: boolean;
  /** The state half of intra-state GST: UTGST in a union territory without a legislature (Chandigarh…). */
  stateTax?: "SGST" | "UTGST";
  showCess: boolean;
  showDiscount: boolean;

  seller: InvoiceViewParty & {
    name: string;
    /** Legal name, only when it differs from the name shown. */
    legalName: string | null;
    outletName: string | null;
    /** One line: address, city, state, PIN (the address row of the A4 bill). Null when nothing is set. */
    addressRow: string | null;
  };
  /** Null when the bill has no customer details at all (walk-in sale). */
  recipient: InvoiceViewParty | null;
  /** Null on a cash memo. */
  placeOfSupply: string | null;
  /** "Yes" / "No". Null on a cash memo. */
  reverseCharge: "Yes" | "No" | null;

  lines: InvoiceViewLine[];
  totals: {
    subtotalPaise: number;
    discountPaise: number;
    taxablePaise: number;
    cgstPaise: number;
    sgstPaise: number;
    igstPaise: number;
    cessPaise: number;
    taxPaise: number;
    roundOffPaise: number;
    totalPaise: number;
  };
  /** "You saved ₹40": paid below MRP over the lines that have one. 0 when nothing. Optional for saved slips. */
  savedPaise?: number;
  /** Empty unless tax is shown. */
  taxSummary: Array<RateSummaryRow & { rateLabel: string }>;
  amountInWords: string;
  /** The tax (GST + cess, before round-off) in words. Tax invoices only. */
  taxAmountInWords: string | null;

  payments: InvoiceViewPayment[];
  paidPaise: number;
  amountDuePaise: number;

  bank: {
    bankName: string | null;
    accountName: string | null;
    accountNumber: string | null;
    /** For on-screen views, where the full number must not be shown. */
    accountNumberMasked: string | null;
    ifsc: string | null;
  } | null;
  /** Null when the business has no UPI ID or the bill is cancelled. */
  upi: {
    id: string;
    uri: string;
    /** The exact amount encoded in the QR: the balance due, or the bill total when nothing is due. */
    amountPaise: number;
    /** True when money is still owed on this bill. */
    due: boolean;
  } | null;

  notes: string | null;
  terms: string[];
  footer: string | null;
  /** "Composition taxable person, not eligible to collect tax on supplies." */
  declaration: string | null;
  /** "For {business name}" above the signatory title. */
  signatoryFor: string;
  /** The business's signature title, e.g. "Proprietor". "Authorised Signatory" when not set. */
  signatoryLabel: string;
  /** E-invoice: IRN, ack no / date and the IRP's signed QR (printed as a QR code). Optional for saved slips. */
  irn?: { irn: string; ackNo: string; ackDate: string; signedQr: string | null } | null;
  /** Wave 3: the coupon code given on this bill and its amount (already in the line discounts). Optional for saved slips. */
  coupon?: { code: string; discountPaise: number } | null;
}

export const DEFAULT_SIGNATORY_LABEL = "Authorised Signatory";

export const PAYMENT_MODE_LABELS: Record<PaymentMode, string> = {
  cash: "Cash",
  upi: "UPI",
  card: "Card",
  bank_transfer: "Bank transfer",
  credit: "Credit (to be paid)",
  advance: "Advance paid earlier",
  store_credit: "Credit note",
  exchange: "Old item in exchange",
  finance: "Finance (EMI)",
  bank_offer: "Bank offer",
  voucher: "Gift voucher",
  channel: "Paid on the app (payout)",
};

function clean(value: string | null | undefined): string | null {
  const v = (value ?? "").trim();
  return v.length > 0 ? v : null;
}

function splitLines(value: string | null | undefined): string[] {
  return (value ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
}

function joinParts(parts: Array<string | null | undefined>, separator = ", "): string | null {
  const kept = parts.map(clean).filter((p): p is string => p !== null);
  return kept.length > 0 ? kept.join(separator) : null;
}

/** State as printed: name and GST code on GST documents, the plain name otherwise. */
function printState(code: string | null | undefined, withCode: boolean): string | null {
  const state = getState(code);
  if (!state) return null;
  return withCode ? stateLabel(code) : state.name;
}

/**
 * The FSSAI licence number to print: the outlet's own, else the business's. Only a well-formed
 * 14-digit number is ever printed (the database checks the same shape); a malformed outlet value
 * falls back to the business number rather than printing something wrong.
 */
export function fssaiNumber(
  outlet: { fssai_number?: string | null } | null | undefined,
  business: { fssai_number?: string | null },
): string | null {
  for (const value of [outlet?.fssai_number, business.fssai_number]) {
    const v = (value ?? "").trim();
    if (FSSAI_PATTERN.test(v)) return v;
  }
  return null;
}

/** "FSSAI Lic. No. 12345678901234", or null when there is no number. */
export function fssaiText(number: string | null): string | null {
  return number ? `${FSSAI_LABEL} ${number}` : null;
}

/** Works out how a stored line prints (see InvoiceLineKind). */
export function invoiceLineKind(item: {
  description: string;
  quantity: number | string;
  unit_price_paise: number;
}): InvoiceLineKind {
  if (item.unit_price_paise === 0) return "free";
  const description = item.description.trim();
  if (ADDON_PATTERN.test(description)) return "addon";
  if (CHARGE_PATTERN.test(description) && Number(item.quantity) === 1) return "charge";
  return "item";
}

/** PCS and NOS are both plain counts: they need no unit after the number. */
export function isCountUnit(unit: string | null | undefined): boolean {
  const u = (unit ?? "").trim().toUpperCase();
  return u === "" || COUNT_UNITS.has(u);
}

/** "Total Items: 3 · Total Qty: 7" at the end of every bill. */
export interface QuantitySummary {
  /** Lines sold: items and free items. An add-on belongs to its dish, and a charge is not an item. */
  items: number;
  /** "7"; "2.5 KGS"; "7 PCS + 2.5 KGS" when the units differ (a kilo and a piece do not add up). */
  quantity: string;
  /** The total for each unit, in the order they first appear: [{ unit: "PCS", quantity: "7" }, …]. */
  byUnit: Array<{ unit: string; quantity: string }>;
}

/**
 * The bill's item count and total quantity. Takes printed lines (quantities like "1,234.5") or
 * stored ones (numbers). Pieces and numbers (PCS, NOS, none) are one count; every other unit
 * keeps its own total. Null when nothing on the bill is an item (a charges-only bill).
 */
export function quantitySummary(
  lines: ReadonlyArray<{ quantity: string | number; unit?: string | null; kind?: InvoiceLineKind }>,
): QuantitySummary | null {
  const groups = new Map<string, { unit: string; total: Decimal }>();
  let items = 0;
  for (const line of lines) {
    const kind = line.kind ?? "item";
    if (kind === "addon" || kind === "charge") continue;
    let qty: Decimal;
    try {
      qty = new Decimal(String(line.quantity).replace(/,/g, "").trim() || "0");
    } catch {
      continue;
    }
    if (!qty.isFinite()) continue;
    items++;
    const unit = (line.unit ?? "").trim().toUpperCase();
    const key = isCountUnit(unit) ? "" : unit;
    const group = groups.get(key) ?? { unit: key || unit, total: new Decimal(0) };
    // A count group is named after its first real unit ("PCS"), for when it prints beside kilos.
    if (!group.unit && unit) group.unit = unit;
    group.total = group.total.plus(qty);
    groups.set(key, group);
  }
  if (items === 0) return null;
  const byUnit = [...groups.values()].map((g) => ({ unit: g.unit || "PCS", quantity: formatQty(g.total.toString()), count: isCountUnit(g.unit) }));
  const quantity =
    byUnit.length === 1 && byUnit[0].count ? byUnit[0].quantity : byUnit.map((g) => `${g.quantity} ${g.unit}`).join(" + ");
  return { items, quantity, byUnit: byUnit.map(({ unit, quantity: q }) => ({ unit, quantity: q })) };
}

/** "Total Items: 3" / "Total Qty: 7": the two halves of the line every bill format prints. */
export function quantityLabels(summary: QuantitySummary): { items: string; quantity: string } {
  return { items: `Total Items: ${summary.items}`, quantity: `Total Qty: ${summary.quantity}` };
}

/**
 * The heading of the HSN column: "HSN/SAC" when the bill has services (a restaurant outlet, or any
 * code in chapter 99, the SAC codes), "HSN" otherwise. Renderers add "Code" where they have room.
 */
export function codeLabel(view: Pick<InvoiceView, "restaurant" | "lines">): "HSN" | "HSN/SAC" {
  return view.restaurant || view.lines.some((l) => l.hsn.startsWith("99")) ? "HSN/SAC" : "HSN";
}

/**
 * The Rate and Disc. columns of the A4 bill are printed before GST, so that on every line
 * Qty x Rate - Disc. = Amount (the taxable value), and the Amount column adds up to the
 * "Total Taxable Amount", as on the shopkeeper's own bill.
 *
 * - Price excludes tax: the unit price as entered; the discount was already given before tax.
 * - Price includes tax (MRP style): the discount was given on the tax-inclusive price, so
 *   pre-tax discount = discount / (1 + rate / 100) and rate = (taxable + pre-tax discount) / qty,
 *   each rounded half-up to the paisa. `rate` is the line's GST rate plus its cess rate, the
 *   same combined rate the engine backed out of the price (just the GST rate when there is no cess).
 *   Because the per-unit rate is rounded, Qty x Rate - Disc. can differ from the printed Amount by
 *   a few paise on odd quantities. The Amount is always the exact stored taxable value.
 */
export function preTaxPricing(item: {
  quantity: number | string;
  unit_price_paise: number;
  price_includes_tax: boolean;
  discount_paise: number;
  taxable_paise: number;
  gst_rate: number | string;
  cess_rate: number | string;
}): { ratePaise: number; discountPaise: number } {
  const rate = new Decimal(item.gst_rate || 0).plus(item.cess_rate || 0);
  const qty = new Decimal(String(item.quantity || 0));
  if (!item.price_includes_tax || rate.isZero() || qty.lessThanOrEqualTo(0)) {
    return { ratePaise: item.unit_price_paise, discountPaise: item.discount_paise };
  }
  const discountPaise = roundPaise(new Decimal(item.discount_paise).dividedBy(rate.dividedBy(100).plus(1)));
  const ratePaise = roundPaise(new Decimal(item.taxable_paise + discountPaise).dividedBy(qty));
  return { ratePaise, discountPaise };
}

/**
 * The Rate (before GST) of a line priced with fractions of a paisa, to 2 decimals of a paisa:
 * (taxable + pre-tax discount) / qty, so Qty x Rate - Disc. = Amount reads true on the bill.
 */
function exactRatePaise(
  item: { quantity: number | string; price_includes_tax: boolean; taxable_paise: number; gst_rate: number | string; cess_rate: number | string },
  exactPaise: number,
  preTaxDiscountPaise: number,
): number {
  const rate = new Decimal(item.gst_rate || 0).plus(item.cess_rate || 0);
  const qty = new Decimal(String(item.quantity || 0));
  if (!item.price_includes_tax || rate.isZero() || qty.lessThanOrEqualTo(0)) return exactPaise;
  return new Decimal(item.taxable_paise + preTaxDiscountPaise).dividedBy(qty).toDecimalPlaces(2, Decimal.ROUND_HALF_UP).toNumber();
}

/**
 * Turns the stored invoice into everything a renderer needs (A4 PDF, thermal
 * slip, public page, email). Pure: no I/O, no clock, no formatting of money
 * (each renderer formats paise for its own medium).
 */
export function buildInvoiceView(bundle: InvoiceBundle): InvoiceView {
  const { invoice, business, outlet } = bundle;
  const documentType = invoice.document_type;
  const isCashMemo = documentType === "cash_memo";
  const showGstFields = !isCashMemo;
  const showTax = documentType === "tax_invoice";
  const cancelled = invoice.status === "cancelled";
  const hsnDigits = business.hsn_digits ?? 4;

  // ── Seller ────────────────────────────────────────────────────────────────
  const sellerName = clean(business.trade_name) ?? business.legal_name.trim();
  const legalName = clean(business.legal_name);
  // The bill is issued from the outlet, so its address is printed; the business address is the fallback.
  const outletHasAddress = !!outlet && !!(clean(outlet.address_line1) || clean(outlet.city));
  const addressSource = outletHasAddress ? outlet! : business;
  const sellerAddress = [
    clean(addressSource.address_line1),
    clean(addressSource.address_line2),
    joinParts([addressSource.city, addressSource.pincode], " - "),
  ].filter((l): l is string => l !== null);
  const sellerState = printState(invoice.seller_state_code, showGstFields);
  const sellerAddressRow = joinParts([
    addressSource.address_line1,
    addressSource.address_line2,
    addressSource.city,
    sellerState,
    addressSource.pincode,
  ]);

  // ── Recipient ─────────────────────────────────────────────────────────────
  const customerAddress = splitLines(invoice.customer_address);
  const pincode = clean(invoice.customer_pincode);
  if (pincode && !customerAddress.some((l) => l.includes(pincode))) {
    if (customerAddress.length > 0) customerAddress[customerAddress.length - 1] += ` - ${pincode}`;
    else customerAddress.push(pincode);
  }
  const recipientFields: InvoiceViewParty = {
    name: clean(invoice.customer_name),
    phone: clean(invoice.customer_phone),
    email: clean(invoice.customer_email),
    addressLines: customerAddress,
    gstin: showGstFields ? clean(invoice.customer_gstin) : null,
    state: printState(invoice.customer_state_code, showGstFields),
  };
  const hasRecipient =
    !!(recipientFields.name || recipientFields.phone || recipientFields.email || recipientFields.gstin) ||
    recipientFields.addressLines.length > 0;

  // ── Lines ─────────────────────────────────────────────────────────────────
  const items = [...bundle.items].sort((a, b) => a.line_no - b.line_no);
  const lines: InvoiceViewLine[] = items.map((item) => {
    const pricing = preTaxPricing(item);
    // Display bug 2b: an exact price (₹2.0627 a tablet) prints its rate exactly too, so that
    // Qty x Rate visibly gives the Amount (10 x 1.965 = 19.65, not 10 x 1.97).
    const exact = fractionalPaise(item.unit_price_exact_paise != null ? Number(item.unit_price_exact_paise) : null);
    return {
      lineNo: item.line_no,
      kind: invoiceLineKind(item),
      description: item.description,
      hsn: showGstFields ? displayHsn(item.hsn_code, hsnDigits) : "",
      quantity: formatQty(item.quantity),
      unit: item.unit_code,
      // D09: a unit price with fractions of a paisa (₹2.0627 a tablet) prints exactly.
      unitPricePaise: item.unit_price_exact_paise != null ? Number(item.unit_price_exact_paise) : item.unit_price_paise,
      priceIncludesTax: item.price_includes_tax,
      discountPaise: item.discount_paise,
      ratePaise: exact !== null ? exactRatePaise(item, exact, pricing.discountPaise) : pricing.ratePaise,
      preTaxDiscountPaise: pricing.discountPaise,
      taxablePaise: item.taxable_paise,
      gstRate: showTax ? formatRate(item.gst_rate) : "",
      cessRate: showTax && Number(item.cess_rate) > 0 ? formatRate(item.cess_rate) : "",
      cgstPaise: showTax ? item.cgst_paise : 0,
      sgstPaise: showTax ? item.sgst_paise : 0,
      igstPaise: showTax ? item.igst_paise : 0,
      cessPaise: showTax ? item.cess_paise : 0,
      totalPaise: item.total_paise,
      mrpPaise: lineSavingPaise({ mrpPaise: item.mrp_paise, quantity: item.quantity, totalPaise: item.total_paise }) > 0 ? item.mrp_paise : null,
      category: item.category?.trim() || null,
    };
  });

  const printedLines = showGstFields ? withInvoiceParts(lines) : lines;

  const taxSummary = showTax
    ? summariseByRate(
        items.map((i) => ({
          gstRate: String(i.gst_rate),
          taxablePaise: i.taxable_paise,
          cgstPaise: i.cgst_paise,
          sgstPaise: i.sgst_paise,
          igstPaise: i.igst_paise,
          cessPaise: i.cess_paise,
        })),
      ).map((row) => ({ ...row, rateLabel: formatRate(row.gstRate) }))
    : [];

  // ── Payments ──────────────────────────────────────────────────────────────
  const payments: InvoiceViewPayment[] = bundle.payments.map((p) => ({
    mode: p.mode,
    // "Credit note ACN/2627/00004": the slip says which credit note paid (exchange / store credit).
    label:
      p.mode === "store_credit" && clean(p.reference)
        ? `Credit note ${clean(p.reference)}`
        : p.mode === "credit" && /^Room \S/.test(clean(p.reference) ?? "")
          ? // Room service on a hotel guest's room (lib/folio): paid at check-out.
            `Charged to room ${clean(p.reference)!.slice(5)} (paid at check-out)`
          : (PAYMENT_MODE_LABELS[p.mode] ?? p.mode),
    amountPaise: p.amount_paise,
    reference: clean(p.reference),
    date: formatDate(p.received_on),
    isCollection: p.is_collection,
  }));
  const paidPaise = bundle.payments.filter((p) => p.mode !== "credit").reduce((sum, p) => sum + p.amount_paise, 0);
  const amountDuePaise = cancelled ? 0 : invoice.amount_due_paise;

  // ── Bank and UPI ──────────────────────────────────────────────────────────
  const accountNumber = clean(business.bank_account_number);
  const bankFields = {
    bankName: clean(business.bank_name),
    accountName: clean(business.bank_account_name),
    accountNumber,
    accountNumberMasked: accountNumber ? maskAccountNumber(accountNumber) : null,
    ifsc: clean(business.ifsc),
  };
  const hasBank = !!(bankFields.bankName || bankFields.accountName || bankFields.accountNumber || bankFields.ifsc);

  const upiId = clean(business.upi_id);
  const upiAmount = amountDuePaise > 0 ? amountDuePaise : invoice.total_paise;
  const upi =
    upiId && !cancelled
      ? {
          id: upiId,
          uri: upiPaymentUri({
            upiId,
            payeeName: sellerName,
            amountPaise: upiAmount,
            note: `Bill ${invoice.invoice_number}`,
          }),
          amountPaise: upiAmount,
          due: amountDuePaise > 0,
        }
      : null;

  const showCess = showTax && (invoice.cess_paise > 0 || items.some((i) => i.cess_paise > 0));
  const taxPaise = showTax ? invoice.cgst_paise + invoice.sgst_paise + invoice.igst_paise + invoice.cess_paise : 0;

  // Specialist trades (serials, margin scheme, kits) adjust the finished view; unchanged without them.
  return applyTradeExtras({
    id: invoice.id,
    documentType,
    title: DOCUMENT_TITLES[documentType],
    number: invoice.invoice_number,
    date: formatDate(invoice.invoice_date),
    cancelled,
    cancelReason: cancelled ? clean(invoice.cancel_reason) : null,
    brandColor: /^#[0-9A-Fa-f]{6}$/.test(business.brand_color ?? "") ? business.brand_color : "#191D3D",
    logoPath: clean(business.logo_path),
    tagline: clean(business.invoice_tagline),
    // Not tied to the GST scheme: a café without GST registration still prints its FSSAI licence.
    fssai: fssaiText(fssaiNumber(outlet, business)),
    restaurant: outlet?.kind === "restaurant",

    showGstFields,
    showTax,
    // A code on a charge line alone (the service charge's SAC) is no reason for an HSN column of blanks.
    showHsn: showGstFields && lines.some((l) => l.kind !== "charge" && l.hsn.length > 0),
    interState: invoice.is_inter_state,
    stateTax: stateTaxName(invoice.place_of_supply_state ?? invoice.seller_state_code),
    showCess,
    showDiscount: items.some((i) => i.discount_paise > 0),

    seller: {
      name: sellerName,
      legalName: legalName && legalName !== sellerName ? legalName : null,
      outletName: clean(outlet?.name),
      addressRow: sellerAddressRow,
      phone: clean(outlet?.phone) ?? clean(business.phone),
      email: clean(business.email),
      addressLines: sellerAddress,
      // Never a GSTIN on a cash memo, whatever is stored.
      gstin: showGstFields ? clean(invoice.seller_gstin) : null,
      state: sellerState,
    },
    recipient: hasRecipient ? recipientFields : null,
    placeOfSupply: showGstFields ? printState(invoice.place_of_supply_state, true) : null,
    reverseCharge: showGstFields ? (invoice.reverse_charge ? "Yes" : "No") : null,

    lines: printedLines,
    totals: {
      subtotalPaise: invoice.subtotal_paise,
      discountPaise: invoice.discount_paise,
      taxablePaise: invoice.taxable_paise,
      cgstPaise: showTax ? invoice.cgst_paise : 0,
      sgstPaise: showTax ? invoice.sgst_paise : 0,
      igstPaise: showTax ? invoice.igst_paise : 0,
      cessPaise: showTax ? invoice.cess_paise : 0,
      taxPaise,
      roundOffPaise: invoice.round_off_paise,
      totalPaise: invoice.total_paise,
    },
    savedPaise: mrpSavingsPaise(items.map((i) => ({ mrpPaise: i.mrp_paise, quantity: i.quantity, totalPaise: i.total_paise }))),
    taxSummary,
    amountInWords: invoice.amount_in_words,
    taxAmountInWords: showTax ? amountInWords(taxPaise) : null,

    payments,
    paidPaise,
    amountDuePaise,

    bank: hasBank ? bankFields : null,
    upi,

    // An app order says which app, and that the app pays the GST on the food (section 9(5)).
    notes: [clean(invoice.notes), invoiceOperatorNote(invoice)].filter(Boolean).join(" · ") || null,
    terms: splitLines(business.invoice_terms),
    footer: clean(business.invoice_footer),
    // Bills of supply only, including those made before the business left composition (reprints after the switch).
    declaration:
      invoice.document_type === "bill_of_supply" && (business.gst_scheme === "composition" || bundle.madeUnderComposition)
        ? COMPOSITION_DECLARATION
        : null,
    signatoryFor: `For ${sellerName}`,
    signatoryLabel: clean(business.signatory_label) ?? DEFAULT_SIGNATORY_LABEL,
    coupon: (() => {
      const c = invoiceCoupon((invoice as { meta?: unknown }).meta);
      return c ? { code: c.code, discountPaise: c.paise } : null;
    })(),
    irn:
      bundle.irn && !cancelled
        ? { irn: bundle.irn.irn, ackNo: bundle.irn.ack_no, ackDate: bundle.irn.ack_date, signedQr: bundle.irn.signed_qr }
        : null,
  }, bundle);
}
