import { beforeAll, describe, expect, it } from "vitest";
import { buildGstr1 } from "@/lib/gst-return/gstr1";
import { buildGstr3b } from "@/lib/gst-return/gstr3b";
import { buildGstr1Json } from "@/lib/gst-return/json";
import { periodOfDate } from "@/lib/gst-return/period";
import { testGstin } from "@/lib/gst-return/fixtures";
import type { GstReturnData } from "@/lib/gst-return/types";
import { findPreset } from "@/lib/staff/role-presets";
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
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload, type PayloadOptions } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const SELLER = "27AAPFU0939F1ZV";
const BUYER_MH = testGstin("27AABCU9603R1Z");
const BUYER_KA = testGstin("29AABCT1332L1Z");

let db: Db;
let owner: string, accountant: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let laptop: string, biscuits: string, bread: string, cola: string, cafeFood: string;
let today: string, lastMonth: string, thisMonth: string;

async function post(actor: string, opts: Omit<PayloadOptions, "businessId" | "outletId">) {
  const payload = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, ...opts });
  const result = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) }));
  return result as { invoice_id: string; invoice_number: string };
}

const rpc = <T = any>(user: string, fn: string, args: Record<string, unknown>) => asUser(db, user, (s) => s.rpc<T>(fn, args)); // eslint-disable-line @typescript-eslint/no-explicit-any

async function itemsOf(invoiceId: string) {
  return (await db.query<Row>(`select * from public.sales_invoice_items where invoice_id = $1 order by line_no`, [invoiceId])).rows;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@crumbs.in", "Owner");
  accountant = await createUser(db, "ca@crumbs.in", "Accountant");
  cashier = await createUser(db, "cashier@crumbs.in", "Cashier");
  outsider = await createUser(db, "owner@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "Crumbs & Co", gstin: SELLER, stateCode: "27", prefix: "A" });
  other = await createBusiness(db, outsider, { name: "Other Shop", gstin: testGstin("29AAACB1234C1Z"), stateCode: "29", prefix: "B" });

  // The accountant preset as the invite flow creates it.
  const preset = findPreset("accountant")!;
  const role = (
    await db.query<{ id: string }>(`insert into public.roles (business_id, name, max_discount_percent) values ($1, 'Accountant', 0) returning id`, [biz.id])
  ).rows[0].id;
  for (const p of preset.permissions) await db.query(`insert into public.role_permissions (role_id, permission) values ($1, $2)`, [role, p]);
  await addMember(db, biz, accountant, role);
  await addMember(db, biz, cashier, "cashier");

  laptop = await createProduct(db, biz, { name: "Laptop", gst_rate: 18, hsn_code: "84713010", sale_price_paise: 10_000_00, price_includes_tax: false, track_inventory: false });
  biscuits = await createProduct(db, biz, { name: "Atta biscuits 1 kg", gst_rate: 5, hsn_code: "19053100", sale_price_paise: 480_00, track_inventory: false });
  bread = await createProduct(db, biz, { name: "Bread loaf", gst_rate: 0, hsn_code: "19059010", sale_price_paise: 50_00, track_inventory: false });
  cola = await createProduct(db, biz, { name: "Cola 2.25 L", gst_rate: 40, hsn_code: "22021010", sale_price_paise: 100_00, track_inventory: false });
  cafeFood = await createProduct(db, biz, { name: "Veg sandwich", gst_rate: 5, hsn_code: "996331", sale_price_paise: 150_00, track_inventory: false });
  await db.query(`update public.products set mrp_paise = 520_00 where id = $1`, [biscuits]);

  const dates = (await db.query<Row>(`select public.ist_today()::text as today, (date_trunc('month', public.ist_today()) - interval '1 month')::date::text as last`)).rows[0];
  today = dates.today;
  lastMonth = dates.last;
  thisMonth = today.slice(0, 7);
});

