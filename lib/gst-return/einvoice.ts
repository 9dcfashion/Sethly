import { getState } from "@/lib/gst/states";
import { preTaxPricing } from "@/lib/invoices/view";
import { Decimal } from "@/lib/money";
import { irpDate } from "./period";
import { isServiceCode, uqcFor } from "./uqc";

/**
 * E-invoice JSON in the IRP schema (INV-01, version 1.1) for a B2B bill or a
 * credit note to a registered buyer. It is uploaded on the IRP portal or the
 * GST offline tool; no API is called from the app. Amounts are rupees (2
 * decimals; unit price and quantity 3), dates DD/MM/YYYY, PIN codes numbers.
 * Ship-to and transport details, when saved on the bill, become ShipDtls and
 * EwbDtls so the IRP can make the e-way bill with the IRN.
 */

export interface EinvoiceParty {
  gstin: string | null;
  legalName: string;
  tradeName?: string | null;
  address: string | null;
  city: string | null;
  pincode: string | null;
  stateCode: string | null;
  phone?: string | null;
  email?: string | null;
}

export interface EinvoiceLine {
  line_no: number;
  description: string;
  hsn_code: string | null;
  quantity: number | string;
  unit_code: string;
  discount_paise: number;
  taxable_paise: number;
  gst_rate: number | string;
  cess_rate: number | string;
  igst_paise: number;
  cgst_paise: number;
  sgst_paise: number;
  cess_paise: number;
  total_paise: number;
  unit_price_paise: number;
  price_includes_tax: boolean;
}

export interface EinvoiceTransport {
  ship_to_name: string | null;
  ship_to_gstin: string | null;
  ship_to_address: string | null;
  ship_to_city: string | null;
  ship_to_pincode: string | null;
  ship_to_state_code: string | null;
  transporter_id: string | null;
  transporter_name: string | null;
  transport_mode: "road" | "rail" | "air" | "ship" | null;
  vehicle_number: string | null;
  vehicle_type: "regular" | "odc";
  distance_km: number | null;
  transport_doc_number: string | null;
  transport_doc_date: string | null;
}

export interface EinvoiceInput {
  kind: "INV" | "CRN";
  number: string;
  /** YYYY-MM-DD */
  date: string;
  reverseCharge: boolean;
  placeOfSupply: string;
  seller: EinvoiceParty;
  buyer: EinvoiceParty;
  lines: EinvoiceLine[];
  roundOffPaise: number;
  totalPaise: number;
  /** Credit notes: the bill they correct. */
  original?: { number: string; date: string };
  transport?: EinvoiceTransport | null;
}

const rs = (paise: number) => Math.round(paise) / 100;
const MODES: Record<string, string> = { road: "1", rail: "2", air: "3", ship: "4" };

function clip(value: string | null | undefined, max: number): string | undefined {
  const v = (value ?? "").replace(/\s+/g, " ").trim();
  return v ? v.slice(0, max) : undefined;
}

function digits(value: string | null | undefined): string | undefined {
  const d = (value ?? "").replace(/\D/g, "");
  const local = d.length === 12 && d.startsWith("91") ? d.slice(2) : d;
  return local.length >= 6 && local.length <= 12 ? local : undefined;
}

function pin(value: string | null | undefined): number | undefined {
  const v = (value ?? "").trim();
  return /^[1-9][0-9]{5}$/.test(v) ? Number(v) : undefined;
}

/** Address lines: the first line, then the rest; the place is the city, else the last line, else the state. */
function addressParts(p: EinvoiceParty) {
  const lines = (p.address ?? "").split(/\r?\n|,\s*/).map((l) => l.trim()).filter(Boolean);
  const first = lines[0] ?? p.city ?? getState(p.stateCode)?.name ?? "";
  const rest = lines.slice(1).join(", ");
  const loc = p.city ?? (lines.length > 1 ? lines[lines.length - 1] : undefined) ?? getState(p.stateCode)?.name ?? "";
  return { Addr1: clip(first, 100) ?? "", Addr2: clip(rest, 100), Loc: clip(loc, 100) ?? "" };
}

function party(p: EinvoiceParty, withContact: boolean) {
  const a = addressParts(p);
  return {
    Gstin: p.gstin ?? "URP",
    LglNm: clip(p.legalName, 100) ?? "",
    ...(clip(p.tradeName, 100) ? { TrdNm: clip(p.tradeName, 100) } : {}),
    Addr1: a.Addr1,
    ...(a.Addr2 ? { Addr2: a.Addr2 } : {}),
    Loc: a.Loc,
    Pin: pin(p.pincode) ?? 0,
    Stcd: p.stateCode ?? "",
    ...(withContact && digits(p.phone) ? { Ph: digits(p.phone) } : {}),
    ...(withContact && clip(p.email, 100) ? { Em: clip(p.email, 100) } : {}),
  };
}

export interface EinvoiceResult {
  json: Record<string, unknown>;
  /** What the IRP will reject, in plain words, so it can be fixed before uploading. */
  problems: string[];
}

