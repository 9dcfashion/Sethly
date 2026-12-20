import { describe, expect, it } from "vitest";
import { computeInvoice } from "@/lib/gst";
import { addProduct, buildPosContext, emptyCart } from "@/lib/pos/cart";
import type { CartState, CatalogProduct } from "@/lib/pos/types";
import { exchangeInputSchema } from "./schema";
import { buildExchangeInput, cartForBill, exchangeView, noReturnPicks, picksOf } from "./build";
import type { ReturnBill, ReturnBillLine } from "./types";

const ctx = buildPosContext({
  business: { gst_scheme: "regular", gstin: "08AAPFU0939F1ZV", round_off_enabled: true, bos_for_exempt_only: true, allow_negative_stock: true },
  outlet: { id: "00000000-0000-4000-8000-0000000000aa", gstin: null, state_code: "08" },
  canDiscount: false,
  maxDiscountPercent: 0,
  canOverridePrice: false,
});

const CLIENT = "11111111-1111-4111-8111-111111111111";
const BILL_ID = "22222222-2222-4222-8222-222222222222";
const LINE_ID = "33333333-3333-4333-8333-333333333333";
const KURTA_ID = "44444444-4444-4444-8444-444444444444";

function product(id: string, name: string, pricePaise: number, gstRate: number): CatalogProduct {
  return {
    id,
    name,
    sku: null,
    barcode: null,
    hsn_code: "6211",
    unit_code: "PCS",
    allow_decimal: false,
    gst_rate: gstRate,
    cess_rate: 0,
    sale_price_paise: pricePaise,
    price_includes_tax: true,
    track_inventory: true,
    stock: 5,
  };
}

function billLine(id: string, quantity: number, unitPricePaise: number, gstRate: number, discountPaise = 0): ReturnBillLine {
  const t = computeInvoice({ lines: [{ quantity, unitPricePaise, priceIncludesTax: true, gstRate, discountPaise }], chargeTax: true, isInterState: false, roundOff: true });
  const l = t.lines[0];
  return {
    id,
    lineNo: 1,
    productId: null,
    description: "Shirt",
    hsnCode: "6205",
    unitCode: "PCS",
    unitPricePaise,
    discountPaise: l.discountPaise,
    gstRate,
    trackInventory: true,
    allowDecimal: false,
    noReturn: false,
    noReturnReason: null,
    batch: null,
    quantity: String(quantity),
    taxablePaise: l.taxablePaise,
    cgstPaise: l.cgstPaise,
    sgstPaise: l.sgstPaise,
    igstPaise: 0,
    cessPaise: 0,
    totalPaise: l.totalPaise,
    returned: { quantity: "0", taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0 },
  };
}

function bill(lines: ReturnBillLine[], over: Partial<ReturnBill> = {}): ReturnBill {
  const sum = lines.reduce((a, l) => a + l.totalPaise, 0);
  const rounded = Math.round(sum / 100) * 100;
  return {
    id: BILL_ID,
    invoiceNumber: "A/2627/00001",
    invoiceDate: "2026-12-13",
    outletId: ctx.outletId,
    status: "posted",
    supplyType: "b2c",
    customer: { id: null, name: "Customer A", phone: "+919876500001", email: null, gstin: null, address: null, pincode: null, stateCode: null },
    totalPaise: rounded,
    roundOffPaise: rounded - sum,
    amountDuePaise: 0,
    returnedRoundOffPaise: 0,
    daysSinceSale: 6,
    windowDays: 7,
    lines,
    creditNotes: [],
    payments: [{ mode: "cash", amountPaise: rounded }],
    storeCreditPaidPaise: 0,
    storeCreditBackPaise: 0,
    ...over,
  };
}

function withKurta(cart: CartState): CartState {
  const r = addProduct(cart, product(KURTA_ID, "Kurta L", 2999_00, 18), ctx);
  if (!r.ok) throw new Error(r.error);
  return r.cart;
}

