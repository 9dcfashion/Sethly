/**
 * Glue between the POS catalog/cart and the retail extras, kept out of
 * lib/pos/cart.ts so that file only needs one-line hooks.
 */
import type { CartLine, CartState, CatalogProduct } from "@/lib/pos/types";
import type { SaleInput } from "@/lib/validation/sales";
import { packLineName } from "./units";

/**
 * Called by syncCartWithCatalog on the refreshed line (`next`, a fresh object
 * it may change): copies the retail fields from the catalog, and keeps a
 * box/pack line on its box price and unit instead of the piece price.
 */
export function syncRetailLine(next: CartLine, line: CartLine, p: CatalogProduct, stock: number | null): void {
  next.categoryId = p.category_id ?? null;
  next.styleId = p.style_id ?? null;
  next.gstSlab = p.gst_slab ?? null;
  next.baseGstRate = Number(p.gst_rate) || 0;
  next.ownStock = stock;
  if (line.key === p.id) next.packs = p.packs;
  if ((line.unitFactor ?? 1) === 1) return;

  const pack = p.packs?.find((u) => u.unitCode === line.unitCode);
  next.unitCode = line.unitCode;
  next.allowDecimal = false;
  next.packs = undefined;
  if (!pack) {
    // The box size was removed since: keep what the line had.
    next.name = line.name;
    next.listPricePaise = line.listPricePaise;
    next.unitPricePaise = line.unitPricePaise;
    next.mrpPaise = line.mrpPaise ?? null;
    next.barcode = line.barcode;
    return;
  }
  next.unitFactor = pack.factor;
  next.name = packLineName(p.name, pack, p.unit_code);
  next.barcode = pack.barcode;
  next.mrpPaise = pack.mrpPaise;
  next.listPricePaise = pack.pricePaise;
  next.unitPricePaise = line.unitPricePaise === line.listPricePaise ? pack.pricePaise : line.unitPricePaise;
}

/** The offers given on this bill, for the sale payload (line numbers start at 1). */
export function offerPayload(cart: CartState): NonNullable<SaleInput["offers"]> {
  const index = new Map(cart.lines.map((l, i) => [l.key, i + 1]));
  return (cart.offerApplications ?? [])
    .filter((a) => a.discountPaise > 0 && index.has(a.lineKey))
    .map((a) => ({
      line_no: index.get(a.lineKey) as number,
      offer_id: a.offerId,
      name: a.name,
      kind: a.kind,
      discount_paise: a.discountPaise,
      funded_by: a.fundedBy,
      vendor_id: a.vendorId,
    }));
}
