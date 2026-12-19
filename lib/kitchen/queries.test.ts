import { describe, expect, it } from "vitest";
import type { AppContext } from "@/lib/auth/context";
import { addDays, istDateString } from "@/lib/dates";
import type { Business } from "@/lib/types/db";
import { partitionPickup } from "./pickup";
import { loadKitchenBoard, loadPickupOrders } from "./queries";

/**
 * A tiny stand-in for the Supabase query builder: it applies eq / neq / is /
 * not / in / gte filters to canned rows (a filter on a column the row does not
 * have passes) and ignores ordering, so these tests cover how the loaders shape
 * rows, not SQL. Embedded resources are given on the rows as they would come back.
 */
type Row = Record<string, unknown>;

interface FakeQuery extends PromiseLike<{ data: unknown; error: { message: string } | null }> {
  select(columns: string): FakeQuery;
  eq(column: string, value: unknown): FakeQuery;
  neq(column: string, value: unknown): FakeQuery;
  is(column: string, value: unknown): FakeQuery;
  not(column: string, op: string, value: unknown): FakeQuery;
  in(column: string, values: readonly unknown[]): FakeQuery;
  gte(column: string, value: string): FakeQuery;
  order(column: string, opts?: unknown): FakeQuery;
  limit(n: number): FakeQuery;
}

/** Every builder call, as `table.method(args)`, so a test can check the query's shape. */
type Call = [table: string, method: string, ...args: unknown[]];

function fakeSupabase(tables: Record<string, Row[]>, failing: string[] = [], calls: Call[] = []) {
  const from = (table: string): FakeQuery => {
    let rows = [...(tables[table] ?? [])];
    const has = (r: Row, c: string) => Object.prototype.hasOwnProperty.call(r, c);
    const log = (method: string, ...args: unknown[]) => calls.push([table, method, ...args]);
    const q: FakeQuery = {
      select: (columns) => (log("select", columns), q),
      eq: (c, v) => ((rows = rows.filter((r) => !has(r, c) || r[c] === v)), q),
      neq: (c, v) => ((rows = rows.filter((r) => !has(r, c) || r[c] !== v)), q),
      is: (c, v) => ((rows = rows.filter((r) => (r[c] ?? null) === v)), q),
      not: (c, _op, v) => ((rows = rows.filter((r) => (r[c] ?? null) !== v)), q),
      in: (c, vs) => (log("in", c, vs), (rows = rows.filter((r) => !has(r, c) || vs.includes(r[c]))), q),
      gte: (c, v) => (log("gte", c, v), (rows = rows.filter((r) => !has(r, c) || String(r[c]) >= v)), q),
      order: (c, opts) => (log("order", c, opts), q),
      limit: () => q,
      then: (resolve, reject) => {
        const result = failing.includes(table) ? { data: null, error: { message: "boom" } } : { data: rows, error: null };
        return Promise.resolve(result).then(resolve, reject);
      },
    };
    return q;
  };
  return { from };
}

const BIZ = "b0000000-0000-4000-8000-000000000001";
const OUTLET = "c0000000-0000-4000-8000-000000000001";

function ctxFor(tables: Record<string, Row[]>, failing: string[] = [], calls: Call[] = []) {
  return {
    supabase: fakeSupabase(tables, failing, calls) as unknown as AppContext["supabase"],
    business: { id: BIZ } as Business,
    can: () => true,
  } as Pick<AppContext, "supabase" | "business" | "can">;
}

const minutesAgo = (m: number) => new Date(Date.now() - m * 60_000).toISOString();

function kitchenItem(id: string, product: Row | null, over: Row = {}): Row {
  return {
    id,
    business_id: BIZ,
    outlet_id: OUTLET,
    order_id: "order-1",
    kot_id: "kot-1",
    name: "Dish",
    variant_label: null,
    quantity: 1,
    unit_code: "NOS",
    modifiers: [],
    note: null,
    status: "sent",
    station_id: null,
    sent_at: minutesAgo(4),
    ready_at: null,
    created_at: minutesAgo(4),
    kot: { id: "kot-1", kot_no: 12, created_at: minutesAgo(4) },
    order: {
      id: "order-1",
      order_no: 41,
      order_type: "takeaway",
      channel: "counter",
      status: "settled",
      table_id: null,
      customer_name: "Riya",
      note: null,
    },
    product,
    ...over,
  };
}

