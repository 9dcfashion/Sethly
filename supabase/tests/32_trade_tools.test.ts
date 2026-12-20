import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import {
  addMember,
  asAnon,
  asService,
  asUser,
  createBusiness,
  createDb,
  createProduct,
  createUser,
  expectError,
  stockOf,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload, type PayloadOptions } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

let db: Db;
let owner: string, manager: string, cashier: string, stranger: string;
let biz: TestBusiness, other: TestBusiness;
let tv: string, mount: string;

type Extra = {
  serials?: Record<number, string[]>;
  margin?: Record<number, { serial_id: string; role: string }>;
  details?: Record<number, Record<string, unknown>>;
};

/** Builds the payload like the app server and posts it through the trade wrapper. */
async function postTrade(actor: string, opts: Omit<PayloadOptions, "businessId" | "outletId">, extra: Extra = {}, b: TestBusiness = biz) {
  const payload: any = buildInvoicePayload({ businessId: b.id, outletId: b.outletId, ...opts });
  payload.items = payload.items.map((item: any, i: number) => ({
    ...item,
    ...(extra.serials?.[i] ? { serials: extra.serials[i] } : {}),
    ...(extra.margin?.[i] ? { margin: extra.margin[i] } : {}),
  }));
  payload.payments = payload.payments.map((p: any, i: number) => (extra.details?.[i] ? { ...p, details: extra.details[i] } : p));
  const result = await asService(db, (s) => s.rpc("post_sales_invoice_trade", { p_actor: actor, p: JSON.stringify(payload) }));
  return { ...result, payload } as { invoice_id: string; invoice_number: string; warnings: any[]; trade_ins: any[]; payload: any };
}

async function invoice(id: string) {
  return asService(db, (s) => s.one<any>(`select * from public.sales_invoices where id = $1`, [id]));
}

async function serial(serialText: string, productId: string) {
  return asService(db, (s) =>
    s.one<any>(`select * from public.product_serials where business_id = $1 and product_id = $2 and serial = $3`, [biz.id, productId, serialText]),
  );
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "bedi@digitalpoint.in", "Mr Bedi");
  manager = await createUser(db, "harjit@digitalpoint.in", "Harjit");
  cashier = await createUser(db, "gurpreet@digitalpoint.in", "Gurpreet");
  stranger = await createUser(db, "owner@other.in", "Other owner");
  biz = await createBusiness(db, owner, { name: "Digital Point" });
  other = await createBusiness(db, stranger, { name: "Other Shop", prefix: "B" });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  await db.query(`update public.businesses set onboarding_completed_at = now(), round_off_enabled = true where id = $1`, [biz.id]);

  tv = await createProduct(db, biz, { name: 'LED TV 55" X55', hsn_code: "852872", gst_rate: 18, sale_price_paise: 47_990_00 });
  await db.query(`update public.products set track_serials = true, warranty_months = 12, mrp_paise = 5499000 where id = $1`, [tv]);
  mount = await createProduct(db, biz, { name: "Wall-mount installation", hsn_code: "998729", gst_rate: 18, sale_price_paise: 1_180_00, track_inventory: false });
});

describe("serial numbers", () => {
  it("records pieces as they come in (scanned in bulk), once each", async () => {
    const r = await asUser(db, owner, (s) =>
      s.rpc("register_serials", {
        p: JSON.stringify({ product_id: tv, outlet_id: biz.outletId, serials: ["tv55-a1001", " TV55-A1002 "], add_stock: true }),
      }),
    );
    expect(r.added).toBe(2);
    expect(await stockOf(db, tv, biz.outletId)).toBe(2);
    const again = await asUser(db, owner, (s) =>
      s.rpc("register_serials", { p: JSON.stringify({ product_id: tv, outlet_id: biz.outletId, serials: ["TV55-A1001"], add_stock: true }) }),
    );
    expect(again.added).toBe(0);
    expect(again.already_recorded).toEqual(["TV55-A1001"]);
    expect(await stockOf(db, tv, biz.outletId)).toBe(2);
    await expectError(
      asUser(db, owner, (s) => s.rpc("register_serials", { p: JSON.stringify({ product_id: tv, outlet_id: biz.outletId, serials: ["X1", "x1"] }) })),
      /Scanned twice: X1/,
    );
    await expectError(
      asUser(db, owner, (s) => s.rpc("register_serials", { p: JSON.stringify({ product_id: mount, outlet_id: biz.outletId, serials: ["Z1"] }) })),
      /Turn on serial numbers/,
    );
    // A cashier cannot receive stock; another business cannot touch our product.
    await expectError(
      asUser(db, cashier, (s) => s.rpc("register_serials", { p: JSON.stringify({ product_id: tv, outlet_id: biz.outletId, serials: ["Q1"] }) })),
      /Not allowed/,
    );
    await expectError(
      asUser(db, stranger, (s) => s.rpc("register_serials", { p: JSON.stringify({ product_id: tv, outlet_id: other.outletId, serials: ["Q1"] }) })),
      /Not allowed/,
    );
  });
});

