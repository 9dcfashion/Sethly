/**
 * How a bill is shown to the guest (settle screen and printed check). The
 * numbers come from `computeOrderBill`, so they are the ones `postInvoice`
 * will post; this file only arranges them so each row adds up:
 *
 *   Items − Discount + Service charge + GST added + Round off = Total
 *
 * Menu prices usually include GST, so most of the tax is "included" and only
 * the tax on tax-exclusive lines (always the service charge) is "added".
 * Pure functions, unit tested.
 */
import { formatRate, lineGross, summariseByRate, type RateSummaryRow } from "@/lib/gst";
import { Decimal } from "@/lib/money";
import type { OrderBill } from "@/lib/restaurant/bill";
import { itemDisplayName } from "@/lib/restaurant/labels";
import { withShareLabel } from "@/lib/table-bills/share-label";
import type { ItemModifier, OrderDiscount } from "@/lib/restaurant/types";

export interface BillBreakdown {
  /** Dishes and priced add-ons before the discount (free dishes count 0). */
  itemsPaise: number;
  discountPaise: number;
  serviceChargePaise: number;
  /** GST on tax-exclusive lines: added on top of the prices. */
  taxAddedPaise: number;
  /** GST already inside tax-inclusive prices. */
  taxIncludedPaise: number;
  roundOffPaise: number;
  totalPaise: number;
  taxPaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
  compCount: number;
  compValuePaise: number;
  /** Tax by GST rate (printed under the total). */
  rates: RateSummaryRow[];
  /** Packing and delivery charges (lib/channels), before GST. */
  chargesPaise: number;
  /** App order (section 9(5)): value on which the app pays the GST, none charged here. */
  operatorTaxedPaise: number;
}

export function billBreakdown(bill: OrderBill): BillBreakdown {
  const { computed, totals } = bill;
  let taxAddedPaise = 0;
  computed.lines.forEach((line, i) => {
    if (bill.lines[i]?.price_includes_tax === false) {
      taxAddedPaise += line.cgstPaise + line.sgstPaise + line.igstPaise + line.cessPaise;
    }
  });
  return {
    itemsPaise: bill.subtotalPaise,
    discountPaise: bill.discountPaise,
    serviceChargePaise: bill.serviceChargePaise,
    taxAddedPaise,
    taxIncludedPaise: computed.taxPaise - taxAddedPaise,
    roundOffPaise: totals.roundOffPaise,
    totalPaise: totals.totalPaise,
    taxPaise: computed.taxPaise,
    cgstPaise: totals.cgstPaise,
    sgstPaise: totals.sgstPaise,
    igstPaise: totals.igstPaise,
    cessPaise: totals.cessPaise,
    compCount: bill.compCount,
    compValuePaise: bill.compValuePaise,
    rates: summariseByRate(computed.lines).filter((r) => r.cgstPaise + r.sgstPaise + r.igstPaise + r.cessPaise > 0),
    chargesPaise: bill.chargesPaise ?? 0,
    operatorTaxedPaise: computed.lines.reduce((sum, line, i) => sum + (bill.operatorTaxed?.[i] ? line.taxablePaise : 0), 0),
  };
}

/** The item fields a bill line needs to be shown (an `OrderItemRow` fits). */
export interface DisplayItem {
  id: string;
  product_id: string | null;
  name: string;
  variant_label?: string | null;
  quantity: number | string;
  unit_price_paise: number;
  modifiers?: readonly ItemModifier[] | null;
  note?: string | null;
  is_comp: boolean;
  comp_reason?: string | null;
  /** One of N shares of a dish: "(shared by N)". */
  share_parts?: number | null;
}

export interface DisplayAddon {
  name: string;
  unitPricePaise: number;
  grossPaise: number;
}

