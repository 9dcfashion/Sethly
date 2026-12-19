/**
 * Box or piece on one product. Stock is always kept in the product's own unit
 * (pieces, metres); a box/pack is sold on its own line at its own price and
 * takes `factor` of the own unit out of stock. With "full boxes first" on,
 * typing 15 pieces bills 1 box of 12 at the box price plus 3 pieces.
 * Cut lengths use the same idea: a coil (ROL) of 90 m on a product kept in metres.
 */
import { Decimal } from "@/lib/money";
import type { CartLine, CatalogProduct } from "@/lib/pos/types";
import type { PackUnit } from "./types";

/** Row key of a pack line: one line per product and pack unit. */
export function packLineKey(productId: string, unitCode: string): string {
  return `${productId}:${unitCode}`;
}

/** "Good Day (Box of 12)". */
export function packLineName(baseName: string, pack: Pick<PackUnit, "unitCode" | "factor">, baseUnit: string): string {
  return `${baseName} (${unitWord(pack.unitCode)} of ${new Decimal(pack.factor).toFixed()}${baseUnit === "PCS" || baseUnit === "NOS" ? "" : ` ${baseUnit.toLowerCase()}`})`;
}

const WORDS: Record<string, string> = {
  BOX: "Box",
  PAC: "Pack",
  CTN: "Carton",
  DOZ: "Dozen",
  ROL: "Coil",
  BDL: "Bundle",
  BAG: "Bag",
  SET: "Set",
  PRS: "Pair",
  BTL: "Bottle",
  CAN: "Can",
  DRM: "Drum",
};

export function unitWord(code: string): string {
  return WORDS[code] ?? code;
}

/** True for a line sold in a box/pack instead of the product's own unit. */
export function isPackLine(line: Pick<CartLine, "unitFactor">): boolean {
  return (line.unitFactor ?? 1) !== 1;
}

/** Quantity in the product's own unit (what stock moves by). */
export function baseQuantity(line: Pick<CartLine, "quantity" | "unitFactor">): Decimal {
  return new Decimal(line.quantity).times(line.unitFactor ?? 1);
}

/** The line for `qty` packs of a product, from its own-unit line or the catalog product. */
export function makePackLine(base: CartLine, pack: PackUnit, quantity: string): CartLine {
  const productId = base.productId as string;
  return {
    ...base,
    key: packLineKey(productId, pack.unitCode),
    name: packLineName(baseName(base.name), pack, base.unitCode),
    barcode: pack.barcode,
    unitCode: pack.unitCode,
    allowDecimal: false,
    listPricePaise: pack.pricePaise,
    unitPricePaise: pack.pricePaise,
    mrpPaise: pack.mrpPaise,
    quantity,
    discount: { kind: "amount", paise: 0 },
    unitFactor: pack.factor,
    packs: undefined,
    tareKg: null,
  };
}

/** The product name without a pack suffix. */
function baseName(name: string): string {
  return name.replace(/ \((?:[A-Z][a-z]+) of [\d.]+(?: [a-z]+)?\)$/, "");
}

/**
 * Fill full packs first: an own-unit line of a product whose pack has
 * "full boxes first" on moves every full pack to the pack line. Bigger packs
 * first. Lines with nothing left are dropped. Returns the same array when
 * nothing changes.
 */
export function fillPacks(lines: CartLine[]): CartLine[] {
  let changed = false;
  let out = [...lines];
  for (const line of lines) {
    if (!line.productId || line.key !== line.productId || !line.packs?.length) continue;
    const qty = new Decimal(line.quantity);
    if (!qty.isInteger()) continue;
    let left = qty;
    const packs = [...line.packs].filter((p) => p.autoPack && new Decimal(p.factor).isInteger() && p.factor > 1);
    packs.sort((a, b) => b.factor - a.factor);
    for (const pack of packs) {
      const full = left.dividedBy(pack.factor).floor();
      if (full.lessThanOrEqualTo(0)) continue;
      left = left.minus(full.times(pack.factor));
      const key = packLineKey(line.productId, pack.unitCode);
      const existing = out.find((l) => l.key === key);
      if (existing) {
        out = out.map((l) => (l.key === key ? { ...l, quantity: new Decimal(l.quantity).plus(full).toFixed() } : l));
      } else {
        const at = out.findIndex((l) => l.key === line.key);
        out.splice(at, 0, makePackLine(line, pack, full.toFixed()));
      }
      changed = true;
    }
    if (!left.equals(qty)) {
      out = left.greaterThan(0)
        ? out.map((l) => (l.key === line.key ? { ...l, quantity: left.toFixed() } : l))
        : out.filter((l) => l.key !== line.key);
    }
  }
  return changed ? out : lines;
}

/**
 * Stock left for each line when one product is on several lines (box and
 * pieces, two weighings): what the outlet has less what the other lines take,
 * in this line's unit. Lines of a product on one line keep their stock.
 */
export function shareStock(lines: CartLine[]): CartLine[] {
  const byProduct = new Map<string, CartLine[]>();
  for (const l of lines) {
    if (l.productId && l.trackInventory && l.ownStock !== undefined && l.ownStock !== null) {
      byProduct.set(l.productId, [...(byProduct.get(l.productId) ?? []), l]);
    }
  }
  if (![...byProduct.values()].some((group) => group.length > 1 || isPackLine(group[0]))) return lines;
  return lines.map((l) => {
    const group = l.productId ? byProduct.get(l.productId) : undefined;
    if (!group || l.ownStock === undefined || l.ownStock === null) return l;
    const others = group.filter((g) => g.key !== l.key).reduce((sum, g) => sum.plus(baseQuantity(g)), new Decimal(0));
    const left = new Decimal(l.ownStock).minus(others).dividedBy(l.unitFactor ?? 1).toDecimalPlaces(3, Decimal.ROUND_DOWN).toNumber();
    return left === l.stock ? l : { ...l, stock: left };
  });
}

/** A catalog product's pack with this barcode, if any. */
export function packByBarcode(catalog: CatalogProduct[], code: string): { product: CatalogProduct; pack: PackUnit } | null {
  const q = code.trim().toLowerCase();
  if (!q) return null;
  for (const product of catalog) {
    const pack = product.packs?.find((p) => p.barcode && p.barcode.trim().toLowerCase() === q);
    if (pack) return { product, pack };
  }
  return null;
}
