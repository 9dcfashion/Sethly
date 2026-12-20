import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// D28: a composition stationer crosses ₹1.5 crore, switches to regular from that bill on, new series,
// and the month's GST pack is split at the switch (20261221010300_composition_switch.sql).
let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let calculator: string, pens: string, notebooks: string, pencils: string;
let period: string;

const GSTIN_KA = "29AACCG1234E1Z5";

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

function stationeryBill(chargeTax: boolean) {
  const lines: PayloadLine[] = [
    { productId: calculator, unitPricePaise: 650_00, gstRate: 18 },
    { productId: pens, unitPricePaise: 190_00, gstRate: 18 },
    { productId: notebooks, unitPricePaise: 300_00, gstRate: 0, quantity: 2 },
    { productId: pencils, unitPricePaise: 60_00, gstRate: 0 },
  ];
  return buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines, chargeTax, sellerState: "29", roundOff: true });
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "cmp-owner@test.dev");
  cashier = await createUser(db, "cmp-cashier@test.dev");
  outsider = await createUser(db, "cmp-outsider@test.dev");
  biz = await createBusiness(db, owner, { name: "Shree Ganesh Stationery", scheme: "composition", gstin: GSTIN_KA, stateCode: "29", prefix: "BS" });
  other = await createBusiness(db, outsider, { name: "Other Stationery", gstin: "29AACCO1234E1Z5", stateCode: "29", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  calculator = await createProduct(db, biz, { name: "Calculator", gst_rate: 18, hsn_code: "8470", sale_price_paise: 650_00 });
  pens = await createProduct(db, biz, { name: "Ball-pen box", gst_rate: 18, hsn_code: "9608", sale_price_paise: 190_00 });
  notebooks = await createProduct(db, biz, { name: "Notebooks pack", gst_rate: 0, hsn_code: "4820", sale_price_paise: 300_00 });
  pencils = await createProduct(db, biz, { name: "Pencils pack", gst_rate: 0, hsn_code: "9609", sale_price_paise: 60_00 });
  period = (await db.query<{ d: string }>(`select to_char(date_trunc('month', public.ist_today()), 'YYYY-MM-DD') as d`)).rows[0].d;
  expect(other.id).toBeTruthy();
}, 600_000);

describe("D28 composition turnover meter and switch", () => {
  it("counts the year's turnover before Sethly and warns near ₹1.5 crore", async () => {
    await expectError(rpc(cashier, "set_composition_opening", { p_business_id: biz.id, p_opening_paise: 1, p_kind: "goods" }), /not allowed/i);
    await rpc(owner, "set_composition_opening", { p_business_id: biz.id, p_opening_paise: 1_49_99_200_00, p_kind: "goods" });
    const s = await rpc(owner, "composition_status", { p_business_id: biz.id });
    expect(s).toMatchObject({ scheme: "composition", kind: "goods", rate: 1, opening_paise: 1_49_99_200_00, limit_paise: 1_50_00_000_00 });
    expect(Number(s.percent)).toBeGreaterThanOrEqual(99.99);
    expect(s.switch).toBeNull();
  });

  it("a bill of supply under composition takes the turnover past the limit", async () => {
    const bos = await asService(db, (x) => x.rpc<any>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(stationeryBill(false)) }));
    expect(bos.invoice_number).toMatch(/^BS/);
    const s = await rpc(owner, "composition_status", { p_business_id: biz.id });
    expect(Number(s.turnover_paise)).toBe(1_50_00_700_00);
    expect(Number(s.turnover_paise)).toBeGreaterThan(Number(s.limit_paise));
  });

  it("only the owner switches; the switch starts a new tax-invoice series and turns tax on", async () => {
    await expectError(rpc(cashier, "switch_to_regular", { p_business_id: biz.id, p_prefix: "INV" }), /only the owner/i);
    await expectError(rpc(owner, "switch_to_regular", { p_business_id: biz.id, p_prefix: "BS" }), /already exist/i);
    const r = await rpc(owner, "switch_to_regular", { p_business_id: biz.id, p_prefix: "INV" });
    expect(r.series).toEqual([expect.objectContaining({ prefix: "INV", old_prefix: "BS" })]);
    const b = (await db.query<any>(`select gst_scheme from public.businesses where id = $1`, [biz.id])).rows[0];
    expect(b.gst_scheme).toBe("regular");
    const series = (await db.query<any>(`select prefix, is_active from public.invoice_series where business_id = $1 and document_type = 'invoice' order by prefix`, [biz.id])).rows;
    expect(series).toEqual([{ prefix: "BS", is_active: false }, { prefix: "INV", is_active: true }]);
    await expectError(rpc(owner, "switch_to_regular", { p_business_id: biz.id, p_prefix: "INV" }), /not under the composition/i);

    // The next bill is a tax invoice numbered from 1 in the new series (the app picks the document type).
    const inv = await asService(db, (x) => x.rpc<any>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(stationeryBill(true)) }));
    expect(inv.invoice_number).toMatch(/^INV.*0*1$/);
    const row = (await db.query<any>(`select document_type, cgst_paise, sgst_paise, total_paise from public.sales_invoices where id = $1`, [inv.invoice_id])).rows[0];
    expect(row.document_type).toBe("tax_invoice");
    expect(Number(row.cgst_paise)).toBe(64_07);
    expect(Number(row.sgst_paise)).toBe(64_07);
    expect(Number(row.total_paise)).toBe(1500_00);
  });

  it("splits the month at the switch: CMP-08 before, GSTR-1 after", async () => {
    const s = await rpc(owner, "composition_status", { p_business_id: biz.id, p_period: period });
    expect(s.switch).toMatchObject({ invoice_prefix: "INV" });
    expect(s.switch.intimation_by).toBeTruthy();
    expect(s.period_part).toMatchObject({ invoices: 1, taxable_paise: 840_00, nil_paise: 660_00, tax_paise: 8_40 });
    expect(Number(s.quarter.tax_paise)).toBe(8_40);
    const pack = await rpc(owner, "gst_return_data", { p_business_id: biz.id, p_period: period, p_gstin: GSTIN_KA });
    expect(pack.counts.invoices).toBe(1);
    const changes = await asUser(db, owner, (x) => x.query(`select from_scheme, to_scheme, invoice_prefix from public.gst_scheme_changes`));
    expect(changes).toEqual([{ from_scheme: "composition", to_scheme: "regular", invoice_prefix: "INV" }]);
  });

  it("another business cannot see the meter or the scheme history", async () => {
    await expectError(rpc(outsider, "composition_status", { p_business_id: biz.id }), /not allowed/i);
    await expectError(rpc(outsider, "switch_to_regular", { p_business_id: biz.id, p_prefix: "X" }), /only the owner/i);
    const seen = await asUser(db, outsider, (x) => x.query(`select id from public.gst_scheme_changes`));
    expect(seen).toEqual([]);
  });
});
