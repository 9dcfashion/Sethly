import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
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
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, manager: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let vendor: string, otherVendor: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function one(sql: string, params: unknown[] = []): Promise<Row> {
  return (await db.query<Row>(sql, params)).rows[0];
}

async function setOpening(productId: string, qty: number, outletId = biz.outletId) {
  await db.query(
    `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, $4, 'opening')`,
    [biz.id, outletId, productId, qty],
  );
}

async function product(name: string, over: Record<string, unknown> = {}) {
  return createProduct(db, biz, { name, gst_rate: 5, hsn_code: "1905", ...over } as never);
}

async function setUnit(productId: string, unit: string) {
  await db.query(`update public.products set unit_code = $2 where id = $1`, [productId, unit]);
}

// ── purchase helpers ────────────────────────────────────────────────────────

interface Line {
  productId: string | null;
  description?: string;
  qty: number;
  free?: number;
  short?: number;
  taxable: number;
  gstRate?: number;
  itc?: boolean;
  batch?: string | null;
  expiry?: string | null;
  mrp?: number | null;
}

/** A draft bill whose totals add up (CGST + SGST, half each, rounded as given). */
function billPayload(lines: Line[], over: Record<string, unknown> = {}) {
  const items = lines.map((l) => {
    const rate = l.gstRate ?? 5;
    const half = Math.round((l.taxable * rate) / 200);
    return {
      product_id: l.productId,
      description: l.description ?? "Item",
      hsn_code: "1905",
      quantity: String(l.qty),
      unit_code: "PCS",
      rate_paise: Math.round(l.taxable / l.qty),
      price_includes_tax: false,
      discount_paise: 0,
      taxable_paise: l.taxable,
      gst_rate: rate,
      cess_rate: 0,
      cgst_paise: half,
      sgst_paise: half,
      igst_paise: 0,
      cess_paise: 0,
      total_paise: l.taxable + 2 * half,
      free_quantity: l.free === undefined ? undefined : String(l.free),
      short_quantity: l.short === undefined ? undefined : String(l.short),
      itc_eligible: l.itc,
      batch_no: l.batch ?? null,
      expiry_date: l.expiry ?? null,
      mrp_paise: l.mrp ?? null,
    };
  });
  const sum = (k: "taxable_paise" | "cgst_paise" | "sgst_paise" | "total_paise") => items.reduce((a, i) => a + i[k], 0);
  return {
    id: null,
    business_id: biz.id,
    outlet_id: biz.outletId,
    vendor_id: vendor,
    vendor_invoice_number: `INV-${randomUUID().slice(0, 6)}`,
    vendor_invoice_date: "2026-12-01",
    place_of_supply_state: "27",
    is_inter_state: false,
    subtotal_paise: sum("taxable_paise"),
    discount_paise: 0,
    taxable_paise: sum("taxable_paise"),
    cgst_paise: sum("cgst_paise"),
    sgst_paise: sum("sgst_paise"),
    igst_paise: 0,
    cess_paise: 0,
    round_off_paise: 0,
    total_paise: sum("total_paise"),
    attachment_paths: [],
    notes: null,
    items,
    ...over,
  };
}

async function postedBill(lines: Line[], over: Record<string, unknown> = {}): Promise<string> {
  const id = await asService(db, (s) => s.rpc<string>("save_purchase_bill", { p_actor: owner, p: JSON.stringify(billPayload(lines, over)) }));
  await rpc(owner, "post_purchase_bill", { p_bill_id: id });
  return id;
}

