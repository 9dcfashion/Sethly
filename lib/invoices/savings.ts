import { Decimal, roundPaise } from "@/lib/money";

/**
 * "You saved ₹40": what the customer paid below the printed MRP, over the lines
 * that have an MRP. MRP includes all taxes, so it is compared with the line's
 * final amount (after discounts, tax included). A line sold at or above its MRP
 * adds nothing (it never reduces the saving of the other lines).
 */
export interface SavingsLine {
  /** Printed MRP per unit; null or 0 when the item has none. */
  mrpPaise?: number | null;
  quantity: number | string;
  /** What the customer pays for the line, tax included. */
  totalPaise: number;
}

export function lineSavingPaise(line: SavingsLine): number {
  const mrp = Number(line.mrpPaise ?? 0);
  if (!(mrp > 0)) return 0;
  const atMrp = roundPaise(new Decimal(String(line.quantity || 0)).times(mrp));
  return Math.max(0, atMrp - line.totalPaise);
}

export function mrpSavingsPaise(lines: readonly SavingsLine[]): number {
  return lines.reduce((sum, l) => sum + lineSavingPaise(l), 0);
}
