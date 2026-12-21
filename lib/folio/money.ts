/**
 * Hotel rooms and guest folios (D19): pure money rules shared by the screens, the server
 * actions and the unit tests. Money is integer paise. No server or browser APIs here.
 *
 *  - A room's GST follows its price per night before GST (GST 2.0, from 22 Sep 2025):
 *    up to ₹7,500 → 5 % (no input credit), above → 18 %. SAC 996311.
 *  - Room service charged to the room is a normal bill of the café (its own SAC 996331 at
 *    the outlet's rate). Check-out adds the room nights and takes the money: first for the
 *    earlier bills (oldest first), the rest for the room bill. Money not taken stays owed.
 */
import { computeInvoice, type InvoiceTotals, type LineInput } from "@/lib/gst/engine";

export const ROOM_SAC = "996311";
/** Above this price per night (before GST) a room is taxed at 18 %, up to it at 5 %. */
export const ROOM_GST_THRESHOLD_PAISE = 7_500_00;
export const MAX_NIGHTS = 366;

export const FOLIO_PAY_MODES = ["cash", "upi", "card", "bank_transfer"] as const;
export type FolioPayMode = (typeof FOLIO_PAY_MODES)[number];

export const FOLIO_PAY_MODE_LABELS: Record<FolioPayMode, string> = {
  cash: "Cash",
  upi: "UPI",
  card: "Card",
  bank_transfer: "Bank transfer",
};

export interface Tender {
  mode: FolioPayMode;
  amount_paise: number;
  reference?: string | null;
}

/** GST on a room by its price per night before GST. */
export function roomGstRate(nightlyRatePaise: number): 5 | 18 {
  return nightlyRatePaise > ROOM_GST_THRESHOLD_PAISE ? 18 : 5;
}

/** "18 % (above ₹7,500 a night)" */
export function roomGstLabel(nightlyRatePaise: number): string {
  return roomGstRate(nightlyRatePaise) === 18 ? "18% GST (room above ₹7,500 a night)" : "5% GST (room up to ₹7,500 a night)";
}

/** Whole days from YYYY-MM-DD to YYYY-MM-DD (UTC calendar days). */
function daysBetween(from: string, to: string): number {
  const a = Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)) - 1, Number(from.slice(8, 10)));
  const b = Date.UTC(Number(to.slice(0, 4)), Number(to.slice(5, 7)) - 1, Number(to.slice(8, 10)));
  return Math.round((b - a) / 86_400_000);
}

/**
 * Nights to bill at check-out: the dates slept over (17 → 19 Dec = 2). A guest leaving on the
 * day they came is billed one night; the desk can change it.
 */
export function nightsStayed(checkInDate: string, checkOutDate: string): number {
  const n = daysBetween(checkInDate, checkOutDate);
  return Math.min(Math.max(n, 1), MAX_NIGHTS);
}

/** The room-nights line for the GST engine: the price per night + GST, no discount. */
export function roomLine(nightlyRatePaise: number, nights: number): LineInput {
  return { quantity: nights, unitPricePaise: nightlyRatePaise, priceIncludesTax: false, discountPaise: 0, gstRate: roomGstRate(nightlyRatePaise), cessRate: 0 };
}

/** The room bill as the server will price it (CGST = SGST: a hotel is taxed where it is). */
export function roomBillTotals(nightlyRatePaise: number, nights: number, opts: { chargeTax: boolean; roundOff: boolean }): InvoiceTotals {
  return computeInvoice({ lines: [roomLine(nightlyRatePaise, nights)], chargeTax: opts.chargeTax, isInterState: false, roundOff: opts.roundOff, split: "equal" });
}

export interface CheckoutSplit {
  /** Money for the earlier bills (room service), settled oldest first by the server. */
  collect: Tender[];
  /** Payments of the room bill. */
  room: Tender[];
  /** Part of the room bill not paid now: stays owed on the folio. */
  owedPaise: number;
  /** More money than the folio comes to (refused). */
  overPaise: number;
}

/**
 * Split what the guest paid at check-out: first the earlier bills, then the room bill; a
 * payment that spans both is cut in two. What is not paid stays owed.
 */
