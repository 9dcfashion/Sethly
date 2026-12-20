import { describe, expect, it } from "vitest";
import { addProduct, buildSaleInput, cartIssues, computeCart, emptyCart, removeLine, setBillDiscount, setLineDiscount, setQuantity, syncCartWithCatalog } from "@/lib/pos/cart";
import type { CartResult, CartState, CatalogProduct, PosContext } from "@/lib/pos/types";
import { saleInputSchema } from "@/lib/validation/sales";
import { checkRetailSale } from "./check";
import { evaluateOffers, isOfferLive } from "./offers";
import { applyRetailPricing } from "./pricing";
import { buildScaleBarcode, ean13CheckDigit, netQuantity, parseScaleBarcode, quantityFromPrice } from "./scale";
import { slabHint, slabLowCeiling, slabRate } from "./slab";
import { DEFAULT_SCALE_SETTINGS, type Offer } from "./types";
import { fillPacks, packByBarcode } from "./units";

const OUTLET = "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b22";
const TODAY = "2026-12-19";

const baseCtx: PosContext = {
  outletId: OUTLET,
  sellerStateCode: "29",
  gstScheme: "regular",
  roundOff: true,
  bosForExemptOnly: true,
  allowNegativeStock: true,
  canDiscount: true,
  maxDiscountPercent: 5,
  canOverridePrice: false,
};

const withOffers = (offers: Offer[], over: Partial<PosContext> = {}): PosContext => ({
  ...baseCtx,
  ...over,
  retail: { offers, scale: DEFAULT_SCALE_SETTINGS, today: TODAY },
});

let seq = 0;
const id = () => `00000000-0000-4000-8000-${String(++seq).padStart(12, "0")}`;

const product = (over: Partial<CatalogProduct> & { name: string; sale_price_paise: number }): CatalogProduct => ({
  id: id(),
  sku: null,
  barcode: null,
  hsn_code: null,
  unit_code: "PCS",
  allow_decimal: false,
  gst_rate: 5,
  cess_rate: 0,
  price_includes_tax: true,
  track_inventory: true,
  stock: 100,
  ...over,
});

const offer = (over: Partial<Offer> & Pick<Offer, "name" | "kind">): Offer => ({
  id: id(),
  productIds: [],
  categoryIds: [],
  outletIds: [],
  startsOn: null,
  endsOn: null,
  fundedBy: "shop",
  ...over,
});

function must(result: CartResult): CartState {
  if (!result.ok) throw new Error(result.error);
  return result.cart;
}

function build(ctx: PosContext, items: Array<[CatalogProduct, string | number]>): CartState {
  let cart = emptyCart("0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11");
  for (const [p, q] of items) cart = must(addProduct(cart, p, ctx, q));
  return cart;
}

const lineOf = (cart: CartState, ctx: PosContext, name: string) => {
  const priced = applyRetailPricing(cart, ctx);
  const i = priced.lines.findIndex((l) => l.name === name);
  if (i < 0) throw new Error(`no line ${name}`);
  const summary = computeCart(cart, ctx);
  return { line: priced.lines[i], result: summary.totals.lines[i] };
};

// ── C04: Buy 2 Get 1 on T-shirts ────────────────────────────────────────────

