import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

// 30-case run, group d: re-packed / baked items sold after "Made today" (D08, D29), made items costed from their recipe (D29)
// and a count taken while the shop sells (D25).

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string;
let biz: TestBusiness;

async function item(name: string, unit: string, over: Record<string, unknown> = {}) {
  const id = await createProduct(db, biz, { name, gst_rate: 5, hsn_code: "1006", ...over } as never);
  await db.query(`update public.products set unit_code = $2 where id = $1`, [id, unit]);
  return id;
}

/** A movement at a given time (minutes from now; negative = earlier). */
async function move(productId: string, qty: number, minutes: number, type = "sale") {
  await db.query(
    `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type, created_at)
     values ($1, $2, $3, $4, $5, now() + make_interval(mins => $6))`,
    [biz.id, biz.outletId, productId, qty, type, minutes],
  );
}

async function sell(lines: PayloadLine[]) {
  const payload = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines });
  const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) }));
  return r.invoice_id as string;
}

function recipe(productId: string, items: Array<{ ingredient_id: string; quantity: string; unit_code: string }>) {
  return asUser(db, owner, (s) => s.rpc("save_recipe", { p_product_id: productId, p_items: JSON.stringify(items) }));
}

function produce(items: Array<{ product_id: string; quantity: string }>) {
  return asUser(db, owner, (s) => s.rpc<Row>("post_production", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items }) }));
}

function count(items: Array<Record<string, unknown>>) {
  return asUser(db, owner, (s) => s.rpc<Row>("post_stock_count", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items }) }));
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "ramesh@lakshmi.in", "Ramesh");
  biz = await createBusiness(db, owner, { name: "Lakshmi Provision Stores", prefix: "L" });
});

describe("a made item's ingredients leave stock once (D08 re-pack, D29 bakery)", () => {
  it("re-packed rice pouches: production takes the loose rice, the sale takes only the pouches", async () => {
    const loose = await item("Rice loose", "KGS", { gst_rate: 0 });
    await move(loose, 25, -60, "opening");
    const pouch = await item("Rice 1 kg pouch", "PCS", { sale_price_paise: 66_00 });
    await recipe(pouch, [{ ingredient_id: loose, quantity: "1", unit_code: "KGS" }]);
    await produce([{ product_id: pouch, quantity: "10" }]);
    expect(await stockOf(db, loose, biz.outletId)).toBe(15);
    expect(await stockOf(db, pouch, biz.outletId)).toBe(10);

    const bill = await sell([{ productId: pouch, description: "Rice 1 kg pouch", quantity: 2, unitPricePaise: 66_00, gstRate: 5, hsnCode: "1006" }]);
    expect(await stockOf(db, pouch, biz.outletId)).toBe(8);
    expect(await stockOf(db, loose, biz.outletId)).toBe(15); // was 13: taken a second time
    const used = await db.query(`select 1 from public.stock_movements where source_id = $1 and movement_type = 'consumption'`, [bill]);
    expect(used.rows).toHaveLength(0);
  });

  it("dishes and stock items never made through Made today still use their recipe on sale", async () => {
    const milk = await item("Milk", "LTR", { gst_rate: 0 });
    await move(milk, 10, -60, "opening");
    const latte = await item("Latte", "PCS", { track_inventory: false, sale_price_paise: 150_00 });
    await recipe(latte, [{ ingredient_id: milk, quantity: "200", unit_code: "MLT" }]);
    const shake = await item("Bottled shake", "PCS", { sale_price_paise: 90_00 });
    await recipe(shake, [{ ingredient_id: milk, quantity: "300", unit_code: "MLT" }]);
    await move(shake, 5, -60, "opening");
    await sell([
      { productId: latte, description: "Latte", quantity: 2, unitPricePaise: 150_00, gstRate: 5, hsnCode: "996331" },
      { productId: shake, description: "Bottled shake", quantity: 1, unitPricePaise: 90_00, gstRate: 5, hsnCode: "0402" },
    ]);
    expect(await stockOf(db, milk, biz.outletId)).toBe(9.3); // 10 − 2 × 0.2 − 0.3
  });

  it("a cancelled production does not count as made", async () => {
    const flour = await item("Flour", "KGS", { gst_rate: 0 });
    await move(flour, 5, -60, "opening");
    const bun = await item("Bun", "PCS", { sale_price_paise: 20_00 });
    await recipe(bun, [{ ingredient_id: flour, quantity: "100", unit_code: "GMS" }]);
    const r = await produce([{ product_id: bun, quantity: "10" }]);
    await asUser(db, owner, (s) => s.rpc("cancel_production", { p_entry_id: r.id, p_reason: "Entered by mistake" }));
    expect(await stockOf(db, flour, biz.outletId)).toBe(5);
    await move(bun, 3, -30, "opening");
    await sell([{ productId: bun, description: "Bun", quantity: 1, unitPricePaise: 20_00, gstRate: 5, hsnCode: "1905" }]);
    expect(await stockOf(db, flour, biz.outletId)).toBe(4.9);
  });
});