describe("loadKitchenBoard", () => {
  const tables = {
    order_items: [
      kitchenItem("i-egg", { food_type: "egg", variant_of: null }),
      // A size without its own mark takes the main dish's.
      kitchenItem("i-size", { food_type: null, variant_of: "p-parent" }, { name: "Chicken roll", variant_label: "Large" }),
      // An open item has no product.
      kitchenItem("i-open", null, { name: "Special chai" }),
    ],
    products: [{ id: "p-parent", business_id: BIZ, food_type: "non_veg" }],
    dining_tables: [],
  };

  it("adds the veg marks to the tickets", async () => {
    const before = Date.now();
    const { tickets, serverNow } = await loadKitchenBoard(ctxFor(tables), OUTLET);
    expect(serverNow).toBeGreaterThanOrEqual(before);
    expect(tickets).toHaveLength(1);
    expect(tickets[0]).toMatchObject({ kot_no: 12, order_no: 41, customer_name: "Riya" });
    expect(Object.fromEntries(tickets[0].items.map((i) => [i.id, i.food_type]))).toEqual({
      "i-egg": "egg",
      "i-size": "non_veg",
      "i-open": null,
    });
  });

  it("still shows the tickets when the marks cannot be read", async () => {
    const { tickets } = await loadKitchenBoard(ctxFor(tables, ["products"]), OUTLET);
    expect(tickets[0].items.map((i) => i.food_type)).toEqual(["egg", null, null]);
  });

  it("puts a dish cancelled after the KOT on its ticket, struck through until the kitchen has seen it", async () => {
    const cancelled = kitchenItem("i-cancel", { food_type: "veg" }, {
      status: "void",
      void_reason: "guest changed mind",
      voided_at: minutesAgo(1),
      served_at: null,
      void_seen_at: null,
      name: "Cappuccino",
      quantity: 1,
      order: { id: "order-1", order_no: 41, order_type: "dine_in", channel: "captain", status: "open", customer_name: null, note: null, table: { name: "4" } },
    });
    const seen = kitchenItem("i-seen", null, { status: "void", voided_at: minutesAgo(1), served_at: null, void_seen_at: minutesAgo(0) });
    const { tickets } = await loadKitchenBoard(ctxFor({ ...tables, order_items: [...tables.order_items, cancelled, seen] }), OUTLET);
    expect(tickets).toHaveLength(1);
    expect(tickets[0].items).toHaveLength(3);
    expect(tickets[0].cancelled).toEqual([
      expect.objectContaining({ id: "i-cancel", name: "Cappuccino", quantity: 1, reason: "guest changed mind", food_type: "veg" }),
    ]);
  });
});

describe("loadPickupOrders", () => {
  const today = istDateString();
  const pickupOrder = (id: string, over: Row = {}): Row => ({
    id,
    business_id: BIZ,
    outlet_id: OUTLET,
    order_no: Number(id.replace(/\D/g, "")),
    order_date: today,
    order_type: "takeaway",
    channel: "counter",
    status: "settled",
    table_id: null,
    customer_name: null,
    created_at: minutesAgo(10),
    ready_at: null,
    handed_over_at: null,
    items: [],
    ...over,
  });

  it("reads today's token orders with their item counts", async () => {
    const ctx = ctxFor({
      orders: [
        pickupOrder("o1", { items: [{ status: "sent" }, { status: "ready" }, { status: "void" }] }),
        pickupOrder("o2", { ready_at: minutesAgo(1), customer_name: "Arjun Rao", items: [{ status: "ready" }] }),
        // Table orders and delivery orders are not for the pickup counter.
        pickupOrder("o3", { table_id: "t-1", items: [{ status: "sent" }] }),
        pickupOrder("o4", { order_type: "delivery", items: [{ status: "sent" }] }),
        // Yesterday morning's order is long gone.
        pickupOrder("o5", { order_date: addDays(today, -1), created_at: minutesAgo(20 * 60), items: [{ status: "ready" }] }),
      ],
    });
    const { orders, serverNow } = await loadPickupOrders(ctx, OUTLET);
    expect(serverNow).toBeGreaterThan(0);
    expect(orders.map((o) => o.id)).toEqual(["o1", "o2"]);
    expect(orders[0]).toMatchObject({ order_no: 1, cooking: 1, ready: 1, served: 0 });

    const board = partitionPickup(orders);
    expect(board.preparing.map((t) => t.order_no)).toEqual([1]);
    expect(board.ready).toEqual([expect.objectContaining({ order_no: 2, name: "Arjun" })]);
  });

  it("reads only orders with food in the kitchen or at the pass, newest first, from the window start", async () => {
    const calls: Call[] = [];
    await loadPickupOrders(ctxFor({ orders: [] }, [], calls), OUTLET);
    const orders = calls.filter(([table]) => table === "orders");
    const select = orders.find(([, method]) => method === "select")?.[2];
    // The inner join drops orders with nothing in the kitchen (handed over, all served), so a busy day never hides new tokens.
    expect(select).toContain("items:order_items!inner(status)");
    expect(orders).toContainEqual(["orders", "in", "items.status", ["sent", "preparing", "ready"]]);
    expect(orders).toContainEqual(["orders", "order", "created_at", { ascending: false }]);
    expect(orders.some(([, method, column]) => method === "gte" && column === "created_at")).toBe(true);
  });

  it("fails loudly when the orders cannot be read", async () => {
    await expect(loadPickupOrders(ctxFor({ orders: [] }, ["orders"]), OUTLET)).rejects.toThrow(/pickup screen/);
  });
});
