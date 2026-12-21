import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { buildCmp08, type Cmp08Data } from "@/lib/gst/cmp08";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// D28 wave 3 edges (20261223060000_composition_returns.sql): returns reduce CMP-08; a business still under
// composition changes a buyer as before (bill of supply again, same series); a regular business never under
// composition gets no CMP-08 / ITC-01 and is not touched by the re-issue guard; the quarter inputs survive edits.
let db: Db;
let owner: string, regOwner: string;
let cmp: TestBusiness, reg: TestBusiness;
let pens: string, books: string, regItem: string;
let quarterStart: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

function sale(biz: TestBusiness, actor: string, lines: PayloadLine[], chargeTax: boolean, state: string) {
  const p = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines, chargeTax, sellerState: state, roundOff: true });
  return asService(db, (x) => x.rpc<any>("post_sales_invoice_trade", { p_actor: actor, p: JSON.stringify(p) }));
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "cmpe-owner@test.dev");
  regOwner = await createUser(db, "cmpe-reg@test.dev");
  cmp = await createBusiness(db, owner, { name: "Kaveri Gifts", scheme: "composition", gstin: "29AACCK1234E1Z5", stateCode: "29", prefix: "KG" });
  reg = await createBusiness(db, regOwner, { name: "Regular Traders", gstin: "27AAPFU0939F1ZV", stateCode: "27", prefix: "RT" });
  pens = await createProduct(db, cmp, { name: "Pen box", gst_rate: 18, hsn_code: "9608", sale_price_paise: 190_00, opening: 100 });
  books = await createProduct(db, cmp, { name: "Story book", gst_rate: 0, hsn_code: "4901", sale_price_paise: 250_00, opening: 100 });
  regItem = await createProduct(db, reg, { name: "Shirt", gst_rate: 5, sale_price_paise: 1050_00, opening: 10 });
  quarterStart = (await db.query<{ d: string }>(`select to_char(date_trunc('quarter', public.ist_today()), 'YYYY-MM-DD') as d`)).rows[0].d;
}, 600_000);