export function splitCheckoutTenders(tenders: readonly Tender[], earlierOwedPaise: number, roomTotalPaise: number): CheckoutSplit {
  const collect: Tender[] = [];
  const room: Tender[] = [];
  let earlierLeft = Math.max(earlierOwedPaise, 0);
  let roomLeft = Math.max(roomTotalPaise, 0);
  let over = 0;
  for (const t of tenders) {
    let amount = Math.max(Math.round(t.amount_paise), 0);
    if (amount === 0) continue;
    const toEarlier = Math.min(amount, earlierLeft);
    if (toEarlier > 0) {
      collect.push({ mode: t.mode, amount_paise: toEarlier, reference: t.reference ?? null });
      earlierLeft -= toEarlier;
      amount -= toEarlier;
    }
    const toRoom = Math.min(amount, roomLeft);
    if (toRoom > 0) {
      room.push({ mode: t.mode, amount_paise: toRoom, reference: t.reference ?? null });
      roomLeft -= toRoom;
      amount -= toRoom;
    }
    over += amount;
  }
  return { collect: mergeTenders(collect), room: mergeTenders(room), owedPaise: roomLeft + earlierLeft, overPaise: over };
}

/** One row per mode + reference (a bill takes at most 10 payment rows). */
function mergeTenders(list: Tender[]): Tender[] {
  const out: Tender[] = [];
  for (const t of list) {
    const same = out.find((o) => o.mode === t.mode && (o.reference ?? null) === (t.reference ?? null));
    if (same) same.amount_paise += t.amount_paise;
    else out.push({ ...t });
  }
  return out;
}

// ── The folio statement ─────────────────────────────────────────────────────

export interface FolioLineLike {
  hsn_code: string | null;
  gst_rate: number | string;
  taxable_paise: number | string;
  cgst_paise: number | string;
  sgst_paise: number | string;
  igst_paise: number | string;
  cess_paise: number | string;
  total_paise: number | string;
}

export interface SacRow {
  sac: string;
  rate: number;
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
}

/** Tax by SAC and rate over every line of the folio's bills ("each SAC separately"). */
export function sacSummary(lines: readonly FolioLineLike[]): SacRow[] {
  const rows = new Map<string, SacRow>();
  for (const l of lines) {
    const sac = (l.hsn_code ?? "").trim() || "—";
    const rate = Number(l.gst_rate);
    const key = `${sac}|${rate}`;
    const row = rows.get(key) ?? { sac, rate, taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0 };
    row.taxablePaise += Number(l.taxable_paise);
    row.cgstPaise += Number(l.cgst_paise);
    row.sgstPaise += Number(l.sgst_paise);
    row.igstPaise += Number(l.igst_paise);
    row.cessPaise += Number(l.cess_paise);
    rows.set(key, row);
  }
  return [...rows.values()].sort((a, b) => a.sac.localeCompare(b.sac) || a.rate - b.rate);
}

/** What a SAC is, in plain words, for the folio summary. */
export function sacLabel(sac: string): string {
  if (sac.startsWith("99631")) return "Room";
  if (sac.startsWith("996331")) return "Food and drinks (restaurant service)";
  if (sac.startsWith("996334")) return "Outdoor catering";
  if (sac.startsWith("9963")) return "Food and stay services";
  return "Goods";
}

export interface FolioBillLike {
  kind: "charge" | "room";
  status: string;
  total_paise: number | string;
  charged_paise: number | string;
  owed_paise: number | string;
}

export interface FolioTotals {
  /** Every posted bill on the folio, in full. */
  billsPaise: number;
  /** Paid at the counter when the bill was made (not charged to the room). */
  paidAtCounterPaise: number;
  /** Still owed. */
  owedPaise: number;
  /** Taken off by credit notes against what was owed. */
  creditedPaise: number;
}

/** Totals of a folio from its bills (posted only) and what is still owed on them. */
export function folioTotals(bills: readonly FolioBillLike[], creditedPaise = 0): FolioTotals {
  const posted = bills.filter((b) => b.status === "posted");
  const billsPaise = posted.reduce((s, b) => s + Number(b.total_paise), 0);
  const paidAtCounterPaise = posted.filter((b) => b.kind === "charge").reduce((s, b) => s + Number(b.total_paise) - Number(b.charged_paise), 0);
  const owedPaise = posted.reduce((s, b) => s + Number(b.owed_paise), 0);
  return { billsPaise, paidAtCounterPaise, owedPaise, creditedPaise };
}