describe("D11: TV with an old-TV exchange and a bank offer, a dead panel swapped, the used TV resold on margin", () => {
  let saleId: string;
  let usedSerialId: string;
  let warranty: unknown;

  it("keeps GST on the full price: exchange and bank offer are payments, not discounts", async () => {
    const sale = await postTrade(
      cashier,
      {
        customer: { name: "Mr Sidhu", phone: "+919815012345" },
        lines: [
          { productId: tv, description: 'LED TV 55" X55', unitPricePaise: 47_990_00, gstRate: 18, hsnCode: "852872" },
          { productId: mount, description: "Wall-mount installation", unitPricePaise: 1_180_00, gstRate: 18, hsnCode: "998729" },
        ],
        payments: [
          { mode: "exchange", amount_paise: 6_000_00, reference: 'Old 32" LED TV' },
          { mode: "bank_offer", amount_paise: 3_000_00, reference: "HDFC Bank instant discount" },
          { mode: "card", amount_paise: 40_170_00, reference: "1234" },
        ],
      },
      {
        serials: { 0: ["tv55-a1001"] },
        details: {
          0: { description: 'Old 32" LED TV (Samsung)', hsn_code: "8528", gst_rate: 18, seller_id_proof: "Aadhaar xxxx 4411" },
          1: { partner_name: "HDFC Bank", reference: "10% instant discount" },
        },
      },
    );
    saleId = sale.invoice_id;
    const inv = await invoice(saleId);
    expect(Number(inv.taxable_paise)).toBe(41_669_50);
    // GST 18 % on the full price: CGST = SGST = ₹3,750.25 as in the case; each half is backed out of the
    // inclusive price per line, so taxable is ₹41,669.50 (case ₹41,669.49, within its 1-2 paise rule).
    expect(Number(inv.cgst_paise) + Number(inv.sgst_paise)).toBe(7_500_50);
    expect(Number(inv.cgst_paise)).toBe(Number(inv.sgst_paise));
    expect(Number(inv.total_paise)).toBe(49_170_00);
    expect(Number(inv.discount_paise)).toBe(0);
    expect(sale.warnings).toEqual([]);
    expect(sale.trade_ins[0].voucher_number).toMatch(/^EX\/\d{4}\/00001$/);

    // The piece is sold, with a warranty; stock 2 -> 1.
    const a1001 = await serial("TV55-A1001", tv);
    expect(a1001.status).toBe("sold");
    expect(a1001.sold_invoice_id).toBe(saleId);
    expect(a1001.warranty_until).not.toBeNull();
    warranty = a1001.warranty_until;
    expect(await stockOf(db, tv, biz.outletId)).toBe(1);

    // The old TV is in stock as a second-hand piece at ₹6,000 (purchase voucher, no GST).
    const t = await asService(db, (s) => s.one<any>(`select * from public.trade_ins where invoice_id = $1`, [saleId]));
    expect(Number(t.value_paise)).toBe(6_000_00);
    expect(t.seller_name).toBe("Mr Sidhu");
    const used = await asService(db, (s) => s.one<any>(`select * from public.product_serials where id = $1`, [t.serial_id]));
    usedSerialId = used.id;
    expect(used).toMatchObject({ condition: "used", status: "in_stock", source: "trade_in", hsn_code: "8528" });
    expect(Number(used.cost_paise)).toBe(6_000_00);
    expect(await stockOf(db, t.product_id, biz.outletId)).toBe(1);

    // The bank owes ₹3,000 until it settles.
    const due = await asService(db, (s) =>
      s.one<any>(`select d.*, p.name from public.partner_dues d join public.finance_partners p on p.id = d.partner_id where d.invoice_id = $1`, [saleId]),
    );
    expect(due).toMatchObject({ kind: "bank_offer", status: "open", name: "HDFC Bank" });
    expect(Number(due.amount_paise)).toBe(3_000_00);
    expect(Number(due.customer_paid_paise)).toBe(40_170_00);
  });

  it("never sells the same serial twice, and refuses a serial count that does not match", async () => {
    await expectError(
      postTrade(cashier, { lines: [{ productId: tv, unitPricePaise: 47_990_00, hsnCode: "852872" }] }, { serials: { 0: ["TV55-A1001"] } }),
      /TV55-A1001.*already sold/,
    );
    await expectError(
      postTrade(cashier, { lines: [{ productId: tv, quantity: 2, unitPricePaise: 47_990_00, hsnCode: "852872" }] }, { serials: { 0: ["TV55-A1002"] } }),
      /one serial number for each piece/,
    );
  });

  it("takes exchange / finance payments only through the trade wrapper", async () => {
    const payload = buildInvoicePayload({
      businessId: biz.id,
      outletId: biz.outletId,
      lines: [{ productId: mount, unitPricePaise: 1_180_00, hsnCode: "998729" }],
      payments: [{ mode: "exchange", amount_paise: 1_180_00 }],
    });
    await expectError(
      asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: cashier, p: JSON.stringify(payload) })),
      /must be taken on the billing screen/,
    );
    await expectError(
      postTrade(cashier, { lines: [{ productId: mount, unitPricePaise: 1_180_00, hsnCode: "998729" }], payments: [{ mode: "exchange", amount_paise: 1_180_00 }] }),
      /Describe the old item/,
    );
  });

  it("swaps the dead panel by serial: no new sale, no credit note, the faulty piece cannot be sold", async () => {
    const before = await asService(db, (s) => s.one<any>(`select count(*)::int as n from public.sales_invoices where business_id = $1`, [biz.id]));
    const item = await asService(db, (s) => s.one<any>(`select id from public.sales_invoice_items where invoice_id = $1 and line_no = 1`, [saleId]));
    const req = { client_uuid: randomUUID(), invoice_item_id: item.id, old_serial: "tv55-a1001", new_serial: "TV55-A1002", reason: "Vertical line on the panel (DOA)" };
    // A cashier cannot swap.
    await expectError(asUser(db, cashier, (s) => s.rpc("replace_sale_serial", { p: JSON.stringify(req) })), /not allowed to swap/);
    const r = await asUser(db, manager, (s) => s.rpc("replace_sale_serial", { p: JSON.stringify(req) }));
    expect(r.number).toMatch(/^RP\/\d{4}\/00001$/);
    const retry = await asUser(db, manager, (s) => s.rpc("replace_sale_serial", { p: JSON.stringify(req) }));
    expect(retry).toMatchObject({ replacement_id: r.replacement_id, duplicate: true });

    const a1001 = await serial("TV55-A1001", tv);
    const a1002 = await serial("TV55-A1002", tv);
    expect(a1001.status).toBe("defective");
    expect(a1002).toMatchObject({ status: "sold", sold_invoice_id: saleId });
    expect(String(a1002.warranty_until)).toBe(String(warranty));
    // Sellable stock: A1002 left, A1001 is kept apart.
    expect(await stockOf(db, tv, biz.outletId)).toBe(0);
    const after = await asService(db, (s) => s.one<any>(`select count(*)::int as n from public.sales_invoices where business_id = $1`, [biz.id]));
    expect(after.n).toBe(before.n);
    const notes = await asService(db, (s) => s.one<any>(`select count(*)::int as n from public.credit_notes where invoice_id = $1`, [saleId]));
    expect(notes.n).toBe(0);
    const lines = await asService(db, (s) =>
      s.query<any>(`select serial, state, replaces_id from public.sales_item_serials where invoice_id = $1 order by created_at`, [saleId]),
    );
    expect(lines.map((l) => [l.serial, l.state])).toEqual([
      ["TV55-A1001", "replaced"],
      ["TV55-A1002", "sold"],
    ]);
    expect(lines[1].replaces_id).not.toBeNull();
    // The faulty piece cannot be sold.
    await expectError(
      postTrade(cashier, { lines: [{ productId: tv, unitPricePaise: 47_990_00, hsnCode: "852872" }] }, { serials: { 0: ["TV55-A1001"] } }),
      /marked defective/,
    );
    // Sent back to the brand: gone, stock unchanged.
    await asUser(db, manager, (s) => s.rpc("set_serial_status", { p: JSON.stringify({ serial_id: a1001.id, status: "gone", note: "Sent to brand" }) }));
    expect((await serial("TV55-A1001", tv)).status).toBe("gone");
    expect(await stockOf(db, tv, biz.outletId)).toBe(0);
  });

  it("marks the bank offer received", async () => {
    const due = await asService(db, (s) => s.one<any>(`select id from public.partner_dues where invoice_id = $1`, [saleId]));
    await expectError(asUser(db, cashier, (s) => s.rpc("settle_partner_due", { p: JSON.stringify({ due_id: due.id, received_paise: 3_000_00 }) })), /Not allowed/);
    await asUser(db, manager, (s) => s.rpc("settle_partner_due", { p: JSON.stringify({ due_id: due.id, received_paise: 3_000_00, reference: "UTR778" }) }));
    const after = await asService(db, (s) => s.one<any>(`select * from public.partner_dues where id = $1`, [due.id]));
    expect(after.status).toBe("received");
    expect(Number(after.charges_paise)).toBe(0);
  });

  it("resells the used TV under the margin scheme: GST only on the ₹500 margin", async () => {
    // Margin and other goods never share a bill.
    await expectError(
      postTrade(
        cashier,
        {
          lines: [
            { description: 'Used 32" LED TV', unitPricePaise: 6_000_00, gstRate: 0, hsnCode: "8528" },
            { productId: mount, unitPricePaise: 1_180_00, hsnCode: "998729" },
          ],
        },
        { margin: { 0: { serial_id: usedSerialId, role: "cost" } } },
      ),
      /bill of their own/,
    );
    // The purchase value must be the recorded one.
    await expectError(
      postTrade(
        cashier,
        {
          lines: [
            { description: 'Used 32" LED TV', unitPricePaise: 5_000_00, gstRate: 0, hsnCode: "8528" },
            { description: 'Margin on used 32" LED TV', unitPricePaise: 1_500_00, gstRate: 18, hsnCode: "8528" },
          ],
        },
        { margin: { 0: { serial_id: usedSerialId, role: "cost" }, 1: { serial_id: usedSerialId, role: "margin" } } },
      ),
      /purchase value/,
    );

    const sale = await postTrade(
      cashier,
      {
        customer: { name: "Refurb House" },
        lines: [
          { description: 'Used 32" LED TV (second-hand, margin scheme)', unitPricePaise: 6_000_00, gstRate: 0, hsnCode: "8528" },
          { description: 'Margin on used 32" LED TV', unitPricePaise: 500_00, gstRate: 18, hsnCode: "8528" },
        ],
        payments: [{ mode: "cash", amount_paise: 6_500_00 }],
      },
      { margin: { 0: { serial_id: usedSerialId, role: "cost" }, 1: { serial_id: usedSerialId, role: "margin" } } },
    );
    const inv = await invoice(sale.invoice_id);
    expect(Number(inv.total_paise)).toBe(6_500_00);
    // 18 % inside the ₹500 margin: CGST = SGST = ₹38.14 backed out of it, taxable ₹423.72.
    expect(Number(inv.cgst_paise) + Number(inv.sgst_paise)).toBe(76_28);
    const m = await asService(db, (s) => s.one<any>(`select * from public.margin_sales where invoice_id = $1`, [sale.invoice_id]));
    expect([m.purchase_paise, m.sale_paise, m.margin_paise, m.taxable_paise, m.tax_paise].map(Number)).toEqual([6_000_00, 6_500_00, 500_00, 423_72, 76_28]);
    const used = await asService(db, (s) => s.one<any>(`select * from public.product_serials where id = $1`, [usedSerialId]));
    expect(used.status).toBe("sold");
    expect(await stockOf(db, used.product_id, biz.outletId)).toBe(0);
    // The register for GST returns lists it.
    const reg = await asUser(db, owner, (s) => s.query<any>(`select * from public.margin_scheme_register where invoice_id = $1`, [sale.invoice_id]));
    expect(reg).toHaveLength(1);

    // A return puts the piece back in stock.
    const items = await asService(db, (s) => s.query<any>(`select id, quantity from public.sales_invoice_items where invoice_id = $1`, [sale.invoice_id]));
    await asUser(db, owner, (s) =>
      s.rpc("create_credit_note", {
        p_invoice_id: sale.invoice_id,
        p_items: JSON.stringify(items.map((i) => ({ invoice_item_id: i.id, quantity: 1 }))),
        p_reason: "Refurbisher returned it",
        p_restock: true,
        p_refund_mode: "cash",
      }),
    );
    expect((await asService(db, (s) => s.one<any>(`select status from public.product_serials where id = $1`, [usedSerialId]))).status).toBe("in_stock");
    expect(await stockOf(db, used.product_id, biz.outletId)).toBe(1);
  });

  it("charges no GST when a used piece sells below what was paid", async () => {
    const sale = await postTrade(
      cashier,
      { lines: [{ description: 'Used 32" LED TV', unitPricePaise: 5_500_00, gstRate: 0, hsnCode: "8528" }], payments: [{ mode: "upi", amount_paise: 5_500_00 }] },
      { margin: { 0: { serial_id: usedSerialId, role: "cost" } } },
    );
    const inv = await invoice(sale.invoice_id);
    expect(Number(inv.total_paise)).toBe(5_500_00);
    expect(Number(inv.cgst_paise) + Number(inv.sgst_paise)).toBe(0);
    const m = await asService(db, (s) => s.one<any>(`select * from public.margin_sales where invoice_id = $1`, [sale.invoice_id]));
    expect(Number(m.margin_paise)).toBe(0);
  });
});