describe("Buy 2 Get 1 (C04 customer B)", () => {
  const tee = product({ name: "T-shirt", sale_price_paise: 799_00, hsn_code: "6109", gst_slab: "apparel" });
  const b2g1 = offer({ name: "Buy 2 Get 1", kind: "buy_get", buyQty: 2, getQty: 1, getPercent: 100, freeItem: "cheapest", productIds: [tee.id] });
  const ctx = withOffers([b2g1]);

  it("charges ₹1,598 for 3, spread over the pieces, 5 % on the charged value", () => {
    const cart = build(ctx, [[tee, 3]]);
    const s = computeCart(cart, ctx);
    expect(s.totals.subtotalPaise).toBe(2397_00);
    expect(s.totals.discountPaise).toBe(799_00);
    expect(s.offerDiscountPaise).toBe(799_00);
    expect(s.totals.taxablePaise).toBe(1521_90);
    expect(s.totals.cgstPaise + s.totals.sgstPaise).toBe(76_10);
    expect(s.totals.totalPaise).toBe(1598_00);
    // Each piece is worth ₹532.67, well under ₹2,500: 5 %.
    expect(s.totals.lines[0].gstRate).toBe("5.00");
    // The offer is not the cashier's discount: a 5 % limit still lets the bill through.
    expect(s.discountPercent).toBe(0);
    expect(cartIssues(cart, ctx)).toEqual([]);
  });

  it("re-checks when the cart changes: 2 shirts get nothing, 4 get one free", () => {
    let cart = build(ctx, [[tee, 2]]);
    expect(computeCart(cart, ctx).offerDiscountPaise).toBe(0);
    cart = must(setQuantity(cart, tee.id, "4", ctx));
    expect(computeCart(cart, ctx).offerDiscountPaise).toBe(799_00);
    cart = must(setQuantity(cart, tee.id, "6", ctx));
    expect(computeCart(cart, ctx).offerDiscountPaise).toBe(1598_00);
  });

  it("puts the offer and the charged value on the sale payload", () => {
    const cart = build(ctx, [[tee, 3]]);
    const built = buildSaleInput(cart, ctx, [{ mode: "upi", amountPaise: 1598_00, reference: "" }]);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    const parsed = saleInputSchema.parse(built.input);
    expect(parsed.lines[0].discount_paise).toBe(799_00);
    expect(parsed.lines[0].offer_discount_paise).toBe(799_00);
    expect(parsed.lines[0].gst_rate).toBe(5);
    expect(parsed.offers).toEqual([
      { line_no: 1, offer_id: b2g1.id, name: "Buy 2 Get 1", kind: "buy_get", discount_paise: 799_00, funded_by: "shop", vendor_id: null },
    ]);
  });

  it("cheapest item free across different products, spread by price", () => {
    const shirt = product({ name: "Shirt", sale_price_paise: 1000_00 });
    const polo = product({ name: "Polo", sale_price_paise: 800_00 });
    const vest = product({ name: "Vest", sale_price_paise: 300_00 });
    const any3 = offer({ name: "Any 3, cheapest free", kind: "buy_get", buyQty: 2, getQty: 1, getPercent: 100, freeItem: "cheapest" });
    const r = evaluateOffers(
      [shirt, polo, vest].map((p) => ({ key: p.id, productId: p.id, categoryId: null, isPack: false, quantity: "1", unitPricePaise: p.sale_price_paise })),
      [any3],
      { today: TODAY, outletId: OUTLET },
    );
    // ₹300 off spread 1000 : 800 : 300.
    expect(r.perLine[shirt.id]).toBe(142_86);
    expect(r.perLine[polo.id]).toBe(114_28);
    expect(r.perLine[vest.id]).toBe(42_86);
  });

  it("buy 2 get the 3rd at 50 % off, same item only", () => {
    const sock = product({ name: "Socks", sale_price_paise: 200_00 });
    const cap = product({ name: "Cap", sale_price_paise: 200_00 });
    const half = offer({ name: "3rd at half", kind: "buy_get", buyQty: 2, getQty: 1, getPercent: 50, freeItem: "same" });
    const r = evaluateOffers(
      [
        { key: "s", productId: sock.id, categoryId: null, isPack: false, quantity: "3", unitPricePaise: 200_00 },
        { key: "c", productId: cap.id, categoryId: null, isPack: false, quantity: "2", unitPricePaise: 200_00 },
      ],
      [half],
      { today: TODAY, outletId: OUTLET },
    );
    expect(r.perLine).toEqual({ s: 100_00, c: 0 });
  });
});

// ── D15: combo with mixed rates, supplier Buy 1 Get 1, ₹1 sugar threshold ───