describe("D28 composition edges", () => {
  it("a return on a bill of supply lowers the quarter's CMP-08", async () => {
    const bill = await sale(cmp, owner, [
      { productId: pens, unitPricePaise: 190_00, gstRate: 18, quantity: 10, hsnCode: "9608" },
      { productId: books, unitPricePaise: 250_00, gstRate: 0, quantity: 4, hsnCode: "4901" },
    ], false, "29");
    const penLine = (await db.query<any>(`select id from public.sales_invoice_items where invoice_id = $1 and product_id = $2`, [bill.invoice_id, pens])).rows[0];
    await rpc(owner, "create_credit_note", { p_invoice_id: bill.invoice_id, p_items: JSON.stringify([{ invoice_item_id: penLine.id, quantity: 2 }]), p_reason: "two boxes back", p_restock: true });
    const data = await rpc<Cmp08Data>(owner, "composition_cmp08_data", { p_business_id: cmp.id, p_period: quarterStart });
    expect(data.bills).toMatchObject({ count: 1, taxable_paise: 1_900_00, exempt_paise: 1_000_00 });
    expect(data.notes).toMatchObject({ count: 1, taxable_paise: 380_00, exempt_paise: 0 });
    const c = buildCmp08(data, data.quarter_from);
    expect(c.outward.taxablePaise).toBe(1_520_00);
    expect(c.tax.cgstPaise).toBe(7_60); // 0.5 % of ₹1,520
  });

  it("while still under composition, Change buyer makes a bill of supply again in the same series", async () => {
    const bill = await sale(cmp, owner, [{ productId: pens, unitPricePaise: 190_00, gstRate: 18, hsnCode: "9608" }], false, "29");
    const r = await rpc(owner, "reissue_sales_invoice", {
      p_invoice_id: bill.invoice_id,
      p: JSON.stringify({ client_uuid: randomUUID(), reason: "Add the buyer's GSTIN", buyer: { name: "Mysuru Schools Trust", gstin: "29AABTM1234E1Z5" } }),
    });
    const row = (await db.query<any>(`select document_type, invoice_number, cgst_paise from public.sales_invoices where id = $1`, [r.new_invoice_id])).rows[0];
    expect(row.document_type).toBe("bill_of_supply");
    expect(row.invoice_number).toMatch(/^KG/);
    expect(Number(row.cgst_paise)).toBe(0);
  });

  it("quarter inputs: a later save of some keys keeps the rest; dates and quarters are checked", async () => {
    await rpc(owner, "save_composition_quarter", {
      p_business_id: cmp.id, p_quarter: quarterStart, p: JSON.stringify({ before_taxable_paise: 5_000_00, rcm_value_paise: 2_000_00, rcm_cgst_paise: 90_00, rcm_sgst_paise: 90_00 }),
    });
    await rpc(owner, "save_composition_quarter", { p_business_id: cmp.id, p_quarter: quarterStart, p: JSON.stringify({ interest_paise: 12_00 }) });
    const data = await rpc<Cmp08Data>(owner, "composition_cmp08_data", { p_business_id: cmp.id, p_period: quarterStart });
    expect(data.inputs).toMatchObject({ before_taxable_paise: 5_000_00, rcm_value_paise: 2_000_00, rcm_cgst_paise: 90_00, interest_paise: 12_00 });
    await rpc(owner, "save_composition_quarter", { p_business_id: cmp.id, p_quarter: quarterStart, p: JSON.stringify({ interest_paise: null }) });
    const cleared = await rpc<Cmp08Data>(owner, "composition_cmp08_data", { p_business_id: cmp.id, p_period: quarterStart });
    expect(cleared.inputs?.interest_paise).toBeNull();
    expect(cleared.inputs?.before_taxable_paise).toBe(5_000_00);
    await expectError(rpc(owner, "save_composition_quarter", { p_business_id: cmp.id, p_quarter: "2099-01-01", p: JSON.stringify({}) }), /quarter that has started/i);
    await expectError(
      rpc(owner, "save_composition_quarter", { p_business_id: cmp.id, p_quarter: quarterStart, p: JSON.stringify({ paid_on: "2099-01-01" }) }),
      /not in the future/i,
    );
    const audit = (await db.query<any>(`select count(*)::int as n from public.audit_log where business_id = $1 and action = 'gst.cmp08_inputs'`, [cmp.id])).rows[0];
    expect(audit.n).toBe(3);
  });

  it("a regular business never under composition: no CMP-08, no ITC-01, re-issue unaffected", async () => {
    expect(await rpc(regOwner, "composition_cmp08_data", { p_business_id: reg.id, p_period: quarterStart })).toBeNull();
    expect(await rpc(regOwner, "composition_itc01_data", { p_business_id: reg.id })).toBeNull();
    await expectError(
      rpc(regOwner, "save_itc01_line", {
        p_business_id: reg.id,
        p: JSON.stringify({ invoice_number: "A1", invoice_date: quarterStart, description: "x", taxable_paise: 100_00, gst_rate: 18, cgst_paise: 9_00, sgst_paise: 9_00 }),
      }),
      /leaving the composition scheme/i,
    );
    const bill = await sale(reg, regOwner, [{ productId: regItem, unitPricePaise: 1050_00, gstRate: 5, hsnCode: "6109" }], true, "27");
    const r = await rpc(regOwner, "reissue_sales_invoice", {
      p_invoice_id: bill.invoice_id,
      p: JSON.stringify({ client_uuid: randomUUID(), reason: "Wants a GST bill (B2B)", buyer: { name: "Pune Interiors", gstin: "27AABCP1234E1Z5" } }),
    });
    const row = (await db.query<any>(`select document_type from public.sales_invoices where id = $1`, [r.new_invoice_id])).rows[0];
    expect(row.document_type).toBe("tax_invoice");
  });
});
