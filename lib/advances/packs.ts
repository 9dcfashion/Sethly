/**
 * Coils and boxes on sales orders (D12): "125 m of wire" with a coil of 90 m at
 * ₹1,850 is 1 coil + 35 m at ₹22 = ₹2,620, the same as the POS bills it
 * (lib/retail/units.ts fillPacks). Stock stays in the product's own unit; a
 * pack line takes `factor` of it (post_sales_invoice), and a delivery is
 * counted in the order line's unit (advance_order_line_billed, 20261223020000).
 * Pure functions, unit tested.
 */
import { Decimal } from "@/lib/money";
import { packLineName, unitWord } from "@/lib/retail/units";

/** A box / coil size of a product (public.product_units). */
export interface OrderPack {
  unitCode: string;
  /** How many of the product's own unit are in one (90 m in a coil). */
  factor: number;
  pricePaise: number;
  /** "Full packs first" is on for this pack. */
  autoPack: boolean;
}

/** A product's own unit and its pack sizes. */
export interface ProductPacks {
  baseUnit: string;
  packs: OrderPack[];
}

export type PackMap = Readonly<Record<string, ProductPacks | undefined>>;

export interface PackPart {
  pack: OrderPack;
  count: number;
}

/**
 * Full packs first, biggest first, as the POS does: 125 m with a 90 m coil →
 * 1 coil + 35 m. A pack is only used when it is cheaper than the same length
 * loose at this line's price (a price agreed below the coil rate stays per
 * metre). Null when nothing changes (no pack fits, a decimal quantity, or no
 * "full packs first" pack).
 */
export function splitQuantity(
  quantity: string | number,
  packs: readonly OrderPack[],
  unitPricePaise: number,
): { parts: PackPart[]; rest: string } | null {
  let qty: Decimal;
  try {
    qty = new Decimal(quantity);
  } catch {
    return null;
  }
  if (!qty.isFinite() || qty.lte(0) || !qty.isInteger()) return null;
  const usable = packs
    .filter((p) => p.autoPack && p.factor > 1 && Number.isInteger(p.factor) && p.pricePaise < p.factor * unitPricePaise)
    .sort((a, b) => b.factor - a.factor);
  let left = qty;
  const parts: PackPart[] = [];
  for (const pack of usable) {
    const full = left.dividedToIntegerBy(pack.factor);
    if (full.lte(0)) continue;
    parts.push({ pack, count: full.toNumber() });
    left = left.minus(full.times(pack.factor));
  }
  return parts.length === 0 ? null : { parts, rest: left.toFixed() };
}

/** "Coil", "Box" (the pack's word), or the unit code. */
export function packWord(unitCode: string): string {
  return unitWord(unitCode);
}

/** "1 coil", "2 coils", "2 boxes". */
function countOf(count: number | string, unitCode: string): string {
  const word = packWord(unitCode).toLowerCase();
  if (Number(count) === 1) return `${count} ${word}`;
  return `${count} ${/(x|s|ch|sh)$/.test(word) ? `${word}es` : `${word}s`}`;
}

/** "1 coil of 90 m (₹1,850) + 35 m": what a quantity is billed as. */
export function describeSplit(split: { parts: PackPart[]; rest: string }, baseUnit: string, money: (paise: number) => string): string {
  const unit = baseUnit === "PCS" || baseUnit === "NOS" ? "" : ` ${baseUnit.toLowerCase()}`;
  const parts = split.parts.map(
    (p) => `${countOf(p.count, p.pack.unitCode)} of ${p.pack.factor}${unit} (${money(p.pack.pricePaise)} each)`,
  );
  if (new Decimal(split.rest).gt(0)) parts.push(`${split.rest}${unit || " loose"}`);
  return parts.join(" + ");
}

/** The fields of an order line the split needs. */
export interface PackableLine {
  product_id: string | null;
  description: string;
  quantity: string;
  unit_code: string;
  unit_price_paise: number;
  note?: string | null;
  ship_to_customer_id?: string | null;
  ship_to_state?: string | null;
}

const placeKey = (l: PackableLine) => `${l.ship_to_customer_id ?? "-"}|${l.ship_to_state ?? "-"}`;