describe("Weekend offers at a mini-mart (D15)", () => {
  const coke = product({ name: "Coke 1.25 L", sale_price_paise: 70_00, gst_rate: 40, hsn_code: "22021010" });
  const bhujia = product({ name: "Aloo bhujia 200 g", sale_price_paise: 55_00, hsn_code: "21069099" });
  const choc = product({ name: "Chocolate bar", sale_price_paise: 90_00, hsn_code: "1806" });
  const detergent = product({ name: "Detergent 1 kg", sale_price_paise: 140_00, gst_rate: 18, hsn_code: "3402" });
  const butter = product({ name: "Butter 500 g", sale_price_paise: 285_00, hsn_code: "0405" });
  const atta = product({ name: "Atta 10 kg", sale_price_paise: 480_00, hsn_code: "1101" });
  const oil = product({ name: "Sunflower oil 1 L", sale_price_paise: 165_00, hsn_code: "1512" });
  const tomato = product({ name: "Tomatoes", sale_price_paise: 40_00, gst_rate: 0, unit_code: "KGS", allow_decimal: true, hsn_code: "0702" });
  const sugar = product({ name: "Sugar 1 kg", sale_price_paise: 48_00, hsn_code: "1701" });

  const combo = offer({
    name: "Party Pack",
    kind: "combo",
    comboItems: [
      { productId: coke.id, quantity: 1 },
      { productId: bhujia.id, quantity: 2 },
      { productId: choc.id, quantity: 1 },
    ],
    comboPricePaise: 249_00,
  });
  const bogo = offer({
    name: "Detergent B1G1",
    kind: "buy_get",
    buyQty: 1,
    getQty: 1,
    getPercent: 100,
    freeItem: "same",
    productIds: [detergent.id],
    fundedBy: "supplier",
  });
  const sugarOffer = offer({ name: "Sugar for ₹1 on ₹1,000", kind: "bill_item", minBillPaise: 1000_00, rewardProductId: sugar.id, rewardPricePaise: 1_00 });
  const ctx = withOffers([sugarOffer, bogo, combo]);

  const start = () =>
    build(ctx, [
      [coke, 1],
      [bhujia, 2],
      [choc, 1],
      [detergent, 2],
      [butter, 1],
      [atta, 1],
      [oil, 1],
      [tomato, "1.2"],
      [sugar, 1],
    ]);

  it("splits the combo into its items, each at its own rate", () => {
    const cart = start();
    expect(lineOf(cart, ctx, "Coke 1.25 L").line.offerDiscountPaise).toBe(5_44);
    expect(lineOf(cart, ctx, "Aloo bhujia 200 g").line.offerDiscountPaise).toBe(8_56);
    expect(lineOf(cart, ctx, "Chocolate bar").line.offerDiscountPaise).toBe(7_00);
    const coke1 = lineOf(cart, ctx, "Coke 1.25 L").result;
    expect(coke1.gstRate).toBe("40.00");
    expect(coke1.totalPaise).toBe(64_56);
    expect(coke1.taxablePaise).toBe(46_12);
  });

  it("the free detergent is a price cut on the 2 packs (₹140 for both, 18 %), supplier-funded", () => {
    const cart = start();
    const { line, result } = lineOf(cart, ctx, "Detergent 1 kg");
    expect(line.offerDiscountPaise).toBe(140_00);
    expect(result.totalPaise).toBe(140_00);
    expect(result.taxablePaise).toBe(118_64);
    const app = applyRetailPricing(cart, ctx).offerApplications?.find((a) => a.offerId === bogo.id);
    expect(app?.fundedBy).toBe("supplier");
  });

  it("sugar for ₹1 turns off when atta comes out and back on with a second butter", () => {
    let cart = start();
    expect(lineOf(cart, ctx, "Sugar 1 kg").result.totalPaise).toBe(1_00);

    cart = removeLine(cart, atta.id);
    expect(lineOf(cart, ctx, "Sugar 1 kg").result.totalPaise).toBe(48_00);
    const hints = applyRetailPricing(cart, ctx).offerHints ?? [];
    expect(hints.map((h) => h.message)).toContain("Sugar for ₹1 on ₹1,000: add ₹113 more to get it.");

    cart = must(setQuantity(cart, butter.id, "2", ctx));
    expect(lineOf(cart, ctx, "Sugar 1 kg").result.totalPaise).toBe(1_00);

    const s = computeCart(cart, ctx);
    expect(s.totals.totalPaise).toBe(1173_00);
    expect(s.totals.roundOffPaise).toBe(0);
    const five = s.rateSummary.find((r) => r.gstRate === "5.00");
    expect(five?.taxablePaise).toBe(876_60);
    // Offer report: combo ₹21 + detergent ₹140 + sugar ₹47.
    expect(s.offerDiscountPaise).toBe(208_00);
    expect(cartIssues(cart, ctx)).toEqual([]);
  });

  it("the threshold never counts the sugar itself", () => {
    // Exactly ₹1,000 of other goods + sugar → on; ₹999.99 → off.
    const big = product({ name: "Big tin", sale_price_paise: 1000_00 });
    const smaller = product({ name: "Smaller tin", sale_price_paise: 999_99 });
    expect(lineOf(build(ctx, [[big, 1], [sugar, 1]]), ctx, "Sugar 1 kg").result.totalPaise).toBe(1_00);
    expect(lineOf(build(ctx, [[smaller, 1], [sugar, 1]]), ctx, "Sugar 1 kg").result.totalPaise).toBe(48_00);
  });

  it("an expired offer or another outlet's offer does nothing", () => {
    expect(isOfferLive({ ...combo, endsOn: "2026-12-18" }, TODAY, OUTLET)).toBe(false);
    expect(isOfferLive({ ...combo, startsOn: "2026-12-20" }, TODAY, OUTLET)).toBe(false);
    expect(isOfferLive({ ...combo, outletIds: ["other"] }, TODAY, OUTLET)).toBe(false);
    expect(isOfferLive({ ...combo, startsOn: TODAY, endsOn: TODAY, outletIds: [OUTLET] }, TODAY, OUTLET)).toBe(true);
  });
});