describe("MRP on bill lines", () => {
  it("copies the product's MRP onto the line when the bill is posted", async () => {
    const r = await post(cashier, {
      lines: [
        { productId: biscuits, description: "Atta biscuits 1 kg", unitPricePaise: 480_00, gstRate: 5, hsnCode: "19053100", quantity: 1 },
        { productId: bread, description: "Bread loaf", unitPricePaise: 50_00, gstRate: 0, hsnCode: "19059010" },
        { description: "Loose item", unitPricePaise: 30_00, gstRate: 0, hsnCode: "1006" },
      ],
    });
    const items = await itemsOf(r.invoice_id);
    expect(items.map((i) => (i.mrp_paise === null ? null : Number(i.mrp_paise)))).toEqual([520_00, null, null]);
    // Cancel it again so the month's pack below only has the bills it sets up (and one cancelled bill).
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: r.invoice_id, p_reason: "Test bill" });
  });
});

describe("the month's GST pack, end to end", () => {
  let data: GstReturnData;
  let b2bIntra: { invoice_id: string; invoice_number: string };
  let smallIntra: { invoice_id: string; invoice_number: string };

  beforeAll(async () => {
    // 1. B2B in Maharashtra: a laptop (18 %) and bread (nil) on one bill.
    b2bIntra = await post(cashier, {
      supplyType: "b2b",
      customer: { name: "Acme Foods Pvt Ltd", gstin: BUYER_MH, state_code: "27", address: "Pune" },
      placeOfSupply: "27",
      lines: [
        { productId: laptop, description: "Laptop", unitPricePaise: 10_000_00, priceIncludesTax: false, gstRate: 18, hsnCode: "84713010" },
        { productId: bread, description: "Bread loaf", unitPricePaise: 50_00, gstRate: 0, hsnCode: "19059010", quantity: 10 },
      ],
    });
    // 2. B2B to Karnataka: IGST.
    await post(cashier, {
      supplyType: "b2b",
      customer: { name: "Bengaluru Retail LLP", gstin: BUYER_KA, state_code: "29", address: "Bengaluru" },
      placeOfSupply: "29",
      lines: [{ productId: laptop, description: "Laptop", unitPricePaise: 10_000_00, priceIncludesTax: false, gstRate: 18, hsnCode: "84713010", quantity: 5 }],
    });
    // 3. B2C large: unregistered buyer in Gujarat, ₹1,18,000.
    await post(cashier, {
      customer: { name: "Mr Shah", state_code: "24", address: "Surat" },
      placeOfSupply: "24",
      lines: [{ productId: laptop, description: "Laptop", unitPricePaise: 10_000_00, priceIncludesTax: false, gstRate: 18, hsnCode: "84713010", quantity: 10 }],
    });
    // 4. B2C small to Gujarat (inter-state, under ₹1 lakh).
    await post(cashier, {
      customer: { name: "Ms Patel", state_code: "24", address: "Vapi" },
      placeOfSupply: "24",
      lines: [{ productId: biscuits, description: "Atta biscuits 1 kg", unitPricePaise: 480_00, gstRate: 5, hsnCode: "19053100", quantity: 10 }],
    });
    // 5. Counter sale: biscuits, bread, cola and café food.
    smallIntra = await post(cashier, {
      lines: [
        { productId: biscuits, description: "Atta biscuits 1 kg", unitPricePaise: 480_00, gstRate: 5, hsnCode: "19053100", quantity: 5 },
        { productId: bread, description: "Bread loaf", unitPricePaise: 50_00, gstRate: 0, hsnCode: "19059010", quantity: 2 },
        { productId: cola, description: "Cola 2.25 L", unitPricePaise: 100_00, gstRate: 40, hsnCode: "22021010" },
        { productId: cafeFood, description: "Veg sandwich", unitPricePaise: 150_00, gstRate: 5, hsnCode: "996331", quantity: 4 },
      ],
    });
    // 6. Credit notes: the laptop back from the Maharashtra company; one biscuit pack from the counter sale.
    const b2bItems = await itemsOf(b2bIntra.invoice_id);
    await rpc(owner, "create_credit_note", {
      p_invoice_id: b2bIntra.invoice_id,
      p_items: JSON.stringify([{ invoice_item_id: b2bItems[0].id, quantity: 1 }]),
      p_reason: "Faulty laptop returned",
    });
    const counterItems = await itemsOf(smallIntra.invoice_id);
    await rpc(owner, "create_credit_note", {
      p_invoice_id: smallIntra.invoice_id,
      p_items: JSON.stringify([{ invoice_item_id: counterItems[0].id, quantity: 1 }]),
      p_reason: "Pack was torn",
    });

    data = await rpc<GstReturnData>(accountant, "gst_return_data", { p_business_id: biz.id, p_period: today });
  });

  it("classifies the month's bills into B2B, B2CL and B2CS", () => {
    expect(data.gstin).toBe(SELLER);
    expect(data.counts).toMatchObject({ invoices: 5, cancelled: 1, credit_notes: 2, lines_without_hsn: 0 });
    expect(data.big.map((b) => b.section)).toEqual(["b2b", "b2b", "b2cl"]);
    expect(data.small.length).toBeGreaterThan(0);
  });

  it("builds correct GSTR-1 tables", () => {
    const g = buildGstr1(data);
    expect(g.b2b.map((i) => [i.ctin, i.pos, i.interState])).toEqual([
      [BUYER_MH, "27", false],
      [BUYER_KA, "29", true],
    ]);
    // Laptop 10,000 + 18 % (bread on the same bill goes to Table 8).
    expect(g.b2b[0].rates).toEqual([{ rate: 18, taxablePaise: 10_000_00, igstPaise: 0, cgstPaise: 900_00, sgstPaise: 900_00, cessPaise: 0 }]);
    expect(g.b2b[0].valuePaise).toBe(12_300_00);
    expect(g.b2b[1].rates[0]).toMatchObject({ taxablePaise: 50_000_00, igstPaise: 9_000_00 });

    expect(g.b2cl).toEqual([
      expect.objectContaining({ pos: "24", valuePaise: 1_18_000_00, rates: [expect.objectContaining({ rate: 18, taxablePaise: 1_00_000_00, igstPaise: 18_000_00 })] }),
    ]);

    // Biscuits ₹480 incl. 5 %: 10 to Gujarat; 5 at the counter, 1 returned.
    const inter5 = g.b2cs.find((r) => r.pos === "24" && r.rate === 5)!;
    expect(inter5).toMatchObject({ interState: true, taxablePaise: 4_571_43, igstPaise: 228_57 });
    const intra5 = g.b2cs.find((r) => r.pos === "27" && r.rate === 5)!;
    // CGST = SGST, each half backed out of the price: 5 biscuits (2,285.72 + 57.14 × 2) + 4 sandwiches
    // (571.42 + 14.29 × 2) − 1 biscuit returned (457.14 + 11.43 × 2, worked out like a bill line).
    expect(intra5.taxablePaise).toBe(2_285_72 + 571_42 - 457_14);
    expect(intra5.cgstPaise).toBe(57_14 + 14_29 - 11_43);
    expect(intra5.sgstPaise).toBe(intra5.cgstPaise);
    expect(g.b2cs.find((r) => r.rate === 40)).toMatchObject({ pos: "27", taxablePaise: 71_42, cgstPaise: 14_29, sgstPaise: 14_29 });

    expect(Object.fromEntries(g.nil.map((r) => [r.supplyType, r.nilPaise]))).toEqual({ INTRB2B: 0, INTRAB2B: 500_00, INTRB2C: 0, INTRAB2C: 100_00 });

    expect(g.cdnr).toEqual([
      expect.objectContaining({ ctin: BUYER_MH, pos: "27", invoiceNumber: b2bIntra.invoice_number, valuePaise: 11_800_00, rates: [expect.objectContaining({ rate: 18, taxablePaise: 10_000_00 })] }),
    ]);
    expect(g.cdnur).toEqual([]);

    // HSN at 4 digits: laptops net of the return; the sandwich is a service (SAC) with UQC NA.
    expect(g.hsnB2b.find((h) => h.hsn === "8471")).toMatchObject({ uqc: "PCS", quantity: 5, taxablePaise: 50_000_00 });
    expect(g.hsnB2b.find((h) => h.hsn === "1905")).toMatchObject({ rate: 0, quantity: 10, taxablePaise: 500_00 });
    expect(g.hsnB2c.find((h) => h.hsn === "996331")).toMatchObject({ uqc: "NA", quantity: 0, rate: 5, taxablePaise: 571_42 });
    expect(g.hsnB2c.find((h) => h.hsn === "8471")).toMatchObject({ quantity: 10, taxablePaise: 1_00_000_00 });

    // Six bills issued in the series (one cancelled), two credit notes.
    expect(g.docs).toEqual([
      expect.objectContaining({ docNum: 1, series: "A", total: 6, cancelled: 1, netIssued: 5, missing: 0 }),
      expect.objectContaining({ docNum: 5, series: "ACN", total: 2, cancelled: 0, netIssued: 2 }),
    ]);
    expect(g.warnings).toEqual([]);
  });

  it("produces portal JSON with the offline tool's structure", () => {
    const g = buildGstr1(data);
    const json = buildGstr1Json(g, periodOfDate(today));
    expect(Object.keys(json).sort()).toEqual(["b2b", "b2cl", "b2cs", "cdnr", "doc_issue", "fp", "gstin", "hash", "hsn", "nil", "version"]);
    expect(json.fp).toBe(`${today.slice(5, 7)}${today.slice(0, 4)}`);
    expect(json.b2b!.map((c) => c.ctin)).toEqual([BUYER_MH, BUYER_KA]);
    const inv = json.b2b![0].inv[0];
    expect(inv).toMatchObject({ inum: b2bIntra.invoice_number, val: 12300, pos: "27", rchrg: "N", inv_typ: "R" });
    expect(inv.idt).toMatch(/^\d{2}-\d{2}-\d{4}$/);
    expect(inv.itms).toEqual([{ num: 1, itm_det: { rt: 18, txval: 10000, camt: 900, samt: 900, csamt: 0 } }]);
    expect(json.b2cl![0]).toMatchObject({ pos: "24" });
    expect(json.b2cs!.every((r) => r.typ === "OE")).toBe(true);
    expect(json.cdnr![0].nt[0]).toMatchObject({ ntty: "C", val: 11800, pos: "27" });
    expect(json.nil!.inv).toHaveLength(4);
    expect(json.hsn.hsn_b2c.find((h) => h.hsn_sc === "996331")).toMatchObject({ uqc: "NA", qty: 0 });
    expect(json.doc_issue.doc_det.map((d) => d.doc_num)).toEqual([1, 5]);
    expect(JSON.parse(JSON.stringify(json))).toEqual(json);
  });

  it("GSTR-3B 3.1(a) equals the posted bills' taxed lines minus credit notes", async () => {
    const g = buildGstr1(data);
    const b = buildGstr3b(data, g);
    const sql = (
      await db.query<Row>(
        `select
           (select coalesce(sum(it.taxable_paise), 0) from public.sales_invoice_items it join public.sales_invoices i on i.id = it.invoice_id
             where i.business_id = $1 and i.status = 'posted' and it.gst_rate > 0 and to_char(i.invoice_date, 'YYYY-MM') = $2)
           - (select coalesce(sum(ci.taxable_paise), 0) from public.credit_note_items ci join public.credit_notes c on c.id = ci.credit_note_id
             where c.business_id = $1 and ci.gst_rate > 0 and to_char(c.credit_note_date, 'YYYY-MM') = $2) as taxable`,
        [biz.id, thisMonth],
      )
    ).rows[0];
    expect(b.outward[0].taxablePaise).toBe(Number(sql.taxable));
    expect(b.outward.find((r) => r.key === "3.1c")!.taxablePaise).toBe(600_00);
    expect(b.interStateUnregistered).toEqual([{ pos: "24", taxablePaise: 1_00_000_00 + 4_571_43, igstPaise: 18_000_00 + 228_57 }]);
    expect(b.turnover.restaurantPaise).toBe(571_42);
  });

  it("is read only for the accountant role and refused to others", async () => {
    await expectError(rpc(cashier, "gst_return_data", { p_business_id: biz.id, p_period: today }), /not allowed/i);
    await expectError(rpc(outsider, "gst_return_data", { p_business_id: biz.id, p_period: today }), /not allowed/i);
    await expectError(asAnon(db, (s) => s.rpc("gst_return_data", { p_business_id: biz.id, p_period: today })), /permission denied/i);
    // Advances contract: no rows until the advances feature connects it.
    const adv = await asService(db, (s) => s.query(`select * from public.gst_advances_for_period($1, $2, $3, $4)`, [biz.id, SELLER, today, today]));
    expect(adv).toEqual([]);
    await expectError(rpc(accountant, "gst_advances_for_period", { p_business_id: biz.id, p_gstin: SELLER, p_from: today, p_to: today }), /permission denied/i);
  });

  it("leaves out purchases for a role that cannot see them", async () => {
    const manager = await createUser(db, "mgr@crumbs.in");
    const role = (await db.query<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Reports only') returning id`, [biz.id])).rows[0].id;
    await db.query(`insert into public.role_permissions (role_id, permission) values ($1, 'reports.view')`, [role]);
    await addMember(db, biz, manager, role);
    const d = await rpc<GstReturnData>(manager, "gst_return_data", { p_business_id: biz.id, p_period: today });
    expect(d.purchases).toBeNull();
    // purchase_bill_items.itc_eligible exists (stock feature): blocked credit can be reversed in 4(B)(1).
    expect(data.purchases).toMatchObject({ bills: 0, itc_flag_present: true });
  });
});

describe("month lock", () => {
  let oldBill: { invoice_id: string; invoice_number: string };

  beforeAll(async () => {
    // Bills may be cancelled at any age here, so only the lock can refuse it.
    await db.query(`update public.businesses set cancel_window_days = null where id = $1`, [biz.id]);
    const customer = (
      await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone) values ($1, 'Mrs Rao', '+919876543210') returning id`, [biz.id])
    ).rows[0].id;
    // Bought last month on khata (₹480 incl. 5 % → ₹480 after round-off).
    oldBill = await post(cashier, {
      source: "pos_offline",
      invoiceDate: lastMonth,
      customerId: customer,
      customer: { name: "Mrs Rao", phone: "+919876543210" },
      payments: [{ mode: "credit", amount_paise: 480_00 }],
      lines: [{ productId: biscuits, description: "Atta biscuits 1 kg", unitPricePaise: 480_00, gstRate: 5, hsnCode: "19053100", quantity: 1 }],
    });
  });

  it("only the owner locks, and only a month that has ended", async () => {
    await expectError(rpc(accountant, "lock_gst_period", { p_business_id: biz.id, p_period: lastMonth }), /Only the owner/);
    await expectError(rpc(cashier, "lock_gst_period", { p_business_id: biz.id, p_period: lastMonth }), /Only the owner/);
    await expectError(rpc(owner, "lock_gst_period", { p_business_id: biz.id, p_period: today }), /only after it has ended/);
    const id = await rpc<string>(owner, "lock_gst_period", { p_business_id: biz.id, p_period: lastMonth, p_note: "GSTR-1 filed" });
    expect(id).toBeTruthy();
    await expectError(rpc(owner, "lock_gst_period", { p_business_id: biz.id, p_period: lastMonth }), /already locked/);
    const lock = (await db.query<Row>(`select * from public.gst_period_locks where id = $1`, [id])).rows[0];
    expect(lock.snapshot).toMatchObject({ invoices: 1, cancelled: 0 });
    const audit = (await db.query<Row>(`select action from public.audit_log where entity_id = $1`, [id])).rows;
    expect(audit.map((a) => a.action)).toEqual(["gst.period_locked"]);
  });

  it("refuses bills, cancellations and credit notes dated in the locked month", async () => {
    await expectError(
      post(cashier, {
        source: "pos_offline",
        invoiceDate: lastMonth,
        lines: [{ productId: bread, description: "Bread loaf", unitPricePaise: 50_00, gstRate: 0, hsnCode: "19059010" }],
      }),
      /is locked because its GST return has been filed, so a bill dated/,
    );
    await expectError(
      rpc(owner, "cancel_sales_invoice", { p_invoice_id: oldBill.invoice_id, p_reason: "Wrong bill" }),
      /cannot be cancelled\. Issue a credit note instead/,
    );
    // A credit note dated in the locked month (no screen makes one, but no code path may either).
    await expectError(
      asService(db, (s) =>
        s.query(
          `insert into public.credit_notes (business_id, outlet_id, invoice_id, series_id, credit_note_number, financial_year,
             credit_note_date, reason, taxable_paise, total_paise)
           select business_id, outlet_id, id, series_id, 'X/1', financial_year, invoice_date, 'test', 0, 0
           from public.sales_invoices where id = $1`,
          [oldBill.invoice_id],
        ),
      ),
      /a credit note dated .* cannot be added/,
    );
  });

  it("still allows today's bills, collections and credit notes against old bills", async () => {
    const r = await post(cashier, { lines: [{ productId: bread, description: "Bread loaf", unitPricePaise: 50_00, gstRate: 0, hsnCode: "19059010" }] });
    expect(r.invoice_number).toBeTruthy();
    await rpc(owner, "record_sale_collection", { p_invoice_id: oldBill.invoice_id, p_mode: "upi", p_amount_paise: 100_00 });
    const due = (await db.query<Row>(`select amount_due_paise from public.sales_invoices where id = $1`, [oldBill.invoice_id])).rows[0];
    expect(Number(due.amount_due_paise)).toBe(380_00);
    const items = await itemsOf(oldBill.invoice_id);
    const cn = await rpc<string>(owner, "create_credit_note", {
      p_invoice_id: oldBill.invoice_id,
      p_items: JSON.stringify([{ invoice_item_id: items[0].id, quantity: 1 }]),
      p_reason: "Returned this month",
    });
    expect(cn).toBeTruthy();
  });

  it("can be undone by the owner with a reason, and the pack shows the lock", async () => {
    const locked = await rpc<GstReturnData>(accountant, "gst_return_data", { p_business_id: biz.id, p_period: lastMonth });
    expect(locked.lock).toMatchObject({ locked: true, locked_by: "Owner", note: "GSTR-1 filed" });
    await expectError(rpc(owner, "unlock_gst_period", { p_business_id: biz.id, p_period: lastMonth, p_reason: "" }), /Say why/);
    await expectError(rpc(accountant, "unlock_gst_period", { p_business_id: biz.id, p_period: lastMonth, p_reason: "Fix GSTIN" }), /Only the owner/);
    await rpc(owner, "unlock_gst_period", { p_business_id: biz.id, p_period: lastMonth, p_reason: "Amend a bill" });
    const after = await rpc<GstReturnData>(accountant, "gst_return_data", { p_business_id: biz.id, p_period: lastMonth });
    expect(after.lock).toMatchObject({ locked: false, unlock_reason: "Amend a bill" });
    expect(after.lock.last_snapshot).toMatchObject({ invoices: 1 });
    // Open again: an offline bill for that month syncs.
    const r = await post(cashier, {
      source: "pos_offline",
      invoiceDate: lastMonth,
      lines: [{ productId: bread, description: "Bread loaf", unitPricePaise: 50_00, gstRate: 0, hsnCode: "19059010" }],
    });
    expect(r.invoice_number).toBeTruthy();
  });

  it("keeps locks private to the business", async () => {
    const mine = await asUser(db, owner, (s) => s.query(`select id from public.gst_period_locks`));
    expect(mine.length).toBe(1);
    const theirs = await asUser(db, outsider, (s) => s.query(`select id from public.gst_period_locks`));
    expect(theirs).toEqual([]);
    await expectError(rpc(outsider, "lock_gst_period", { p_business_id: biz.id, p_period: lastMonth }), /Only the owner/);
    await expectError(asUser(db, owner, (s) => s.query(`insert into public.gst_period_locks (business_id, period) values ($1, $2)`, [biz.id, lastMonth])), /permission denied/);
    expect(other.id).not.toBe(biz.id);
  });
});

describe("e-invoice settings and transport details", () => {
  it("lets only the owner change the e-invoice setting (audited)", async () => {
    await rpc(owner, "save_gst_settings", { p_business_id: biz.id, p_einvoice_enabled: true });
    await expectError(rpc(accountant, "save_gst_settings", { p_business_id: biz.id, p_einvoice_enabled: false }), /Only the owner/);
    await expectError(rpc(outsider, "save_gst_settings", { p_business_id: biz.id, p_einvoice_enabled: false }), /Only the owner/);
    await expectError(
      asUser(db, owner, (s) => s.query(`update public.business_gst_settings set einvoice_enabled = false where business_id = $1`, [biz.id])),
      /permission denied/,
    );
    const seen = await asUser(db, cashier, (s) => s.query<Row>(`select einvoice_enabled from public.business_gst_settings where business_id = $1`, [biz.id]));
    expect(seen[0].einvoice_enabled).toBe(true);
    const outside = await asUser(db, outsider, (s) => s.query(`select 1 from public.business_gst_settings where business_id = $1`, [biz.id]));
    expect(outside).toEqual([]);
    const audit = (await db.query<Row>(`select after from public.audit_log where action = 'gst.settings_changed' and business_id = $1`, [biz.id])).rows;
    expect(audit.map((a) => a.after)).toEqual([{ einvoice_enabled: true }]);
  });

  it("saves ship-to and transport details on a bill, audited, visible like the bill", async () => {
    const r = await post(cashier, {
      supplyType: "b2b",
      customer: { name: "Bengaluru Retail LLP", gstin: BUYER_KA, state_code: "29", address: "Bengaluru" },
      placeOfSupply: "29",
      lines: [{ productId: laptop, description: "Laptop", unitPricePaise: 10_000_00, priceIncludesTax: false, gstRate: 18, hsnCode: "84713010", quantity: 6 }],
    });
    await rpc(cashier, "save_invoice_transport", {
      p_invoice_id: r.invoice_id,
      p: JSON.stringify({ ship_to_name: "Bengaluru Retail Warehouse", ship_to_pincode: "560001", ship_to_state_code: "29", transport_mode: "road", vehicle_number: "mh 12 ab 1234", distance_km: "840" }),
    });
    const row = (await db.query<Row>(`select * from public.invoice_transport_details where invoice_id = $1`, [r.invoice_id])).rows[0];
    expect(row).toMatchObject({ vehicle_number: "MH12AB1234", distance_km: 840, transport_mode: "road", vehicle_type: "regular" });
    await rpc(cashier, "save_invoice_transport", { p_invoice_id: r.invoice_id, p: JSON.stringify({ transport_mode: "road", vehicle_number: "KA01X9999" }) });
    const again = (await db.query<Row>(`select * from public.invoice_transport_details where invoice_id = $1`, [r.invoice_id])).rows[0];
    expect(again).toMatchObject({ vehicle_number: "KA01X9999", ship_to_name: null });
    const audit = (await db.query<Row>(`select action from public.audit_log where entity_id = $1 and action = 'sale.transport_saved'`, [r.invoice_id])).rows;
    expect(audit).toHaveLength(2);

    await expectError(rpc(accountant, "save_invoice_transport", { p_invoice_id: r.invoice_id, p: JSON.stringify({}) }), /not allowed/i);
    await expectError(rpc(outsider, "save_invoice_transport", { p_invoice_id: r.invoice_id, p: JSON.stringify({}) }), /not allowed/i);
    expect(await asUser(db, accountant, (s) => s.query(`select 1 from public.invoice_transport_details where invoice_id = $1`, [r.invoice_id]))).toHaveLength(1);
    expect(await asUser(db, outsider, (s) => s.query(`select 1 from public.invoice_transport_details where invoice_id = $1`, [r.invoice_id]))).toEqual([]);
    await expectError(
      rpc(cashier, "save_invoice_transport", { p_invoice_id: r.invoice_id, p: JSON.stringify({ vehicle_number: "X" }) }),
      /invoice_transport_details_vehicle_number_check|check constraint/,
    );
  });
});
