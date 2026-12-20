/**
 * The pharmacy batch till (D09), framework-free so the cart, the screens and
 * the tests share it. Batches come from pos_batches() (stock left per batch,
 * the batch's MRP and revised MRP); see 20261221070100_stock_w2_batches.sql.
 *
 *   * The till picks the batch that expires first and is not expired.
 *   * The line is charged the lower of the product's price and the batch's MRP
 *     (the revised MRP after a GST cut when the shop set one), never more.
 *   * An expired batch can only go on a bill with a manager's / pharmacist's PIN.
 */

export interface PosBatch {
  id: string;
  batchNo: string | null;
  /** YYYY-MM-DD, or null when the pack has no expiry. */
  expiry: string | null;
  /** Printed MRP for `unitFactor` of the product's own unit (a strip of 15 tablets). */
  mrpPaise: number | null;
  /** Revised MRP set by the shop (same unit as mrpPaise). */
  saleMrpPaise: number | null;
  unitFactor: number;
  /** Stock left in this batch, in the product's own unit. */
  remaining: number;
}

/** The batch on a bill line, as shown and sent (meta.batch_id). */
export interface LineBatch {
  id: string;
  batchNo: string | null;
  expiry: string | null;
  /** The batch's MRP for one unit of this line (revised when set). */
  mrpPaise: number | null;
  remaining: number;
  expired: boolean;
  /** The manager-PIN approval that lets an expired batch be sold (meta.batch_approval_id). */
  approvalId?: string | null;
}

/** A pack is expired the day after its expiry date. */
export function isExpired(expiry: string | null, today: string): boolean {
  return !!expiry && expiry < today;
}

/** Sell-first order: not expired, earliest expiry first (no date last); expired batches at the end. */
export function fefoOrder(batches: readonly PosBatch[], today: string): PosBatch[] {
  return [...batches].sort((a, b) => {
    const ea = isExpired(a.expiry, today) ? 1 : 0;
    const eb = isExpired(b.expiry, today) ? 1 : 0;
    if (ea !== eb) return ea - eb;
    return (a.expiry ?? "9999-12-31").localeCompare(b.expiry ?? "9999-12-31") || a.id.localeCompare(b.id);
  });
}

/** The batch the till picks: the first-expiry batch with stock that is not expired. Null when there is none. */
export function pickBatch(batches: readonly PosBatch[] | undefined, today: string): PosBatch | null {
  if (!batches?.length) return null;
  return fefoOrder(batches, today).find((b) => b.remaining > 0 && !isExpired(b.expiry, today)) ?? null;
}

/** Only expired stock left (the till must not pick it by itself). */
export function onlyExpiredLeft(batches: readonly PosBatch[] | undefined, today: string): PosBatch | null {
  if (!batches?.length || pickBatch(batches, today)) return null;
  return fefoOrder(batches, today).find((b) => b.remaining > 0) ?? null;
}

/**
 * The batch's MRP for `lineFactor` of the product's own unit (1 for a tablet, 15 for a strip line), the
 * same rounding as the database's batch_unit_price(). Null when the batch has no MRP.
 */
export function batchPricePaise(batch: Pick<PosBatch, "mrpPaise" | "saleMrpPaise" | "unitFactor">, lineFactor = 1): number | null {
  const mrp = batch.saleMrpPaise ?? batch.mrpPaise;
  if (mrp === null || mrp === undefined) return null;
  return Math.round((mrp * lineFactor) / (batch.unitFactor || 1));
}

/**
 * The batch's MRP for `lineFactor` of the product's own unit, to 1/100 of a paisa, like a price kept
 * exactly (₹30.94 a strip of 15 → ₹2.0627 a tablet). Null when the batch has no MRP.
 */
function exactBatchPricePaise(batch: Pick<PosBatch, "mrpPaise" | "saleMrpPaise" | "unitFactor">, lineFactor = 1): number | null {
  const mrp = batch.saleMrpPaise ?? batch.mrpPaise;
  if (mrp === null || mrp === undefined) return null;
  return Math.round((mrp * lineFactor * 100) / (batch.unitFactor || 1)) / 100;
}

/** What the line is charged: the product's price, but never above the batch's MRP. */
export function batchLinePrice(listPricePaise: number, batch: Pick<PosBatch, "mrpPaise" | "saleMrpPaise" | "unitFactor">, lineFactor = 1): number {
  const cap = batchPricePaise(batch, lineFactor);
  if (cap === null) return listPricePaise;
  // An exact price (₹2.0627 a tablet) within the batch's MRP per tablet stays exact, not cut to ₹2.06 (D09).
  const exact = exactBatchPricePaise(batch, lineFactor);
  if (exact !== null && listPricePaise <= exact) return listPricePaise;
  return Math.min(listPricePaise, cap);
}

export function toLineBatch(batch: PosBatch, today: string, lineFactor = 1, approvalId: string | null = null): LineBatch {
  return {
    id: batch.id,
    batchNo: batch.batchNo,
    expiry: batch.expiry,
    // To the 1/100 paisa, so an exact tablet price at the MRP is not shown as "Above MRP".
    mrpPaise: exactBatchPricePaise(batch, lineFactor),
    remaining: batch.remaining,
    expired: isExpired(batch.expiry, today),
    ...(approvalId ? { approvalId } : {}),
  };
}

/** "B1 · exp 03/2027" for the chip on the line. */
export function batchLabel(batch: Pick<LineBatch, "batchNo" | "expiry">): string {
  const no = batch.batchNo ? `Batch ${batch.batchNo}` : "Batch";
  if (!batch.expiry) return no;
  const [y, m] = batch.expiry.split("-");
  return `${no} · exp ${m}/${y}`;
}

/** Hint when the line asks for more than its batch holds (another batch is needed for the rest). */
export function batchShortHint(batch: Pick<LineBatch, "batchNo" | "remaining">, quantityInOwnUnit: number): string | null {
  if (!(quantityInOwnUnit > batch.remaining)) return null;
  const left = Math.max(batch.remaining, 0);
  return `Only ${left} left in ${batch.batchNo ?? "this batch"}: bill the rest on its own line from the next batch`;
}
