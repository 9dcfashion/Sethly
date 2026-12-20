import { Decimal, formatQty } from "@/lib/money";
import type { TransferStatus } from "./types";

/** Pure helpers for the transfer screens. Quantities have up to 3 decimals, so the maths is decimal.js. */

export const TRANSFER_STATUS: Record<TransferStatus, { label: string; tone: "green" | "red" }> = {
  posted: { label: "Done", tone: "green" },
  cancelled: { label: "Cancelled", tone: "red" },
};

export function transferTitle(transferNo: number): string {
  return `Transfer #${transferNo}`;
}

export function itemsLabel(count: number): string {
  return count === 1 ? "1 item" : `${count} items`;
}

/** "4 PCS", "2.5 KGS". */
export function qtyWithUnit(quantity: string | number, unit: string): string {
  return `${formatQty(quantity)} ${unit}`;
}

/** "Milk 4 LTR, Bread 2.5 PCS and 3 more", in line order. */
export function summariseLines(
  lines: Array<{ line_no: number; product_name: string; quantity: string | number; unit_code: string }>,
  shown = 2,
): string {
  const sorted = [...lines].sort((a, b) => a.line_no - b.line_no);
  const head = sorted.slice(0, shown).map((l) => `${l.product_name} ${qtyWithUnit(l.quantity, l.unit_code)}`);
  const rest = sorted.length - head.length;
  return rest > 0 ? `${head.join(", ")} and ${rest} more` : head.join(", ");
}

function parseQty(value: string | number | null | undefined): Decimal | null {
  const text = String(value ?? "").trim();
  if (!/^\d+(\.\d{1,3})?$/.test(text)) return null;
  return new Decimal(text);
}

/** Stock left at the source after moving `quantity`, or null while the quantity is not a valid number. */
export function stockAfter(stock: string | number, quantity: string | number | null | undefined): string | null {
  const qty = parseQty(quantity);
  if (!qty) return null;
  return new Decimal(stock).minus(qty).toString();
}

export type LineCheck = { kind: "short" | "below_zero"; text: string } | null;

/**
 * What the form says under a line whose quantity is more than the source has.
 * "short" blocks posting (the database refuses it); "below_zero" is a warning for
 * a business that allows negative stock.
 */
export function checkLine(args: {
  stock: string | number | null;
  quantity: string | number | null | undefined;
  unit: string;
  allowNegative: boolean;
}): LineCheck {
  if (args.stock === null) return null;
  const after = stockAfter(args.stock, args.quantity);
  if (after === null || !new Decimal(after).isNegative()) return null;
  if (args.allowNegative) {
    return { kind: "below_zero", text: `Stock there will go below zero (${qtyWithUnit(after, args.unit)})` };
  }
  return { kind: "short", text: `Only ${qtyWithUnit(args.stock, args.unit)} there` };
}

/** "Challan #12", "Tax invoice transfer #13", or "Transfer #11" for an old instant transfer. */
export function docTitle(docKind: string | null | undefined, transferNo: number): string {
  if (docKind === "challan") return `Challan #${transferNo}`;
  if (docKind === "tax_invoice") return `Tax invoice transfer #${transferNo}`;
  return transferTitle(transferNo);
}

/** Where a transfer stands: on the way, received, done (old instant transfers) or cancelled. */
export function transferState(t: { status: TransferStatus; in_transit?: boolean | null }): { label: string; tone: "green" | "red" | "amber" } {
  if (t.status === "cancelled") return { label: "Cancelled", tone: "red" };
  if (t.in_transit) return { label: "On the way", tone: "amber" };
  return { label: "Received", tone: "green" };
}
