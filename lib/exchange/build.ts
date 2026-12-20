/**
 * The return/exchange screen's state → what it shows and what it sends.
 * Pure (no React, no network), so the numbers are unit tested.
 */
import { buildSaleInput, computeCart, customerFromRecord, setCustomer, setSupplyType, type BuildSaleOptions } from "@/lib/pos/cart";
import type { CartState, PaymentEntry, PosContext } from "@/lib/pos/types";
import type { PaymentMode } from "@/lib/types/db";
import { Decimal, type Paise } from "@/lib/money";
import {
  creditNoteFor,
  refundEntries,
  settleExchange,
  splitGiveBack,
  storeCreditToRestore,
  type CreditNoteCalc,
  type RefundMode,
  type RefundSplit,
  type ReturnReason,
  type Settlement,
} from "./math";
import type { ExchangeInput } from "./schema";
import type { ReturnBill } from "./types";

/** One line of the old bill as ticked on the screen. */
export interface ReturnChoice {
  quantity: string;
  reason: ReturnReason | null;
  /** True: back to stock. False: damaged. */
  restock: boolean;
  /** The batch printed on the returned item (only asked when the bill knows the batch sold). */
  batchNo?: string;
}

/** How the customer pays the difference. */
export type PayMode = Extract<PaymentMode, "cash" | "upi" | "card" | "credit">;
/** How money left over goes back: a refund mode, or "store_credit" to keep it all. */
export type GiveBackMode = RefundMode | "store_credit";

/** A new item handed over at another outlet of the business (its stock leaves there). */
export interface Handover {
  outletId: string;
  outletName: string;
  /** Stock at that outlet, in the product's own unit. */
  stock: number;
}

