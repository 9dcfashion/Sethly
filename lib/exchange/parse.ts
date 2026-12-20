/**
 * Turn the JSON of the return_bill / find_bills_for_return / exchange_result
 * functions into the screen's types. Pure, so it is unit tested.
 */
import type { RefundMode } from "./math";
import type { ExchangeResult, FoundBill, RefundRow, ReturnBill, StoreCredit } from "./types";

type Json = Record<string, unknown>;

const num = (v: unknown): number => (v === null || v === undefined ? 0 : Number(v));
const str = (v: unknown): string | null => (v === null || v === undefined || v === "" ? null : String(v));
/** Postgres numeric → plain decimal string ("3.000" → "3"). */
const qty = (v: unknown): string => {
  const s = String(v ?? "0");
  return s.includes(".") ? s.replace(/0+$/, "").replace(/\.$/, "") || "0" : s;
};

function valueCredited(v: unknown) {
  if (!v || typeof v !== "object") return null;
  const j = v as Json;
  return {
    taxablePaise: num(j.taxable_paise),
    cgstPaise: num(j.cgst_paise),
    sgstPaise: num(j.sgst_paise),
    igstPaise: num(j.igst_paise),
    cessPaise: num(j.cess_paise),
  };
}

export function parseReturnBill(raw: unknown, decimalUnits: ReadonlySet<string>): ReturnBill {
  const data = raw as Json;
  const inv = data.invoice as Json;
  const lines = (data.lines as Json[] | null) ?? [];
  return {
    id: String(inv.id),
    invoiceNumber: String(inv.invoice_number),
    invoiceDate: String(inv.invoice_date),
    outletId: String(inv.outlet_id),
    status: inv.status === "cancelled" ? "cancelled" : "posted",
    supplyType: inv.supply_type === "b2b" ? "b2b" : "b2c",
    customer: {
      id: str(inv.customer_id),
      name: str(inv.customer_name),
      phone: str(inv.customer_phone),
      email: str(inv.customer_email),
      gstin: str(inv.customer_gstin),
      address: str(inv.customer_address),
      pincode: str(inv.customer_pincode),
      stateCode: str(inv.customer_state_code),
    },
    totalPaise: num(inv.total_paise),
    roundOffPaise: num(inv.round_off_paise),
    amountDuePaise: num(inv.amount_due_paise),
    returnedRoundOffPaise: num(data.returned_round_off_paise),
    daysSinceSale: num(data.days_since_sale),
    windowDays: data.window_days === null || data.window_days === undefined ? null : num(data.window_days),
    lines: lines.map((l) => {
      const r = (l.returned as Json | null) ?? {};
      const quantity = qty(l.quantity);
      const returnedQty = qty(r.quantity);
      const unitCode = String(l.unit_code ?? "PCS");
      return {
        id: String(l.id),
        lineNo: num(l.line_no),
        productId: str(l.product_id),
        description: String(l.description ?? ""),
        hsnCode: str(l.hsn_code),
        unitCode,
        unitPricePaise: num(l.unit_price_paise),
        discountPaise: num(l.discount_paise),
        gstRate: num(l.gst_rate),
        trackInventory: l.track_inventory === true,
        noReturn: l.no_return === true,
        noReturnReason: str(l.no_return_reason),
        batch: l.batch && typeof l.batch === "object"
          ? { id: String((l.batch as Json).id), batchNo: str((l.batch as Json).batch_no), expiryDate: str((l.batch as Json).expiry_date) }
          : null,
        // A line sold as 0.5 kg must be returnable as 0.25 even if the unit list changed since.
        allowDecimal: decimalUnits.has(unitCode) || quantity.includes(".") || returnedQty.includes("."),
        quantity,
        taxablePaise: num(l.taxable_paise),
        cgstPaise: num(l.cgst_paise),
        sgstPaise: num(l.sgst_paise),
        igstPaise: num(l.igst_paise),
        cessPaise: num(l.cess_paise),
        totalPaise: num(l.total_paise),
        returned: {
          quantity: returnedQty,
          taxablePaise: num(r.taxable_paise),
          cgstPaise: num(r.cgst_paise),
          sgstPaise: num(r.sgst_paise),
          igstPaise: num(r.igst_paise),
          cessPaise: num(r.cess_paise),
        },
        // wave 2: part of a line is worked out like the database does (credit_line_split), and a
        // price drop already given on the line is not given again.
        cessRate: num(l.cess_rate),
        priceIncludesTax: typeof l.price_includes_tax === "boolean" ? l.price_includes_tax : undefined,
        valueCredited: valueCredited(l.value_credited),
      };
    }),
    creditNotes: ((data.credit_notes as Json[] | null) ?? []).map((c) => ({
      id: String(c.id),
      number: String(c.credit_note_number),
      date: String(c.credit_note_date),
      totalPaise: num(c.total_paise),
    })),
    payments: ((data.payments as Json[] | null) ?? []).map((p) => ({ mode: String(p.mode), amountPaise: num(p.amount_paise) })),
    storeCreditPaidPaise: num(data.store_credit_paid_paise),
    storeCreditBackPaise: num(data.store_credit_back_paise),
  };
}

