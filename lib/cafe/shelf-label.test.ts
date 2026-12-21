import { describe, expect, it } from "vitest";
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";
import { shelfLineLabels } from "./shelf-label";

const base = { price_includes_tax: true, cess_rate: 0, modifiers: [], status: "served" as const, bill_no: 1, is_comp: false };

const sandwich: BillItem = {
  ...base,
  id: "sw",
  product_id: "p-sw",
  name: "Veg sandwich",
  unit_price_paise: 160_00,
  gst_rate: 5,
  hsn_code: "996331",
  unit_code: "NOS",
  quantity: "1",
};
const servedCoke: BillItem = {
  ...base,
  id: "coke-t",
  product_id: "p-coke",
  name: "Coke 300 ml can",
  unit_price_paise: 60_00,
  gst_rate: 40,
  hsn_code: "22021010",
  unit_code: "NOS",
  quantity: "1",
  is_shelf: true,
  restaurant_service: true,
};
const takeawayCokes: BillItem = { ...servedCoke, id: "coke-s", unit_price_paise: 40_00, quantity: "2", restaurant_service: false };

describe("the settle screen's label under a shelf item (display bug 2a)", () => {
  it("a Coke served at the table says so, with the 5 % the bill charges, not its own 40 %", () => {
    const bill = computeOrderBill([sandwich, servedCoke, takeawayCokes], { chargeTax: true, roundOff: true });
    const labels = shelfLineLabels(bill, [sandwich, servedCoke, takeawayCokes]);
    expect(labels.get("coke-t")).toBe("Served at the table · GST 5%");
    expect(labels.get("coke-s")).toBe("From the shelf · GST 40%");
    expect(labels.has("sw")).toBe(false);
  });

  it("at specified premises the served can follows the outlet's 18 %", () => {
    const bill = computeOrderBill([servedCoke], { chargeTax: true, roundOff: true, restaurantServiceGstRate: 18 });
    expect(shelfLineLabels(bill, [servedCoke]).get("coke-t")).toBe("Served at the table · GST 18%");
  });

  it("only the lines on this (split) bill get a label", () => {
    const other = { ...takeawayCokes, bill_no: 2 };
    const bill = computeOrderBill([servedCoke, other], { chargeTax: true, roundOff: true, billNo: 1 });
    const labels = shelfLineLabels(bill, [servedCoke, other]);
    expect([...labels.keys()]).toEqual(["coke-t"]);
  });
});
