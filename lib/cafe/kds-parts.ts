import { Decimal } from "@/lib/money";

/**
 * The kitchen screen shows a dish once, however the table splits the bill.
 * Splitting cuts one order line into parts (2 cappuccinos → 1 on each guest's
 * bill; one nachos shared by 3 → 0.333 / 0.333 / 0.334). The cook makes the
 * dish, not the bill: parts of one line on the same KOT with the same kitchen
 * status are one ticket line ("2× Cappuccino", "1× Loaded nachos · shared by 3"),
 * and a tap on it moves every part. Pure, unit tested (kds-parts.test.ts).
 */

export interface PartLike {
  id: string;
  /** The line a part was cut from (null for the line itself). */
  split_from?: string | null;
  /** "Shared by N" (null when not shared). */
  share_parts?: number | null;
  status: string;
  quantity: number;
  /** Lines of different KOTs never join. */
  kot_id?: string | null;
}

export type Grouped<T> = T & {
  /** Every order line this ticket line stands for (a tap changes them all). */
  part_ids: string[];
  /** The quantity of each part, in the order of part_ids. */
  part_qty: number[];
  /** Guests sharing the dish, or null. */
  shared_by: number | null;
};

/** Join the parts of each line (same root, KOT and status), in the order they come. */
export function groupKitchenParts<T extends PartLike>(items: readonly T[]): Array<Grouped<T>> {
  const out: Array<Grouped<T>> = [];
  const byKey = new Map<string, { row: Grouped<T>; total: Decimal }>();
  for (const item of items) {
    const root = item.split_from || item.id;
    const key = `${item.kot_id ?? ""}|${root}|${item.status}`;
    const found = byKey.get(key);
    if (found) {
      found.total = found.total.plus(item.quantity);
      found.row.quantity = found.total.toDecimalPlaces(3).toNumber();
      found.row.part_ids.push(item.id);
      found.row.part_qty.push(item.quantity);
      if (!found.row.shared_by && item.share_parts) found.row.shared_by = item.share_parts;
      continue;
    }
    const row: Grouped<T> = { ...item, part_ids: [item.id], part_qty: [item.quantity], shared_by: item.share_parts ?? null };
    byKey.set(key, { row, total: new Decimal(item.quantity) });
    out.push(row);
  }
  return out;
}

/** The order lines a ticket line stands for. */
export function partIds(item: { id: string; part_ids?: readonly string[] | null }): string[] {
  return item.part_ids && item.part_ids.length > 0 ? [...item.part_ids] : [item.id];
}

/**
 * What to strike when the kitchen cannot make `qty` of a dish whose parts sit on
 * different bills (D05: 3 ice creams split 2 + 1): from the last part back, so a
 * split copy goes before the line it was cut from. Whole parts go in one call
 * (quantity null); a part struck only in part gets its own call.
 */
export function strikeParts(ids: readonly string[], qtys: readonly number[], qty: number): Array<{ itemIds: string[]; quantity: number | null }> {
  const whole: string[] = [];
  const out: Array<{ itemIds: string[]; quantity: number | null }> = [];
  let left = new Decimal(qty);
  for (let i = ids.length - 1; i >= 0 && left.greaterThan(0); i--) {
    const part = new Decimal(qtys[i] ?? 0);
    if (part.lessThanOrEqualTo(0)) continue;
    if (left.greaterThanOrEqualTo(part)) {
      whole.push(ids[i]);
      left = left.minus(part);
    } else {
      out.push({ itemIds: [ids[i]], quantity: left.toDecimalPlaces(3).toNumber() });
      left = new Decimal(0);
    }
  }
  if (whole.length > 0) out.unshift({ itemIds: whole, quantity: null });
  return out;
}

/** "shared by 3" under the dish name, or null. */
export function sharedLabel(item: { shared_by?: number | null }): string | null {
  return item.shared_by && item.shared_by > 1 ? `shared by ${item.shared_by}` : null;
}
