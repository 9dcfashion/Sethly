/**
 * The return/exchange screen's state → what it shows and what it sends.
 * Pure (no React, no network), so the numbers are unit tested.
 */
import { buildSaleInput, computeCart, customerFromRecord, setCustomer, setSupplyType } from "@/lib/pos/cart";
import type { CartState, PosContext } from "@/lib/pos/types";
import type { PaymentMode } from "@/lib/types/db";
import { Decimal, type Paise } from "@/lib/money";
import { creditNoteFor, settleExchange, type CreditNoteCalc, type RefundMode, type ReturnReason, type Settlement } from "./math";
import type { ExchangeInput } from "./schema";
import type { ReturnBill } from "./types";

/** One line of the old bill as ticked on the screen. */
export interface ReturnChoice {
  quantity: string;
  reason: ReturnReason | null;
  /** True: back to stock. False: damaged. */
  restock: boolean;
}

/** How the customer pays the difference. */
export type PayMode = Extract<PaymentMode, "cash" | "upi" | "card" | "credit">;
/** How money left over goes back: a refund mode, or "store_credit" to keep it. */
export type GiveBackMode = RefundMode | "store_credit";

export interface ExchangeView {
  note: CreditNoteCalc;
  newBillPaise: Paise;
  settlement: Settlement;
  /** Number of old-bill lines ticked. */
  returning: number;
  newItems: number;
}

/** The returned lines picked on the screen, in bill order (zero quantities left out). */
export function picksOf(bill: ReturnBill, choices: Record<string, ReturnChoice | undefined>) {
  return bill.lines
    .map((line) => ({ line, choice: choices[line.id] }))
    .filter((x): x is { line: ReturnBill["lines"][number]; choice: ReturnChoice } => {
      const q = x.choice?.quantity.trim() ?? "";
      return /^\d+(\.\d{1,3})?$/.test(q) && new Decimal(q).greaterThan(0);
    });
}

/** Live figures for the summary panel. */
export function exchangeView(args: {
  bill: ReturnBill;
  choices: Record<string, ReturnChoice | undefined>;
  cart: CartState;
  ctx: PosContext;
  giveBack: GiveBackMode;
}): ExchangeView {
  const picks = picksOf(args.bill, args.choices);
  const note = creditNoteFor(
    { lines: args.bill.lines, roundOffPaise: args.bill.roundOffPaise, returnedRoundOffPaise: args.bill.returnedRoundOffPaise },
    picks.map((p) => ({ lineId: p.line.id, quantity: p.choice.quantity })),
    { roundOff: args.ctx.roundOff },
  );
  const newBillPaise = args.cart.lines.length > 0 ? computeCart(args.cart, args.ctx).totals.totalPaise : 0;
  const settlement = settleExchange({
    returnPaise: note.totalPaise,
    amountDuePaise: args.bill.amountDuePaise,
    newBillPaise,
    refundMode: args.giveBack === "store_credit" ? null : args.giveBack,
  });
  return { note, newBillPaise, settlement, returning: picks.length, newItems: args.cart.lines.length };
}

/** The new bill starts with the old bill's customer, so nothing is typed twice. */
export function cartForBill(cart: CartState, bill: ReturnBill): CartState {
  const c = bill.customer;
  if (!c.id && !c.name && !c.phone && !c.gstin) return setCustomer(cart, null);
  const next = setCustomer(
    cart,
    customerFromRecord({
      id: c.id ?? "",
      name: c.name ?? "",
      phone: c.phone,
      email: c.email,
      gstin: c.gstin,
      address: c.address,
      pincode: c.pincode,
      state_code: c.stateCode,
      whatsapp_opt_in: false,
    }),
  );
  // customerFromRecord keeps an empty id as ""; the cart uses null for "no saved customer".
  const fixed = next.customer && !next.customer.id ? { ...next, customer: { ...next.customer, id: null } } : next;
  return setSupplyType(fixed, bill.supplyType === "b2b" && c.gstin ? "b2b" : "b2c");
}

export type BuildExchangeResult = { ok: true; input: ExchangeInput; view: ExchangeView } | { ok: false; error: string };

/** Everything the one confirm sends, or the first thing that stops it. */
export function buildExchangeInput(args: {
  clientUuid: string;
  bill: ReturnBill;
  choices: Record<string, ReturnChoice | undefined>;
  cart: CartState;
  ctx: PosContext;
  giveBack: GiveBackMode;
  pay: { mode: PayMode; reference?: string };
  overrideReason?: string;
  note?: string;
}): BuildExchangeResult {
  const picks = picksOf(args.bill, args.choices);
  if (picks.length === 0) return { ok: false, error: "Pick at least one item that is coming back" };

  let view: ExchangeView;
  try {
    view = exchangeView(args);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Check the quantities" };
  }

  let sale: ExchangeInput["sale"] = null;
  if (args.cart.lines.length > 0) {
    if (args.pay.mode === "credit" && !args.cart.customer?.id) {
      return { ok: false, error: "Only a saved customer can put the difference on khata" };
    }
    const { appliedPaise, customerPaysPaise } = view.settlement;
    const payments = [
      ...(appliedPaise > 0 ? [{ mode: "store_credit" as const, amountPaise: appliedPaise, reference: "" }] : []),
      ...(customerPaysPaise > 0 ? [{ mode: args.pay.mode, amountPaise: customerPaysPaise, reference: args.pay.reference ?? "" }] : []),
    ];
    const built = buildSaleInput({ ...args.cart, clientUuid: args.clientUuid }, args.ctx, payments);
    if (!built.ok) return { ok: false, error: built.error };
    // The server applies the credit note itself (with its number); send only what the customer pays now.
    sale = { ...built.input, payments: (built.input.payments ?? []).filter((p) => p.mode !== "store_credit") };
  }

  return {
    ok: true,
    view,
    input: {
      client_uuid: args.clientUuid,
      invoice_id: args.bill.id,
      lines: picks.map((p) => ({
        invoice_item_id: p.line.id,
        quantity: p.choice.quantity.trim(),
        reason: p.choice.reason,
        restock: p.choice.restock,
      })),
      refund_mode: args.giveBack === "store_credit" ? null : args.giveBack,
      override_reason: args.overrideReason?.trim() || null,
      note: args.note?.trim() || null,
      sale,
    },
  };
}