async function billItems(billId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.purchase_bill_items where purchase_bill_id = $1 order by line_no`, [billId])).rows;
}

// ── setup ───────────────────────────────────────────────────────────────────

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@bakery.in", "Owner");
  manager = await createUser(db, "manager@bakery.in");
  cashier = await createUser(db, "cashier@bakery.in");
  outsider = await createUser(db, "outsider@other.in");
  biz = await createBusiness(db, owner, { name: "Indore Bake House", prefix: "B" });
  other = await createBusiness(db, outsider, { name: "Other Shop", prefix: "O" });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name, credit_days) values ($1, $2, 'Sharma Distributors', 14)`, [vendor, biz.id]);
  otherVendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name) values ($1, $2, 'Other Vendor')`, [otherVendor, other.id]);
});

// ── movement types ──────────────────────────────────────────────────────────

describe("movement types", () => {
  it("keeps every old type and adds the four new ones", async () => {
    const def = await one(
      `select pg_get_constraintdef(oid) as d from pg_constraint where conname = 'stock_movements_movement_type_check'`,
    );
    for (const t of ["opening", "purchase", "sale", "sale_return", "adjustment", "sale_cancel", "purchase_cancel", "consumption",
      "consumption_reversal", "wastage", "transfer_out", "transfer_in", "production", "production_use", "purchase_return", "staff_meal"]) {
      expect(def.d).toContain(`'${t}'`);
    }
    await expectError(
      db.query(`insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type)
                values ($1, $2, $3, 1, 'made_up')`, [biz.id, biz.outletId, await product("Probe")]),
      /movement_type_check/,
    );
  });
});

// ── stock count (C21: bakery night count, 30 items on one screen) ───────────

describe("post_stock_count", () => {
  it("counts 30 items at once; only touched rows change, each with its reason", async () => {
    const croissant = await product("Croissant", { opening: 4 });
    const puff = await product("Veg puff", { opening: 2 });
    const pastry = await product("Chocolate pastry", { opening: 3 });
    const loaf = await product("Bread loaf", { opening: 2 });
    const flour = await product("Maida", { gst_rate: 0 });
    await setUnit(flour, "KGS");
    await setOpening(flour, 12.5);
    const untouched = await product("Rusk", { opening: 10 });
    const others: string[] = [];
    for (let i = 0; i < 25; i++) others.push(await product(`Cookie ${i}`, { opening: 5 }));

    const items = [
      { product_id: croissant, counted: "0", reason: "staff_meal" },
      { product_id: puff, counted: "0", reason: "wasted" },
      { product_id: pastry, counted: 0, reason: "wasted" },
      { product_id: loaf, counted: "2" }, // carried forward: no change
      { product_id: flour, counted: "11.75", reason: "recount" }, // kg decimals
      ...others.map((id, i) => ({ product_id: id, counted: String(i === 0 ? 7 : 5), reason: "wasted" })),
    ];
    expect(items).toHaveLength(30);
    const clientUuid = randomUUID();
    const r = await rpc(manager, "post_stock_count", { p: JSON.stringify({ client_uuid: clientUuid, outlet_id: biz.outletId, note: "Night count", items }) });
    expect(r).toMatchObject({ count_no: 1, lines: 30, changed: 5 });

    expect(await stockOf(db, croissant, biz.outletId)).toBe(0);
    expect(await stockOf(db, puff, biz.outletId)).toBe(0);
    expect(await stockOf(db, loaf, biz.outletId)).toBe(2);
    expect(await stockOf(db, flour, biz.outletId)).toBe(11.75);
    expect(await stockOf(db, untouched, biz.outletId)).toBe(10);
    expect(await stockOf(db, others[0], biz.outletId)).toBe(7);

    const moves = (await db.query<Row>(
      `select product_id, movement_type, reason, quantity_delta::float8 as q from public.stock_movements
       where source_table = 'stock_counts' and source_id = $1`, [r.id])).rows;
    const by = (id: string) => moves.find((m) => m.product_id === id);
    expect(by(croissant)).toMatchObject({ movement_type: "staff_meal", reason: "staff_meal", q: -4 });
    expect(by(puff)).toMatchObject({ movement_type: "wastage", reason: "over-prepared", q: -2 });
    expect(by(pastry)).toMatchObject({ movement_type: "wastage", q: -3 });
    expect(by(flour)).toMatchObject({ movement_type: "adjustment", reason: "recount", q: -0.75 });
    // A surplus is always a recount, whatever reason was picked.
    expect(by(others[0])).toMatchObject({ movement_type: "adjustment", reason: "recount", q: 2 });
    expect(by(loaf)).toBeUndefined();

    const lines = (await db.query<Row>(`select product_id, system_qty::float8 s, counted_qty::float8 c, variance::float8 v, reason, movement_id
      from public.stock_count_items where count_id = $1`, [r.id])).rows;
    expect(lines).toHaveLength(30);
    expect(lines.find((l) => l.product_id === loaf)).toMatchObject({ s: 2, c: 2, v: 0, reason: "recount", movement_id: null });
    expect(lines.find((l) => l.product_id === others[0])).toMatchObject({ reason: "recount" });

    // A retry returns the same count and changes nothing.
    const again = await rpc(manager, "post_stock_count", { p: JSON.stringify({ client_uuid: clientUuid, outlet_id: biz.outletId, items }) });
    expect(again).toMatchObject({ id: r.id, count_no: 1, changed: 5 });
    expect(await stockOf(db, others[0], biz.outletId)).toBe(7);

    const audit = await one(`select after from public.audit_log where action = 'stock.counted' and entity_id = $1`, [r.id]);
    expect(audit.after).toMatchObject({ count_no: 1, lines: 30, changed: 5 });
  });

  it("works out the difference from the stock at the moment of saving", async () => {
    const bun = await product("Bun", { opening: 10 });
    // Screen showed 10; two were sold before saving. Counted 7 → 1 short, not 3.
    await db.query(`insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, -2, 'sale')`, [biz.id, biz.outletId, bun]);
    const r = await rpc(owner, "post_stock_count", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items: [{ product_id: bun, counted: "7", reason: "theft" }] }) });
    expect(r.changed).toBe(1);
    const m = await one(`select movement_type, reason, quantity_delta::float8 q from public.stock_movements where source_id = $1`, [r.id]);
    expect(m).toMatchObject({ movement_type: "adjustment", reason: "theft", q: -1 });
  });

  it("rejects bad input, other businesses and people without inventory.adjust", async () => {
    const tea = await product("Tea pack", { opening: 3 });
    const untracked = await product("Gift wrap", { track_inventory: false });
    const otherProduct = await createProduct(db, other, { name: "Theirs" });
    const post = (user: string, items: unknown[], outlet = biz.outletId) =>
      rpc(user, "post_stock_count", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: outlet, items }) });

    await expectError(post(cashier, [{ product_id: tea, counted: "1" }]), /Not allowed/);
    await expectError(post(outsider, [{ product_id: tea, counted: "1" }]), /Not allowed/);
    await expectError(post(manager, []), /at least one item/);
    await expectError(post(manager, [{ product_id: tea, counted: "-1" }]), /counted quantity/);
    await expectError(post(manager, [{ product_id: tea, counted: "1.2345" }]), /counted quantity/);
    await expectError(post(manager, [{ product_id: tea, counted: "1", reason: "eaten" }]), /Pick a reason/);
    await expectError(post(manager, [{ product_id: tea, counted: "1" }, { product_id: tea, counted: "2" }]), /listed twice/);
    await expectError(post(manager, [{ product_id: untracked, counted: "1" }]), /not tracked/);
    await expectError(post(manager, [{ product_id: otherProduct, counted: "1" }]), /product not found/);
    await expectError(post(manager, [{ product_id: tea, counted: "1" }], other.outletId), /Not allowed/);
    expect(await stockOf(db, tea, biz.outletId)).toBe(3);
  });

  it("is read-only and private to the business", async () => {
    const mine = await asUser(db, cashier, (s) => s.query(`select id from public.stock_counts`));
    expect(mine.length).toBeGreaterThan(0); // cashier has inventory.view
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.stock_counts`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.stock_count_items`))).toHaveLength(0);
    await expectError(asAnon(db, (s) => s.query(`select id from public.stock_counts`)), /permission denied/);
    await expectError(asUser(db, manager, (s) => s.query(`update public.stock_counts set note = 'x'`)), /permission denied/);
    await expectError(db.query(`update public.stock_counts set note = 'x'`), /append-only/);
    await expectError(asUser(db, manager, (s) => s.query(
      `insert into public.stock_counts (business_id, outlet_id, count_no, outlet_name, line_count, client_uuid) values ($1, $2, 99, 'x', 1, $3)`,
      [biz.id, biz.outletId, randomUUID()])), /permission denied/);
  });
});

// ── production (C21: morning production by recipe) ──────────────────────────

describe("post_production", () => {
  it("adds finished goods and takes ingredients out by recipe; cancelling puts it back", async () => {
    const flour = await product("Flour", { gst_rate: 0 });
    const butter = await product("Butter", { gst_rate: 12 });
    const yeast = await product("Yeast", { gst_rate: 5 });
    await setUnit(flour, "KGS");
    await setUnit(butter, "KGS");
    await setOpening(flour, 5);
    await setOpening(butter, 0.5);
    const croissant = await product("Fresh croissant");
    const loaf = await product("Fresh loaf");
    await asUser(db, owner, (s) =>
      s.rpc("save_recipe", {
        p_product_id: croissant,
        p_items: JSON.stringify([
          { ingredient_id: flour, quantity: "60", unit_code: "GMS" },
          { ingredient_id: butter, quantity: "25", unit_code: "GMS" },
          { ingredient_id: yeast, quantity: "1", unit_code: "PCS" },
        ]),
      }),
    );

    const r = await rpc(manager, "post_production", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, note: "Morning bake", items: [
        { product_id: croissant, quantity: "40" },
        { product_id: loaf, quantity: 30 }, // no recipe: just into stock
      ] }),
    });
    expect(r.entry_no).toBe(1);
    expect(await stockOf(db, croissant, biz.outletId)).toBe(40);
    expect(await stockOf(db, loaf, biz.outletId)).toBe(30);
    expect(await stockOf(db, flour, biz.outletId)).toBe(2.6); // 5 − 40 × 0.06
    expect(await stockOf(db, butter, biz.outletId)).toBe(-0.5); // 0.5 − 1.0: never blocks
    expect(await stockOf(db, yeast, biz.outletId)).toBe(-40);
    // The ingredients now below zero are reported.
    expect(r.short.map((x: Row) => x.product).sort()).toEqual(["Butter", "Yeast"]);
    const items = (await db.query<Row>(`select product_name, quantity::float8 q, ingredient_count from public.production_items where entry_id = $1 order by line_no`, [r.id])).rows;
    expect(items).toEqual([
      { product_name: "Fresh croissant", q: 40, ingredient_count: 3 },
      { product_name: "Fresh loaf", q: 30, ingredient_count: 0 },
    ]);

    await expectError(rpc(manager, "cancel_production", { p_entry_id: r.id, p_reason: "x" }), /reason/);
    await rpc(manager, "cancel_production", { p_entry_id: r.id, p_reason: "Entered twice" });
    expect(await stockOf(db, croissant, biz.outletId)).toBe(0);
    expect(await stockOf(db, flour, biz.outletId)).toBe(5);
    expect(await stockOf(db, butter, biz.outletId)).toBe(0.5);
    await expectError(rpc(manager, "cancel_production", { p_entry_id: r.id, p_reason: "Again" }), /already cancelled/);
    expect((await one(`select status from public.production_entries where id = $1`, [r.id])).status).toBe("cancelled");
  });

  it("checks people, items and quantities", async () => {
    const cake = await product("Plum cake");
    const untracked = await product("Service", { track_inventory: false });
    const post = (user: string, items: unknown[]) =>
      rpc(user, "post_production", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items }) });
    await expectError(post(cashier, [{ product_id: cake, quantity: "1" }]), /Not allowed/);
    await expectError(post(outsider, [{ product_id: cake, quantity: "1" }]), /Not allowed/);
    await expectError(post(manager, [{ product_id: cake, quantity: "0" }]), /how many/);
    await expectError(post(manager, [{ product_id: untracked, quantity: "1" }]), /not tracked/);
    await expectError(post(manager, [{ product_id: cake, quantity: "1" }, { product_id: cake, quantity: "1" }]), /listed twice/);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.production_entries`))).toHaveLength(0);
  });
});

