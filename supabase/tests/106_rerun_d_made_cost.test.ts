import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asUser, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";

/*
 * 30-case re-run, group d (20261222040100): "Made today" sends its lines in the screen's order (by
 * name), so "Butter Croissant" comes before "Croissant Dough". The croissant must still get its cost
 * from the dough's recipe (D29: dough ₹166.60 a kg → croissant ₹13.33; almond croissant ₹30.73).
 */

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string;
let biz: TestBusiness;

async function item(name: string, unit: string, paise?: number) {
  const id = await createProduct(db, biz, { name, gst_rate: 5, hsn_code: "1905" } as never);
  await db.query(`update public.products set unit_code = $2 where id = $1`, [id, unit]);
  if (paise) await db.query(`insert into public.product_costs (product_id, business_id, purchase_price_paise) values ($1, $2, $3)`, [id, biz.id, paise]);
  await db.query(
    `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 100, 'opening')`,
    [biz.id, biz.outletId, id],
  );
  return id;
}

const recipe = (productId: string, items: Array<[string, string, string]>) =>
  asUser(db, owner, (s) =>
    s.rpc("save_recipe", { p_product_id: productId, p_items: JSON.stringify(items.map(([ingredient_id, quantity, unit_code]) => ({ ingredient_id, quantity, unit_code }))) }),
  );

const produce = (items: Array<Record<string, string>>) =>
  asUser(db, owner, (s) => s.rpc<Row>("post_production", { p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, items }) }));

const costOf = async (id: string) =>
  Number((await db.query<Row>(`select purchase_price_paise from public.product_costs where product_id = $1`, [id])).rows[0]?.purchase_price_paise ?? 0);

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "negi@ovenfresh.in", "Mrs Negi");
  biz = await createBusiness(db, owner, { name: "Oven Fresh Bakery", prefix: "O" });
}, 240_000);

describe("made items are costed whatever the order of the lines (re-run D29)", () => {
  it("croissants listed before their dough still cost ₹13.33; almond croissants ₹30.73", async () => {
    const flour = await item("Flour", "KGS", 40_00);
    const butter = await item("Butter", "KGS", 520_00);
    const milk = await item("Milk", "LTR", 56_00);
    const sugar = await item("Sugar", "KGS", 44_00);
    const yeast = await item("Yeast", "KGS", 300_00);
    const salt = await item("Salt", "KGS", 20_00);
    const almondFlour = await item("Almond flour", "KGS", 900_00);
    const eggs = await item("Eggs", "PCS", 7_00);
    const flakes = await item("Flaked almonds", "KGS", 1100_00);
    const dough = await item("Croissant Dough", "KGS");
    const croissant = await item("Butter Croissant", "PCS");
    const cream = await item("Almond Cream", "KGS");
    const almond = await item("Almond Croissant", "PCS");
    await recipe(dough, [[flour, "0.5", "KGS"], [butter, "0.25", "KGS"], [milk, "0.2", "LTR"], [sugar, "0.05", "KGS"], [yeast, "0.01", "KGS"], [salt, "0.01", "KGS"]]);
    await recipe(croissant, [[dough, "80", "GMS"]]);
    await recipe(cream, [[almondFlour, "0.3333", "KGS"], [butter, "0.25", "KGS"], [sugar, "0.25", "KGS"], [eggs, "5", "PCS"]]);
    await recipe(almond, [[croissant, "1", "PCS"], [cream, "25", "GMS"], [flakes, "5", "GMS"]]);

    // The screen's order: Butter Croissant before Croissant Dough; 146 good + 4 burnt.
    await produce([{ product_id: croissant, quantity: "146", wasted: "4" }, { product_id: dough, quantity: "12" }]);
    expect(await costOf(croissant)).toBe(13_33);
    expect(await costOf(dough)).toBe(166_60);
    expect(await stockOf(db, croissant, biz.outletId)).toBe(246);

    // Next morning: Almond Cream and Almond Croissant (cream listed first, croissant priced already).
    await produce([{ product_id: cream, quantity: "1.2" }, { product_id: almond, quantity: "19" }]);
    expect(await costOf(cream)).toBe(475_97);
    expect(await costOf(almond)).toBe(30_73);
  });

  it("an almond croissant made before anything else was costed: priced through two recipe levels", async () => {
    const base = await item("Base", "KGS", 100_00);
    const mid = await item("Mid", "KGS");
    const top = await item("Top", "PCS");
    await recipe(mid, [[base, "1", "KGS"]]);
    await recipe(top, [[mid, "0.5", "KGS"]]);
    await produce([{ product_id: top, quantity: "2" }]);
    expect(await costOf(top)).toBe(50_00);
    expect(await costOf(mid)).toBe(0); // not made, so not given a cost of its own
  });

  it("leaves the cost alone while an ingredient (or a sub-recipe's) has no price", async () => {
    const cocoa = await item("Cocoa", "KGS");
    const mix = await item("Brownie mix", "KGS");
    const cake = await item("Brownie", "PCS", 25_00);
    await recipe(mix, [[cocoa, "0.2", "KGS"]]);
    await recipe(cake, [[mix, "50", "GMS"]]);
    await produce([{ product_id: cake, quantity: "10" }]);
    expect(await costOf(cake)).toBe(25_00);
  });
});