// ── C05 / D10: the clothing slab ────────────────────────────────────────────

describe("Clothing and footwear slab (D10, C05)", () => {
  const kurta = product({ name: "Cotton kurta", sale_price_paise: 2699_00, hsn_code: "6211", gst_slab: "apparel", gst_rate: 18 });
  const saree = product({ name: "Silk saree (unstitched)", sale_price_paise: 6500_00, hsn_code: "5007", gst_rate: 5 });
  const jeans = product({ name: "Women's jeans", sale_price_paise: 1999_00, hsn_code: "6204", gst_slab: "apparel" });
  const blazer = product({ name: "Blazer", sale_price_paise: 5499_00, hsn_code: "6204", gst_slab: "apparel" });
  const coupon = offer({ name: "₹1,000 off ₹10,000", kind: "bill_discount", minBillPaise: 10_000_00, discountPaise: 1000_00 });
  const ctx = withOffers([coupon]);

  it("a bill coupon pulls the kurta under ₹2,500 (5 %); saree stays 5 %, blazer 18 %", () => {
    const cart = build(ctx, [[kurta, 1], [saree, 1], [jeans, 1], [blazer, 1]]);
    const k = lineOf(cart, ctx, "Cotton kurta");
    expect(k.line.offerDiscountPaise).toBe(161_65);
    expect(k.result.gstRate).toBe("5.00");
    expect(k.result.taxablePaise).toBe(2416_53);
    expect(k.line.slab).toEqual({ rate: 5, pieceValuePaise: 2416_52, deadZone: false });
    expect(slabHint(k.line.slab!)).toBe("5% (₹2,416.52 a piece, up to ₹2,500)");

    const sa = lineOf(cart, ctx, "Silk saree (unstitched)");
    expect(sa.line.offerDiscountPaise).toBe(389_29);
    expect(sa.result.gstRate).toBe("5.00");
    expect(sa.result.taxablePaise).toBe(5819_73);
    expect(lineOf(cart, ctx, "Women's jeans").line.offerDiscountPaise).toBe(119_72);

    const bl = lineOf(cart, ctx, "Blazer");
    expect(bl.line.offerDiscountPaise).toBe(329_34);
    expect(bl.result.gstRate).toBe("18.00");
    expect(bl.result.taxablePaise).toBe(4381_06);

    const s = computeCart(cart, ctx);
    expect(s.totals.totalPaise).toBe(15_697_00);
    expect(cartIssues(cart, ctx)).toEqual([]);
  });

  it("the same kurta alone is in the ₹2,625–₹2,950 band: 18 % with a warning", () => {
    const cart = build(ctx, [[kurta, 1]]);
    const k = lineOf(cart, ctx, "Cotton kurta");
    expect(k.result.gstRate).toBe("18.00");
    expect(k.result.taxablePaise).toBe(2287_28);
    expect(k.line.slab?.deadZone).toBe(true);
    expect(computeCart(cart, ctx).totals.totalPaise).toBe(2699_00);
  });

  it("a cashier discount that brings it to ₹2,625 makes it 5 %", () => {
    const cart = must(setLineDiscount(build(withOffers([], { maxDiscountPercent: 5 }), [[kurta, 1]]), kurta.id, { kind: "amount", paise: 74_00 }, withOffers([], { maxDiscountPercent: 5 })));
    const s = computeCart(cart, withOffers([]));
    expect(s.totals.lines[0].gstRate).toBe("5.00");
    expect(s.totals.lines[0].taxablePaise).toBe(2500_00);
  });

  it("C05: a 15 % offer on sports shoes drops them from 18 % to 5 %", () => {
    const shoes = product({ name: "Sports shoes", sale_price_paise: 2999_00, gst_slab: "apparel", category_id: "cat-sports" });
    const sandals = product({ name: "Sandals", sale_price_paise: 1299_00, gst_slab: "apparel", category_id: "cat-casual" });
    const kids = product({ name: "School shoes", sale_price_paise: 899_00, gst_slab: "apparel", category_id: "cat-kids" });
    const diwali = offer({ name: "Diwali 15% sports", kind: "percent", percent: 15, categoryIds: ["cat-sports"] });
    const c = withOffers([diwali]);
    const cart = build(c, [[shoes, 1], [sandals, 1], [kids, 1]]);
    const s = computeCart(cart, c);
    expect(s.totals.lines[0].gstRate).toBe("5.00");
    expect(s.totals.lines[0].taxablePaise).toBe(2427_77);
    expect(s.totals.lines[0].cgstPaise + s.totals.lines[0].sgstPaise).toBe(121_38);
    expect(s.totals.taxPaise).toBe(226_04);
    expect(s.totals.totalPaise).toBe(4747_00);
    expect(s.totals.roundOffPaise).toBe(-15);
  });

  it("rate rules on their own", () => {
    expect(slabRate({ netPaise: 2625_00, quantity: 1, priceIncludesTax: true }).rate).toBe(5);
    expect(slabRate({ netPaise: 2625_01, quantity: 1, priceIncludesTax: true })).toMatchObject({ rate: 18, deadZone: true });
    expect(slabRate({ netPaise: 2950_00, quantity: 1, priceIncludesTax: true })).toMatchObject({ rate: 18, deadZone: true });
    expect(slabRate({ netPaise: 2950_01, quantity: 1, priceIncludesTax: true })).toMatchObject({ rate: 18, deadZone: false });
    expect(slabRate({ netPaise: 5000_00, quantity: 2, priceIncludesTax: false }).rate).toBe(5);
    expect(slabRate({ netPaise: 5000_02, quantity: 2, priceIncludesTax: false }).rate).toBe(18);
    expect(slabLowCeiling(2, true)).toBe(5250_00);
  });

  it("composition shops charge no tax, so no slab rate is set", () => {
    const comp = withOffers([], { gstScheme: "composition" });
    const priced = applyRetailPricing(build(comp, [[kurta, 1]]), comp);
    expect(priced.lines[0].slab ?? null).toBeNull();
  });
});

