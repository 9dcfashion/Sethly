/**
 * Money and tax rules for specialist trades. Pure functions only (paise as integers,
 * quantities as Decimal strings), shared by the screens, the server actions and the tests.
 *
 * GST rules applied (see supabase/migrations/20261219110100_trade_tools.sql):
 * - Exchange (old item / old gold), bank-funded offers, finance and gift vouchers are
 *   PAYMENTS. They never lower the taxable value (Rule 27; Circular 243/37/2024 for vouchers).
 *   Only a discount the shop gives itself is a discount (s.15(3)(a)).
 * - Margin scheme (Rule 32(5)): GST on (sale price - purchase price), nil when negative.
 *   The margin is treated as tax-inclusive. The bill carries the purchase value at 0 % and
 *   the margin at the item's rate, and prints no tax.
 * - Kit / hamper sold for one price: mixed supply, taxed at the highest component rate
 *   (CGST Act s.2(74), s.8(b)).
 * - Jewellery: gold value, making, stones and hallmarking are one supply at 3 % (HSN 7113),
 *   each shown on its own line (BIS hallmarking rules want them separately).
 */
import { computeInvoice } from "@/lib/gst";
import { Decimal, roundPaise } from "@/lib/money";
import type { SaleLineInput } from "@/lib/validation/sales";

// ── Margin scheme ───────────────────────────────────────────────────────────

export interface UsedPiece {
  serialId: string;
  serial: string;
  description: string;
  hsnCode: string | null;
  gstRate: number;
  costPaise: number;
}

export interface MarginPlan {
  lines: SaleLineInput[];
  marginPaise: number;
  /** GST inside the margin (0 when sold at or below cost). */
  taxPaise: number;
  taxablePaise: number;
  /** What the customer pays (before the bill's round-off). */
  totalPaise: number;
}

/**
 * The two bill lines of a second-hand piece sold for `salePaise` (tax-inclusive):
 * the purchase value at 0 % and the margin at the piece's rate. Sold at or below
 * cost: one line at 0 %, no GST.
 */
export function marginLines(piece: UsedPiece, salePaise: number, opts: { chargeTax: boolean; isInterState: boolean }): MarginPlan {
  if (!Number.isInteger(salePaise) || salePaise <= 0) throw new Error("Enter the selling price");
  const name = piece.description.trim() || "Second-hand item";
  const costLinePaise = Math.min(piece.costPaise, salePaise);
  const marginPaise = Math.max(salePaise - piece.costPaise, 0);
  const lines: SaleLineInput[] = [
    {
      product_id: null,
      description: `${name} (second-hand, margin scheme)`.slice(0, 200),
      hsn_code: piece.hsnCode,
      quantity: "1",
      unit_code: "PCS",
      unit_price_paise: costLinePaise,
      price_includes_tax: true,
      discount_paise: 0,
      gst_rate: 0,
      cess_rate: 0,
      margin: { serial_id: piece.serialId, role: "cost" },
    },
  ];
  if (marginPaise > 0) {
    lines.push({
      product_id: null,
      description: `Margin on ${name}`.slice(0, 200),
      hsn_code: piece.hsnCode,
      quantity: "1",
      unit_code: "PCS",
      unit_price_paise: marginPaise,
      price_includes_tax: true,
      discount_paise: 0,
      gst_rate: piece.gstRate,
      cess_rate: 0,
      margin: { serial_id: piece.serialId, role: "margin" },
    });
  }
  const totals = computeInvoice({
    lines: lines.map((l) => ({
      quantity: 1,
      unitPricePaise: l.unit_price_paise,
      priceIncludesTax: true,
      discountPaise: 0,
      gstRate: Number(l.gst_rate),
      cessRate: 0,
    })),
    billDiscountPaise: 0,
    chargeTax: opts.chargeTax,
    isInterState: opts.isInterState,
    roundOff: false,
  });
  const marginLine = totals.lines[1];
  return {
    lines,
    marginPaise,
    taxPaise: marginLine ? marginLine.cgstPaise + marginLine.sgstPaise + marginLine.igstPaise : 0,
    taxablePaise: marginLine ? marginLine.taxablePaise : 0,
    totalPaise: totals.totalPaise,
  };
}

