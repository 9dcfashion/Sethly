import { describe, expect, it } from "vitest";
import type { SaleInput } from "@/lib/validation/sales";
import { billKotFor, billKotHtml, duplicateNote, kitchenLines, nextPrintNo, payLaterPayment, REPRINT_BANNER, withBillKot } from "./bill-kot";

const catalog = [
  { id: "wrap", kitchen: true },
  { id: "coffee", kitchen: true },
  { id: "coke", kitchen: false },
  { id: "old" }, // a catalog saved before the kitchen flag existed
];
const cart = [
  { productId: "wrap", name: "Paneer wrap", quantity: "1" },
  { productId: "coke", name: "Coke 300 ml can", quantity: "2" },
  { productId: null, name: "Typed-in item", quantity: "1" },
  { productId: "coffee", name: "Cold coffee", quantity: "1" },
];

describe("which lines of a bill go to the kitchen (D20)", () => {
  it("menu dishes only: never shelf goods or typed-in items", () => {
    const kot = billKotFor(cart, catalog, { sellsShelf: true }, 1000);
    expect(kot).toEqual({
      lines: [
        { name: "Paneer wrap", quantity: 1 },
        { name: "Cold coffee", quantity: 1 },
      ],
      takenAt: 1000,
    });
  });

  it("an older saved catalog without the flag: everything on a café-only counter, nothing unknown on a shop-and-café counter", () => {
    const lines = [{ productId: "old", name: "Masala chai", quantity: 2 }];
    expect(kitchenLines(lines, { sellsShelf: false })).toEqual([{ name: "Masala chai", quantity: 2 }]);
    expect(kitchenLines(lines, { sellsShelf: true })).toEqual([]);
  });

  it("no dishes: no KOT, and the bill goes out unchanged", () => {
    const input = { client_uuid: "x", meta: { prescription: "rx" } } as unknown as SaleInput;
    expect(billKotFor([{ productId: "coke", name: "Coke", quantity: "1" }], catalog, { sellsShelf: true }, 1)).toBeNull();
    expect(withBillKot(input, null)).toBe(input);
  });

  it("a bill with dishes carries meta.kot with the tablet's time, keeping the other meta", () => {
    const input = { client_uuid: "x", meta: { prescription: "rx" } } as unknown as SaleInput;
    const out = withBillKot(input, { lines: [{ name: "Paneer wrap", quantity: 1 }], takenAt: Date.UTC(2026, 11, 21, 7, 35) });
    expect(out.meta).toEqual({ prescription: "rx", kot: { at: "2026-12-21T07:35:00.000Z" } });
  });
});

describe("the KOT slip printed on the tablet", () => {
  const kot = { lines: [{ name: "Paneer wrap <spicy>", quantity: 1 }, { name: "Cold coffee", quantity: 1.5 }], takenAt: Date.UTC(2026, 11, 21, 7, 35) };

  it("first print: the KOT with the bill number, no reprint banner, text escaped", () => {
    const html = billKotHtml({ kot, billNumber: "K1/2627/00465", outletName: "Kettle & Co.", printNo: 1, offline: false });
    expect(html).toContain("KOT · Bill K1/2627/00465");
    expect(html).toContain("Paneer wrap &lt;spicy&gt;");
    expect(html).toContain("Kettle &amp; Co. · 1:05 pm");
    expect(html).toContain("1.5×");
    expect(html).not.toContain(REPRINT_BANNER);
  });

  it("every later print says it was already sent (the printer jam: 3 presses → 1 KOT + 2 reprints)", () => {
    const counts: Record<string, number> = {};
    const banners = [1, 2, 3].map(() => {
      const printNo = nextPrintNo(counts, "K2/2627/00207");
      counts["K2/2627/00207"] = printNo;
      return billKotHtml({ kot, billNumber: "K2/2627/00207", outletName: "Kettle", printNo, offline: true }).includes(REPRINT_BANNER);
    });
    expect(banners).toEqual([false, true, true]);
    expect(REPRINT_BANNER).toBe("REPRINT – already sent, do not prepare");
  });

  it("an offline bill's slip says it reaches the kitchen screen after sync", () => {
    expect(billKotHtml({ kot, billNumber: "K1/2627/00453", outletName: "K", printNo: 1, offline: true })).toContain("when the tablet is back online");
  });
});

describe("the kitchen's warning on a possible repeat", () => {
  const first = { kot_id: "k1", kot_no: 31, bill_number: "K1/2627/00465", duplicate_of: null };
  const second = { kot_id: "k2", kot_no: 32, bill_number: "K2/2627/00212", duplicate_of: "k1" };

  it("names the first KOT and its bill", () => {
    expect(duplicateNote(second, [first, second])).toBe(
      "Same dishes as KOT 31 (bill K1/2627/00465), punched on another tablet within 2 minutes. Same order twice? Check before cooking.",
    );
  });
  it("the first one is gone from the screen: still warned", () => {
    expect(duplicateNote(second, [second])).toMatch(/^Same dishes as another KOT,/);
  });
  it("not marked: no warning", () => {
    expect(duplicateNote(first, [first, second])).toBeNull();
  });
});

describe("Pay later at the café counter", () => {
  const counter = { id: "c-pay-later", name: "Pay at the counter (walk-in)" };
  it("a walk-in: the whole bill on the pay-at-the-counter customer", () => {
    expect(payLaterPayment(410_00, null, counter)).toEqual({
      payments: [{ mode: "credit", amountPaise: 410_00, reference: "" }],
      customer: {
        kind: "record",
        record: { id: "c-pay-later", name: "Pay at the counter (walk-in)", phone: null, email: null, gstin: null, address: null, pincode: null, state_code: null, whatsapp_opt_in: false },
      },
    });
  });
  it("a regular already on the bill: on their own account", () => {
    expect(payLaterPayment(410_00, "c-ravi", counter)).toEqual({ payments: [{ mode: "credit", amountPaise: 410_00, reference: "" }] });
  });
});