describe("buildExchangeInput", () => {
  const shirtBill = bill([billLine(LINE_ID, 1, 1299_00, 5, 259_80)]);

  it("C04: one tick, one scan, one confirm: credit note ₹1,039 applied, UPI ₹1,960", () => {
    const cart = withKurta(cartForBill(emptyCart(CLIENT), shirtBill));
    expect(cart.customer?.name).toBe("Customer A");
    expect(cart.customer?.id).toBeNull();
    const choices = { [LINE_ID]: { quantity: "1", reason: "size" as const, restock: true } };
    const view = exchangeView({ bill: shirtBill, choices, cart, ctx, giveBack: "cash" });
    expect(view.note.totalPaise).toBe(1039_00);
    expect(view.newBillPaise).toBe(2999_00);
    expect(view.settlement.customerPaysPaise).toBe(1960_00);

    const built = buildExchangeInput({ clientUuid: CLIENT, bill: shirtBill, choices, cart, ctx, giveBack: "cash", pay: { mode: "upi" } });
    if (!built.ok) throw new Error(built.error);
    const parsed = exchangeInputSchema.parse(built.input);
    expect(parsed.lines).toEqual([{ invoice_item_id: LINE_ID, quantity: "1", reason: "size", restock: true, batch_no: null }]);
    // Nothing goes back (the customer pays): no refund lines.
    expect(parsed.refund_mode).toBeNull();
    expect(parsed.refunds).toEqual([]);
    expect(parsed.sale?.client_uuid).toBe(CLIENT);
    expect(parsed.sale?.payments).toEqual([{ mode: "upi", amount_paise: 1960_00, reference: null }]);
    expect(parsed.sale?.totals.totalPaise).toBe(2999_00);
    expect(parsed.sale?.customer.phone).toBe("+919876500001");
  });

  it("a return with nothing new: no bill, the whole credit is given back or kept", () => {
    const choices = { [LINE_ID]: { quantity: "1", reason: null, restock: false } };
    const kept = buildExchangeInput({ clientUuid: CLIENT, bill: shirtBill, choices, cart: emptyCart(CLIENT), ctx, giveBack: "store_credit", pay: { mode: "cash" } });
    if (!kept.ok) throw new Error(kept.error);
    expect(kept.input.sale).toBeNull();
    expect(kept.input.refund_mode).toBeNull();
    expect(kept.input.refunds).toEqual([{ mode: "store_credit", amount_paise: 1039_00, reference: null }]);
    expect(kept.view.settlement.keptPaise).toBe(1039_00);
  });

  it("the credit covers the new bill: no payment line is sent", () => {
    const kurtaBill = bill([billLine(LINE_ID, 1, 3499_00, 18)]);
    const cart = withKurta(emptyCart(CLIENT));
    const built = buildExchangeInput({
      clientUuid: CLIENT,
      bill: kurtaBill,
      choices: { [LINE_ID]: { quantity: "1", reason: "size", restock: true } },
      cart,
      ctx,
      giveBack: "upi",
      pay: { mode: "cash" },
    });
    if (!built.ok) throw new Error(built.error);
    expect(built.input.sale?.payments).toEqual([]);
    expect(built.view.settlement.giveBackPaise).toBe(500_00);
    expect(built.input.refund_mode).toBe("upi");
    expect(built.input.refunds).toEqual([{ mode: "upi", amount_paise: 500_00, reference: null }]);
  });

  it("stops early with a plain message", () => {
    const none = buildExchangeInput({ clientUuid: CLIENT, bill: shirtBill, choices: {}, cart: emptyCart(CLIENT), ctx, giveBack: "cash", pay: { mode: "cash" } });
    expect(none).toEqual({ ok: false, error: "Pick at least one item that is coming back" });
    const tooMany = buildExchangeInput({
      clientUuid: CLIENT,
      bill: shirtBill,
      choices: { [LINE_ID]: { quantity: "2", reason: null, restock: true } },
      cart: emptyCart(CLIENT),
      ctx,
      giveBack: "cash",
      pay: { mode: "cash" },
    });
    expect(tooMany.ok).toBe(false);
    const khata = buildExchangeInput({
      clientUuid: CLIENT,
      bill: shirtBill,
      choices: { [LINE_ID]: { quantity: "1", reason: null, restock: true } },
      cart: withKurta(cartForBill(emptyCart(CLIENT), shirtBill)),
      ctx,
      giveBack: "cash",
      pay: { mode: "credit" },
    });
    expect(khata).toEqual({ ok: false, error: "Only a saved customer can put the difference on khata" });
  });

  it("picksOf ignores blank and zero quantities", () => {
    expect(picksOf(shirtBill, { [LINE_ID]: { quantity: "0", reason: null, restock: true } })).toHaveLength(0);
    expect(picksOf(shirtBill, { [LINE_ID]: { quantity: " ", reason: null, restock: true } })).toHaveLength(0);
  });

  it("a B2B bill's customer and GSTIN carry over to the new bill", () => {
    const b2b = bill([billLine(LINE_ID, 1, 1180_00, 18)], {
      supplyType: "b2b",
      customer: { id: "55555555-5555-4555-8555-555555555555", name: "Acme", phone: null, email: null, gstin: "08AABCU9603R1ZM", address: "Jaipur", pincode: null, stateCode: "08" },
    });
    const cart = cartForBill(emptyCart(CLIENT), b2b);
    expect(cart.supplyType).toBe("b2b");
    expect(cart.customer?.id).toBe("55555555-5555-4555-8555-555555555555");
  });
});