describe("finance (EMI) with a subvention", () => {
  it("keeps the bill at full price; the finance company's shortfall is the shop's cost", async () => {
    const phone = await createProduct(db, biz, { name: "Phone Z9", hsn_code: "851713", gst_rate: 18, sale_price_paise: 24_999_00, opening: 3 });
    const sale = await postTrade(
      cashier,
      {
        customer: { name: "Customer A", phone: "+919000000001" },
        lines: [{ productId: phone, unitPricePaise: 24_999_00, hsnCode: "851713" }],
        payments: [
          { mode: "exchange", amount_paise: 6_000_00, reference: "Old phone" },
          { mode: "finance", amount_paise: 15_000_00, reference: "Bajaj Finserv LN-4471" },
          { mode: "upi", amount_paise: 3_999_00 },
        ],
      },
      { details: { 0: { description: "Old phone Redmi 9", serial: "356789012345678" }, 1: { partner_name: "Bajaj Finserv", reference: "LN-4471" } } },
    );
    const inv = await invoice(sale.invoice_id);
    expect(Number(inv.taxable_paise)).toBe(21_185_60);
    expect(Number(inv.total_paise)).toBe(24_999_00);
    expect((await asService(db, (s) => s.one<any>(`select serial from public.product_serials where id = (select serial_id from public.trade_ins where invoice_id = $1)`, [sale.invoice_id]))).serial).toBe("356789012345678");
    const due = await asService(db, (s) => s.one<any>(`select * from public.partner_dues where invoice_id = $1`, [sale.invoice_id]));
    expect(due).toMatchObject({ kind: "finance", reference: "LN-4471" });
    expect(Number(due.customer_paid_paise)).toBe(3_999_00);
    await expectError(asUser(db, owner, (s) => s.rpc("settle_partner_due", { p: JSON.stringify({ due_id: due.id, received_paise: 16_000_00 }) })), /up to the amount due/);
    await asUser(db, owner, (s) => s.rpc("settle_partner_due", { p: JSON.stringify({ due_id: due.id, received_paise: 14_100_00 }) }));
    const after = await asService(db, (s) => s.one<any>(`select * from public.partner_dues where id = $1`, [due.id]));
    expect([after.status, Number(after.received_paise), Number(after.charges_paise)]).toEqual(["received", 14_100_00, 900_00]);
    // The same finance company is reused by name.
    const partners = await asService(db, (s) => s.query<any>(`select name from public.finance_partners where business_id = $1 and kind = 'finance'`, [biz.id]));
    expect(partners.map((p) => p.name)).toEqual(["Bajaj Finserv"]);
  });
});