describe("a count taken while the shop sells (D25)", () => {
  it("works out each difference at the moment the row was counted", async () => {
    const oil = await item("Sunflower oil 1 L", "PCS");
    const noodles = await item("Noodles 70 g", "PCS");
    const sugar = await item("Sugar loose", "KGS");
    await move(oil, 64, -120, "opening");
    await move(noodles, 300, -120, "opening");
    await move(sugar, 182.4, -120, "opening");
    // Sold before each item was counted.
    await move(noodles, -6, -100);
    await move(sugar, -4.5, -95);
    // 10:00 the noodles delivery (after they were counted), then sales after counting.
    await move(noodles, 48, -60, "purchase");
    await move(oil, -4, -10);
    await move(noodles, -11, -10);
    await move(sugar, -6, -10);

    const r = await count([
      { product_id: oil, counted: "63", reason: "recount", counted_at: minutesAgo(105) },
      { product_id: noodles, counted: "262", reason: "damage", counted_at: minutesAgo(100 - 1) },
      { product_id: sugar, counted: "176", reason: "recount", counted_at: minutesAgo(90) },
    ]);
    expect(r.changed).toBe(3);
    // Stock after posting = counted + what moved since (not simply the counted number).
    expect(await stockOf(db, oil, biz.outletId)).toBe(59);
    expect(await stockOf(db, noodles, biz.outletId)).toBe(299);
    expect(await stockOf(db, sugar, biz.outletId)).toBe(170);
    const lines = (await db.query<Row>(
      `select product_id, system_qty::float8 s, counted_qty::float8 c, variance::float8 v, reason, counted_at is not null as timed
       from public.stock_count_items where count_id = $1`, [r.id])).rows;
    const by = (id: string) => lines.find((l) => l.product_id === id);
    expect(by(oil)).toMatchObject({ s: 64, c: 63, v: -1, reason: "recount", timed: true });
    expect(by(noodles)).toMatchObject({ s: 294, c: 262, v: -32, reason: "damage" });
    expect(by(sugar)).toMatchObject({ s: 177.9, v: -1.9 });
  });

  it("without a time, or with a time in the future or from yesterday, it counts against the stock at saving", async () => {
    const salt = await item("Salt 1 kg", "PCS", { gst_rate: 0 });
    await move(salt, 140, -120, "opening");
    await move(salt, -4, -10);
    const r1 = await count([{ product_id: salt, counted: "130", counted_at: minutesAgo(-30) }]);
    expect(await stockOf(db, salt, biz.outletId)).toBe(130);
    const butter = await item("Butter 100 g", "PCS");
    await move(butter, 40, -3000, "opening");
    await move(butter, -3, -10);
    await count([{ product_id: butter, counted: "33", counted_at: minutesAgo(20 * 60) }]);
    expect(await stockOf(db, butter, biz.outletId)).toBe(33);
    await count([{ product_id: butter, counted: "33", counted_at: "not a date" }]);
    expect(await stockOf(db, butter, biz.outletId)).toBe(33);
    const line = await db.query<Row>(`select counted_at from public.stock_count_items where count_id = $1`, [r1.id]);
    expect(line.rows[0].counted_at).toBeNull();
  });
});

describe("a made item is costed from its recipe (D29)", () => {
  const price = (id: string, paise: number) =>
    db.query(`insert into public.product_costs (product_id, business_id, purchase_price_paise) values ($1, $2, $3)`, [id, biz.id, paise]);
  const costOf = async (id: string) =>
    Number((await db.query<Row>(`select purchase_price_paise from public.product_costs where product_id = $1`, [id])).rows[0]?.purchase_price_paise ?? 0);

  it("dough at ₹166.60 a kg makes a croissant of 80 g cost ₹13.33; burnt ones are then valued", async () => {
    const items: Record<string, string> = {};
    for (const [name, paise] of [["Maida", 40_00], ["White butter", 520_00], ["Dairy milk", 56_00], ["Castor sugar", 44_00], ["Dry yeast", 300_00], ["Rock salt", 20_00]] as const) {
      items[name] = await item(name, name === "Dairy milk" ? "LTR" : "KGS");
      await price(items[name], paise);
      await move(items[name], 20, -60, "opening");
    }
    const dough = await item("Croissant dough", "KGS");
    const croissant = await item("Croissant", "PCS", { sale_price_paise: 90_00 });
    await recipe(dough, [
      { ingredient_id: items["Maida"], quantity: "0.5", unit_code: "KGS" },
      { ingredient_id: items["White butter"], quantity: "0.25", unit_code: "KGS" },
      { ingredient_id: items["Dairy milk"], quantity: "0.2", unit_code: "LTR" },
      { ingredient_id: items["Castor sugar"], quantity: "0.05", unit_code: "KGS" },
      { ingredient_id: items["Dry yeast"], quantity: "0.01", unit_code: "KGS" },
      { ingredient_id: items["Rock salt"], quantity: "0.01", unit_code: "KGS" },
    ]);
    await recipe(croissant, [{ ingredient_id: dough, quantity: "80", unit_code: "GMS" }]);
    await produce([{ product_id: dough, quantity: "12" }, { product_id: croissant, quantity: "150" }]);
    expect(await costOf(dough)).toBe(166_60);
    expect(await costOf(croissant)).toBe(13_33);
    expect(await stockOf(db, dough, biz.outletId)).toBe(0);
    expect(await stockOf(db, items["Maida"], biz.outletId)).toBe(14);
  });

  it("leaves the cost alone while an ingredient has no price", async () => {
    const cocoa = await item("Cocoa", "KGS");
    const cake = await item("Brownie", "PCS");
    await price(cake, 25_00);
    await recipe(cake, [{ ingredient_id: cocoa, quantity: "20", unit_code: "GMS" }]);
    await produce([{ product_id: cake, quantity: "10" }]);
    expect(await costOf(cake)).toBe(25_00);
  });
});

