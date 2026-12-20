import { describe, expect, it } from "vitest";
import { saleInputSchema } from "@/lib/validation/sales";
import { addProduct, buildSaleInput, cartIssues, computeCart, emptyCart, exceedsStock, syncCartWithCatalog } from "./cart";
import { needsPrescription, prescriptionOf, setCartMeta, setLineBatch, setLineFulfil, setPrescription, withLineMeta } from "./stock-lines";
import type { CartState, CatalogProduct, PosContext } from "./types";

const UUID = "0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11";
const ctx: PosContext = {
  outletId: "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b22",
  sellerStateCode: "24",
  gstScheme: "regular",
  roundOff: true,
  bosForExemptOnly: true,
  allowNegativeStock: false,
  canDiscount: true,
  maxDiscountPercent: 10,
  canOverridePrice: false,
  now: () => new Date("2026-12-20T06:00:00Z"),
};

// D09: Azithromycin with batches B1 (revised MRP ₹111.56) and B2; an expired batch E0.
const azithro: CatalogProduct = {
  id: "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0101",
  name: "Azithromycin 500",
  sku: null,
  barcode: "8900000000101",
  hsn_code: "3004",
  unit_code: "PCS",
  allow_decimal: false,
  gst_rate: 5,
  cess_rate: 0,
  sale_price_paise: 112_00,
  price_includes_tax: true,
  track_inventory: true,
  stock: 16,
  requires_prescription: true,
  batches: [
    { id: "b2", batchNo: "B2", expiry: "2028-01-31", mrpPaise: 112_00, saleMrpPaise: null, unitFactor: 1, remaining: 10 },
    { id: "b1", batchNo: "B1", expiry: "2027-03-31", mrpPaise: 119_00, saleMrpPaise: 111_56, unitFactor: 1, remaining: 6 },
    { id: "e0", batchNo: "E0", expiry: "2025-11-30", mrpPaise: 110_00, saleMrpPaise: null, unitFactor: 1, remaining: 2 },
  ],
};
// D14: the shoe this outlet does not have.
const shoe: CatalogProduct = { ...azithro, id: "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0102", name: "Stride Max 10", hsn_code: "6404", sale_price_paise: 3_299_00, stock: 0, requires_prescription: false, batches: undefined, gst_rate: 18 };

function add(cart: CartState, p: CatalogProduct): CartState {
  const r = addProduct(cart, p, { ...ctx, allowNegativeStock: true });
  if (!r.ok) throw new Error(r.error);
  return r.cart;
}

describe("batch till on the cart (D09)", () => {
  it("adds B1 (first expiry, not expired) at its revised MRP, with the batch in the line's meta", () => {
    const cart = add(emptyCart(UUID), azithro);
    const line = cart.lines[0];
    expect(line.batch).toMatchObject({ id: "b1", batchNo: "B1", expired: false });
    expect(line.unitPricePaise).toBe(111_56);
    expect(line.listPricePaise).toBe(111_56); // not a price override: a cashier can bill it
    expect(line.meta).toEqual({ batch_id: "b1" });
    expect(cartIssues(cart, ctx).some((i) => i.code === "price_override_denied")).toBe(false);
  });

  it("keeps the batch and its price when the catalog refreshes", () => {
    const cart = add(emptyCart(UUID), azithro);
    const synced = syncCartWithCatalog(cart, () => azithro);
    expect(synced).toBe(cart);
    const fresher = { ...azithro, stock: 15, batches: azithro.batches!.map((b) => (b.id === "b1" ? { ...b, remaining: 5 } : b)) };
    const s2 = syncCartWithCatalog(cart, () => fresher);
    expect(s2.lines[0].batch).toMatchObject({ id: "b1", remaining: 5 });
    expect(s2.lines[0].unitPricePaise).toBe(111_56);
  });

  it("switching to B2 charges ₹112; the expired E0 needs an approval", () => {
    const cart = add(emptyCart(UUID), azithro);
    const key = cart.lines[0].key;
    const b2 = setLineBatch(cart, key, azithro.batches![0], "2026-12-20");
    expect(b2.ok && b2.cart.lines[0].unitPricePaise).toBe(112_00);
    const refused = setLineBatch(cart, key, azithro.batches![2], "2026-12-20");
    expect(refused.ok).toBe(false);
    const allowed = setLineBatch(cart, key, azithro.batches![2], "2026-12-20", "appr-9");
    expect(allowed.ok && allowed.cart.lines[0].meta).toEqual({ batch_id: "e0", batch_approval_id: "appr-9" });
    expect(allowed.ok && allowed.cart.lines[0].unitPricePaise).toBe(110_00);
  });

  it("the prescription goes to the bill's meta and the line's meta to the payload", () => {
    let cart = add(emptyCart(UUID), azithro);
    expect(needsPrescription(cart)).toBe(true);
    cart = setPrescription(cart, { doctor: " Dr. Mehta ", reg_no: "G-22871", patient: "Mr. Desai", rx_no: "" });
    expect(prescriptionOf(cart)).toEqual({ doctor: "Dr. Mehta", reg_no: "G-22871", patient: "Mr. Desai" });
    expect(needsPrescription(cart)).toBe(false);
    const total = computeCart(cart, ctx).totals.totalPaise;
    const built = buildSaleInput(cart, ctx, [{ mode: "upi", amountPaise: total, reference: "" }]);
    if (!built.ok) throw new Error(built.error);
    expect(built.input.meta).toEqual({ prescription: { doctor: "Dr. Mehta", reg_no: "G-22871", patient: "Mr. Desai" } });
    expect(built.input.lines[0].meta).toEqual({ batch_id: "b1" });
    expect(saleInputSchema.safeParse(built.input).success).toBe(true);
    expect(setPrescription(cart, null).meta).toBeUndefined();
  });
});

describe("handed over at another outlet (D14)", () => {
  it("a line kept at B Vesu does not count against this outlet's stock", () => {
    let cart = add(emptyCart(UUID), shoe);
    expect(exceedsStock(cart.lines[0])).toBe(true);
    const r = setLineFulfil(cart, cart.lines[0].key, { outletId: "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b99", outletName: "B Vesu" });
    if (!r.ok) throw new Error(r.error);
    cart = r.cart;
    expect(exceedsStock(cart.lines[0])).toBe(false);
    expect(cart.lines[0].meta).toEqual({ handover_outlet_id: "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b99" });
    expect(cartIssues(cart, ctx).some((i) => i.code === "insufficient_stock")).toBe(false);
    // Survives a catalog refresh, and can be undone.
    expect(syncCartWithCatalog(cart, () => ({ ...shoe, stock: 0 })).lines[0].fulfil?.outletName).toBe("B Vesu");
    const back = setLineFulfil(cart, cart.lines[0].key, null);
    expect(back.ok && back.cart.lines[0].meta).toBeUndefined();
  });

  it("meta keys of other features are merged, not replaced", () => {
    const cart = add(emptyCart(UUID), shoe);
    const line = withLineMeta(withLineMeta(cart.lines[0], { restaurant_service: true }), { batch_id: "x" });
    expect(line.meta).toEqual({ restaurant_service: true, batch_id: "x" });
    expect(setCartMeta(setCartMeta(cart, { a: 1 }), { b: 2 }).meta).toEqual({ a: 1, b: 2 });
  });
});
