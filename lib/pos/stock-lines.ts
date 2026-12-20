/**
 * Stock extras on POS lines (wave 2, stock): the batch sold (pharmacy till), a line handed over at
 * another outlet, and the per-line / per-bill `meta` the server copies onto the bill
 * (20261221000000_invoice_meta_seam.sql). Pure, shared by the online and offline POS.
 *
 * Meta keys written here: items[i].meta.batch_id, .batch_approval_id, .handover_outlet_id; bill meta.prescription.
 * Other features may write their own keys: withLineMeta / setCartMeta merge, never replace.
 */
import { batchLinePrice, pickBatch, toLineBatch, type PosBatch } from "@/lib/batches/till";
import type { CartLine, CartResult, CartState, CatalogProduct } from "./types";

/** Merge keys into a line's meta; a null / undefined value removes the key. Absent when empty. */
export function withLineMeta(line: CartLine, patch: Record<string, unknown>): CartLine {
  const meta: Record<string, unknown> = { ...(line.meta ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete meta[k];
    else meta[k] = v;
  }
  const next = { ...line };
  if (Object.keys(meta).length > 0) next.meta = meta;
  else delete next.meta;
  return next;
}

/** Merge keys into the bill's meta (null removes a key). */
export function setCartMeta(cart: CartState, patch: Record<string, unknown>): CartState {
  const meta: Record<string, unknown> = { ...(cart.meta ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) delete meta[k];
    else meta[k] = v;
  }
  const next = { ...cart };
  if (Object.keys(meta).length > 0) next.meta = meta;
  else delete next.meta;
  return next;
}

/** Put a batch on a line: its MRP caps the price; an expired one needs the approval id. */
export function applyBatch(line: CartLine, batch: PosBatch, today: string, approvalId: string | null = null): CartLine {
  const factor = line.unitFactor && line.unitFactor !== 1 ? line.unitFactor : 1;
  // The line's own price before any batch (the product or pack price).
  const base = line.batch ? (line.basePricePaise ?? line.listPricePaise) : line.listPricePaise;
  const price = batchLinePrice(base, batch, factor);
  const followsList = line.unitPricePaise === line.listPricePaise;
  const lb = toLineBatch(batch, today, factor, approvalId);
  return withLineMeta(
    {
      ...line,
      basePricePaise: base,
      listPricePaise: price,
      unitPricePaise: followsList ? price : line.unitPricePaise,
      mrpPaise: lb.mrpPaise ?? line.mrpPaise ?? null,
      batch: lb,
    },
    { batch_id: batch.id, batch_approval_id: approvalId },
  );
}

/** A new line of a batch-tracked product: the first-expiry batch that is not expired. */
export function withPickedBatch(line: CartLine, product: CatalogProduct, today: string): CartLine {
  const batch = pickBatch(product.batches, today);
  return batch ? applyBatch(line, batch, today) : line;
}

/**
 * Keep a line's batch (and the batch price) when the catalog is refreshed. `next` is the line rebuilt
 * from the catalog (its list price is the product's again); `line` is what it was.
 */
export function syncBatchLine(next: CartLine, line: CartLine, product: CatalogProduct, today: string): CartLine {
  if (!line.batch) return next;
  const batch = product.batches?.find((b) => b.id === line.batch!.id);
  const kept = { ...next, meta: line.meta, basePricePaise: next.listPricePaise };
  if (!batch) {
    // The batch is not in the new catalog (sold out elsewhere): keep the line as it was.
    return { ...kept, batch: line.batch, listPricePaise: line.listPricePaise, unitPricePaise: line.unitPricePaise, mrpPaise: line.mrpPaise };
  }
  const price = batchLinePrice(next.listPricePaise, batch, line.unitFactor && line.unitFactor !== 1 ? line.unitFactor : 1);
  const result: CartLine = {
    ...kept,
    listPricePaise: price,
    unitPricePaise: line.unitPricePaise === line.listPricePaise ? price : line.unitPricePaise,
    batch: { ...toLineBatch(batch, today, line.unitFactor ?? 1, line.batch.approvalId ?? null) },
  };
  result.mrpPaise = result.batch?.mrpPaise ?? next.mrpPaise ?? null;
  return result;
}

/** The pharmacist picked another batch (an expired one with an approval id). */
export function setLineBatch(cart: CartState, key: string, batch: PosBatch, today: string, approvalId: string | null = null): CartResult {
  const line = cart.lines.find((l) => l.key === key);
  if (!line) return { ok: false, error: "That line is no longer on the bill" };
  if (batch.expiry && batch.expiry < today && !approvalId) {
    return { ok: false, error: `Batch ${batch.batchNo ?? ""} has expired. A pharmacist or manager must approve it.` };
  }
  const next = applyBatch(line, batch, today, approvalId);
  return { ok: true, cart: { ...cart, lines: cart.lines.map((l) => (l.key === key ? next : l)) } };
}

/** Hand the line over at another outlet of the business (null: from this outlet's shelf). */
export function setLineFulfil(cart: CartState, key: string, outlet: { outletId: string; outletName: string } | null): CartResult {
  const line = cart.lines.find((l) => l.key === key);
  if (!line) return { ok: false, error: "That line is no longer on the bill" };
  if (!line.productId) return { ok: false, error: "Only items from the product list can be handed over elsewhere" };
  const next = withLineMeta({ ...line, fulfil: outlet }, { handover_outlet_id: outlet?.outletId ?? null });
  if (!outlet) delete next.fulfil;
  return { ok: true, cart: { ...cart, lines: cart.lines.map((l) => (l.key === key ? next : l)) } };
}

/** The prescription for Schedule H items on this bill (bill meta.prescription). */
export interface Prescription {
  doctor: string;
  reg_no: string;
  patient: string;
  rx_no: string;
}

export function setPrescription(cart: CartState, rx: Prescription | null): CartState {
  const clean = rx
    ? Object.fromEntries(Object.entries(rx).map(([k, v]) => [k, String(v ?? "").trim().slice(0, k === "doctor" || k === "patient" ? 120 : 40)]).filter(([, v]) => v !== ""))
    : null;
  return setCartMeta(cart, { prescription: clean && Object.keys(clean).length > 0 ? clean : null });
}

export function prescriptionOf(cart: CartState): Partial<Prescription> | null {
  const rx = cart.meta?.prescription;
  return rx && typeof rx === "object" ? (rx as Partial<Prescription>) : null;
}

/** A Schedule H item is on the bill and no prescription was noted yet. */
export function needsPrescription(cart: CartState): boolean {
  return cart.lines.some((l) => l.requiresPrescription) && !prescriptionOf(cart);
}
