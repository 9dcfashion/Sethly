/**
 * How a shared dish reads on a bill: "Dal Makhani (shared by 3)". Pure, no
 * imports, so the bill maths (lib/restaurant/bill.ts) and the display lines
 * (lib/settle/breakdown.ts) can both use it.
 */

/** The words added to a shared dish's name. Empty for a dish that is not shared. */
export function shareSuffix(shareParts: number | null | undefined): string {
  return Number.isInteger(shareParts) && (shareParts as number) >= 2 ? ` (shared by ${shareParts})` : "";
}

/** "Dal Makhani" → "Dal Makhani (shared by 3)" when the line is one of 3 shares. */
export function withShareLabel(name: string, shareParts: number | null | undefined): string {
  return `${name}${shareSuffix(shareParts)}`;
}
