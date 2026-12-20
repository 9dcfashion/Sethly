import "server-only";
import type { ServerClient } from "@/lib/supabase/server";
import type { Business, Outlet } from "@/lib/types/db";
import type { EinvoiceInput, EinvoiceLine, EinvoiceParty, EinvoiceTransport } from "./einvoice";
import type { ReturnPeriod } from "./period";

/**
 * Reads B2B bills (and credit notes on them) with their lines and saved
 * transport details, shaped for buildEinvoice. RLS decides what the user sees.
 */

const INVOICE_COLUMNS =
  "id, outlet_id, invoice_number, invoice_date, seller_gstin, seller_state_code, supply_type, status, document_type, " +
  "customer_name, customer_phone, customer_email, customer_gstin, customer_address, customer_pincode, customer_state_code, " +
  "place_of_supply_state, reverse_charge, round_off_paise, total_paise";
const LINE_COLUMNS =
  "line_no, description, hsn_code, quantity, unit_code, unit_price_paise, price_includes_tax, discount_paise, taxable_paise, " +
  "gst_rate, cess_rate, igst_paise, cgst_paise, sgst_paise, cess_paise, total_paise";
const TRANSPORT_COLUMNS =
  "invoice_id, ship_to_name, ship_to_gstin, ship_to_address, ship_to_city, ship_to_pincode, ship_to_state_code, transporter_id, " +
  "transporter_name, transport_mode, vehicle_number, vehicle_type, distance_km, transport_doc_number, transport_doc_date";

interface InvoiceRow {
  id: string;
  outlet_id: string;
  invoice_number: string;
  invoice_date: string;
  seller_gstin: string | null;
  seller_state_code: string;
  supply_type: string;
  status: string;
  document_type: string;
  customer_name: string | null;
  customer_phone: string | null;
  customer_email: string | null;
  customer_gstin: string | null;
  customer_address: string | null;
  customer_pincode: string | null;
  customer_state_code: string | null;
  place_of_supply_state: string;
  reverse_charge: boolean;
  round_off_paise: number;
  total_paise: number;
}

type LineRow = EinvoiceLine & { invoice_id?: string; credit_note_id?: string };
type TransportRow = EinvoiceTransport & { invoice_id: string };

export interface EinvoiceSource {
  business: Pick<Business, "legal_name" | "trade_name" | "address_line1" | "address_line2" | "city" | "pincode" | "phone" | "email">;
  outlets: Array<Pick<Outlet, "id" | "address_line1" | "address_line2" | "city" | "pincode" | "phone">>;
}

function sellerOf(src: EinvoiceSource, inv: InvoiceRow): EinvoiceParty {
  const outlet = src.outlets.find((o) => o.id === inv.outlet_id);
  const useOutlet = !!outlet && !!(outlet.address_line1 || outlet.city);
  const place = useOutlet ? outlet! : src.business;
  return {
    gstin: inv.seller_gstin,
    legalName: src.business.legal_name,
    tradeName: src.business.trade_name,
    address: [place.address_line1, place.address_line2].filter(Boolean).join("\n") || null,
    city: place.city,
    pincode: place.pincode,
    stateCode: inv.seller_state_code,
    phone: outlet?.phone ?? src.business.phone,
    email: src.business.email,
  };
}

function buyerOf(inv: InvoiceRow): EinvoiceParty {
  return {
    gstin: inv.customer_gstin,
    legalName: inv.customer_name ?? "",
    address: inv.customer_address,
    city: null,
    pincode: inv.customer_pincode,
    stateCode: inv.customer_state_code ?? inv.place_of_supply_state,
    phone: inv.customer_phone,
    email: inv.customer_email,
  };
}

function invoiceInput(src: EinvoiceSource, inv: InvoiceRow, lines: LineRow[], transport: TransportRow | undefined): EinvoiceInput {
  return {
    kind: "INV",
    number: inv.invoice_number,
    date: inv.invoice_date,
    reverseCharge: inv.reverse_charge,
    placeOfSupply: inv.place_of_supply_state,
    seller: sellerOf(src, inv),
    buyer: buyerOf(inv),
    lines,
    roundOffPaise: inv.round_off_paise,
    totalPaise: inv.total_paise,
    transport: transport ?? null,
  };
}

/** One bill, for the download on its page. Null when it is not a posted B2B tax invoice the user can see. */
export async function loadInvoiceEinvoice(supabase: ServerClient, src: EinvoiceSource, invoiceId: string): Promise<EinvoiceInput | null> {
  const { data: inv } = await supabase.from("sales_invoices").select(INVOICE_COLUMNS).eq("id", invoiceId).maybeSingle<InvoiceRow>();
  if (!inv || inv.status !== "posted" || inv.supply_type !== "b2b" || inv.document_type !== "tax_invoice") return null;
  const [{ data: lines }, { data: transport }] = await Promise.all([
    supabase.from("sales_invoice_items").select(LINE_COLUMNS).eq("invoice_id", invoiceId).order("line_no").returns<LineRow[]>(),
    supabase.from("invoice_transport_details").select(TRANSPORT_COLUMNS).eq("invoice_id", invoiceId).maybeSingle<TransportRow>(),
  ]);
  return invoiceInput(src, inv, lines ?? [], transport ?? undefined);
}