describe("gift vouchers", () => {
  let codes: string[];
  let speaker: string;

  it("sells vouchers with no GST and no tax invoice", async () => {
    const before = await asService(db, (s) => s.one<any>(`select count(*)::int as n from public.sales_invoices where business_id = $1`, [biz.id]));
    const req = { client_uuid: randomUUID(), outlet_id: biz.outletId, quantity: 20, value_paise: 1_000_00, mode: "bank_transfer", reference: "NEFT 991", customer: { name: "Acme Pvt Ltd", gstin: "29AAACA1234A1Z5" } };
    const r = await asUser(db, cashier, (s) => s.rpc("sell_gift_vouchers", { p: JSON.stringify(req) }));
    expect(r.receipt_number).toMatch(/^GV\/\d{4}\/00001$/);
    const retry = await asUser(db, cashier, (s) => s.rpc("sell_gift_vouchers", { p: JSON.stringify(req) }));
    expect(retry).toMatchObject({ sale_id: r.sale_id, duplicate: true });
    const vouchers = await asService(db, (s) => s.query<any>(`select code, balance_paise from public.gift_vouchers where sale_id = $1`, [r.sale_id]));
    expect(vouchers).toHaveLength(20);
    expect(new Set(vouchers.map((v) => v.code)).size).toBe(20);
    expect(vouchers.every((v) => /^[0-9A-F]{12}$/.test(v.code) && Number(v.balance_paise) === 1_000_00)).toBe(true);
    codes = vouchers.map((v) => v.code);
    const after = await asService(db, (s) => s.one<any>(`select count(*)::int as n from public.sales_invoices where business_id = $1`, [biz.id]));
    expect(after.n).toBe(before.n);
    const money = await asUser(db, owner, (s) => s.one<any>(`select amount_paise from public.gift_voucher_money_movements where sale_id = $1`, [r.sale_id]));
    expect(Number(money.amount_paise)).toBe(20_000_00);
  });

  it("redeems a voucher as part payment: GST stays on the full price of the speaker", async () => {
    speaker = await createProduct(db, biz, { name: "Bluetooth speaker", hsn_code: "851822", gst_rate: 18, sale_price_paise: 1_350_00, opening: 5 });
    const typed = `${codes[0].slice(0, 4).toLowerCase()}-${codes[0].slice(4, 8)} ${codes[0].slice(8)}`;
    const sale = await postTrade(cashier, {
      lines: [{ productId: speaker, unitPricePaise: 1_350_00, hsnCode: "851822" }],
      payments: [
        { mode: "voucher", amount_paise: 1_000_00, reference: typed },
        { mode: "upi", amount_paise: 350_00 },
      ],
    });
    const inv = await invoice(sale.invoice_id);
    expect(Number(inv.taxable_paise)).toBe(1_144_06);
    expect(Number(inv.total_paise)).toBe(1_350_00);
    const v = await asService(db, (s) => s.one<any>(`select balance_paise from public.gift_vouchers where business_id = $1 and code = $2`, [biz.id, codes[0]]));
    expect(Number(v.balance_paise)).toBe(0);
    // Used up: cannot be used again.
    await expectError(
      postTrade(cashier, { lines: [{ productId: speaker, unitPricePaise: 1_350_00, hsnCode: "851822" }], payments: [{ mode: "voucher", amount_paise: 1_350_00, reference: codes[0] }] }),
      /has only 0.00 left/,
    );
  });

  it("keeps the balance after a partial use, refuses expired and unknown vouchers, and gives it back when the bill is cancelled", async () => {
    const sale = await postTrade(cashier, {
      lines: [{ productId: speaker, unitPricePaise: 1_350_00, hsnCode: "851822" }],
      payments: [
        { mode: "voucher", amount_paise: 600_00, reference: codes[1] },
        { mode: "cash", amount_paise: 750_00 },
      ],
    });
    const balance = async (code: string) =>
      Number((await asService(db, (s) => s.one<any>(`select balance_paise from public.gift_vouchers where business_id = $1 and code = $2`, [biz.id, code]))).balance_paise);
    expect(await balance(codes[1])).toBe(400_00);
    await asUser(db, owner, (s) => s.rpc("cancel_sales_invoice", { p_invoice_id: sale.invoice_id, p_reason: "Wrong item" }));
    expect(await balance(codes[1])).toBe(1_000_00);

    await db.query(`update public.gift_vouchers set expires_on = current_date - 1 where business_id = $1 and code = $2`, [biz.id, codes[2]]);
    await expectError(
      postTrade(cashier, { lines: [{ productId: speaker, unitPricePaise: 1_350_00, hsnCode: "851822" }], payments: [{ mode: "voucher", amount_paise: 1_000_00, reference: codes[2] }, { mode: "cash", amount_paise: 350_00 }] }),
      /expired on/,
    );
    await expectError(
      postTrade(cashier, { lines: [{ productId: speaker, unitPricePaise: 1_350_00, hsnCode: "851822" }], payments: [{ mode: "voucher", amount_paise: 1_000_00, reference: "FFFF-FFFF-FFFF" }, { mode: "cash", amount_paise: 350_00 }] }),
      /was not found/,
    );
    // Another business's code is unknown here.
    await expectError(
      postTrade(stranger, { lines: [{ description: "Thing", unitPricePaise: 1_000_00, hsnCode: "851822" }], payments: [{ mode: "voucher", amount_paise: 1_000_00, reference: codes[3] }] }, {}, other),
      /was not found/,
    );
    // An unused voucher can be cancelled by a manager, a used one cannot.
    const v3 = await asService(db, (s) => s.one<any>(`select id from public.gift_vouchers where business_id = $1 and code = $2`, [biz.id, codes[3]]));
    await expectError(asUser(db, cashier, (s) => s.rpc("cancel_gift_voucher", { p_voucher_id: v3.id, p_reason: "Refunded" })), /Not allowed/);
    await asUser(db, manager, (s) => s.rpc("cancel_gift_voucher", { p_voucher_id: v3.id, p_reason: "Refunded" }));
    const v0 = await asService(db, (s) => s.one<any>(`select id from public.gift_vouchers where business_id = $1 and code = $2`, [biz.id, codes[0]]));
    await expectError(asUser(db, manager, (s) => s.rpc("cancel_gift_voucher", { p_voucher_id: v0.id, p_reason: "Refunded" })), /has been used/);
  });
});

