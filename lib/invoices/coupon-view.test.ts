import { describe, expect, it } from "vitest";
import { fixtureBundle, fixtureItem } from "./fixtures";
import { buildInvoiceSheet } from "./sheet";
import { buildInvoiceView, withInvoiceParts } from "./view";

// Wave 3: display bug 2b (an exact price prints its rate exactly), the coupon on the bill,
// and D01's "one tax invoice with two parts" (restaurant service, then goods).

describe("display bug 2b: a price with fractions of a paisa", () => {
  // D09: 10 tablets at ₹2.0627 incl. 5 % = ₹20.63 (taxable ₹19.65).
  const tablets = fixtureItem(1, "intra", {
    description: "Paracetamol 650 Tablet",
    hsn_code: "3004",
    quantity: 10,
    unit_code: "TBS",
    unit_price_paise: 206,
    unit_price_exact_paise: 206.27,
    taxable_paise: 1965,
    gst_rate: 5,
    cgst_paise: 49,
    sgst_paise: 49,
    total_paise: 2063,
  });
  const view = buildInvoiceView(fixtureBundle({ items: [tablets] }));

  it("keeps the exact price on the line and a rate that gives the amount (10 × 1.965 = 19.65)", () => {
    expect(view.lines[0].unitPricePaise).toBe(206.27);
    expect(view.lines[0].ratePaise).toBe(196.5);
    const sheet = buildInvoiceSheet(view);
    const rate = sheet.columns.findIndex((c) => c.key === "rate");
    const amount = sheet.columns.findIndex((c) => c.key === "amount");
    expect(sheet.rows[0].cells[rate]).toBe("1.965");
    expect(sheet.rows[0].cells[amount]).toBe("19.65");
  });

  it("an ordinary price prints as before", () => {
    const plain = buildInvoiceView(fixtureBundle());
    expect(plain.lines[0].ratePaise).toBe(50000);
    const sheet = buildInvoiceSheet(plain);
    expect(sheet.rows[0].cells[sheet.columns.findIndex((c) => c.key === "rate")]).toBe("500.00");
  });
});

describe("the coupon on the bill", () => {
  it("is read from the bill's meta and printed in the note of the A4 bill", () => {
    const view = buildInvoiceView(
      fixtureBundle({ invoice: { notes: "Order #1 · Table T4", meta: { coupon_id: "x", coupon_code: "LOYAL50", coupon_paise: 5000 } } as never }),
    );
    expect(view.coupon).toEqual({ code: "LOYAL50", discountPaise: 5000 });
    expect(buildInvoiceSheet(view).note).toBe("Note: Order #1 · Table T4 · Coupon LOYAL50: Rs 50.00 off");
    expect(buildInvoiceView(fixtureBundle()).coupon).toBeNull();
  });
});

describe("D01: restaurant service and goods on one tax invoice", () => {
  const line = (lineNo: number, description: string, hsn: string, rate: number) =>
    fixtureItem(lineNo, "intra", { description, hsn_code: hsn, gst_rate: rate, cgst_paise: 0, sgst_paise: 0, quantity: 1 });
  const items = [
    line(1, "Cappuccino", "996331", 5),
    line(2, "Brown bread 400 g", "19059010", 0),
    line(3, "Coke 300 ml can (served)", "996331", 5),
    line(4, "Coke 300 ml can", "22021010", 40),
  ];

  it("prints service first, then goods, each under its heading", () => {
    const view = buildInvoiceView(fixtureBundle({ items, business: { hsn_digits: 6 } }));
    expect(view.lines.map((l) => [l.description, l.part])).toEqual([
      ["Cappuccino", "service"],
      ["Coke 300 ml can (served)", "service"],
      ["Brown bread 400 g", "goods"],
      ["Coke 300 ml can", "goods"],
    ]);
    const sheet = buildInvoiceSheet(view);
    const desc = sheet.columns.findIndex((c) => c.key === "description");
    expect(sheet.rows.map((r) => r.cells[desc])).toEqual([
      "Restaurant service",
      "Cappuccino",
      "Coke 300 ml can (served)",
      "Goods",
      "Brown bread 400 g",
      "Coke 300 ml can",
    ]);
  });

  it("a bill of only one kind, or with a line without a code, prints as before", () => {
    const shop = buildInvoiceView(fixtureBundle());
    expect(shop.lines.every((l) => l.part === undefined)).toBe(true);
    const view = buildInvoiceView(fixtureBundle({ items }));
    expect(withInvoiceParts([...view.lines.map((l) => ({ ...l, part: undefined })), { ...view.lines[0], hsn: "", part: undefined }]).some((l) => l.part)).toBe(false);
  });
});