/** Every B2B bill and every credit note on one, in the month, for the bulk upload. */
export async function loadMonthEinvoices(
  supabase: ServerClient,
  src: EinvoiceSource,
  businessId: string,
  period: ReturnPeriod,
  gstin: string,
): Promise<EinvoiceInput[]> {
  const { data: invoices } = await supabase
    .from("sales_invoices")
    .select(INVOICE_COLUMNS)
    .eq("business_id", businessId)
    .eq("status", "posted")
    .eq("supply_type", "b2b")
    .eq("document_type", "tax_invoice")
    .eq("seller_gstin", gstin)
    .gte("invoice_date", period.from)
    .lte("invoice_date", period.to)
    .order("invoice_date")
    .order("invoice_number")
    .returns<InvoiceRow[]>();

  const { data: notes } = await supabase
    .from("credit_notes")
    .select("id, invoice_id, credit_note_number, credit_note_date, round_off_paise, total_paise")
    .eq("business_id", businessId)
    .eq("seller_gstin", gstin)
    .gte("credit_note_date", period.from)
    .lte("credit_note_date", period.to)
    .order("credit_note_date")
    .returns<Array<{ id: string; invoice_id: string; credit_note_number: string; credit_note_date: string; round_off_paise: number; total_paise: number }>>();

  const invoiceIds = (invoices ?? []).map((i) => i.id);
  const noteInvoiceIds = [...new Set((notes ?? []).map((n) => n.invoice_id))];
  const [{ data: lines }, { data: transports }, { data: noteInvoices }, { data: noteLines }, { data: valueLines }] = await Promise.all([
    invoiceIds.length
      ? supabase.from("sales_invoice_items").select(`invoice_id, ${LINE_COLUMNS}`).in("invoice_id", invoiceIds).returns<LineRow[]>()
      : Promise.resolve({ data: [] as LineRow[] }),
    invoiceIds.length
      ? supabase.from("invoice_transport_details").select(TRANSPORT_COLUMNS).in("invoice_id", invoiceIds).returns<TransportRow[]>()
      : Promise.resolve({ data: [] as TransportRow[] }),
    noteInvoiceIds.length
      ? supabase.from("sales_invoices").select(INVOICE_COLUMNS).in("id", noteInvoiceIds).returns<InvoiceRow[]>()
      : Promise.resolve({ data: [] as InvoiceRow[] }),
    notes?.length
      ? supabase
          .from("credit_note_items")
          .select("credit_note_id, line_no, description, hsn_code, quantity, unit_code, unit_price_paise, taxable_paise, gst_rate, cess_rate, igst_paise, cgst_paise, sgst_paise, cess_paise, total_paise")
          .in("credit_note_id", notes.map((n) => n.id))
          .returns<Array<Omit<LineRow, "discount_paise" | "price_includes_tax">>>()
      : Promise.resolve({ data: [] as Array<Omit<LineRow, "discount_paise" | "price_includes_tax">> }),
    // A credit note for an amount only (lib/corrections): its GST lines, one per bill line.
    notes?.length
      ? supabase
          .from("credit_note_value_lines")
          .select("credit_note_id, line_no, description, hsn_code, unit_code, taxable_paise, gst_rate, cess_rate, igst_paise, cgst_paise, sgst_paise, cess_paise, total_paise")
          .in("credit_note_id", notes.map((n) => n.id))
          .returns<Array<Omit<LineRow, "discount_paise" | "price_includes_tax" | "quantity" | "unit_price_paise">>>()
      : Promise.resolve({ data: [] as Array<Omit<LineRow, "discount_paise" | "price_includes_tax" | "quantity" | "unit_price_paise">> }),
  ]);

  const out: EinvoiceInput[] = (invoices ?? []).map((inv) =>
    invoiceInput(
      src,
      inv,
      (lines ?? []).filter((l) => l.invoice_id === inv.id),
      (transports ?? []).find((t) => t.invoice_id === inv.id),
    ),
  );

  for (const note of notes ?? []) {
    const inv = (noteInvoices ?? []).find((i) => i.id === note.invoice_id);
    if (!inv || inv.supply_type !== "b2b" || !inv.customer_gstin) continue;
    out.push({
      kind: "CRN",
      number: note.credit_note_number,
      date: note.credit_note_date,
      reverseCharge: inv.reverse_charge,
      placeOfSupply: inv.place_of_supply_state,
      seller: sellerOf(src, inv),
      buyer: buyerOf(inv),
      // Credit note lines carry no discount: the credited value is the line's taxable value.
      lines: [
        ...(noteLines ?? []).filter((l) => l.credit_note_id === note.id).map((l) => ({ ...l, discount_paise: 0, price_includes_tax: false })),
        // Value only: one unit at the credited taxable value.
        ...(valueLines ?? [])
          .filter((l) => l.credit_note_id === note.id)
          .map((l) => ({ ...l, quantity: 1, unit_price_paise: l.taxable_paise, discount_paise: 0, price_includes_tax: false })),
      ],
      roundOffPaise: note.round_off_paise,
      totalPaise: note.total_paise,
      original: { number: inv.invoice_number, date: inv.invoice_date },
    });
  }
  return out;
}
