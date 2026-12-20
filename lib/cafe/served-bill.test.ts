import { describe, expect, it } from "vitest";
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";

const base = { price_includes_tax: true, cess_rate: 0, modifiers: [], status: "served" as const, bill_no: 1, is_comp: false };

const cappuccino: BillItem = {
  ...base,
  id: "cap",
  product_id: "p-cap",
  name: "Cappuccino",
  unit_price_paise: 180_00,
  gst_rate: 5,
  hsn_code: "996331",
  unit_code: "NOS",
  quantity: "1",
  status: "sent",
  served_by: "arjun",
  modifiers: [{ modifier_id: "m", group_id: "g", name: "Extra shot", price_paise: 40_00 }],
};
const servedCoke: BillItem = {
  ...base,
  id: "coke1",
  product_id: "p-coke",
  name: "Coke 300 ml can",
  unit_price_paise: 60_00,
  gst_rate: 40,
  hsn_code: "22021010",
  unit_code: "NOS",
  quantity: "1",
  is_shelf: true,
  restaurant_service: true,
  served_by: "arjun",
};
const takeawayCokes: BillItem = { ...servedCoke, id: "coke2", unit_price_paise: 40_00, quantity: "2", restaurant_service: false, served_by: "neha" };

describe("one Coke, two treatments on one bill (D01)", () => {
  it("bills the served can as restaurant service (SAC 996331, 5 %) and the take-away cans as goods (40 %)", () => {
    const bill = computeOrderBill([cappuccino, servedCoke, takeawayCokes], { chargeTax: true, roundOff: true });
    const coke = bill.lines.find((l) => l.description.startsWith("Coke") && l.unit_price_paise === 60_00)!;
    expect(coke).toMatchObject({ product_id: "p-coke", gst_rate: 5, hsn_code: "996331", description: "Coke 300 ml can (served)", meta: { served_by: "arjun", restaurant_service: true } });
    const goods = bill.lines.find((l) => l.unit_price_paise === 40_00 && l.product_id === "p-coke")!;
    expect(goods).toMatchObject({ gst_rate: 40, hsn_code: "22021010", meta: { served_by: "neha" } });
    expect(goods.meta?.restaurant_service).toBeUndefined();
    // Dish and its add-on carry the waiter (the tip split goes by it).
    expect(bill.lines.filter((l) => l.meta?.served_by === "arjun").map((l) => l.description)).toEqual(["Cappuccino", "+ Extra shot", "Coke 300 ml can (served)"]);
    expect(bill.totals.totalPaise).toBe(180_00 + 40_00 + 60_00 + 80_00);
  });

  it("takes the outlet's restaurant rate when given, charges service on the served can, and lets the app pay its GST", () => {
    const specified = computeOrderBill([servedCoke], { chargeTax: true, roundOff: true, restaurantServiceGstRate: 18 });
    expect(specified.lines[0].gst_rate).toBe(18);
    const withService = computeOrderBill([servedCoke, takeawayCokes], { chargeTax: true, roundOff: false, serviceChargePercent: 10 });
    // 10 % on the served can's taxable value only (₹60 incl. 5 % = ₹57.14): ₹5.71.
    expect(withService.serviceChargePaise).toBe(571);
    const app = computeOrderBill([servedCoke, takeawayCokes], { chargeTax: true, roundOff: false, taxByOperator: true });
    expect(app.lines.map((l) => l.gst_rate)).toEqual([0, 40]);
  });

  it("adds no meta to lines of orders without waiters or served goods (old bills stay the same)", () => {
    const plain = computeOrderBill([{ ...cappuccino, served_by: null, modifiers: [] }], { chargeTax: true, roundOff: true });
    expect("meta" in plain.lines[0]).toBe(false);
  });
});