// ── Gift vouchers ───────────────────────────────────────────────────────────

/** What the customer typed or scanned ("k7mx 9qpa-3trw") -> the stored code ("K7MX9QPA3TRW"). */
export function normaliseVoucherCode(text: string): string {
  return text.replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}

/** Printed as XXXX-XXXX-XXXX. */
export function formatVoucherCode(code: string): string {
  const c = normaliseVoucherCode(code);
  return c.match(/.{1,4}/g)?.join("-") ?? c;
}

export function isVoucherCode(text: string): boolean {
  return /^[0-9A-F]{12}$/.test(normaliseVoucherCode(text));
}

/** How much of a voucher to use on a bill: what is left on it, never more than the bill still needs. */
export function voucherUse(balancePaise: number, remainingPaise: number): number {
  return Math.max(0, Math.min(balancePaise, remainingPaise));
}

// ── Kits / hampers ──────────────────────────────────────────────────────────

export interface KitPart {
  name: string;
  gstRate: number;
  hsnCode: string | null;
  quantity: string;
  /** Stock at the outlet, null when the part's stock is not tracked. */
  stock: number | null;
}

/** The rate a kit sold for one price is taxed at: its highest component rate (and which part sets it). */
export function kitRate(parts: KitPart[]): { gstRate: number; hsnCode: string | null; setBy: string | null } {
  let top: KitPart | null = null;
  for (const p of parts) if (!top || p.gstRate > top.gstRate) top = p;
  return { gstRate: top?.gstRate ?? 0, hsnCode: top?.hsnCode ?? null, setBy: top?.name ?? null };
}

/** How many kits the stock makes, and the parts that run short for `wanted` kits. */
export function kitAvailability(parts: KitPart[], wanted = 0): { makes: number | null; short: Array<{ name: string; need: string; have: string }> } {
  let makes: number | null = null;
  const short: Array<{ name: string; need: string; have: string }> = [];
  for (const p of parts) {
    if (p.stock === null) continue;
    const per = new Decimal(p.quantity);
    if (per.lessThanOrEqualTo(0)) continue;
    const can = Decimal.max(new Decimal(p.stock), 0).dividedBy(per).floor().toNumber();
    makes = makes === null ? can : Math.min(makes, can);
    const need = per.times(wanted);
    if (wanted > 0 && need.greaterThan(p.stock)) short.push({ name: p.name, need: need.toFixed(), have: new Decimal(p.stock).toFixed() });
  }
  return { makes, short };
}

export { kitTaxNote } from "./notes";

// ── Jewellery ───────────────────────────────────────────────────────────────

export interface JewelleryInput {
  description: string;
  purity: string;
  huid: string;
  grossWeightG: string;
  stoneWeightG: string;
  /** Rate per gram of this purity, in paise. */
  ratePerGPaise: number;
  /** Making charges: a percentage of the metal value, or a fixed amount. */
  making: { kind: "percent"; percent: string } | { kind: "amount"; paise: number };
  stonesPaise: number;
  hallmarkPaise: number;
}

export interface JewelleryPlan {
  netWeightG: string;
  metalPaise: number;
  makingPaise: number;
  /** Tax-exclusive lines at 3 %, HSN 7113: metal, making, stones, hallmarking. */
  lines: Array<{ description: string; quantity: string; unitCode: string; unitPricePaise: number }>;
  taxablePaise: number;
}

export const JEWELLERY_GST_RATE = 3;
export const JEWELLERY_HSN = "7113";

