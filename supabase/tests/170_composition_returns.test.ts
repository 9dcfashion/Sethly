import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { buildCmp08, type Cmp08Data } from "@/lib/gst/cmp08";
import { buildItc01, type Itc01Data } from "@/lib/gst/itc01";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// D28 wave 3: CMP-08 and ITC-01 worked out from the data (20261223060000_composition_returns.sql).
// Shree Ganesh Stationery, Mysuru (29), composition 1 %: Q3 taxable turnover ₹42,60,000 → CMP-08 ₹42,600;
// stock held at the switch carries ₹3,10,000 of GST, ₹37,800 of it on bills more than a year old → ITC-01 ₹2,72,200.
let db: Db;
let owner: string, cashier: string, accountant: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let calculator: string, pens: string, notebooks: string, pencils: string;
let vendor: string;
let infotechId: string;
let quarterStart: string;

const GSTIN_KA = "29AACCG1234E1Z5";

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function daysAgo(days: number): Promise<string> {
  return (await db.query<{ d: string }>(`select to_char(public.ist_today() - $1::integer, 'YYYY-MM-DD') as d`, [days])).rows[0].d;
}

function purchaseLine(productId: string, description: string, qty: number, taxable: number, rate: number) {
  const half = Math.round((taxable * rate) / 200);
  return {
    product_id: productId, description, hsn_code: "8470", quantity: String(qty), unit_code: "PCS",
    rate_paise: Math.round(taxable / qty), price_includes_tax: false, discount_paise: 0, taxable_paise: taxable,
    gst_rate: rate, cess_rate: 0, cgst_paise: half, sgst_paise: half, igst_paise: 0, cess_paise: 0, total_paise: taxable + 2 * half,
  };
}

async function buy(number: string, date: string, items: ReturnType<typeof purchaseLine>[]) {
  const sum = (k: keyof ReturnType<typeof purchaseLine>) => items.reduce((a, i) => a + Number(i[k]), 0);
  const billId = await asService(db, (s) =>
    s.rpc<string>("save_purchase_bill", {
      p_actor: owner,
      p: JSON.stringify({
        id: null, business_id: biz.id, outlet_id: biz.outletId, vendor_id: vendor, vendor_invoice_number: number,
        vendor_invoice_date: date, place_of_supply_state: "29", is_inter_state: false,
        subtotal_paise: sum("taxable_paise"), discount_paise: 0, taxable_paise: sum("taxable_paise"),
        cgst_paise: sum("cgst_paise"), sgst_paise: sum("sgst_paise"), igst_paise: 0, cess_paise: 0, round_off_paise: 0,
        total_paise: sum("total_paise"), attachment_paths: [], notes: null, items,
      }),
    }),
  );
  await rpc(owner, "post_purchase_bill", { p_bill_id: billId });
  return billId;
}