// ── purchases (C03: distributor delivery) ───────────────────────────────────

describe("C03 distributor delivery", () => {
  let biscuits: string, namkeen: string, cream: string;
  let deliveryBill: string, oldBill: string;

  it("free goods go into stock at zero cost and lower the cost per pack", async () => {
    biscuits = await product("Glucose biscuits ₹10");
    namkeen = await product("Namkeen 200 g");
    deliveryBill = await postedBill([
      { productId: biscuits, description: "Glucose biscuits", qty: 1200, free: 120, taxable: 9_144_00 },
      { productId: namkeen, description: "Namkeen 200 g", qty: 48, short: 4, taxable: 1_828_80 },
    ]);
    expect(await stockOf(db, biscuits, biz.outletId)).toBe(1320);
    const cost = await one(`select purchase_price_paise from public.product_costs where product_id = $1`, [biscuits]);
    expect(Number(cost.purchase_price_paise)).toBe(6_93); // ₹9,144 ÷ 1,320
    const items = await billItems(deliveryBill);
    expect(items[0]).toMatchObject({ itc_eligible: true });
    expect(Number(items[0].free_quantity)).toBe(120);
  });

  it("a short supply adds only what arrived and raises a claim of ₹160.02", async () => {
    expect(await stockOf(db, namkeen, biz.outletId)).toBe(44);
    const nCost = await one(`select purchase_price_paise from public.product_costs where product_id = $1`, [namkeen]);
    expect(Number(nCost.purchase_price_paise)).toBe(38_10);
    const claim = await one(`select * from public.purchase_returns where purchase_bill_id = $1`, [deliveryBill]);
    expect(claim).toMatchObject({ kind: "shortage", status: "posted" });
    expect(claim.document_number).toMatch(/^DN\/\d{4}\/00001$/);
    expect(Number(claim.taxable_paise)).toBe(152_40);
    expect(Number(claim.cgst_paise) + Number(claim.sgst_paise)).toBe(7_62);
    expect(Number(claim.total_paise)).toBe(160_02);
    const bill = await one(`select * from public.purchase_bills where id = $1`, [deliveryBill]);
    expect(Number(bill.returned_paise)).toBe(160_02);
    expect(bill.due_date).toBeTruthy();
    expect(new Date(bill.due_date).toISOString().slice(0, 10)).toBe("2026-12-15"); // 14 credit days
    expect(bill.payment_status).toBe("partial");
  });

  it("an expiry return makes a debit note against the original bill and takes stock out of that batch", async () => {
    cream = await product("Cream biscuits ₹30");
    oldBill = await postedBill(
      [{ productId: cream, description: "Cream biscuits", qty: 72, taxable: 1_645_92, batch: "CB-0911", expiry: "2026-12-23", mrp: 30_00 }],
      { vendor_invoice_date: "2026-11-10" },
    );
    expect(await stockOf(db, cream, biz.outletId)).toBe(72);
    const batch = await one(`select * from public.stock_batches where purchase_bill_id = $1`, [oldBill]);
    expect(batch).toMatchObject({ batch_no: "CB-0911" });
    expect(Number(batch.received_qty)).toBe(72);
    // Bought with an expiry: the product now asks for batch and expiry by itself.
    expect((await one(`select track_batches from public.products where id = $1`, [cream])).track_batches).toBe(true);

    const before = await one(`select total_paise, cgst_paise from public.purchase_bills where id = $1`, [oldBill]);
    const clientUuid = randomUUID();
    const r = await rpc(manager, "post_purchase_return", { p: JSON.stringify({
      client_uuid: clientUuid, purchase_bill_id: oldBill, reason: "Expires in 4 days",
      items: [{ purchase_bill_item_id: (await billItems(oldBill))[0].id, quantity: "36", batch_id: batch.id }],
    }) });
    expect(r.document_number).toMatch(/^DN\/\d{4}\/00002$/);
    // 36 of 72: half the taxable and half the GST.
    const note = await one(`select * from public.purchase_returns where id = $1`, [r.id]);
    expect(Number(note.taxable_paise)).toBe(822_96);
    expect(Number(note.cgst_paise)).toBe(Math.round(Number(before.cgst_paise) / 2));
    expect(Number(note.total_paise)).toBe(Number(r.total_paise));
    expect(await stockOf(db, cream, biz.outletId)).toBe(36);
    const mv = await one(`select movement_type, quantity_delta::float8 q from public.stock_movements where source_table = 'purchase_returns' and source_id = $1`, [r.id]);
    expect(mv).toEqual({ movement_type: "purchase_return", q: -36 });

    // A retry returns the same note.
    const again = await rpc(manager, "post_purchase_return", { p: JSON.stringify({ client_uuid: clientUuid, purchase_bill_id: oldBill, items: [] }) });
    expect(again.id).toBe(r.id);

    // The rest of the line; the last return takes exactly what is left.
    await expectError(
      rpc(manager, "post_purchase_return", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: oldBill,
        items: [{ purchase_bill_item_id: (await billItems(oldBill))[0].id, quantity: "37" }] }) }),
      /Only 36 PCS/,
    );
    const r2 = await rpc(manager, "post_purchase_return", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: oldBill,
      items: [{ purchase_bill_item_id: (await billItems(oldBill))[0].id, quantity: "36" }] }) });
    const sum = await one(`select sum(total_paise)::bigint t from public.purchase_returns where purchase_bill_id = $1 and status = 'posted'`, [oldBill]);
    expect(Number(sum.t)).toBe(Number(before.total_paise));
    const b = await one(`select returned_paise, payment_status from public.purchase_bills where id = $1`, [oldBill]);
    expect(b).toMatchObject({ payment_status: "paid" });
    // Fully returned: no payment can be recorded any more.
    await expectError(
      asUser(db, manager, (s) => s.query(`insert into public.purchase_payments (purchase_bill_id, business_id, amount_paise, mode) values ($1, $2, 100, 'cash')`, [oldBill, biz.id])),
      /less its debit notes/,
    );
    // A cancelled return puts the stock back.
    await rpc(manager, "cancel_purchase_return", { p_return_id: r2.id, p_reason: "Supplier refused" });
    expect(await stockOf(db, cream, biz.outletId)).toBe(36);
    expect(Number((await one(`select returned_paise from public.purchase_bills where id = $1`, [oldBill])).returned_paise)).toBe(Number(note.total_paise));
  });

  it("supplier ledger: invoice − ₹5,000 paid − return − shortage = balance; paying settles the oldest bill first", async () => {
    const rows = await asUser(db, owner, (s) => s.query<Row>(`select * from public.vendor_payables($1)`, [biz.id]));
    const due = Number(rows.find((r) => r.vendor_id === vendor)!.outstanding_paise);
    const bills = (await db.query<Row>(`select total_paise, amount_paid_paise, returned_paise from public.purchase_bills where vendor_id = $1 and status = 'posted'`, [vendor])).rows;
    const expected = bills.reduce((a, b) => a + Math.max(Number(b.total_paise) - Number(b.amount_paid_paise) - Number(b.returned_paise), 0), 0);
    expect(due).toBe(expected);

    const r = await rpc(owner, "pay_vendor", { p: JSON.stringify({ client_uuid: randomUUID(), vendor_id: vendor, amount_paise: 5_000_00, mode: "upi", reference: "UTR9" }) });
    // The old bill (10 Nov) is settled before the 1 Dec delivery.
    expect(r.settled[0]).toMatchObject({ bill_id: oldBill });
    const paidTotal = r.settled.reduce((a: number, s: Row) => a + Number(s.amount_paise), 0);
    expect(paidTotal).toBe(5_000_00);
    const after = await asUser(db, owner, (s) => s.query<Row>(`select * from public.vendor_payables($1)`, [biz.id]));
    expect(Number(after.find((x) => x.vendor_id === vendor)!.outstanding_paise)).toBe(due - 5_000_00);

    await expectError(
      rpc(owner, "pay_vendor", { p: JSON.stringify({ client_uuid: randomUUID(), vendor_id: vendor, amount_paise: 99_999_999_00, mode: "cash" }) }),
      /more than the/,
    );
    await expectError(rpc(cashier, "pay_vendor", { p: JSON.stringify({ client_uuid: randomUUID(), vendor_id: vendor, amount_paise: 100, mode: "cash" }) }), /Not allowed/);
    await expectError(rpc(outsider, "pay_vendor", { p: JSON.stringify({ client_uuid: randomUUID(), vendor_id: vendor, amount_paise: 100, mode: "cash" }) }), /Not allowed/);

    // Removing the payment takes its bill payments off again.
    await rpc(owner, "delete_supplier_payment", { p_id: r.id });
    const restored = await asUser(db, owner, (s) => s.query<Row>(`select * from public.vendor_payables($1)`, [biz.id]));
    expect(Number(restored.find((x) => x.vendor_id === vendor)!.outstanding_paise)).toBe(due);
    await expectError(rpc(owner, "delete_supplier_payment", { p_id: r.id }), /already removed/);
  });

  it("the shortage claim is matched with the supplier's credit note; then it cannot be cancelled", async () => {
    const claim = await one(`select id from public.purchase_returns where purchase_bill_id = $1 and kind = 'shortage'`, [deliveryBill]);
    await rpc(manager, "match_purchase_return", { p_return_id: claim.id, p_credit_note_no: "SCN-77", p_credit_note_date: "2026-12-08" });
    const m = await one(`select vendor_credit_note_no, matched_at from public.purchase_returns where id = $1`, [claim.id]);
    expect(m.vendor_credit_note_no).toBe("SCN-77");
    await expectError(rpc(manager, "cancel_purchase_return", { p_return_id: claim.id, p_reason: "Arrived" }), /credit note/);
    await expectError(db.query(`update public.purchase_returns set total_paise = 1, taxable_paise = 1 where id = $1`, [claim.id]), /cannot be edited/);
  });

  it("cancelling a shortage claim means the goods arrived: they go into stock", async () => {
    const chips = await product("Chips");
    const bill = await postedBill([{ productId: chips, qty: 10, short: 2, taxable: 100_00 }]);
    expect(await stockOf(db, chips, biz.outletId)).toBe(8);
    const claim = await one(`select id from public.purchase_returns where purchase_bill_id = $1`, [bill]);
    await rpc(manager, "cancel_purchase_return", { p_return_id: claim.id, p_reason: "Came next day" });
    expect(await stockOf(db, chips, biz.outletId)).toBe(10);
    // The bill can still be cancelled; all 10 leave stock again.
    await rpc(manager, "cancel_purchase_bill", { p_bill_id: bill, p_reason: "Wrong supplier" });
    expect(await stockOf(db, chips, biz.outletId)).toBe(0);
  });

  it("a bill with a return cannot be cancelled until the return is cancelled", async () => {
    const jam = await product("Jam");
    const bill = await postedBill([{ productId: jam, qty: 10, taxable: 500_00 }]);
    const line = (await billItems(bill))[0];
    const r = await rpc(manager, "post_purchase_return", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, items: [{ purchase_bill_item_id: line.id, quantity: "2" }] }) });
    await expectError(rpc(manager, "cancel_purchase_bill", { p_bill_id: bill, p_reason: "Oops" }), /debit notes/);
    await rpc(manager, "cancel_purchase_return", { p_return_id: r.id, p_reason: "Kept it" });
    await rpc(manager, "cancel_purchase_bill", { p_bill_id: bill, p_reason: "Oops" });
    expect(await stockOf(db, jam, biz.outletId)).toBe(0);
  });

  it("returns respect the negative-stock rule, permissions and the business", async () => {
    const soap = await product("Soap");
    const bill = await postedBill([{ productId: soap, qty: 5, taxable: 100_00 }]);
    const line = (await billItems(bill))[0];
    await db.query(`insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, -4, 'sale')`, [biz.id, biz.outletId, soap]);
    await db.query(`update public.businesses set allow_negative_stock = false where id = $1`, [biz.id]);
    const ret = (user: string, qty: string) =>
      rpc(user, "post_purchase_return", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, items: [{ purchase_bill_item_id: line.id, quantity: qty }] }) });
    await expectError(ret(manager, "3"), /Not enough stock/);
    await db.query(`update public.businesses set allow_negative_stock = true where id = $1`, [biz.id]);
    await expectError(ret(cashier, "1"), /Not allowed/);
    await expectError(ret(outsider, "1"), /Not allowed/);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.purchase_returns`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.purchase_return_items`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.supplier_payments`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.stock_batches`))).toHaveLength(0);
    // Cashier has no purchases.view.
    expect(await asUser(db, cashier, (s) => s.query(`select id from public.purchase_returns`))).toHaveLength(0);
  });

  it("the GST credit flag is kept per line", async () => {
    const boxes = await product("Packaging boxes", { gst_rate: 18 });
    const bill = await postedBill([{ productId: boxes, qty: 100, taxable: 1_000_00, gstRate: 18, itc: false }]);
    expect((await billItems(bill))[0].itc_eligible).toBe(false);
  });
});