// ── D08: box or piece ───────────────────────────────────────────────────────

describe("Box or piece (D08)", () => {
  const goodDay = product({
    name: "Good Day",
    sale_price_paise: 30_00,
    stock: 10,
    packs: [{ unitCode: "BOX", factor: 12, pricePaise: 340_00, mrpPaise: null, barcode: "8901063000120", autoPack: true }],
  });
  const ctx = withOffers([]);

  it("15 packs typed = 1 box at ₹340 + 3 packs at ₹30", () => {
    const cart = build(ctx, [[goodDay, 15]]);
    const priced = applyRetailPricing(cart, ctx);
    expect(priced.lines.map((l) => [l.name, l.unitCode, l.quantity, l.unitPricePaise, l.unitFactor ?? 1])).toEqual([
      ["Good Day (Box of 12)", "BOX", "1", 340_00, 12],
      ["Good Day", "PCS", "3", 30_00, 1],
    ]);
    expect(computeCart(cart, ctx).totals.totalPaise).toBe(430_00);
    // Stock 10, 15 going out: both lines show as short (sale still allowed: negative stock is on here).
    expect(priced.lines.map((l) => l.stock)).toEqual([0.583, -2]);
  });

  it("never sells 15 at the box rate, nor 12 at the piece rate", () => {
    const cart = build(ctx, [[goodDay, 12]]);
    const priced = applyRetailPricing(cart, ctx);
    expect(priced.lines).toHaveLength(1);
    expect(priced.lines[0].unitCode).toBe("BOX");
    expect(computeCart(cart, ctx).totals.totalPaise).toBe(340_00);
  });

  it("is idempotent and survives a catalog refresh", () => {
    const cart = applyRetailPricing(build(ctx, [[goodDay, 15]]), ctx);
    expect(applyRetailPricing(cart, ctx).lines).toEqual(cart.lines);
    const refreshed = syncCartWithCatalog(cart, (pid) => (pid === goodDay.id ? goodDay : undefined));
    expect(applyRetailPricing(refreshed, ctx).lines.map((l) => [l.unitCode, l.unitPricePaise])).toEqual([
      ["BOX", 340_00],
      ["PCS", 30_00],
    ]);
    // Adding one more piece: 4 pieces, still 1 box.
    const more = must(addProduct(cart, goodDay, ctx, 1));
    expect(applyRetailPricing(more, ctx).lines.map((l) => l.quantity)).toEqual(["1", "4"]);
  });

  it("finds the box by its own barcode", () => {
    expect(packByBarcode([goodDay], "8901063000120")?.pack.unitCode).toBe("BOX");
    expect(packByBarcode([goodDay], "123")).toBeNull();
  });

  it("does not fill boxes when the box price is not only for full boxes", () => {
    const loose = { ...goodDay, packs: [{ ...goodDay.packs![0], autoPack: false }] };
    const cart = build(ctx, [[loose, 15]]);
    expect(fillPacks(cart.lines)).toBe(cart.lines);
  });
});