function sale(lines: PayloadLine[], chargeTax: boolean, extra: Record<string, unknown> = {}) {
  const p = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines, chargeTax, sellerState: "29", roundOff: true, ...extra });
  return asService(db, (x) => x.rpc<any>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) }));
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "cmp3-owner@test.dev");
  cashier = await createUser(db, "cmp3-cashier@test.dev");
  accountant = await createUser(db, "cmp3-accountant@test.dev");
  outsider = await createUser(db, "cmp3-outsider@test.dev");
  biz = await createBusiness(db, owner, { name: "Shree Ganesh Stationery", scheme: "composition", gstin: GSTIN_KA, stateCode: "29", prefix: "BS" });
  other = await createBusiness(db, outsider, { name: "Other Stationery", scheme: "composition", gstin: "29AACCO1234E1Z5", stateCode: "29", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, accountant, "manager");
  calculator = await createProduct(db, biz, { name: "Calculator", gst_rate: 18, hsn_code: "8470", sale_price_paise: 650_00 });
  pens = await createProduct(db, biz, { name: "Ball-pen box", gst_rate: 18, hsn_code: "9608", sale_price_paise: 190_00 });
  notebooks = await createProduct(db, biz, { name: "Notebooks pack", gst_rate: 0, hsn_code: "4820", sale_price_paise: 300_00, opening: 100 });
  pencils = await createProduct(db, biz, { name: "Pencils pack", gst_rate: 0, hsn_code: "9609", sale_price_paise: 60_00, opening: 100 });
  quarterStart = (await db.query<{ d: string }>(`select to_char(date_trunc('quarter', public.ist_today()), 'YYYY-MM-DD') as d`)).rows[0].d;

  vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name, gstin) values ($1, $2, 'Mysuru Office Supplies', '29AABCM1234E1Z5')`, [vendor, biz.id]);
  // Pen boxes bought more than a year ago: ₹37,800 of GST that can no longer be claimed.
  await buy("MOS-0912", await daysAgo(400), [purchaseLine(pens, "Ball-pen boxes", 1000, 2_10_000_00, 18)]);
  // 50 calculators two months ago (sold to Infotech first: first in, first out), 2,000 last month (₹2,72,200 GST).
  await buy("MOS-1388", await daysAgo(60), [purchaseLine(calculator, "Calculators", 50, 25_000_00, 18)]);
  await buy("MOS-1421", await daysAgo(30), [purchaseLine(calculator, "Calculators", 2000, 15_12_222_22, 18)]);
}, 600_000);

describe("D28 CMP-08 and ITC-01 from the data", () => {
  it("CMP-08 while under composition: bills of supply plus the quarter's sales before Sethly", async () => {
    await rpc(owner, "set_composition_opening", { p_business_id: biz.id, p_opening_paise: 1_49_66_700_00, p_kind: "goods" });
    // 14 Dec: Infotech, 50 calculators, bill of supply ₹32,500.
    const infotech = await sale([{ productId: calculator, unitPricePaise: 650_00, gstRate: 18, quantity: 50, hsnCode: "8470" }], false, {
      supplyType: "b2b", customer: { name: "Infotech Solutions Pvt Ltd", gstin: "29AACCI5555E1Z3" },
    });
    infotechId = infotech.invoice_id;
    expect(infotech.invoice_number).toMatch(/^BS/);

    let data = await rpc<Cmp08Data>(owner, "composition_cmp08_data", { p_business_id: biz.id, p_period: quarterStart });
    expect(data).toMatchObject({ quarter_from: quarterStart, switched: false, kind: "goods", rate: 1 });
    expect(data.bills).toMatchObject({ count: 1, taxable_paise: 32_500_00, exempt_paise: 0 });

    // Only the owner, the accountant or a purchase clerk types the figures; the cashier cannot.
    await expectError(rpc(cashier, "save_composition_quarter", { p_business_id: biz.id, p_quarter: quarterStart, p: JSON.stringify({ before_taxable_paise: 1 }) }), /not allowed/i);
    await expectError(rpc(owner, "save_composition_quarter", { p_business_id: biz.id, p_quarter: quarterStart, p: JSON.stringify({ before_taxable_paise: -5 }) }), /rupees/i);
    await rpc(owner, "save_composition_quarter", {
      p_business_id: biz.id, p_quarter: quarterStart, p: JSON.stringify({ before_taxable_paise: 42_27_500_00, before_exempt_paise: 9_80_000_00 }),
    });
    // A second save of other keys keeps the first ones.
    await rpc(accountant, "save_composition_quarter", { p_business_id: biz.id, p_quarter: quarterStart, p: JSON.stringify({ rcm_value_paise: 0 }) });
    data = await rpc<Cmp08Data>(owner, "composition_cmp08_data", { p_business_id: biz.id, p_period: quarterStart });
    expect(Number(data.inputs?.before_taxable_paise)).toBe(42_27_500_00);
    const c = buildCmp08(data, data.quarter_from);
    expect(c.outward.taxablePaise).toBe(42_60_000_00);
    expect(c.tax).toEqual({ igstPaise: 0, cgstPaise: 21_300_00, sgstPaise: 21_300_00, cessPaise: 0 });
    expect(c.rows[0].valuePaise).toBe(42_60_000_00 + 9_80_000_00);
  });

  it("ITC-01 preview while under composition: stock now, matched to the latest bills", async () => {
    const data = await rpc<Itc01Data>(owner, "composition_itc01_data", { p_business_id: biz.id });
    expect(data.switched).toBe(false);
    const itc = buildItc01(data);
    expect(itc.claim.cgstPaise + itc.claim.sgstPaise).toBe(2_72_200_00);
    expect(itc.old.cgstPaise + itc.old.sgstPaise).toBe(37_800_00);
  });

  it("after the switch: CMP-08 stops at the switch and ITC-01 is the stock held then", async () => {
    await rpc(owner, "switch_to_regular", { p_business_id: biz.id, p_prefix: "INV" });
    // 16 Dec 10:05: the crossing bill is the first tax invoice (sells 1 calculator and 1 pen box after the switch).
    const inv = await sale(
      [
        { productId: calculator, unitPricePaise: 650_00, gstRate: 18, hsnCode: "8470" },
        { productId: pens, unitPricePaise: 190_00, gstRate: 18, hsnCode: "9608" },
        { productId: notebooks, unitPricePaise: 300_00, gstRate: 0, quantity: 2, hsnCode: "4820" },
        { productId: pencils, unitPricePaise: 60_00, gstRate: 0, hsnCode: "9609" },
      ],
      true,
    );
    expect(inv.invoice_number).toMatch(/^INV/);

    const data = await rpc<Cmp08Data>(owner, "composition_cmp08_data", { p_business_id: biz.id, p_period: quarterStart });
    expect(data.switched).toBe(true);
    const today = (await db.query<{ d: string }>(`select to_char(public.ist_today(), 'YYYY-MM-DD') as d`)).rows[0].d;
    expect(data.until).toBe(today); // the Infotech bill was made the same day, before the switch
    expect(data.bills).toMatchObject({ count: 1, taxable_paise: 32_500_00 }); // the tax invoice is not in CMP-08
    const c = buildCmp08(data, data.quarter_from);
    expect(c.tax.cgstPaise + c.tax.sgstPaise).toBe(42_600_00);

    const status = await rpc(owner, "composition_status", { p_business_id: biz.id, p_period: today });
    expect(status.period_part.until).toBe(today);
    expect(status.period_part.until_at).toBeTruthy();

    const stock = await rpc<Itc01Data>(owner, "composition_itc01_data", { p_business_id: biz.id });
    expect(stock.switched).toBe(true);
    const calcLines = stock.lines.filter((l) => l.product_id === calculator);
    expect(calcLines).toEqual([expect.objectContaining({ invoice_number: "MOS-1421", quantity: 2000, cgst_paise: 1_36_100_00, sgst_paise: 1_36_100_00 })]);
    const itc = buildItc01(stock);
    expect(itc.paid.cgstPaise + itc.paid.sgstPaise).toBe(3_10_000_00);
    expect(itc.old.cgstPaise + itc.old.sgstPaise).toBe(37_800_00);
    expect(itc.claim).toEqual({ igstPaise: 0, cgstPaise: 1_36_100_00, sgstPaise: 1_36_100_00, cessPaise: 0 });
    expect(itc.byRate).toEqual([expect.objectContaining({ rate: 18, cgstPaise: 1_36_100_00, sgstPaise: 1_36_100_00 })]);
    expect(stock.uncovered).toEqual([]); // notebooks and pencils carry no GST
  });

  it("bills from before Sethly: typed lines, the one-year rule and capital goods less 5 points a quarter", async () => {
    await expectError(rpc(cashier, "save_itc01_line", { p_business_id: biz.id, p: JSON.stringify({}) }), /not allowed/i);
    const today = (await db.query<{ d: string }>(`select to_char(public.ist_today(), 'YYYY-MM-DD') as d`)).rows[0].d;
    await expectError(
      rpc(owner, "save_itc01_line", {
        p_business_id: biz.id,
        p: JSON.stringify({ invoice_number: "X1", invoice_date: today, description: "Late bill", taxable_paise: 100_00, gst_rate: 18, cgst_paise: 9_00, sgst_paise: 9_00 }),
      }),
      /day before the switch/i,
    );
    await expectError(
      rpc(owner, "save_itc01_line", {
        p_business_id: biz.id,
        p: JSON.stringify({ invoice_number: "X1", invoice_date: await daysAgo(10), description: "Both", taxable_paise: 100_00, gst_rate: 18, igst_paise: 18_00, cgst_paise: 9_00 }),
      }),
      /not both/i,
    );
    // A display rack bought 100 days before the switch: 2 quarters or part → 90 % of ₹9,000.
    const rack = await rpc<string>(owner, "save_itc01_line", {
      p_business_id: biz.id,
      p: JSON.stringify({
        kind: "capital", supplier_gstin: "29AABCR1234E1Z5", invoice_number: "rk-77", invoice_date: await daysAgo(100),
        description: "Display rack", taxable_paise: 50_000_00, gst_rate: 18, cgst_paise: 4_500_00, sgst_paise: 4_500_00,
      }),
    });
    const stock = await rpc<Itc01Data>(accountant, "composition_itc01_data", { p_business_id: biz.id });
    expect(stock.manual).toEqual([expect.objectContaining({ id: rack, invoice_number: "RK-77", kind: "capital" })]);
    const itc = buildItc01(stock);
    const line = itc.lines.find((l) => l.manualId === rack)!;
    expect(line.section).toBe("7b3");
    expect(line.quarters).toBe(2);
    expect(line.claim.cgstPaise + line.claim.sgstPaise).toBe(8_100_00);
    expect(itc.capitalCut.cgstPaise + itc.capitalCut.sgstPaise).toBe(900_00);
    expect(itc.claim.cgstPaise + itc.claim.sgstPaise).toBe(2_72_200_00 + 8_100_00);

    await rpc(owner, "delete_itc01_line", { p_line_id: rack });
    const after = await rpc<Itc01Data>(owner, "composition_itc01_data", { p_business_id: biz.id });
    expect(after.manual).toEqual([]);
  });

  it("the 14 Dec bill of supply cannot be re-issued after the switch (no tax invoice, no new series)", async () => {
    await expectError(
      rpc(owner, "reissue_sales_invoice", {
        p_invoice_id: infotechId,
        p: JSON.stringify({ client_uuid: randomUUID(), reason: "Wants a GST bill", buyer: { name: "Infotech Solutions Pvt Ltd (Mysuru)", gstin: "29AACCI5555E1Z3" } }),
      }),
      /made under the composition scheme/i,
    );
    const row = (await db.query<any>(`select status, document_type from public.sales_invoices where id = $1`, [infotechId])).rows[0];
    expect(row).toEqual({ status: "posted", document_type: "bill_of_supply" });
  });

  it("another business sees and changes nothing", async () => {
    await expectError(rpc(outsider, "composition_cmp08_data", { p_business_id: biz.id, p_period: quarterStart }), /not allowed/i);
    await expectError(rpc(outsider, "composition_itc01_data", { p_business_id: biz.id }), /not allowed/i);
    await expectError(rpc(outsider, "save_composition_quarter", { p_business_id: biz.id, p_quarter: quarterStart, p: JSON.stringify({ before_taxable_paise: 1 }) }), /not allowed/i);
    await expectError(rpc(outsider, "save_itc01_line", { p_business_id: biz.id, p: JSON.stringify({}) }), /not allowed/i);
    expect(await asUser(db, outsider, (x) => x.query(`select * from public.composition_quarter_inputs`))).toEqual([]);
    expect(await asUser(db, outsider, (x) => x.query(`select * from public.composition_itc01_lines`))).toEqual([]);
    // The cashier cannot read the stock claim (no purchases or reports permission).
    await expectError(rpc(cashier, "composition_itc01_data", { p_business_id: biz.id }), /not allowed/i);
    await expectError(asUser(db, owner, (x) => x.query(`insert into public.composition_itc01_lines (business_id, invoice_number, invoice_date, description, taxable_paise) values ($1, 'A', current_date, 'x', 1)`, [biz.id])), /permission denied/i);
    // The other business's own quarter is untouched and empty.
    const theirs = await rpc<Cmp08Data>(outsider, "composition_cmp08_data", { p_business_id: other.id, p_period: quarterStart });
    expect(theirs.bills).toMatchObject({ count: 0 });
    expect(theirs.inputs).toBeNull();
  });
});