export function buildEinvoice(input: EinvoiceInput): EinvoiceResult {
  const problems: string[] = [];
  if (!input.seller.gstin) problems.push("Your GSTIN is missing.");
  if (!input.buyer.gstin) problems.push("The buyer's GSTIN is missing: e-invoices are for B2B bills.");
  if (!pin(input.seller.pincode)) problems.push("Your PIN code is missing in Settings.");
  if (!pin(input.buyer.pincode)) problems.push("The buyer's PIN code is missing on the bill.");
  if (!input.buyer.address) problems.push("The buyer's address is missing on the bill.");

  const items = input.lines
    .slice()
    .sort((a, b) => a.line_no - b.line_no)
    .map((l, i) => {
      const qty = new Decimal(String(l.quantity || 0));
      // The discount before tax, worked out exactly as the A4 bill prints it.
      const discount = preTaxPricing(l).discountPaise;
      // Gross before tax = taxable + discount, so AssAmt = TotAmt - Discount holds exactly.
      const gross = l.taxable_paise + discount;
      const unitPrice = qty.isZero() ? 0 : new Decimal(gross).dividedBy(qty).dividedBy(100).toDecimalPlaces(3).toNumber();
      const service = isServiceCode(l.hsn_code);
      if (!l.hsn_code) problems.push(`Line ${l.line_no} (${l.description}) has no HSN/SAC code.`);
      const uqc = uqcFor(l.hsn_code, l.unit_code);
      return {
        SlNo: String(i + 1),
        PrdDesc: clip(l.description, 300) ?? "Item",
        IsServc: service ? "Y" : "N",
        HsnCd: (l.hsn_code ?? "").trim(),
        Qty: qty.toDecimalPlaces(3).toNumber(),
        ...(service ? {} : { Unit: uqc }),
        UnitPrice: unitPrice,
        TotAmt: rs(gross),
        Discount: rs(discount),
        AssAmt: rs(l.taxable_paise),
        GstRt: Number(l.gst_rate),
        IgstAmt: rs(l.igst_paise),
        CgstAmt: rs(l.cgst_paise),
        SgstAmt: rs(l.sgst_paise),
        CesRt: Number(l.cess_rate),
        CesAmt: rs(l.cess_paise),
        CesNonAdvlAmt: 0,
        StateCesRt: 0,
        StateCesAmt: 0,
        StateCesNonAdvlAmt: 0,
        OthChrg: 0,
        TotItemVal: rs(l.total_paise),
      };
    });

  const sum = (pick: (l: EinvoiceLine) => number) => input.lines.reduce((s, l) => s + pick(l), 0);
  const json: Record<string, unknown> = {
    Version: "1.1",
    TranDtls: { TaxSch: "GST", SupTyp: "B2B", RegRev: input.reverseCharge ? "Y" : "N", EcmGstin: null, IgstOnIntra: "N" },
    DocDtls: { Typ: input.kind, No: input.number, Dt: irpDate(input.date) },
    SellerDtls: party(input.seller, true),
    BuyerDtls: { ...party(input.buyer, true), Pos: input.placeOfSupply },
    ItemList: items,
    ValDtls: {
      AssVal: rs(sum((l) => l.taxable_paise)),
      CgstVal: rs(sum((l) => l.cgst_paise)),
      SgstVal: rs(sum((l) => l.sgst_paise)),
      IgstVal: rs(sum((l) => l.igst_paise)),
      CesVal: rs(sum((l) => l.cess_paise)),
      StCesVal: 0,
      Discount: 0,
      OthChrg: 0,
      RndOffAmt: rs(input.roundOffPaise),
      TotInvVal: rs(input.totalPaise),
    },
  };

  if (input.original) {
    json.RefDtls = { PrecDocDtls: [{ InvNo: input.original.number, InvDt: irpDate(input.original.date) }] };
  }

  const t = input.transport;
  if (t) {
    if (t.ship_to_name || t.ship_to_address || t.ship_to_pincode) {
      const ship = party(
        {
          gstin: t.ship_to_gstin,
          legalName: t.ship_to_name ?? input.buyer.legalName,
          address: t.ship_to_address,
          city: t.ship_to_city,
          pincode: t.ship_to_pincode,
          stateCode: t.ship_to_state_code ?? input.buyer.stateCode,
        },
        false,
      );
      if (!t.ship_to_gstin) delete (ship as { Gstin?: string }).Gstin;
      if (!pin(t.ship_to_pincode)) problems.push("The ship-to PIN code is missing.");
      json.ShipDtls = ship;
    }
    if (t.transport_mode || t.transporter_id || t.vehicle_number) {
      json.EwbDtls = {
        ...(t.transporter_id ? { TransId: t.transporter_id } : {}),
        ...(t.transporter_name ? { TransName: clip(t.transporter_name, 100) } : {}),
        // 0 lets the portal work out the distance from the two PIN codes.
        Distance: t.distance_km ?? 0,
        ...(t.transport_doc_number ? { TransDocNo: t.transport_doc_number } : {}),
        ...(t.transport_doc_date ? { TransDocDt: irpDate(t.transport_doc_date) } : {}),
        ...(t.vehicle_number ? { VehNo: t.vehicle_number } : {}),
        ...(t.vehicle_number ? { VehType: t.vehicle_type === "odc" ? "O" : "R" } : {}),
        ...(t.transport_mode ? { TransMode: MODES[t.transport_mode] } : {}),
      };
      if (t.transport_mode === "road" && !t.vehicle_number && !t.transporter_id) {
        problems.push("For road transport, add the vehicle number or the transporter ID.");
      }
    }
  }

  return { json, problems };
}

/**
 * True when goods worth more than the threshold (tax included) move on this bill:
 * an e-way bill is then needed. Services alone never need one.
 */
export function needsEwayBill(totalPaise: number, hsnCodes: ReadonlyArray<string | null>, thresholdPaise = 50_000_00): boolean {
  return totalPaise > thresholdPaise && hsnCodes.some((c) => !isServiceCode(c));
}