describe("kits / hampers", () => {
  let hamper: string, choc: string, almonds: string, perfume: string, basket: string;

  it("taxes a hamper at its highest component rate and takes the components out of stock", async () => {
    choc = await createProduct(db, biz, { name: "Chocolate box 250 g", hsn_code: "1806", gst_rate: 5, sale_price_paise: 450_00, opening: 50 });
    almonds = await createProduct(db, biz, { name: "Almonds 200 g", hsn_code: "0802", gst_rate: 5, sale_price_paise: 550_00, opening: 50 });
    perfume = await createProduct(db, biz, { name: "Perfume 100 ml", hsn_code: "3303", gst_rate: 18, sale_price_paise: 800_00, opening: 34 });
    basket = await createProduct(db, biz, { name: "Gift basket", hsn_code: "4602", gst_rate: 5, sale_price_paise: 0, opening: 50 });
    hamper = await createProduct(db, biz, { name: "Diwali hamper", hsn_code: "1806", gst_rate: 5, sale_price_paise: 1_800_00, price_includes_tax: false });

    await db.query(`update public.businesses set allow_negative_stock = false where id = $1`, [biz.id]);
    await expectError(asUser(db, cashier, (s) => s.rpc("save_kit", { p_kit_id: hamper, p_items: "[]" })), /Not allowed/);
    const r = await asUser(db, owner, (s) =>
      s.rpc("save_kit", {
        p_kit_id: hamper,
        p_items: JSON.stringify([choc, almonds, perfume, basket].map((id) => ({ component_id: id, quantity: 1 }))),
      }),
    );
    expect(r).toMatchObject({ is_kit: true, hsn_code: "3303" });
    expect(Number(r.gst_rate)).toBe(18);
    const kit = await asService(db, (s) => s.one<any>(`select is_kit, track_inventory, gst_rate from public.products where id = $1`, [hamper]));
    expect(kit.track_inventory).toBe(false);
    const avail = await asUser(db, owner, (s) => s.one<any>(`select public.kit_availability($1, $2) as n`, [hamper, biz.outletId]));
    expect(Number(avail.n)).toBe(34);

    // 40 hampers need 40 perfumes: only 34 in stock.
    await expectError(
      postTrade(owner, { lines: [{ productId: hamper, quantity: 40, unitPricePaise: 1_800_00, priceIncludesTax: false, gstRate: 18, hsnCode: "3303" }] }),
      /Not enough "Perfume 100 ml" in stock to make 40 x "Diwali hamper"/,
    );

    // Two hampers to a Karnataka company: IGST 18 % on the whole price.
    const sale = await postTrade(owner, {
      supplyType: "b2b",
      placeOfSupply: "29",
      customer: { name: "Acme Pvt Ltd", gstin: "29AAACA1234A1Z5" },
      lines: [{ productId: hamper, quantity: 2, unitPricePaise: 1_800_00, priceIncludesTax: false, gstRate: 18, hsnCode: "3303" }],
    });
    const inv = await invoice(sale.invoice_id);
    expect([Number(inv.taxable_paise), Number(inv.igst_paise), Number(inv.cgst_paise)]).toEqual([3_600_00, 648_00, 0]);
    expect(await stockOf(db, perfume, biz.outletId)).toBe(32);
    expect(await stockOf(db, choc, biz.outletId)).toBe(48);
    const snap = await asService(db, (s) => s.one<any>(`select * from public.kit_sale_lines where invoice_id = $1`, [sale.invoice_id]));
    expect(snap.highest_name).toBe("Perfume 100 ml");
    expect(snap.components).toHaveLength(4);

    // A return into stock gives the components back; a cancelled bill too.
    const item = await asService(db, (s) => s.one<any>(`select id from public.sales_invoice_items where invoice_id = $1`, [sale.invoice_id]));
    await asUser(db, owner, (s) =>
      s.rpc("create_credit_note", { p_invoice_id: sale.invoice_id, p_items: JSON.stringify([{ invoice_item_id: item.id, quantity: 1 }]), p_reason: "One hamper back", p_restock: true, p_refund_mode: "cash" }),
    );
    expect(await stockOf(db, perfume, biz.outletId)).toBe(33);
    const sale2 = await postTrade(owner, { lines: [{ productId: hamper, quantity: 1, unitPricePaise: 1_800_00, priceIncludesTax: false, gstRate: 18, hsnCode: "3303" }] });
    expect(await stockOf(db, perfume, biz.outletId)).toBe(32);
    await asUser(db, owner, (s) => s.rpc("cancel_sales_invoice", { p_invoice_id: sale2.invoice_id, p_reason: "Mistake" }));
    expect(await stockOf(db, perfume, biz.outletId)).toBe(33);
  });

  it("follows a component's rate change", async () => {
    await db.query(`update public.products set gst_rate = 40 where id = $1`, [basket]);
    expect(Number((await asService(db, (s) => s.one<any>(`select gst_rate from public.products where id = $1`, [hamper]))).gst_rate)).toBe(40);
    await db.query(`update public.products set gst_rate = 5 where id = $1`, [basket]);
    // Editing the kit's own rate does not stick: it is the components' highest.
    await db.query(`update public.products set gst_rate = 5 where id = $1`, [hamper]);
    expect(Number((await asService(db, (s) => s.one<any>(`select gst_rate from public.products where id = $1`, [hamper]))).gst_rate)).toBe(18);
  });
});

