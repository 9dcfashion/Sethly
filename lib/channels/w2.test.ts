import { describe, expect, it } from "vitest";
import { channelOrderMeta, channelPayment, deliveryStateFor, normaliseChannelRef, oversoldLines, cancelledItems } from "./marketplace";
import { EMPTY_PAYOUT, estimatePayout, expectedNet, matchFixes, matchPayout, payoutDifference, payoutFees, receivedShare, summariseMatch } from "./payout";
import type { CartLine } from "@/lib/pos/types";
import type { PayoutOrder } from "./types";

/** Wave 2 channels: the D06 Zomato week and the D22 ONDC order, worked out by the pure helpers. */

describe("D06: a Zomato week's payout", () => {
  // Net order value ₹45,020: commission 22 %, gateway 2 %, one ₹50 penalty, 18 % GST on all fees, TDS 0.1 %.
  const estimate = estimatePayout({ ordersPaise: 45_020_00, commissionPercent: 22, tdsPercent: 0.1, tcsPercent: 0 });
  const payout = {
    ...EMPTY_PAYOUT,
    orders_gross_paise: 45_020_00,
    commission_paise: estimate.commission_paise,
    commission_gst_paise: estimate.commission_gst_paise,
    pg_fee_paise: 900_40,
    pg_fee_gst_paise: 162_07,
    penalty_paise: 50_00,
    penalty_gst_paise: 9_00,
    tds_paise: estimate.tds_paise,
    net_paid_paise: 32_166_32,
  };

  it("fills commission ₹9,904.40, its GST ₹1,782.79 and TDS ₹45.02 from the channel's rates", () => {
    expect(estimate).toEqual({ commission_paise: 9_904_40, commission_gst_paise: 1_782_79, tds_paise: 45_02, tcs_paise: 0 });
  });

  it("they should pay ₹32,166.32: ₹0.00 difference", () => {
    expect(expectedNet(payout)).toBe(32_166_32);
    expect(payoutDifference(payout)).toBe(0);
  });

  it("fees ₹10,854.80 + GST ₹1,953.86 (₹12,808.66); received 71.45 % of net sales", () => {
    expect(payoutFees(payout)).toEqual({ feesPaise: 10_854_80, gstPaise: 1_953_86 });
    expect(receivedShare(payout)).toBe(71.45);
  });

  it("an older payout without shipping or penalties still adds up", () => {
    const old = { ...payout, penalty_paise: undefined, penalty_gst_paise: undefined, net_paid_paise: 32_166_32 + 59_00 };
    expect(payoutDifference(old)).toBe(0);
  });

  const order = (ref: string, status: PayoutOrder["status"], total: number, over: Partial<PayoutOrder> = {}): PayoutOrder => ({
    kind: "order", order_id: ref, order_no: 1, invoice_id: `inv-${ref}`, order_date: "2026-12-14", outlet_id: "o",
    channel_order_ref: ref, status, total_paise: total, expected_compensation_paise: 0, cancel_reason: null, ...over,
  });

  it("the check: the refunded order and the cancelled duplicate are not differences; the missing one is offered to add", () => {
    const ours = [order("Z1", "settled", 305_00), order("Z3", "refunded", 0), order("Z44", "cancelled", 0), order("Z9", "settled", 390_00)];
    const rows = matchPayout(ours, [
      { ref: "Z1", amountPaise: 305_00 },
      { ref: "Z5", amountPaise: 780_00 },
    ]);
    const by = Object.fromEntries(rows.map((r) => [r.ref, r]));
    expect(by.Z1.status).toBe("matched");
    expect(by.Z3.status).toBe("refunded");
    expect(by.Z44.status).toBe("cancelled");
    expect(by.Z9.status).toBe("missing_in_statement");
    expect(by.Z5.status).toBe("not_ours");
    expect(matchFixes(by.Z9)).toEqual(["entered_twice", "refunded_by_app"]);
    expect(matchFixes(by.Z5)).toEqual(["add_order"]);
    expect(matchFixes(by.Z3)).toEqual([]);
    expect(matchFixes(by.Z44)).toEqual([]);
    expect(summariseMatch(rows)).toMatchObject({ matched: 1, missing: 1, notOurs: 1, refunded: 1, cancelled: 1, oursPaise: 695_00 });
  });

  it("an app that still lists a refunded order at its value: shown as refunded, nothing to chase", () => {
    const rows = matchPayout([order("Z3", "refunded", 0)], [{ ref: "Z3", amountPaise: 290_00 }]);
    expect(rows[0].status).toBe("refunded");
    expect(matchFixes(rows[0])).toEqual([]);
  });
});

describe("D22: the ONDC order to Kerala", () => {
  it("payout ₹2,041.20 after TCS ₹10 (0.5 % of ₹2,000), commission ₹236, shipping ₹70.80 and TDS ₹2", () => {
    const e = estimatePayout({ ordersPaise: 2_360_00, taxablePaise: 2_000_00, commissionPercent: 0, tdsPercent: 0.1, tcsPercent: 0.5 });
    expect([e.tds_paise, e.tcs_paise]).toEqual([2_00, 10_00]);
    const p = {
      ...EMPTY_PAYOUT,
      orders_gross_paise: 2_360_00,
      commission_paise: 200_00,
      commission_gst_paise: 36_00,
      shipping_paise: 60_00,
      shipping_gst_paise: 10_80,
      tcs_paise: e.tcs_paise,
      tds_paise: e.tds_paise,
      net_paid_paise: 2_041_20,
    };
    expect(expectedNet(p)).toBe(2_041_20);
    // ITC on the fees: ₹46.80.
    expect(payoutFees(p).gstPaise).toBe(46_80);
  });

  const order = { channelId: "ondc", channelName: "ONDC", ref: "#2412 0001", shipToState: "32" };

  it("the bill carries the order and is paid on ONDC; Kerala makes it IGST, the shop's own state does not", () => {
    expect(normaliseChannelRef(" #2412 0001 ")).toBe("24120001");
    expect(normaliseChannelRef("  ")).toBeNull();
    expect(normaliseChannelRef("bad ref!")).toBeNull();
    expect(channelOrderMeta(order)).toEqual({ channel_id: "ondc", channel_order_ref: "24120001" });
    expect(channelPayment(order, 2_360_00)).toEqual({ mode: "channel", amountPaise: 2_360_00, reference: "ONDC order #2412 0001" });
    expect(deliveryStateFor(order, "33")).toBe("32");
    expect(deliveryStateFor({ ...order, shipToState: "33" }, "33")).toBeNull();
    expect(deliveryStateFor(null, "33")).toBeNull();
  });

  const line = (over: Partial<CartLine>): CartLine => ({
    key: "k", productId: "p", name: "Wooden carrom board", sku: null, barcode: null, hsnCode: "9504", unitCode: "PCS", allowDecimal: false,
    gstRate: 5, cessRate: 0, listPricePaise: 2_100_00, unitPricePaise: 2_100_00, priceIncludesTax: true, trackInventory: true, stock: 0,
    quantity: "1", discount: { kind: "amount", paise: 0 }, ...over,
  });

  it("the last carrom, sold at the counter, ordered again online: oversold; the cancellation lists it", () => {
    const lines = [line({}), line({ key: "s", productId: "sp", name: "Speaker", stock: 4 }), line({ key: "m", productId: null, name: "Gift wrap", trackInventory: false, stock: null })];
    expect(oversoldLines(lines).map((l) => l.name)).toEqual(["Wooden carrom board"]);
    expect(cancelledItems(lines.slice(0, 1))).toEqual([{ product_id: "p", name: "Wooden carrom board", quantity: 1 }]);
  });
});