// ── Scale labels and tare (C19, D08 ghee) ───────────────────────────────────

describe("Weighing scale labels and tare", () => {
  const settings = { ...DEFAULT_SCALE_SETTINGS, enabled: true };

  it("reads a weight label", () => {
    const code = buildScaleBarcode("21", 123, 750);
    expect(code).toHaveLength(13);
    expect(ean13CheckDigit(code.slice(0, 12))).toBe(Number(code[12]));
    expect(parseScaleBarcode(code, settings)).toEqual({ itemCode: "123", weightKg: "0.750", pricePaise: null });
  });

  it("reads a price label and works out the weight", () => {
    const code = buildScaleBarcode("22", 7, 900_00 / 1);
    expect(parseScaleBarcode(code, { ...settings, value: "price" })).toEqual({ itemCode: "7", weightKg: null, pricePaise: 900_00 });
    expect(quantityFromPrice(900_00, 1200_00)).toEqual({ quantity: "0.75", exact: true });
    expect(quantityFromPrice(157_50, 600_00)?.exact).toBe(false);
  });

  it("ignores ordinary barcodes, bad check digits and switched-off scales", () => {
    expect(parseScaleBarcode("8901234567890", settings)).toBeNull();
    const code = buildScaleBarcode("21", 123, 750);
    expect(parseScaleBarcode(code.slice(0, 12) + ((Number(code[12]) + 1) % 10), settings)).toBeNull();
    expect(parseScaleBarcode(code, DEFAULT_SCALE_SETTINGS)).toBeNull();
    expect(parseScaleBarcode(code, { ...settings, prefixes: ["29"] })).toBeNull();
  });

  it("4-digit item codes with a 6-digit weight", () => {
    const code = buildScaleBarcode("20", 45, 1240, 4);
    expect(parseScaleBarcode(code, { ...settings, codeDigits: 4 })).toEqual({ itemCode: "45", weightKg: "1.240", pricePaise: null });
  });

  it("takes the container off: ghee 1.240 kg in a 0.340 kg tin is 0.900 kg", () => {
    expect(netQuantity("1.240", "0.340", "KGS")).toEqual({ ok: true, quantity: "0.9" });
    expect(netQuantity("0.250", "0.080", "GMS")).toEqual({ ok: true, quantity: "170" });
    expect(netQuantity("0.300", "0.340", "KGS").ok).toBe(false);
    expect(netQuantity("", "0", "KGS").ok).toBe(false);
  });
});