/** One dish on the bill as the guest reads it. */
export interface DisplayLine {
  itemId: string;
  productId: string | null;
  /** "Cappuccino (Large)". */
  name: string;
  /** Plain decimal string ("2", "0.5"). */
  quantity: string;
  unitPricePaise: number;
  /** Quantity × price of the dish alone (0 when free). */
  grossPaise: number;
  /** Add-ons with a price, each its own line on the invoice. */
  addons: DisplayAddon[];
  /** Add-ons without a price ("Less sugar"). */
  freeAddons: string[];
  note: string | null;
  /** Given free: billed at ₹0. */
  free: boolean;
  /** What a free dish (with its add-ons) would have cost. */
  freeValuePaise: number;
  compReason: string | null;
}

function quantityText(value: number | string): string {
  try {
    return new Decimal(value).toFixed();
  } catch {
    return String(value);
  }
}

/**
 * The dishes of a bill in order, each with its add-ons, for the settle screen
 * and the check. The service charge is not a dish: see `billBreakdown`.
 */
export function billDisplayLines(bill: OrderBill, items: readonly DisplayItem[]): DisplayLine[] {
  const byId = new Map(items.map((i) => [i.id, i]));
  const lines: DisplayLine[] = [];
  bill.sources.forEach((source) => {
    if ((source.kind !== "dish" && source.kind !== "comp") || !source.itemId) return;
    const item = byId.get(source.itemId);
    if (!item) return;
    const quantity = quantityText(item.quantity);
    const modifiers = item.modifiers ?? [];
    const priced = modifiers.filter((m) => Number.isInteger(m.price_paise) && m.price_paise > 0);
    const free = source.kind === "comp";
    const dishGross = lineGross(quantity, item.unit_price_paise);
    const addons = priced.map((m) => ({
      name: m.name.trim(),
      unitPricePaise: m.price_paise,
      grossPaise: lineGross(quantity, m.price_paise),
    }));
    lines.push({
      itemId: item.id,
      productId: item.product_id,
      name: withShareLabel(itemDisplayName(item), free ? null : item.share_parts),
      quantity,
      unitPricePaise: item.unit_price_paise,
      grossPaise: free ? 0 : dishGross,
      addons: free ? addons.map((a) => ({ ...a, grossPaise: 0 })) : addons,
      freeAddons: modifiers.filter((m) => !(m.price_paise > 0)).map((m) => m.name.trim()),
      note: item.note?.trim() || null,
      free,
      freeValuePaise: free ? addons.reduce((sum, a) => sum + a.grossPaise, dishGross) : 0,
      compReason: free ? item.comp_reason?.trim() || null : null,
    });
  });
  return mergeSameDishes(lines);
}

/**
 * The same plain dish sent on two tickets reads as one line ("4 × Ladi Pav"), as guests expect on a
 * bill. Display only: the invoice keeps one line per ticket item. Dishes with a note, add-ons or given
 * free stay on their own lines.
 */
function mergeSameDishes(lines: DisplayLine[]): DisplayLine[] {
  const out: DisplayLine[] = [];
  const at = new Map<string, number>();
  for (const line of lines) {
    const plain = line.productId && !line.free && !line.note && line.addons.length === 0 && line.freeAddons.length === 0;
    const key = plain ? `${line.productId}|${line.name}|${line.unitPricePaise}` : null;
    const index = key ? at.get(key) : undefined;
    if (key && index !== undefined) {
      const prev = out[index];
      out[index] = { ...prev, quantity: new Decimal(prev.quantity).plus(line.quantity).toFixed(), grossPaise: prev.grossPaise + line.grossPaise };
      continue;
    }
    if (key) at.set(key, out.length);
    out.push(line);
  }
  return out;
}

/** "Discount (10%)" or "Discount". */
export function discountLabel(discount: OrderDiscount | null | undefined): string {
  if (discount?.kind === "percent") return `Discount (${formatRate(discount.percent)})`;
  return "Discount";
}

/** "Service charge (10%)". */
export function serviceChargeLabel(percent: number | string): string {
  return `Service charge (${formatRate(percent)})`;
}
