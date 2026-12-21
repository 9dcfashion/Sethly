import { describe, expect, it } from "vitest";
import {
  buildRiderSlip,
  changeDue,
  deliveryStage,
  floatWarning,
  floatsOutSince,
  handoverShort,
  handoverTotals,
  riderCollects,
  riderWhatsAppUrl,
  settleModeFor,
} from "./delivery";

describe("delivery board stage", () => {
  it("follows the order: preparing, out, delivered, refused", () => {
    expect(deliveryStage({})).toBe("preparing");
    expect(deliveryStage({ dispatched_at: "t" })).toBe("out");
    expect(deliveryStage({ dispatched_at: "t", delivered_at: "t" })).toBe("delivered");
    expect(deliveryStage({ dispatched_at: "t", refused_at: "t" })).toBe("refused");
  });
});

describe("change and float (C13)", () => {
  it("₹2,000 note for ₹1,050: ₹950 change, more than a ₹500 float", () => {
    expect(changeDue(1050_00, 2000_00)).toBe(950_00);
    expect(changeDue(1050_00, 1050_00)).toBeNull();
    expect(changeDue(1050_00, null)).toBeNull();
    expect(floatWarning(950_00, 1000_00)).toBeNull();
    expect(floatWarning(950_00, 500_00)).toBe("Change of ₹950.00 is more than the rider's float of ₹500.00. Give him more change.");
    expect(floatWarning(950_00, 0)).toBe("Give the rider ₹950.00 in change.");
  });
});

describe("rider hand-over (C13)", () => {
  const orders = [
    { id: "1", order_no: 1, total_paise: 1050_00, collect_mode: "cash", refused: false },
    { id: "2", order_no: 2, total_paise: 640_00, collect_mode: "rider_upi", refused: false },
    { id: "3", order_no: 3, total_paise: 780_00, collect_mode: "prepaid", refused: false },
    { id: "4", order_no: 4, total_paise: 1120_00, collect_mode: "cash", refused: false },
    { id: "5", order_no: 5, total_paise: 890_00, collect_mode: null, refused: false },
    { id: "6", order_no: 6, total_paise: 1340_00, collect_mode: "cash", refused: false },
    { id: "7", order_no: 7, total_paise: 0, collect_mode: "cash", refused: true },
  ];

  it("6 orders ₹5,820: cash ₹4,400 + float ₹1,000, UPI to rider ₹640, prepaid ₹780", () => {
    const t = handoverTotals(orders, 1000_00);
    expect(t).toEqual({
      count: 7,
      totalPaise: 5820_00,
      prepaidPaise: 780_00,
      cashDuePaise: 4400_00,
      riderUpiDuePaise: 640_00,
      floatPaise: 1000_00,
      cashToHandOverPaise: 5400_00,
    });
    expect(handoverShort(t, 5400_00, 640_00)).toBe(0);
    expect(handoverShort(t, 5300_00, 640_00)).toBe(100_00);
    expect(handoverShort(t, 5500_00, 640_00)).toBe(-100_00);
  });

  it("posts each bill with the mode the guest paid in", () => {
    expect(settleModeFor("cash")).toEqual({ mode: "cash", riderUpi: false });
    expect(settleModeFor(null)).toEqual({ mode: "cash", riderUpi: false });
    expect(settleModeFor("rider_upi")).toEqual({ mode: "upi", riderUpi: true });
    expect(settleModeFor("upi")).toEqual({ mode: "upi", riderUpi: false });
    expect(settleModeFor("card")).toEqual({ mode: "card", riderUpi: false });
    expect(riderCollects("cash")).toBe(true);
    expect(riderCollects("rider_upi")).toBe(true);
    expect(riderCollects("prepaid")).toBe(false);
  });
});

describe("rider slip", () => {
  const base = {
    outletName: "Rasoi",
    orderNo: 7,
    customerName: "Mrs Shah",
    phone: "98765 43210",
    address: "12 CG Road",
    note: null,
    items: [{ quantity: "2", name: "Veg thali" }],
    totalPaise: 1050_00,
    collectMode: "cash",
    paid: false,
    payWithPaise: 2000_00,
    riderName: "Ramesh",
    riderFloatPaise: 500_00,
  };

  it("says what to collect, the change, and warns when the float is short", () => {
    const slip = buildRiderSlip(base);
    expect(slip.collect).toBe("Collect ₹1,050.00 cash");
    expect(slip.change).toBe("Guest pays with ₹2,000.00: give back ₹950.00");
    expect(slip.warning).toMatch(/more than the rider's float/);
    expect(slip.lines).toEqual([
      "Rasoi · Delivery #7",
      "Rider: Ramesh",
      "Mrs Shah · 98765 43210",
      "Address: 12 CG Road",
      "2 x Veg thali",
      "Collect ₹1,050.00 cash",
      "Guest pays with ₹2,000.00: give back ₹950.00",
    ]);
    expect(riderWhatsAppUrl("+919812345678", slip)).toMatch(/^https:\/\/wa\.me\/919812345678\?text=Rasoi/);
    expect(riderWhatsAppUrl(null, slip)).toBeNull();
  });

  it("a paid order: collect nothing, no change", () => {
    const slip = buildRiderSlip({ ...base, paid: true });
    expect(slip.collect).toBe("PAID: collect nothing");
    expect(slip.change).toBeNull();
    expect(buildRiderSlip({ ...base, collectMode: "rider_upi" }).collect).toBe("Collect ₹1,050.00 by UPI to your phone");
  });
});

describe("float taken from the drawer (D24)", () => {
  const h = [{ rider_id: "raju", created_at: "2026-12-21T18:00:00.000+00:00" }];
  it("counts only floats given after the rider's last hand-over", () => {
    const moves = [
      { rider_id: "raju", amount_paise: 50000, created_at: "2026-12-21T12:00:00.000+00:00" },
      { rider_id: "raju", amount_paise: 30000, created_at: "2026-12-21T19:00:00.000+00:00" },
      { rider_id: "bittu", amount_paise: "20000", created_at: "2026-12-21T19:05:00.000+00:00" },
      { rider_id: null, amount_paise: 100, created_at: "2026-12-21T19:06:00.000+00:00" },
    ];
    expect(floatsOutSince(moves, h)).toEqual({ raju: 30000, bittu: 20000 });
  });
  it("a rider who took no float owes none back (not his usual float)", () => {
    expect(floatsOutSince([], h)).toEqual({});
    expect(handoverTotals([{ id: "o1", order_no: 1, total_paise: 192000, collect_mode: "cash", refused: false }], floatsOutSince([], h).raju ?? 0).cashToHandOverPaise).toBe(192000);
  });
});