describe("cancelling a bill with serials, an exchange and a finance part", () => {
  it("puts the piece back, gives the old item back and drops the finance due", async () => {
    const phone = await createProduct(db, biz, { name: "Phone Q1", hsn_code: "851713", gst_rate: 18, sale_price_paise: 10_000_00 });
    await db.query(`update public.products set track_serials = true where id = $1`, [phone]);
    await asUser(db, owner, (s) => s.rpc("register_serials", { p: JSON.stringify({ product_id: phone, outlet_id: biz.outletId, serials: ["Q1-0001"], add_stock: true }) }));
    const sale = await postTrade(
      cashier,
      {
        lines: [{ productId: phone, unitPricePaise: 10_000_00, hsnCode: "851713" }],
        payments: [
          { mode: "exchange", amount_paise: 2_000_00, reference: "Old phone" },
          { mode: "finance", amount_paise: 5_000_00, reference: "HDB" },
          { mode: "cash", amount_paise: 3_000_00 },
        ],
      },
      { serials: { 0: ["Q1-0001"] }, details: { 0: { description: "Old phone Nokia" }, 1: { partner_name: "HDB Financial" } } },
    );
    const t = await asService(db, (s) => s.one<any>(`select * from public.trade_ins where invoice_id = $1`, [sale.invoice_id]));
    expect(await stockOf(db, t.product_id, biz.outletId)).toBe(2); // the earlier exchange piece came back + this one
    await asUser(db, owner, (s) => s.rpc("cancel_sales_invoice", { p_invoice_id: sale.invoice_id, p_reason: "Customer changed mind" }));
    expect((await serial("Q1-0001", phone)).status).toBe("in_stock");
    expect(await stockOf(db, phone, biz.outletId)).toBe(1);
    const t2 = await asService(db, (s) => s.one<any>(`select status from public.trade_ins where id = $1`, [t.id]));
    expect(t2.status).toBe("cancelled");
    expect((await asService(db, (s) => s.one<any>(`select status from public.product_serials where id = $1`, [t.serial_id]))).status).toBe("gone");
    expect(await stockOf(db, t.product_id, biz.outletId)).toBe(1);
    expect((await asService(db, (s) => s.one<any>(`select status from public.partner_dues where invoice_id = $1`, [sale.invoice_id]))).status).toBe("cancelled");
  });

  it("returns one piece by its serial on a credit note", async () => {
    const phone = await createProduct(db, biz, { name: "Phone R2", hsn_code: "851713", gst_rate: 18, sale_price_paise: 8_000_00 });
    await db.query(`update public.products set track_serials = true where id = $1`, [phone]);
    await asUser(db, owner, (s) => s.rpc("register_serials", { p: JSON.stringify({ product_id: phone, outlet_id: biz.outletId, serials: ["R2-1", "R2-2"], add_stock: true }) }));
    const sale = await postTrade(cashier, { lines: [{ productId: phone, quantity: 2, unitPricePaise: 8_000_00, hsnCode: "851713" }] }, { serials: { 0: ["R2-1", "R2-2"] } });
    const r22 = await serial("R2-2", phone);
    const note = await asUser(db, owner, (s) => s.rpc("return_sale_serial", { p: JSON.stringify({ serial_id: r22.id, reason: "Did not like it", refund_mode: "cash" }) }));
    expect(note).toBeTruthy();
    expect((await serial("R2-2", phone)).status).toBe("in_stock");
    expect((await serial("R2-1", phone)).status).toBe("sold");
    expect(await stockOf(db, phone, biz.outletId)).toBe(1);
    const cn = await asService(db, (s) => s.one<any>(`select total_paise from public.credit_notes where id = $1`, [note]));
    expect(Number(cn.total_paise)).toBe(8_000_00);
    // The last piece through a plain credit note for the rest of the line: its serial follows.
    const item = await asService(db, (s) => s.one<any>(`select id from public.sales_invoice_items where invoice_id = $1`, [sale.invoice_id]));
    await asUser(db, owner, (s) =>
      s.rpc("create_credit_note", { p_invoice_id: sale.invoice_id, p_items: JSON.stringify([{ invoice_item_id: item.id, quantity: 1 }]), p_reason: "Faulty", p_restock: false, p_refund_mode: "cash" }),
    );
    expect((await serial("R2-1", phone)).status).toBe("defective");
  });

  it("adds a missing serial to a bill made without one", async () => {
    const fridge = await createProduct(db, biz, { name: "Fridge RF-520", hsn_code: "8418", gst_rate: 18, sale_price_paise: 44_990_00, opening: 1 });
    await db.query(`update public.products set track_serials = true where id = $1`, [fridge]);
    const sale = await postTrade(owner, { customer: { name: "Rahim", address: "Thrissur", state_code: "27" }, lines: [{ productId: fridge, unitPricePaise: 44_990_00, hsnCode: "8418" }] });
    expect(sale.warnings.map((w: any) => w.code)).toEqual(["serial_missing"]);
    const item = await asService(db, (s) => s.one<any>(`select id from public.sales_invoice_items where invoice_id = $1`, [sale.invoice_id]));
    await asUser(db, cashier, (s) => s.rpc("add_sale_serial", { p_invoice_item_id: item.id, p_serial: "rf520-777" }));
    expect((await serial("RF520-777", fridge)).status).toBe("sold");
    await expectError(asUser(db, cashier, (s) => s.rpc("add_sale_serial", { p_invoice_item_id: item.id, p_serial: "RF520-778" })), /already has a serial/);
  });
});

