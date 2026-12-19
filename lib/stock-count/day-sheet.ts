import { Decimal } from "@/lib/money";

/**
 * The day sheet of fresh items (C21): for each product at an outlet on one
 * day, where the stock went. Built from the stock ledger only, so it always
 * adds up: opening + made + bought + other in − sold − wasted − staff − other
 * out = closing.
 */

export interface DayMovement {
  product_id: string;
  movement_type: string;
  quantity_delta: string | number;
}

export interface DaySheetRow {
  productId: string;
  opening: Decimal;
  made: Decimal;
  bought: Decimal;
  sold: Decimal;
  wasted: Decimal;
  staff: Decimal;
  /** Counts, transfers, recipe use, returns: everything else, signed. */
  other: Decimal;
  closing: Decimal;
}

const zero = () => new Decimal(0);

/** Which column a movement belongs to. */
export function daySheetColumn(type: string): "made" | "bought" | "sold" | "wasted" | "staff" | "other" {
  switch (type) {
    case "production":
      return "made";
    case "purchase":
    case "purchase_cancel":
      return "bought";
    case "sale":
    case "sale_cancel":
    case "sale_return":
      return "sold";
    case "wastage":
      return "wasted";
    case "staff_meal":
      return "staff";
    default:
      return "other";
  }
}

/**
 * Rows for the day. `closingNow` is each product's stock level now and
 * `after` the movements since the day ended, so closing = now − after and
 * opening = closing − the day's movements.
 */
export function buildDaySheet(args: {
  productIds: readonly string[];
  day: readonly DayMovement[];
  after: readonly DayMovement[];
  closingNow: ReadonlyMap<string, string | number>;
}): DaySheetRow[] {
  return args.productIds.map((productId) => {
    const row: DaySheetRow = { productId, opening: zero(), made: zero(), bought: zero(), sold: zero(), wasted: zero(), staff: zero(), other: zero(), closing: zero() };
    const afterSum = args.after.filter((m) => m.product_id === productId).reduce((s, m) => s.plus(m.quantity_delta), zero());
    row.closing = new Decimal(args.closingNow.get(productId) ?? 0).minus(afterSum);
    let daySum = zero();
    for (const m of args.day) {
      if (m.product_id !== productId) continue;
      const q = new Decimal(m.quantity_delta);
      daySum = daySum.plus(q);
      const col = daySheetColumn(m.movement_type);
      // Out-going columns are shown as positive numbers (sold 50, wasted 2).
      if (col === "sold" || col === "wasted" || col === "staff") row[col] = row[col].minus(q);
      else row[col] = row[col].plus(q);
    }
    row.opening = row.closing.minus(daySum);
    return row;
  });
}