describe("refund split, several payments, hand-over and batch", () => {
  const SC = "66666666-6666-4666-8666-666666666666";
  const OUTLET_B = "77777777-7777-4777-8777-777777777777";

  it("D10: store credit the bill used comes back first, the rest to the card", () => {
    const b = bill([billLine(LINE_ID, 1, 1999_00, 5)], {
      payments: [{ mode: "card", amountPaise: 14497_00 }, { mode: "store_credit", amountPaise: 1200_00 }],
      storeCreditPaidPaise: 1200_00,
    });
    const choices = { [LINE_ID]: { quantity: "1", reason: null, restock: true } };
    const view = exchangeView({ bill: b, choices, cart: emptyCart(CLIENT), ctx, giveBack: "card" });
    expect(view.restorePaise).toBe(1200_00);
    expect(view.split).toEqual({ storeCreditPaise: 1200_00, moneyPaise: 799_00, moneyMode: "card" });
    const built = buildExchangeInput({ clientUuid: CLIENT, bill: b, choices, cart: emptyCart(CLIENT), ctx, giveBack: "card", refundReference: "slip 9" });
    if (!built.ok) throw new Error(built.error);
    const parsed = exchangeInputSchema.parse(built.input);
    expect(parsed.refunds).toEqual([
      { mode: "store_credit", amount_paise: 1200_00, reference: null },
      { mode: "card", amount_paise: 799_00, reference: "slip 9" },
    ]);
    expect(parsed.refund_mode).toBe("card");
    // Typed down to ₹200 of store credit (the server refuses it unless a manager allows).
    const edited = exchangeView({ bill: b, choices, cart: emptyCart(CLIENT), ctx, giveBack: "card", storeCreditPaise: 200_00 });
    expect(edited.split).toEqual({ storeCreditPaise: 200_00, moneyPaise: 1799_00, moneyMode: "card" });
  });

  it("D14: cash + UPI for the difference, the new pair handed over at outlet B", () => {
    const b = bill([billLine(LINE_ID, 1, 2399_00, 5)]);
    const shoe = { ...product(KURTA_ID, "Stride Max 10", 3299_00, 18), stock: 0 };
    const r = addProduct(cartForBill(emptyCart(CLIENT), b), shoe, ctx);
    if (!r.ok) throw new Error(r.error);
    const choices = { [LINE_ID]: { quantity: "1", reason: "size" as const, restock: true } };
    const handover = { [KURTA_ID]: { outletId: OUTLET_B, outletName: "B Vesu", stock: 2 } };
    const built = buildExchangeInput({
      clientUuid: CLIENT,
      bill: b,
      choices,
      cart: r.cart,
      ctx,
      giveBack: "cash",
      pay: { payments: [{ mode: "cash", amountPaise: 500_00, reference: "" }, { mode: "upi", amountPaise: 400_00, reference: "" }] },
      handover,
    });
    if (!built.ok) throw new Error(built.error);
    const parsed = exchangeInputSchema.parse(built.input);
    expect(parsed.sale?.payments).toEqual([
      { mode: "cash", amount_paise: 500_00, reference: null },
      { mode: "upi", amount_paise: 400_00, reference: null },
    ]);
    expect(parsed.sale?.lines[0].meta).toEqual({ handover_outlet_id: OUTLET_B });
    expect(parsed.sale?.notes).toBe("Hand over at B Vesu: Stride Max 10 (1)");
    expect(parsed.refunds).toEqual([]);
    // Amounts that do not add up to what the customer pays are stopped.
    const short = buildExchangeInput({ clientUuid: CLIENT, bill: b, choices, cart: r.cart, ctx, giveBack: "cash", pay: { payments: [{ mode: "cash", amountPaise: 500_00, reference: "" }] } });
    expect(short.ok).toBe(false);
  });

  it("another credit note the customer holds may pay; this return's own is applied by the server", () => {
    const b = bill([billLine(LINE_ID, 1, 1000_00, 18)]);
    const cart = withKurta(emptyCart(CLIENT));
    const built = buildExchangeInput({
      clientUuid: CLIENT,
      bill: b,
      choices: { [LINE_ID]: { quantity: "1", reason: null, restock: true } },
      cart,
      ctx,
      giveBack: "cash",
      pay: { payments: [{ mode: "store_credit", amountPaise: 1999_00, reference: "ACN/2627/00009" }] },
    });
    if (!built.ok) throw new Error(built.error);
    const parsed = exchangeInputSchema.parse(built.input);
    expect(parsed.sale?.payments).toEqual([{ mode: "store_credit", amount_paise: 1999_00, reference: "ACN/2627/00009" }]);
    expect(SC).toBeTruthy();
  });

  it("D09: a strip from another batch is stopped before saving; the right one is sent", () => {
    const line = { ...billLine(LINE_ID, 2, 144_00, 5), batch: { id: SC, batchNo: "PT9", expiryDate: "2028-05-31" } };
    const b = bill([line]);
    const wrong = buildExchangeInput({ clientUuid: CLIENT, bill: b, choices: { [LINE_ID]: { quantity: "1", reason: null, restock: true, batchNo: "pt8" } }, cart: emptyCart(CLIENT), ctx, giveBack: "upi" });
    expect(wrong).toEqual({ ok: false, error: "Batch PT8 was not sold on this bill (it sold batch PT9). It cannot be returned against this bill." });
    const right = buildExchangeInput({ clientUuid: CLIENT, bill: b, choices: { [LINE_ID]: { quantity: "1", reason: null, restock: true, batchNo: " pt9" } }, cart: emptyCart(CLIENT), ctx, giveBack: "upi" });
    if (!right.ok) throw new Error(right.error);
    expect(right.input.lines[0]).toMatchObject({ batch_no: "pt9" });
  });

  it("lists the ticked items that cannot be returned", () => {
    const b = bill([{ ...billLine(LINE_ID, 1, 4380_00, 18), noReturn: true, noReturnReason: "Made to order" }]);
    expect(noReturnPicks(b, { [LINE_ID]: { quantity: "1", reason: null, restock: true } })).toHaveLength(1);
    expect(noReturnPicks(b, {})).toHaveLength(0);
  });
});
