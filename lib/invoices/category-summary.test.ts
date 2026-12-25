import { describe, expect, it } from "vitest";
import { categorySummary } from "./category-summary";
import { fixtureBundle, fixtureItem, referenceBundle, restaurantBundle } from "./fixtures";
import { withItemCategories } from "./load";
import { buildCategorySheet, buildInvoiceSheet } from "./sheet";
import { buildInvoiceView } from "./view";

/** A jewellery line typed at the counter: name, quantity, rate in paise (3% GST, price before tax). */
const typed = (lineNo: number, description: string, quantity: number, ratePaise: number, over: Parameters<typeof fixtureItem>[2] = {}) =>
  fixtureItem(lineNo, "intra", {
    description,
    quantity,
    unit_price_paise: ratePaise,
    price_includes_tax: false,
    taxable_paise: quantity * ratePaise,
    gst_rate: 3,
    cgst_paise: Math.round(quantity * ratePaise * 0.015),
    sgst_paise: Math.round(quantity * ratePaise * 0.015),
    total_paise: quantity * ratePaise + 2 * Math.round(quantity * ratePaise * 0.015),
    ...over,
  });

describe("category page (page 2 of the A4 bill)", () => {
  it("adds up typed lines with the same name, whatever their rate, case or spacing", () => {
    const view = buildInvoiceView(
      fixtureBundle({
        items: [
          typed(1, "NECKLACE", 1000, 5000),
          typed(2, "FINGER RING", 200, 2500),
          typed(3, "Necklace ", 500, 8000),
          typed(4, "EARRINGS", 300, 3000),
          typed(5, "finger  ring", 100, 2500),
        ],
      }),
    );
    const summary = categorySummary(view.lines);
    expect(summary?.rows).toEqual([
      { name: "NECKLACE", items: 2, quantity: "1,500", amountPaise: 90_000_00, free: false },
      { name: "FINGER RING", items: 2, quantity: "300", amountPaise: 7_500_00, free: false },
      { name: "EARRINGS", items: 1, quantity: "300", amountPaise: 9_000_00, free: false },
    ]);
    expect(summary?.total).toEqual({ items: 5, quantity: "2,100", amountPaise: 106_500_00 });
    // The amounts add up to the bill's taxable total, the Amount column of page 1.
    expect(summary?.total.amountPaise).toBe(view.totals.taxablePaise);
  });

  it("groups by the product's category when the line has one", () => {
    const view = buildInvoiceView(
      fixtureBundle({
        items: [
          fixtureItem(1, "intra", { description: "Kundan Necklace", category: "Necklace" }),
          fixtureItem(2, "intra", { description: "Temple Necklace", category: "Necklace", quantity: 3 }),
          fixtureItem(3, "intra", { description: "Silver Ring", category: null }),
        ],
      }),
    );
    expect(categorySummary(view.lines)?.rows.map((r) => [r.name, r.items, r.quantity])).toEqual([
      ["Necklace", 2, "5"],
      ["Silver Ring", 1, "2"],
    ]);
  });

  it("on a café bill, an add-on joins its dish and charges are one row with an amount only", () => {
    const view = buildInvoiceView(restaurantBundle());
    const summary = categorySummary(view.lines)!;
    expect(summary.rows.map((r) => [r.name, r.items, r.quantity, r.free])).toEqual([
      ["Cappuccino (Large)", 1, "2", false],
      ["Masala Dosa (complimentary)", 1, "1", true],
      ["Veg Sandwich", 1, "1", false],
    ]);
    expect(summary.rows[0].amountPaise).toBe(342_86 + 57_14);
    expect(summary.chargesPaise).toBe(54_29);
    expect(summary.total.amountPaise).toBe(view.totals.taxablePaise);

    const page = buildCategorySheet(view)!;
    expect(page.rows.map((r) => r.cells)).toEqual([
      ["1", "Cappuccino (Large)", "1", "2", "400.00"],
      ["2", "Masala Dosa (complimentary)", "1", "1", "Free"],
      ["3", "Veg Sandwich", "1", "1", "142.86"],
      ["", "Other charges", "", "", "54.29"],
    ]);
    expect(page.total).toEqual(["", "Total", "3", "4", "597.15"]);
  });

  it("heads the page with the buyer, bill number and date, and the amount column follows the bill type", () => {
    const view = buildInvoiceView(referenceBundle());
    const page = buildInvoiceSheet(view).categoryPage!;
    expect(page.title).toBe("CATEGORY SUMMARY");
    expect(page.parties[0]).toEqual({ left: "Details of Buyer : Agrawal Gems", right: `Invoice No: ${view.number}` });
    expect(page.parties[1]).toEqual({ left: "Total Items: 2 · Total Qty: 1,800", right: `Invoice Date: ${view.date}` });
    expect(page.columns.map((c) => c.label)).toEqual(["Sr.No", "Category", "Items", "Qty", "Taxable Amount"]);
    expect(page.rows.map((r) => r.cells)).toEqual([
      ["1", "NECKLACE", "1", "1,000", "50,000.00"],
      ["2", "BRACELETS", "1", "800", "40,000.00"],
    ]);
    const memo = buildCategorySheet(buildInvoiceView(fixtureBundle({ documentType: "cash_memo" })))!;
    expect(memo.columns.at(-1)?.label).toBe("Amount");
    expect(memo.parties[0].right).toMatch(/^Bill No: /);
  });

  it("keeps kilos and pieces apart, and has no page for a bill with no items", () => {
    const view = buildInvoiceView(
      fixtureBundle({ items: [fixtureItem(1, "intra", { description: "Rice" }), fixtureItem(2, "intra", { description: "rice", unit_code: "KGS", quantity: 1.5 })] }),
    );
    expect(categorySummary(view.lines)?.rows[0]).toMatchObject({ name: "Rice", items: 2, quantity: "2 PCS + 1.5 KGS" });
    expect(categorySummary([])).toBeNull();
  });
});

describe("loading line categories", () => {
  const client = (result: { data: unknown; error: unknown }) =>
    ({ from: () => ({ select: () => ({ in: async () => result }) }) }) as unknown as Parameters<typeof withItemCategories>[0];

  it("adds each product's category name; typed lines are left alone", async () => {
    const items = [
      fixtureItem(1, "intra", { product_id: "p1" }),
      fixtureItem(2, "intra", { product_id: null }),
      fixtureItem(3, "intra", { product_id: "p2" }),
    ];
    const out = await withItemCategories(
      client({ data: [{ id: "p1", category: { name: " Necklace " } }, { id: "p2", category: null }], error: null }),
      items,
    );
    expect(out.map((i) => i.category ?? null)).toEqual(["Necklace", null, null]);
  });

  it("never fails the bill when the lookup fails", async () => {
    const items = [fixtureItem(1, "intra", { product_id: "p1" })];
    expect(await withItemCategories(client({ data: null, error: { message: "down" } }), items)).toBe(items);
  });
});