export interface ExchangeView {
  note: CreditNoteCalc;
  newBillPaise: Paise;
  settlement: Settlement;
  /** Store credit the bill was paid with that has to come back as store credit now. */
  restorePaise: Paise;
  /** What goes back how: store credit first, the rest one money way. */
  split: RefundSplit;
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

/** A typed batch number that is not the batch the bill sold (the return would be refused). */
export function batchMismatch(line: ReturnBill["lines"][number], choice: ReturnChoice | undefined): string | null {
  const typed = choice?.batchNo?.trim().toUpperCase() ?? "";
  const sold = line.batch?.batchNo?.trim().toUpperCase() ?? "";
  if (!typed || !sold || typed === sold) return null;
  return `Batch ${typed} was not sold on this bill (it sold batch ${sold}). It cannot be returned against this bill.`;
}

/** The ticked lines that cannot be returned (made to order, tinted, cut to length). */
export function noReturnPicks(bill: ReturnBill, choices: Record<string, ReturnChoice | undefined>) {
  return picksOf(bill, choices).filter((p) => p.line.noReturn);
}

/** Live figures for the summary panel. */
export function exchangeView(args: {
  bill: ReturnBill;
  choices: Record<string, ReturnChoice | undefined>;
  cart: CartState;
  ctx: PosContext;
  giveBack: GiveBackMode;
  /** Typed store credit part of the money going back; null = the default (what has to be restored). */
  storeCreditPaise?: Paise | null;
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
  const restorePaise = storeCreditToRestore({
    storeCreditPaidPaise: args.bill.storeCreditPaidPaise,
    storeCreditBackPaise: args.bill.storeCreditBackPaise,
    availablePaise: note.totalPaise - settlement.setAgainstDuePaise,
    appliedPaise: settlement.appliedPaise,
  });
  const split = splitGiveBack({
    leftPaise: settlement.giveBackPaise + settlement.keptPaise,
    way: args.giveBack,
    restorePaise,
    storeCreditPaise: args.storeCreditPaise ?? null,
  });
  return { note, newBillPaise, settlement, restorePaise, split, returning: picks.length, newItems: args.cart.lines.length };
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

/** "Hand over at B Vesu: Stride Max 10 (1)" for the bill's notes. */
export function handoverNote(cart: CartState, handover: Record<string, Handover | null | undefined>): string {
  const byOutlet = new Map<string, string[]>();
  for (const line of cart.lines) {
    const h = handover[line.key];
    if (!h) continue;
    const list = byOutlet.get(h.outletName) ?? [];
    list.push(`${line.name} (${new Decimal(line.quantity).toString()})`);
    byOutlet.set(h.outletName, list);
  }
  return [...byOutlet.entries()].map(([outlet, items]) => `Hand over at ${outlet}: ${items.join(", ")}`).join(". ");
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
  /** Typed store credit part (null/undefined = the default split). */
  storeCreditPaise?: Paise | null;
  /** UPI / card reference for the money going back. */
  refundReference?: string;
  /** One mode for what the customer pays now, or several (the payment dialog: cash + UPI, old item, bank offer …). */
  pay?: { mode: PayMode; reference?: string } | { payments: PaymentEntry[]; options?: BuildSaleOptions };
  overrideReason?: string;
  note?: string;
  /** New lines handed over at another outlet, by cart line key. */
  handover?: Record<string, Handover | null | undefined>;
}): BuildExchangeResult {
  const picks = picksOf(args.bill, args.choices);
  if (picks.length === 0) return { ok: false, error: "Pick at least one item that is coming back" };
  for (const p of picks) {
    const wrong = batchMismatch(p.line, p.choice);
    if (wrong) return { ok: false, error: wrong };
  }

  let view: ExchangeView;
  try {
    view = exchangeView(args);
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : "Check the quantities" };
  }

  const handover = args.handover ?? {};
  let sale: ExchangeInput["sale"] = null;
  if (args.cart.lines.length > 0) {
    const { appliedPaise, customerPaysPaise } = view.settlement;
    const pay = args.pay ?? { mode: "cash" as const };
    let paying: PaymentEntry[];
    let options: BuildSaleOptions = {};
    if ("payments" in pay) {
      paying = pay.payments.filter((p) => p.amountPaise > 0);
      options = pay.options ?? {};
      const total = paying.reduce((sum, p) => sum + p.amountPaise, 0);
      if (total !== customerPaysPaise) return { ok: false, error: `The customer pays ${(customerPaysPaise / 100).toFixed(2)} now. Check the amounts.` };
      if (paying.some((p) => p.mode === "credit") && !args.cart.customer?.id) {
        return { ok: false, error: "Only a saved customer can put the difference on khata" };
      }
    } else {
      if (pay.mode === "credit" && !args.cart.customer?.id) {
        return { ok: false, error: "Only a saved customer can put the difference on khata" };
      }
      paying = customerPaysPaise > 0 ? [{ mode: pay.mode, amountPaise: customerPaysPaise, reference: pay.reference ?? "" }] : [];
    }
    const payments = [...(appliedPaise > 0 ? [{ mode: "store_credit" as const, amountPaise: appliedPaise, reference: "" }] : []), ...paying];
    // A line handed over at another outlet is checked against that outlet's stock, and says so on the bill.
    const cart: CartState = {
      ...args.cart,
      clientUuid: args.clientUuid,
      lines: args.cart.lines.map((l) => (handover[l.key] ? { ...l, stock: handover[l.key]?.stock ?? l.stock, ownStock: handover[l.key]?.stock ?? l.ownStock } : l)),
    };
    const extraNote = handoverNote(cart, handover);
    if (extraNote) cart.notes = [cart.notes.trim(), extraNote].filter(Boolean).join(". ").slice(0, 500);
    const built = buildSaleInput(cart, args.ctx, payments, options);
    if (!built.ok) return { ok: false, error: built.error };
    // The server applies this return's credit note itself (with its number); another credit note the customer
    // holds (with its code) may still pay.
    sale = {
      ...built.input,
      payments: (built.input.payments ?? []).filter((p) => p.mode !== "store_credit" || !!p.reference),
      lines: built.input.lines.map((l, i) => {
        const h = handover[cart.lines[i]?.key ?? ""];
        return h ? { ...l, meta: { ...(l.meta ?? {}), handover_outlet_id: h.outletId } } : l;
      }),
    };
  }

  const refunds = refundEntries(view.split, args.refundReference ?? "");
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
        ...(p.choice.batchNo?.trim() ? { batch_no: p.choice.batchNo.trim() } : {}),
      })),
      refund_mode: view.split.moneyMode,
      refunds,
      override_reason: args.overrideReason?.trim() || null,
      note: args.note?.trim() || null,
      sale,
    },
  };
}
