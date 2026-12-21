import { formatQty } from "@/lib/money";
import type { SaleInput } from "@/lib/validation/sales";

/**
 * KOTs from the billing screen (wave 3, D20). A café's bill carries `meta.kot`
 * and the server makes the kitchen order from its menu dishes when the bill is
 * saved, online or when an offline tablet syncs (20261223040000_cafe_w3_bill_kot.sql).
 * The tablet prints the KOT slip itself from the cart, so it works with no network;
 * every print after the first says "REPRINT – already sent, do not prepare".
 * Pure (no React, no storage), unit tested.
 */

/** A dish line as the KOT slip prints it. */
export interface BillKotLine {
  name: string;
  quantity: number;
  note?: string | null;
}

/** What the success screen needs to print the KOT of a bill. */
export interface BillKot {
  lines: BillKotLine[];
  /** Device time the bill was punched (ms). */
  takenAt: number;
  /** Who punched it, printed small. */
  takenBy?: string | null;
}

/** A cart line, as far as the kitchen is concerned. */
export interface KitchenCartLine {
  productId: string | null;
  name: string;
  quantity: number;
  /** From the catalog: a menu dish (true), shelf goods (false), or not known (an older saved catalog). */
  kitchen?: boolean;
}

/**
 * The lines that go to the kitchen. Shelf goods (kitchen === false) and typed-in
 * items never do. When the catalog does not say (saved before this version), every
 * product line counts on a café-only counter and none on a shop-and-café counter.
 */
export function kitchenLines(lines: readonly KitchenCartLine[], opts: { sellsShelf: boolean }): BillKotLine[] {
  return lines
    .filter((l) => !!l.productId && (l.kitchen === true || (l.kitchen === undefined && !opts.sellsShelf)))
    .map((l) => ({ name: l.name, quantity: l.quantity }));
}

/**
 * The KOT of a bill about to be paid, from its cart lines and the catalog's
 * menu flags; null when nothing on it goes to the kitchen.
 */
export function billKotFor(
  lines: ReadonlyArray<{ productId: string | null; name: string; quantity: string | number }>,
  catalog: ReadonlyArray<{ id: string; kitchen?: boolean }>,
  opts: { sellsShelf: boolean },
  /** Device time of the bill (ms); now when not given. */
  now: number = Date.now(),
): BillKot | null {
  const flags = new Map(catalog.map((p) => [p.id, p.kitchen]));
  const kitchen = kitchenLines(
    lines.map((l) => ({ productId: l.productId, name: l.name, quantity: Number(l.quantity) || 0, kitchen: l.productId ? flags.get(l.productId) : false })),
    opts,
  ).filter((l) => l.quantity > 0);
  return kitchen.length > 0 ? { lines: kitchen, takenAt: now } : null;
}

/** Add `meta.kot` to a bill that has dishes for the kitchen; other bills are returned unchanged. */
export function withBillKot(input: SaleInput, kot: BillKot | null): SaleInput {
  if (!kot || kot.lines.length === 0) return input;
  return { ...input, meta: { ...(input.meta ?? {}), kot: { at: new Date(kot.takenAt).toISOString() } } };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] ?? c);

function clock(ms: number): string {
  const ist = new Date(ms + 330 * 60_000);
  const h = ist.getUTCHours();
  const m = String(ist.getUTCMinutes()).padStart(2, "0");
  return `${h % 12 === 0 ? 12 : h % 12}:${m} ${h < 12 ? "am" : "pm"}`;
}

/** How a reprint is marked, so the kitchen never cooks it again (D20: a printer jam and 3 presses). */
export const REPRINT_BANNER = "REPRINT – already sent, do not prepare";

/**
 * The KOT slip of a bill for an 80 mm / 58 mm printer: the bill number on top (the
 * kitchen screen shows the same number), big dish lines, and on a reprint a banner
 * that says it was already sent.
 */