describe("Cashier discounts still follow the role limit with offers on the bill", () => {
  const tee = product({ name: "Tee", sale_price_paise: 1000_00 });
  const b2g1 = offer({ name: "B2G1", kind: "buy_get", buyQty: 2, getQty: 1, getPercent: 100, freeItem: "same" });
  const ctx = withOffers([b2g1], { maxDiscountPercent: 5 });

  it("an extra bill discount over the limit is refused, under it is allowed", () => {
    const cart = build(ctx, [[tee, 3]]);
    expect(setBillDiscount(cart, { kind: "amount", paise: 200_00 }, ctx).ok).toBe(false);
    expect(setBillDiscount(cart, { kind: "amount", paise: 100_00 }, ctx).ok).toBe(true);
  });

  it("a role with no discount right can still bill an offer", () => {
    const noDiscount = withOffers([b2g1], { canDiscount: false, maxDiscountPercent: 0 });
    expect(cartIssues(build(noDiscount, [[tee, 3]]), noDiscount)).toEqual([]);
  });
});

describe("Offers on a style cover all its sizes", () => {
  it("Buy 2 Get 1 on the kurta design counts an L and two M as one group", () => {
    const style = id();
    const m = product({ name: "Kurta (M)", sale_price_paise: 999_00, style_id: style, search_hidden: true });
    const l = product({ name: "Kurta (L)", sale_price_paise: 1099_00, style_id: style, search_hidden: true });
    const b2g1 = offer({ name: "Kurtas B2G1", kind: "buy_get", buyQty: 2, getQty: 1, getPercent: 100, freeItem: "cheapest", productIds: [style] });
    const ctx = withOffers([b2g1]);
    const cart = build(ctx, [
      [m, 2],
      [l, 1],
    ]);
    const s = computeCart(cart, ctx);
    // The cheapest (₹999) is free, spread over the three by price.
    expect(s.offerDiscountPaise).toBe(999_00);
    expect(s.totals.totalPaise).toBe(2098_00);
  });
});

/** The till's sale payload, re-checked the way the server does it (lib/retail/check). */
function serverAgrees(cart: CartState, ctx: PosContext, catalog: CatalogProduct[], offers: Offer[]) {
  const summary = computeCart(cart, ctx);
  const built = buildSaleInput(cart, ctx, [{ mode: "card", amountPaise: summary.totals.totalPaise, reference: "" }]);
  if (!built.ok) throw new Error(built.error);
  const data = saleInputSchema.parse(built.input);
  const products = new Map(
    catalog.map((p) => [p.id, { id: p.id, name: p.name, unit_code: p.unit_code, category_id: p.category_id ?? null, gst_slab: p.gst_slab ?? null, is_style: false, variant_of: p.style_id ?? null }]),
  );
  const check = checkRetailSale({ lines: data.lines, billDiscountPaise: data.bill_discount_paise, products, offers, today: TODAY, outletId: OUTLET, chargeTax: true });
  return { data, check };
}

