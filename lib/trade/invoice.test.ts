import { describe, expect, it } from "vitest";
import { fixtureBundle } from "@/lib/invoices/fixtures";
import type { InvoiceItemRow } from "@/lib/invoices/types";
import { buildInvoiceView } from "@/lib/invoices/view";
import { MARGIN_SCHEME_DECLARATION, parseTradeExtras } from "./invoice";

function item(over: Partial<InvoiceItemRow> & Pick<InvoiceItemRow, "id" | "line_no" | "description">): InvoiceItemRow {
  return {
    hsn_code: "8528",
    quantity: 1,
    unit_code: "PCS",
    unit_price_paise: 0,
    price_includes_tax: true,
    discount_paise: 0,
    taxable_paise: 0,
    gst_rate: 0,
    cess_rate: 0,
    cgst_paise: 0,
    sgst_paise: 0,
    igst_paise: 0,
    cess_paise: 0,
    total_paise: 0,
    ...over,
  };
}

describe("what the bill prints for specialist trades", () => {
  it("prints the serial under its line, with the piece it replaced after a swap", () => {
    const bundle = fixtureBundle();
    const [first] = bundle.items;
    const view = buildInvoiceView({
      ...bundle,
      trade: parseTradeExtras({
        serials: [{ item_id: first.id, serial: "TV55-A1002", state: "sold", serial_id: "x", replaced: "TV55-A1001" }],
        margin: [],
        kits: [],
      }),
    });
    expect(view.lines[0].description).toBe(`${first.description} · S/N: TV55-A1002 (replaced TV55-A1001)`);
    expect(view.lines[1].description).toBe(bundle.items[1].description);
    expect(view.showTax).toBe(true);
  });

  it("explains a hamper's rate (mixed supply) on its line", () => {
    const bundle = fixtureBundle({ lineCount: 1 });
    const view = buildInvoiceView({
      ...bundle,
      trade: parseTradeExtras({ serials: [], margin: [], kits: [{ item_id: bundle.items[0].id, highest_rate: "18.00", highest_name: "Perfume", parts: ["Chocolates", "Perfume"] }] }),
    });
    expect(view.lines[0].description).toContain("Contains Chocolates, Perfume. Mixed supply: taxed at 18% (highest item: Perfume)");
  });

  it("D11: a used TV sold on the margin prints one line, no tax, and the margin-scheme note", () => {
    const items = [
      item({ id: "c", line_no: 1, description: 'Old 32" LED TV (second-hand, margin scheme)', unit_price_paise: 6_000_00, taxable_paise: 6_000_00, total_paise: 6_000_00 }),
      item({ id: "m", line_no: 2, description: 'Margin on Old 32" LED TV', unit_price_paise: 500_00, gst_rate: 18, taxable_paise: 423_73, cgst_paise: 38_13, sgst_paise: 38_14, total_paise: 500_00 }),
    ];
    const bundle = fixtureBundle({ items, invoice: { taxable_paise: 6_423_73, cgst_paise: 38_13, sgst_paise: 38_14, total_paise: 6_500_00, round_off_paise: 0 } });
    const view = buildInvoiceView({ ...bundle, trade: parseTradeExtras({ serials: [], margin: [{ cost_item_id: "c", margin_item_id: "m" }], kits: [] }) });
    expect(view.lines).toHaveLength(1);
    expect(view.lines[0]).toMatchObject({ description: 'Old 32" LED TV (second-hand, margin scheme)', totalPaise: 6_500_00, gstRate: "", cgstPaise: 0 });
    expect(view.showTax).toBe(false);
    expect(view.taxSummary).toEqual([]);
    expect(view.totals).toMatchObject({ taxablePaise: 6_500_00, taxPaise: 0, totalPaise: 6_500_00 });
    expect(view.declaration).toBe(MARGIN_SCHEME_DECLARATION);
  });

  it("leaves a bill without trade data exactly as before", () => {
    const bundle = fixtureBundle();
    expect(buildInvoiceView({ ...bundle, trade: parseTradeExtras({ serials: [], margin: [], kits: [] }) })).toEqual(buildInvoiceView(bundle));
    expect(parseTradeExtras(null)).toBeNull();
  });
});