/** The rows of credit_note_refund_list (credit note page, exchange result, refund_failed). */
export function parseRefundRows(rows: unknown): RefundRow[] {
  return ((rows as Json[] | null) ?? []).map((r) => ({
    id: String(r.id),
    mode: String(r.mode) as RefundRow["mode"],
    amountPaise: num(r.amount_paise),
    status: r.status === "failed" ? "failed" : "paid",
    reference: str(r.reference),
    storeCreditCode: str(r.store_credit_code),
    replacesId: str(r.replaces_id),
    note: str(r.note),
    failedAt: str(r.failed_at),
    failureNote: str(r.failure_note),
    failedByName: str(r.failed_by_name),
    approvedByName: str(r.approved_by_name),
    createdAt: String(r.created_at ?? ""),
    createdByName: str(r.created_by_name),
  }));
}

export function parseFoundBills(rows: unknown): FoundBill[] {
  return ((rows as Json[] | null) ?? []).map((r) => ({
    id: String(r.id),
    invoiceNumber: String(r.invoice_number),
    invoiceDate: String(r.invoice_date),
    customerName: str(r.customer_name),
    customerPhone: str(r.customer_phone),
    totalPaise: num(r.total_paise),
    status: r.status === "cancelled" ? "cancelled" : "posted",
    itemCount: num(r.item_count),
    fullyReturned: r.fully_returned === true,
  }));
}

export function parseExchangeResult(raw: unknown): ExchangeResult {
  const r = raw as Json;
  const mode = str(r.refund_mode);
  return {
    exchangeId: String(r.exchange_id),
    creditNoteId: String(r.credit_note_id),
    creditNoteNumber: String(r.credit_note_number),
    returnPaise: num(r.return_paise),
    invoiceId: str(r.invoice_id),
    invoiceNumber: str(r.invoice_number),
    setAgainstDuePaise: num(r.set_against_due_paise),
    appliedPaise: num(r.applied_paise),
    newBillPaise: num(r.new_bill_paise),
    customerPaysPaise: num(r.customer_pays_paise),
    refundPaise: num(r.refund_paise),
    refundMode: (mode as RefundMode | null) ?? null,
    keptPaise: num(r.kept_paise),
    storeCreditCode: str(r.store_credit_code),
    outsideWindow: r.outside_window === true,
    duplicate: r.duplicate === true,
    warnings: ((r.warnings as Array<{ code: string; message: string }> | null) ?? []).map((w) => ({ code: String(w.code), message: String(w.message) })),
    refunds: parseRefundRows(r.refunds),
  };
}

export function parseStoreCredits(rows: unknown): StoreCredit[] {
  return ((rows as Json[] | null) ?? []).map((r) => ({
    id: String(r.id),
    code: String(r.code),
    balancePaise: num(r.balance_paise),
    originalPaise: num(r.original_paise),
    customerName: str(r.customer_name),
    customerPhone: str(r.customer_phone),
    createdAt: String(r.created_at),
  }));
}
