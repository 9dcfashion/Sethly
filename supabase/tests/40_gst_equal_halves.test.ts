import { beforeAll, describe, expect, it } from "vitest";
import { computeInvoice } from "@/lib/gst";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// CGST = SGST in equal halves (20261221010000_gst_equal_halves.sql): credit notes for part of a line
// are worked out like the bill line (D09 ₹144.00, not ₹144.01); old bills keep their figures.
let db: Db;
let owner: string;
let biz: TestBusiness;
let panto: string, shirt: string;

async function post(p: any) {
  return asService(db, (s) => s.rpc<any>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) }));
}

async function creditNote(invoiceId: string, itemId: string, quantity: number) {
  const id = await asUser(db, owner, (s) =>
    s.rpc<string>("create_credit_note", { p_invoice_id: invoiceId, p_items: JSON.stringify([{ invoice_item_id: itemId, quantity }]), p_reason: "returned" }),
  );
  return (await db.query<any>(`select * from public.credit_notes where id = $1`, [id])).rows[0];
}

async function lineOf(invoiceId: string) {
  return (await db.query<any>(`select * from public.sales_invoice_items where invoice_id = $1 order by line_no`, [invoiceId])).rows[0];
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "halves-owner@test.dev");
  biz = await createBusiness(db, owner, { name: "Sanjeevani Medicals", gstin: "24AAAAS0000A1Z5", stateCode: "24" });
  panto = await createProduct(db, biz, { name: "Pantoprazole 40", gst_rate: 5, hsn_code: "3004", sale_price_paise: 160_00, opening: 12 });
  shirt = await createProduct(db, biz, { name: "Shirt", gst_rate: 5, hsn_code: "6205", sale_price_paise: 499_00, price_includes_tax: false, opening: 10 });
}, 600_000);

