import { describe, expect, it } from "vitest";
import { computeOrderBill, type BillItem, type OrderBillOptions } from "@/lib/restaurant/bill";
import { billBreakdown, billDisplayLines, discountLabel, serviceChargeLabel, type DisplayItem } from "./breakdown";

const P_CAPPUCCINO = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0001";
const P_SANDWICH = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0002";

let seq = 0;
function item(over: Partial<BillItem & DisplayItem> = {}): BillItem & DisplayItem {
  seq += 1;
  return {
    id: `item-${seq}`,
    product_id: P_CAPPUCCINO,
    name: "Cappuccino",
    variant_label: null,
    unit_price_paise: 18000,
    price_includes_tax: true,
    gst_rate: 5,
    cess_rate: 0,
    hsn_code: "996331",
    unit_code: "PCS",
    quantity: 1,
    modifiers: [],
    status: "sent",
    bill_no: 1,
    is_comp: false,
    note: null,
    comp_reason: null,
    ...over,
  };
}

const shot = { modifier_id: "m-shot", group_id: "g", name: "Extra shot", price_paise: 4000 };
const lessSugar = { modifier_id: "m-sugar", group_id: "g2", name: "Less sugar", price_paise: 0 };

/** Items − Discount + Service charge + GST added + Round off must be the total, always. */
function expectAddsUp(items: BillItem[], opts: OrderBillOptions) {
  const bill = computeOrderBill(items, opts);
  const b = billBreakdown(bill);
  expect(b.itemsPaise - b.discountPaise + b.serviceChargePaise + b.taxAddedPaise + b.roundOffPaise).toBe(b.totalPaise);
  expect(b.taxAddedPaise + b.taxIncludedPaise).toBe(b.taxPaise);
  expect(b.cgstPaise + b.sgstPaise + b.igstPaise + b.cessPaise).toBe(b.taxPaise);
  return b;
}

describe("billBreakdown", () => {
  it("adds up for tax-inclusive dishes with a discount and service charge", () => {
    const items = [
      item({ quantity: 2, modifiers: [shot, lessSugar], variant_label: "Large" }),
      item({ product_id: P_SANDWICH, name: "Club Sandwich", unit_price_paise: 22050 }),
      item({ name: "Brownie", unit_price_paise: 12000, is_comp: true }),
    ];
    const b = expectAddsUp(items, {
      chargeTax: true,
      roundOff: true,
      discount: { kind: "percent", percent: 10 },
      serviceChargePercent: 10,
    });
    expect(b.itemsPaise).toBe(2 * 18000 + 2 * 4000 + 22050);
    expect(b.discountPaise).toBe(6605);
    expect(b.serviceChargePaise).toBeGreaterThan(0);
    expect(b.taxAddedPaise).toBeGreaterThan(0); // the service charge is tax-exclusive
    expect(b.compCount).toBe(1);
    expect(b.compValuePaise).toBe(12000);
    expect(b.rates.map((r) => r.gstRate)).toEqual(["5.00"]);
  });

  it("adds up for tax-exclusive prices, odd amounts and no round off", () => {
    expectAddsUp(
      [
        item({ price_includes_tax: false, unit_price_paise: 9999, quantity: "1.5" }),
        item({ price_includes_tax: false, unit_price_paise: 333, gst_rate: 18, quantity: 3 }),
      ],
      { chargeTax: true, roundOff: false, discount: { kind: "amount", paise: 777 }, serviceChargePercent: 7.5 },
    );
  });

  it("adds up for a seller that charges no GST", () => {
    const b = expectAddsUp([item({ modifiers: [shot] }), item({ price_includes_tax: false })], {
      chargeTax: false,
      roundOff: true,
      serviceChargePercent: 5,
    });
    expect(b.taxPaise).toBe(0);
    expect(b.rates).toEqual([]);
  });
});

describe("billDisplayLines", () => {
  it("lists dishes with their priced and free add-ons, and free dishes at ₹0", () => {
    const latte = item({ quantity: 2, modifiers: [shot, lessSugar], variant_label: "Large", note: " no foam " });
    const brownie = item({ name: "Brownie", unit_price_paise: 12000, is_comp: true, comp_reason: "Birthday", modifiers: [shot] });
    const gone = item({ status: "void" });
    const items = [latte, brownie, gone];
    const bill = computeOrderBill(items, { chargeTax: true, roundOff: true, serviceChargePercent: 10 });
    const lines = billDisplayLines(bill, items);

    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({
      itemId: latte.id,
      name: "Cappuccino (Large)",
      quantity: "2",
      unitPricePaise: 18000,
      grossPaise: 36000,
      addons: [{ name: "Extra shot", unitPricePaise: 4000, grossPaise: 8000 }],
      freeAddons: ["Less sugar"],
      note: "no foam",
      free: false,
      freeValuePaise: 0,
    });
    expect(lines[1]).toMatchObject({
      itemId: brownie.id,
      name: "Brownie",
      grossPaise: 0,
      free: true,
      freeValuePaise: 16000,
      compReason: "Birthday",
      addons: [{ name: "Extra shot", unitPricePaise: 4000, grossPaise: 0 }],
    });
  });
});

describe("labels", () => {
  it("names the discount and service charge", () => {
    expect(discountLabel({ kind: "percent", percent: 12.5 })).toBe("Discount (12.5%)");
    expect(discountLabel({ kind: "amount", paise: 5000 })).toBe("Discount");
    expect(discountLabel(null)).toBe("Discount");
    expect(serviceChargeLabel(10)).toBe("Service charge (10%)");
  });
});

describe("the same dish on two tickets", () => {
  it("shows as one line with the quantities added, unless it has a note, add-ons or was given free", () => {
    const first = item({ name: "Ladi Pav", product_id: "p-pav", unit_price_paise: 4000, quantity: 2 });
    const second = item({ name: "Ladi Pav", product_id: "p-pav", unit_price_paise: 4000, quantity: 2 });
    const noted = item({ name: "Ladi Pav", product_id: "p-pav", unit_price_paise: 4000, quantity: 1, note: "extra butter" });
    const items = [first, second, noted];
    const bill = computeOrderBill(items, { chargeTax: true, roundOff: true, serviceChargePercent: 0 });
    const lines = billDisplayLines(bill, items);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ name: "Ladi Pav", quantity: "4", grossPaise: 16000 });
    expect(lines[1]).toMatchObject({ note: "extra butter", quantity: "1" });
  });
});
