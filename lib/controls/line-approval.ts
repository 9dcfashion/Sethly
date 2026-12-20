/**
 * "10 % on bakery items only": a manager's approval that covers some lines of a POS bill.
 * The approval comes back with the line keys; the discount then goes on those lines as a
 * line discount (the bill discount is cleared), so the Coke keeps its price. Adding items
 * later makes those line discounts grow in rupees, and the existing cap check
 * (approvalCapError in lib/pos/cart.ts and lib/sales/post.ts) asks for a new approval.
 * Pure: no React, no server.
 */
import { NO_DISCOUNT, lineGrossPaise, setLineDiscount } from "@/lib/pos/cart";
import type { CartDiscountApproval, CartLine, CartResult, CartState, PosContext } from "@/lib/pos/types";
import type { ApprovalLine } from "./types";

/** What a line comes to before the cashier's discount (after offers): what a % of it is taken from. */
export function lineBasePaise(line: Pick<CartLine, "quantity" | "unitPricePaise" | "offerDiscountPaise">): number {
  const gross = lineGrossPaise(line);
  return gross - Math.min(Math.max(line.offerDiscountPaise ?? 0, 0), gross);
}

/** The bill's lines for an approval request: "Veg patty × 24" and what it comes to. */
export function approvalLinesOf(cart: Pick<CartState, "lines">): ApprovalLine[] {
  return cart.lines.map((l) => ({
    key: l.key,
    label: `${l.name}${Number(l.quantity) === 1 ? "" : ` × ${Number(l.quantity)}`}`.slice(0, 120),
    amountPaise: lineBasePaise(l),
  }));
}

/**
 * Put `percent` on the lines in `keys` (their own discounts are replaced) and clear the bill
 * discount, carrying the approval. Refused (like any discount) when it is over what was approved.
 */
export function applyLineScopedDiscount(
  cart: CartState,
  keys: readonly string[],
  percent: number,
  approval: CartDiscountApproval,
  ctx: PosContext,
): CartResult {
  if (keys.length === 0) return { ok: false, error: "The approval covers no item on this bill" };
  let next: CartState = { ...cart, discountApproval: approval, billDiscount: NO_DISCOUNT };
  let applied = 0;
  for (const line of cart.lines) {
    if (!keys.includes(line.key)) continue;
    const r = setLineDiscount(next, line.key, { kind: "percent", percent }, ctx);
    if (!r.ok) return r;
    next = r.cart;
    applied += 1;
  }
  if (applied === 0) return { ok: false, error: "The items approved are no longer on the bill. Ask again." };
  return { ok: true, cart: next };
}