export function billKotHtml(args: { kot: BillKot; billNumber: string; outletName: string; printNo: number; offline: boolean }): string {
  const { kot, billNumber, outletName, printNo, offline } = args;
  const reprint = printNo > 1;
  const lines = kot.lines
    .map((l) => {
      const note = l.note ? `<div class="note">${escapeHtml(l.note)}</div>` : "";
      return `<li><span class="q">${escapeHtml(formatQty(l.quantity))}×</span><span class="n">${escapeHtml(l.name)}${note}</span></li>`;
    })
    .join("");
  const meta = [outletName.trim(), clock(kot.takenAt), kot.takenBy?.trim() ?? ""].filter(Boolean).map(escapeHtml).join(" · ");
  return `<!doctype html><html><head><meta charset="utf-8"><title>KOT ${escapeHtml(billNumber)}</title>
<style>
@page{margin:4mm}body{font-family:system-ui,sans-serif;margin:0;padding:8px;color:#000;width:72mm}
h1{font-size:20px;margin:0}.tag{display:inline-block;border:2px solid #000;padding:1px 6px;font-weight:800;font-size:14px;margin:4px 0}
.reprint{border:3px solid #000;padding:4px 6px;font-size:16px;font-weight:900;text-align:center;margin:4px 0}
.meta{font-size:13px;margin:2px 0}ul{list-style:none;padding:0;margin:8px 0;border-top:2px dashed #000;border-bottom:2px dashed #000}
li{display:flex;gap:8px;padding:6px 0;font-size:18px;font-weight:700}.q{min-width:36px}
.note{font-size:14px;font-weight:800;border:1px solid #000;padding:1px 4px;margin-top:2px}.foot{font-size:12px}
</style></head><body>
${reprint ? `<div class="reprint">${escapeHtml(REPRINT_BANNER)} (print ${printNo})</div>` : ""}
<div class="tag">KOT · Bill ${escapeHtml(billNumber)}</div>
<h1>Takeaway / counter</h1>
<p class="meta">${meta}</p>
<ul>${lines}</ul>
<p class="foot">${
    offline
      ? "Billed with no internet. It reaches the kitchen screen with this bill number when the tablet is back online."
      : "Also on the kitchen screen with this bill number."
  }</p>
<script>window.onload=function(){window.print();}</script>
</body></html>`;
}

/** Prints of each bill's KOT on this tablet, so a reprint is marked even after the screen moved on. */
export function nextPrintNo(counts: Readonly<Record<string, number>>, billNumber: string): number {
  return (counts[billNumber] ?? 0) + 1;
}

/** A kitchen ticket as far as the duplicate note is concerned. */
export interface DupTicket {
  kot_id: string;
  kot_no: number;
  bill_number?: string | null;
  duplicate_of?: string | null;
}

/**
 * "Same dishes as KOT 12 (bill K1/2627/00465) from another tablet": the kitchen's
 * warning on a KOT the server marked as a possible repeat. Null when not marked.
 */
export function duplicateNote(ticket: DupTicket, board: readonly DupTicket[]): string | null {
  if (!ticket.duplicate_of) return null;
  const first = board.find((t) => t.kot_id === ticket.duplicate_of);
  const which = first ? `KOT ${first.kot_no}${first.bill_number ? ` (bill ${first.bill_number})` : ""}` : "another KOT";
  return `Same dishes as ${which}, punched on another tablet within 2 minutes. Same order twice? Check before cooking.`;
}

/** The business's "Pay at the counter (walk-in)" customer, as the till gets it (pay_later_customer). */
export interface PayLaterCustomer {
  id: string;
  name: string;
}

/**
 * "Pay later" on a café counter (D20: Aman's unpaid repeat of token 58): the whole
 * bill as credit, on the guest's own account when one is on the bill, else on the
 * business's pay-at-the-counter customer. Collected later with "Record payment" on
 * the bill, or the bill is cancelled.
 */
export function payLaterPayment(
  totalPaise: number,
  cartCustomerId: string | null | undefined,
  payLater: PayLaterCustomer,
): {
  payments: Array<{ mode: "credit"; amountPaise: number; reference: string }>;
  customer?: { kind: "record"; record: { id: string; name: string; phone: null; email: null; gstin: null; address: null; pincode: null; state_code: null; whatsapp_opt_in: false } };
} {
  const payments = [{ mode: "credit" as const, amountPaise: totalPaise, reference: "" }];
  if (cartCustomerId) return { payments };
  return {
    payments,
    customer: {
      kind: "record",
      record: { id: payLater.id, name: payLater.name, phone: null, email: null, gstin: null, address: null, pincode: null, state_code: null, whatsapp_opt_in: false },
    },
  };
}
