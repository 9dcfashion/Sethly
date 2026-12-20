import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, makeRestaurant, type Db, type TestBusiness } from "./harness";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

// Re-run group a, D01 (20261222010000): with "Shelf items served at the table" on, only
// shelf items with a table price start at the table; bread, cookies and cake brought to
// the counter stay goods at their own GST. One tap still serves any of them.

let db: Db;
let owner: string, cashier: string;
let biz: TestBusiness;
let coke: string, bread: string, table: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function items(orderId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.order_items where order_id = $1 order by created_at, id`, [orderId])).rows;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@crust.in", "Owner");
  cashier = await createUser(db, "neha@crust.in", "Neha");
  biz = await createBusiness(db, owner, { name: "Crust & Co", prefix: "C" });
  await makeRestaurant(db, biz);
  await addMember(db, biz, cashier, "cashier");
  coke = await createProduct(db, biz, { name: "Coke 300 ml can", gst_rate: 40, sale_price_paise: 40_00, hsn_code: "22021010", opening: 48 });
  bread = await createProduct(db, biz, { name: "Brown bread 400 g", gst_rate: 0, sale_price_paise: 55_00, hsn_code: "19059010", opening: 20 });
  await db.query(`update public.products set unit_code = 'NOS' where id = any($1)`, [[coke, bread]]);
  table = await asService(db, async (s) =>
    (await s.one<{ id: string }>(`insert into public.dining_tables (business_id, outlet_id, name) values ($1, $2, 'T4') returning id`, [biz.id, biz.outletId])).id,
  );
  await rpc(owner, "save_cafe_rules", {
    p: JSON.stringify({ outlet_id: biz.outletId, shelf_served_default: true, served_prices: [{ product_id: coke, served_price_paise: 60_00 }] }),
  });
}, 600_000);

describe("shelf goods on a dine-in order (D01)", () => {
  it("starts the Coke (table price ₹60) at the table and the bread (no table price) as nil-rated goods", async () => {
    const order = await rpc<Row>(cashier, "open_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "dine_in", channel: "counter", table_id: table, guests: 2 }),
    });
    await rpc(cashier, "add_order_shelf_items", { p_order_id: order.id, p_items: JSON.stringify([{ product_id: coke, quantity: 1 }]) });
    await rpc(cashier, "add_order_shelf_items", { p_order_id: order.id, p_items: JSON.stringify([{ product_id: bread, quantity: 1 }]) });
    const [c, b] = await items(order.id);
    expect(c).toMatchObject({ product_id: coke, restaurant_service: true, unit_price_paise: 6000 });
    expect(b).toMatchObject({ product_id: bread, restaurant_service: false, unit_price_paise: 5500, gst_rate: "0.00" });

    // Bread eaten at the table: one tap, at the shelf price.
    await rpc(cashier, "set_shelf_served", { p_item_id: b.id, p_served: true });
    expect((await items(order.id))[1]).toMatchObject({ restaurant_service: true, unit_price_paise: 5500 });
  });

  it("leaves an outlet with the switch off alone", async () => {
    await rpc(owner, "save_cafe_rules", { p: JSON.stringify({ outlet_id: biz.outletId, shelf_served_default: false }) });
    const order = await rpc<Row>(cashier, "open_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "takeaway", channel: "counter" }),
    });
    await rpc(cashier, "add_order_shelf_items", { p_order_id: order.id, p_items: JSON.stringify([{ product_id: coke, quantity: 2 }]) });
    expect((await items(order.id))[0]).toMatchObject({ restaurant_service: false, unit_price_paise: 4000 });
  });
});