describe("the server agrees with the till (C04, D10, D15, D08)", () => {
  it("D15: every offer share is confirmed and recorded", () => {
    const coke = product({ name: "Coke", sale_price_paise: 70_00, gst_rate: 40 });
    const bhujia = product({ name: "Bhujia", sale_price_paise: 55_00 });
    const detergent = product({ name: "Detergent", sale_price_paise: 140_00, gst_rate: 18 });
    const sugar = product({ name: "Sugar", sale_price_paise: 48_00 });
    const butter = product({ name: "Butter", sale_price_paise: 285_00 });
    const offers = [
      offer({ name: "Pack", kind: "combo", comboItems: [{ productId: coke.id, quantity: 1 }, { productId: bhujia.id, quantity: 2 }], comboPricePaise: 170_00 }),
      offer({ name: "B1G1", kind: "buy_get", buyQty: 1, getQty: 1, getPercent: 100, freeItem: "same", productIds: [detergent.id], fundedBy: "supplier" }),
      offer({ name: "Sugar ₹1", kind: "bill_item", minBillPaise: 500_00, rewardProductId: sugar.id, rewardPricePaise: 1_00 }),
    ];
    const ctx = withOffers(offers);
    const cart = build(ctx, [[coke, 1], [bhujia, 2], [detergent, 2], [butter, 1], [sugar, 1]]);
    const { data, check } = serverAgrees(cart, ctx, [coke, bhujia, detergent, sugar, butter], offers);
    expect(check.problems).toEqual([]);
    expect(check.offersChanged).toBe(false);
    expect(check.offerPaise).toEqual(data.lines.map((l) => l.offer_discount_paise));
    expect(check.offerTotalPaise).toBe(10_00 + 140_00 + 47_00);
  });

  it("D10: the slab rates after the bill coupon pass the server's check", () => {
    const kurta = product({ name: "Kurta", sale_price_paise: 2699_00, gst_slab: "apparel" });
    const saree = product({ name: "Saree", sale_price_paise: 6500_00 });
    const blazer = product({ name: "Blazer", sale_price_paise: 5499_00, gst_slab: "apparel" });
    const jeans = product({ name: "Jeans", sale_price_paise: 1999_00, gst_slab: "apparel" });
    const offers = [offer({ name: "₹1,000 off", kind: "bill_discount", minBillPaise: 10_000_00, discountPaise: 1000_00 })];
    const ctx = withOffers(offers);
    const cart = build(ctx, [[kurta, 1], [saree, 1], [jeans, 1], [blazer, 1]]);
    const { data, check } = serverAgrees(cart, ctx, [kurta, saree, blazer, jeans], offers);
    expect(data.lines.map((l) => Number(l.gst_rate))).toEqual([5, 5, 5, 18]);
    expect(check.problems).toEqual([]);
    expect(check.offerTotalPaise).toBe(1000_00);
  });

  it("D08: a box line is not an offer and needs no check", () => {
    const goodDay = product({
      name: "Good Day",
      sale_price_paise: 30_00,
      packs: [{ unitCode: "BOX", factor: 12, pricePaise: 340_00, mrpPaise: null, barcode: null, autoPack: true }],
    });
    const ctx = withOffers([]);
    const { data, check } = serverAgrees(build(ctx, [[goodDay, 15]]), ctx, [goodDay], []);
    expect(data.lines.map((l) => [l.unit_code, l.quantity, l.unit_price_paise])).toEqual([
      ["BOX", "1", 340_00],
      ["PCS", "3", 30_00],
    ]);
    expect(check.problems).toEqual([]);
  });
});