describe("row level security", () => {
  it("keeps every trade table to its own business, and anonymous visitors out", async () => {
    for (const table of ["product_serials", "sales_item_serials", "serial_replacements", "serial_events", "trade_ins", "partner_dues", "finance_partners", "gift_vouchers", "gift_voucher_sales", "gift_voucher_redemptions", "kit_components", "kit_sale_lines", "margin_sales"]) {
      const mine = await asUser(db, owner, (s) => s.one<any>(`select count(*)::int as n from public.${table}`));
      expect(mine.n, table).toBeGreaterThan(0);
      const theirs = await asUser(db, stranger, (s) => s.one<any>(`select count(*)::int as n from public.${table}`));
      expect(theirs.n, table).toBe(0);
    }
    await expectError(asAnon(db, (s) => s.query(`select * from public.product_serials`)), /permission denied/);
    // No direct writes, even for the owner.
    await expectError(
      asUser(db, owner, (s) => s.query(`update public.gift_vouchers set balance_paise = 999999 where business_id = $1`, [biz.id])),
      /permission denied/,
    );
    await expectError(
      asUser(db, owner, (s) => s.query(`insert into public.product_serials (business_id, product_id, outlet_id, serial, source) values ($1, $2, $3, 'HACK', 'stock')`, [biz.id, tv, biz.outletId])),
      /permission denied/,
    );
    // The wrapper is for the server only.
    await expectError(asUser(db, owner, (s) => s.rpc("post_sales_invoice_trade", { p_actor: owner, p: "{}" })), /permission denied/);
    // Settings: only someone who manages settings.
    await expectError(asUser(db, manager, (s) => s.rpc("set_trade_tools", { p_business_id: biz.id, p_tools: "{serials}" })), /Not allowed/);
    const tools = await asUser(db, owner, (s) => s.rpc("set_trade_tools", { p_business_id: biz.id, p_tools: "{vouchers,serials,serials}" }));
    expect(tools).toEqual(["serials", "vouchers"]);
  });

  it("sets the day's gold rate", async () => {
    await asUser(db, owner, (s) => s.rpc("set_metal_rate", { p_business_id: biz.id, p: JSON.stringify({ metal: "gold", purity: "22k", rate_per_g_paise: 12_400_00 }) }));
    await asUser(db, owner, (s) => s.rpc("set_metal_rate", { p_business_id: biz.id, p: JSON.stringify({ metal: "gold", purity: "22K", rate_per_g_paise: 12_450_00 }) }));
    const rows = await asUser(db, cashier, (s) => s.query<any>(`select purity, rate_per_g_paise from public.metal_rates`));
    expect(rows.map((r) => [r.purity, Number(r.rate_per_g_paise)])).toEqual([["22K", 12_450_00]]);
    await expectError(asUser(db, cashier, (s) => s.rpc("set_metal_rate", { p_business_id: biz.id, p: JSON.stringify({ metal: "gold", purity: "22K", rate_per_g_paise: 1 }) })), /Not allowed/);
  });
});