// ── batches ─────────────────────────────────────────────────────────────────

describe("batch_stock", () => {
  it("assumes the oldest batch was sold first", async () => {
    const detergent = await product("Detergent 1 kg", { gst_rate: 18 });
    await db.query(`update public.products set track_batches = true where id = $1`, [detergent]);
    await postedBill([{ productId: detergent, qty: 10, taxable: 1_000_00, gstRate: 18, batch: "OLD", expiry: "2026-12-20", mrp: 135_00 }], { vendor_invoice_date: "2026-11-01" });
    await postedBill([{ productId: detergent, qty: 10, taxable: 1_050_00, gstRate: 18, batch: "NEW", expiry: "2027-06-01", mrp: 140_00 }], { vendor_invoice_date: "2026-12-01" });
    await db.query(`insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, -6, 'sale')`, [biz.id, biz.outletId, detergent]);
    const rows = await asUser(db, manager, (s) => s.query<Row>(`select batch_no, mrp_paise, remaining_qty::float8 r from public.batch_stock($1, $2) where product_id = $3 order by received_on`, [biz.id, biz.outletId, detergent]));
    expect(rows).toEqual([
      { batch_no: "OLD", mrp_paise: 13500, r: 4 },
      { batch_no: "NEW", mrp_paise: 14000, r: 10 },
    ]);
    expect(await asUser(db, outsider, (s) => s.query(`select * from public.batch_stock($1, $2)`, [biz.id, biz.outletId]))).toHaveLength(0);
  });
});