describe("equal halves on bills and credit notes", () => {
  it("D09: 2 strips at ₹160 less 10 % = ₹288 → CGST = SGST; 1 strip back = ₹144.00 (137.14 + 3.43 + 3.43)", async () => {
    const r = await post(
      buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, sellerState: "24", lines: [{ productId: panto, unitPricePaise: 160_00, gstRate: 5, quantity: 2, discountPaise: 32_00 }] }),
    );
    const line = await lineOf(r.invoice_id);
    expect(Number(line.cgst_paise)).toBe(Number(line.sgst_paise));
    expect(Number(line.total_paise)).toBe(288_00);
    const note = await creditNote(r.invoice_id, line.id, 1);
    expect(Number(note.taxable_paise)).toBe(137_14);
    expect(Number(note.cgst_paise)).toBe(3_43);
    expect(Number(note.sgst_paise)).toBe(3_43);
    expect(Number(note.total_paise)).toBe(144_00);
    // The last strip takes exactly what is left, so the two notes add up to the line.
    const last = await creditNote(r.invoice_id, line.id, 1);
    expect(Number(note.taxable_paise) + Number(last.taxable_paise)).toBe(Number(line.taxable_paise));
    expect(Number(note.cgst_paise) + Number(last.cgst_paise)).toBe(Number(line.cgst_paise));
    expect(Number(note.total_paise) + Number(last.total_paise) - Number(last.round_off_paise)).toBe(288_00);
  });

  it("a '+ GST' line: part returned at its taxable share with equal halves", async () => {
    const r = await post(
      buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, sellerState: "24", lines: [{ productId: shirt, unitPricePaise: 499_00, gstRate: 5, quantity: 3, priceIncludesTax: false }] }),
    );
    const line = await lineOf(r.invoice_id);
    const note = await creditNote(r.invoice_id, line.id, 1);
    expect(Number(note.taxable_paise)).toBe(499_00);
    expect(Number(note.cgst_paise)).toBe(12_48); // 499 × 2.5 % = 12.475 → 12.48
    expect(Number(note.sgst_paise)).toBe(12_48);
  });

  it("an old bill with the floor split keeps its figures; its credit note still never takes more than is left", async () => {
    // A bill posted by the app before the change: CGST = half rounded down, SGST the rest.
    const old = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, sellerState: "24", lines: [{ productId: panto, unitPricePaise: 160_00, gstRate: 5, quantity: 2, discountPaise: 32_00 }] });
    const legacy = computeInvoice({
      lines: [{ quantity: 2, unitPricePaise: 160_00, priceIncludesTax: true, discountPaise: 32_00, gstRate: 5 }],
      chargeTax: true, isInterState: false, roundOff: true, split: "floor",
    });
    const l = legacy.lines[0];
    Object.assign(old, { taxable_paise: legacy.taxablePaise, cgst_paise: legacy.cgstPaise, sgst_paise: legacy.sgstPaise, round_off_paise: legacy.roundOffPaise, total_paise: legacy.totalPaise });
    Object.assign(old.items[0], { taxable_paise: l.taxablePaise, cgst_paise: l.cgstPaise, sgst_paise: l.sgstPaise, total_paise: l.totalPaise });
    old.payments = [{ mode: "cash", amount_paise: legacy.totalPaise }];
    const r = await post(old);
    const line = await lineOf(r.invoice_id);
    expect([Number(line.cgst_paise), Number(line.sgst_paise)]).toEqual([6_85, 6_86]);
    const note = await creditNote(r.invoice_id, line.id, 1);
    expect(Number(note.total_paise)).toBe(144_00);
    const last = await creditNote(r.invoice_id, line.id, 1);
    expect(Number(note.cgst_paise) + Number(last.cgst_paise)).toBe(6_85);
    expect(Number(note.sgst_paise) + Number(last.sgst_paise)).toBe(6_86);
  });

  it("D12: a credit note is rounded to the rupee like a bill (₹2,194.80 → ₹2,195, +0.20); the last one evens out", async () => {
    const cement = await createProduct(db, biz, { name: "Cement 50 kg", gst_rate: 18, hsn_code: "2523", sale_price_paise: 310_00, price_includes_tax: false, opening: 40 });
    const r = await post(
      buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, sellerState: "24", roundOff: true, lines: [{ productId: cement, unitPricePaise: 310_00, gstRate: 18, quantity: 20, priceIncludesTax: false }] }),
    );
    const bill = (await db.query<any>(`select total_paise from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect(Number(bill.total_paise)).toBe(7_316_00);
    const line = await lineOf(r.invoice_id);
    const note = await creditNote(r.invoice_id, line.id, 6);
    expect([note.taxable_paise, note.cgst_paise, note.sgst_paise, note.round_off_paise, note.total_paise].map(Number)).toEqual([1_860_00, 167_40, 167_40, 20, 2_195_00]);
    // The rest of the bill: what is left of what was paid, so the notes add up to the bill.
    const last = await creditNote(r.invoice_id, line.id, 14);
    expect(Number(note.total_paise) + Number(last.total_paise)).toBe(7_316_00);
    expect(Number(last.total_paise) % 100).toBe(0);
  });

  it("a business that does not round its bills keeps the paise on credit notes", async () => {
    await db.query(`update public.businesses set round_off_enabled = false where id = $1`, [biz.id]);
    try {
      const r = await post(
        buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, sellerState: "24", roundOff: false, lines: [{ productId: shirt, unitPricePaise: 499_00, gstRate: 5, quantity: 3, priceIncludesTax: false }] }),
      );
      const line = await lineOf(r.invoice_id);
      const note = await creditNote(r.invoice_id, line.id, 1);
      expect([Number(note.round_off_paise), Number(note.total_paise)]).toEqual([0, 523_96]);
    } finally {
      await db.query(`update public.businesses set round_off_enabled = true where id = $1`, [biz.id]);
    }
  });

  it("an advance at 5 % has CGST = SGST, and part of it takes half of each", async () => {
    const full = (await db.query<any>(`select * from public.advance_tax_split(500000, 5, false)`)).rows[0];
    expect([full.taxable_paise, full.cgst_paise, full.sgst_paise, full.igst_paise].map(Number)).toEqual([476190, 11905, 11905, 0]);
    const part = (await db.query<any>(`select * from public.advance_tax_portion(500000, 476190, 11905, 11905, 0, 250000)`)).rows[0];
    expect(Number(part.cgst_paise)).toBe(Number(part.sgst_paise));
    expect(Number(part.taxable_paise) + Number(part.cgst_paise) * 2).toBe(250000);
    const inter = (await db.query<any>(`select * from public.advance_tax_split(500000, 5, true)`)).rows[0];
    expect([inter.taxable_paise, inter.cgst_paise, inter.sgst_paise, inter.igst_paise].map(Number)).toEqual([476190, 0, 0, 23810]);
  });
});