/** Net weight = gross - stones; metal value = net x rate; making on the metal value. */
export function jewelleryPlan(input: JewelleryInput): JewelleryPlan {
  const gross = new Decimal(input.grossWeightG || "0");
  const stones = new Decimal(input.stoneWeightG || "0");
  if (gross.lessThanOrEqualTo(0)) throw new Error("Enter the gross weight");
  if (stones.lessThan(0) || stones.greaterThanOrEqualTo(gross)) throw new Error("The stone weight must be less than the gross weight");
  if (gross.decimalPlaces() > 3 || stones.decimalPlaces() > 3) throw new Error("Weights have at most 3 decimals (milligrams)");
  if (!Number.isInteger(input.ratePerGPaise) || input.ratePerGPaise <= 0) throw new Error("Enter today's rate per gram");
  const net = gross.minus(stones);
  const metalPaise = roundPaise(net.times(input.ratePerGPaise));
  const makingPaise =
    input.making.kind === "percent" ? roundPaise(new Decimal(metalPaise).times(new Decimal(input.making.percent || "0")).dividedBy(100)) : input.making.paise;
  if (makingPaise < 0 || input.stonesPaise < 0 || input.hallmarkPaise < 0) throw new Error("Charges cannot be negative");
  const purity = input.purity.trim().toUpperCase();
  const huid = input.huid.trim().toUpperCase();
  const head = [input.description.trim() || "Gold jewellery", purity ? `${purity}` : null, huid ? `HUID ${huid}` : null].filter(Boolean).join(" · ");
  const weights = `gross ${gross.toFixed(3)} g${stones.greaterThan(0) ? `, stones ${stones.toFixed(3)} g` : ""}, net ${net.toFixed(3)} g`;
  const lines: JewelleryPlan["lines"] = [
    { description: `${head} (${weights})`.slice(0, 200), quantity: net.toFixed(3), unitCode: "GMS", unitPricePaise: input.ratePerGPaise },
  ];
  if (makingPaise > 0) {
    lines.push({
      description: input.making.kind === "percent" ? `Making charges (${new Decimal(input.making.percent).toFixed()}% of metal value)` : "Making charges",
      quantity: "1",
      unitCode: "NOS",
      unitPricePaise: makingPaise,
    });
  }
  if (input.stonesPaise > 0) lines.push({ description: "Stone charges", quantity: "1", unitCode: "NOS", unitPricePaise: input.stonesPaise });
  if (input.hallmarkPaise > 0) lines.push({ description: "Hallmarking charges", quantity: "1", unitCode: "NOS", unitPricePaise: input.hallmarkPaise });
  return { netWeightG: net.toFixed(3), metalPaise, makingPaise, lines, taxablePaise: metalPaise + makingPaise + input.stonesPaise + input.hallmarkPaise };
}

/** Old gold by weight and purity: the fine (pure) gold it holds and its value at the 24K rate. */
export function oldGoldValue(weightG: string, purityPercent: string, rate24kPerGPaise: number): { fineWeightG: string; valuePaise: number } {
  const w = new Decimal(weightG || "0");
  const p = new Decimal(purityPercent || "0");
  if (w.lessThanOrEqualTo(0)) throw new Error("Enter the weight of the old gold");
  if (p.lessThanOrEqualTo(0) || p.greaterThan(100)) throw new Error("Purity is a percentage between 0 and 100");
  const fine = w.times(p).dividedBy(100).toDecimalPlaces(3, Decimal.ROUND_HALF_UP);
  return { fineWeightG: fine.toFixed(3), valuePaise: rate24kPerGPaise > 0 ? roundPaise(fine.times(rate24kPerGPaise)) : 0 };
}

/** s.269ST: no cash of ₹2 lakh or more from one person for one transaction. */
export const CASH_LIMIT_PAISE = 2_00_000_00;

export function cashLimitWarning(cashPaise: number): string | null {
  return cashPaise >= CASH_LIMIT_PAISE ? "Cash of ₹2,00,000 or more for one sale is not allowed (Income Tax Act s.269ST). Take the rest by card, UPI or bank." : null;
}