// ── clearance rules ─────────────────────────────────────────────────────────

describe("clearance_rules", () => {
  it("members read them, products.manage writes them, other businesses see nothing", async () => {
    const puff = await product("Puff for clearance");
    const insert = (user: string) =>
      asUser(db, user, (s) => s.query(
        `insert into public.clearance_rules (business_id, name, percent_off, starts_at, product_ids) values ($1, 'Night clearance', 50, '20:30', $2) returning id`,
        [biz.id, [puff]]));
    await expectError(insert(cashier), /row-level security/);
    const [row] = await insert(manager);
    expect(row.id).toBeTruthy();
    expect(await asUser(db, cashier, (s) => s.query(`select id from public.clearance_rules`))).toHaveLength(1);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.clearance_rules`))).toHaveLength(0);
    await expectError(asUser(db, manager, (s) => s.query(
      `insert into public.clearance_rules (business_id, name, percent_off, starts_at, ends_at, product_ids) values ($1, 'Bad', 50, '21:00', '20:00', $2)`,
      [biz.id, [puff]])), /clearance_rules_window/);
    await expectError(asUser(db, manager, (s) => s.query(
      `insert into public.clearance_rules (business_id, outlet_id, name, percent_off, starts_at, product_ids) values ($1, $2, 'X', 50, '20:00', $3)`,
      [biz.id, other.outletId, [puff]])), /Outlet does not belong/);
  });

  it("clearance_allowance_paise lets the rule's discount through, and only in its hours", async () => {
    const croissant = await product("Croissant for clearance");
    const loaf = await product("Loaf not on clearance");
    await asUser(db, manager, (s) => s.query(
      `insert into public.clearance_rules (business_id, outlet_id, name, percent_off, starts_at, product_ids) values ($1, $2, 'After 8:30', 50, '20:30', $3)`,
      [biz.id, biz.outletId, [croissant]]));
    const items = JSON.stringify([
      { product_id: croissant, quantity: "6", unit_price_paise: 40_00, discount_paise: 120_00 }, // 50 % of 240
      { product_id: loaf, quantity: "1", unit_price_paise: 50_00, discount_paise: 10_00 },       // the cashier's own
      { product_id: null, description: "Bag", quantity: "1", unit_price_paise: 5_00, discount_paise: 0 },
    ]);
    const at = (iso: string) => asService(db, (s) => s.one<{ v: string }>(
      `select public.clearance_allowance_paise($1, $2, $3::jsonb, $4::timestamptz) as v`, [biz.id, biz.outletId, items, iso]));
    expect(Number((await at("2026-12-19T15:15:00Z")).v)).toBe(120_00); // 8:45 pm IST
    expect(Number((await at("2026-12-19T14:45:00Z")).v)).toBe(0);      // 8:15 pm IST
    expect(Number((await at("2026-12-19T18:29:00Z")).v)).toBe(120_00); // 11:59 pm IST
  });

  it("a cashier with no discount limit can bill at the clearance price, but not a cent more", async () => {
    const tart = await product("Tart on all-day clearance", { sale_price_paise: 40_00 });
    await asUser(db, manager, (s) => s.query(
      `insert into public.clearance_rules (business_id, outlet_id, name, percent_off, starts_at, product_ids) values ($1, $2, 'All day', 50, '00:00', $3)`,
      [biz.id, biz.outletId, [tart]]));
    const sale = (discountPaise: number) => {
      const payload = buildInvoicePayload({
        businessId: biz.id, outletId: biz.outletId,
        lines: [{ productId: tart, quantity: 2, unitPricePaise: 40_00, gstRate: 5, hsnCode: "1905", discountPaise }],
      });
      return asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: cashier, p: JSON.stringify(payload) }));
    };
    const ok = await sale(40_00); // 50 % of ₹80: the owner's clearance, not the cashier's discount
    expect(ok.invoice_id).toBeTruthy();
    await expectError(sale(41_00), /above your limit/); // ₹1 more is the cashier's own discount
  });
});