/**
 * Order lines with full packs moved onto pack lines (the order then prices
 * 125 m as 1 coil + 35 m and the bill copies the lines). A pack line of the
 * same product, size and place takes the packs; otherwise a new line goes
 * just before the loose line. `append` (changing a saved order): new pack
 * lines go at the end and a line is never emptied, so the lines already
 * delivered keep their numbers.
 */
export function expandOrderPacks<T extends PackableLine>(items: readonly T[], packs: PackMap, opts: { append?: boolean } = {}): T[] {
  let out: T[] = [...items];
  for (const item of items) {
    if (!item.product_id) continue;
    const info = packs[item.product_id];
    if (!info || item.unit_code !== info.baseUnit) continue;
    const split = splitQuantity(item.quantity, info.packs, item.unit_price_paise);
    if (!split) continue;
    const restLeft = new Decimal(split.rest).gt(0);
    if (opts.append && !restLeft) continue;
    for (const part of split.parts) {
      const at = out.findIndex((l) => l.product_id === item.product_id && l.unit_code === part.pack.unitCode && placeKey(l) === placeKey(item));
      if (at >= 0) {
        out = out.map((l, i) => (i === at ? { ...l, quantity: new Decimal(l.quantity).plus(part.count).toFixed() } : l));
        continue;
      }
      const line: T = {
        ...item,
        description: packLineName(item.description, part.pack, info.baseUnit).slice(0, 200),
        quantity: String(part.count),
        unit_code: part.pack.unitCode,
        unit_price_paise: part.pack.pricePaise,
        note: restLeft ? null : (item.note ?? null),
      };
      const base = out.indexOf(item);
      if (opts.append || base < 0) out.push(line);
      else out.splice(base, 0, line);
    }
    out = restLeft ? out.map((l) => (l === item ? { ...l, quantity: split.rest } : l)) : out.filter((l) => l !== item);
  }
  return out;
}

/** The fields of a bill line the split needs (lib/advances/bill.ts BillLine). */
export interface PackableBillLine {
  product_id: string | null;
  description: string;
  quantity: string;
  unit_code: string;
  unit_price_paise: number;
  meta?: Record<string, unknown> | null;
}

/**
 * A bill line in the product's own unit, billed with full packs first (an
 * order taken before coils were on it, or more delivered than the line says).
 * Every part keeps the line's meta, so each delivery counts against the same
 * order line.
 */
export function splitBillLine<T extends PackableBillLine>(line: T, packs: PackMap): T[] {
  if (!line.product_id) return [line];
  const info = packs[line.product_id];
  if (!info || line.unit_code !== info.baseUnit) return [line];
  const split = splitQuantity(line.quantity, info.packs, line.unit_price_paise);
  if (!split) return [line];
  const out: T[] = split.parts.map((part) => ({
    ...line,
    description: packLineName(line.description, part.pack, info.baseUnit).slice(0, 200),
    quantity: String(part.count),
    unit_code: part.pack.unitCode,
    unit_price_paise: part.pack.pricePaise,
  }));
  if (new Decimal(split.rest).gt(0)) out.push({ ...line, quantity: split.rest });
  return out;
}

export function splitBillPacks<T extends PackableBillLine>(lines: readonly T[], packs: PackMap): T[] {
  return lines.flatMap((l) => splitBillLine(l, packs));
}

/**
 * Stock in full packs and the loose rest: 647 m with a 90 m coil = "7 coils
 * + 17 m" (cut lengths come off the open coil). Null when the product has no
 * whole-number pack bigger than one unit, or there is no stock.
 */
export function packStock(quantity: number, baseUnit: string, packs: ReadonlyArray<Pick<OrderPack, "unitCode" | "factor">>): string | null {
  const pack = [...packs].filter((p) => p.factor > 1 && Number.isInteger(p.factor)).sort((a, b) => b.factor - a.factor)[0];
  if (!pack || !(quantity > 0)) return null;
  const q = new Decimal(quantity);
  const full = q.dividedToIntegerBy(pack.factor);
  const rest = q.minus(full.times(pack.factor)).toDecimalPlaces(3);
  const unit = baseUnit === "PCS" || baseUnit === "NOS" ? (rest.eq(1) ? " piece" : " pieces") : ` ${baseUnit.toLowerCase()}`;
  const packs_ = full.gt(0) ? countOf(full.toFixed(), pack.unitCode) : null;
  const loose = rest.gt(0) ? `${rest.toFixed()}${unit}` : null;
  return [packs_, loose].filter(Boolean).join(" + ");
}
