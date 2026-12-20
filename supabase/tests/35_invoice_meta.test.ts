import { beforeAll, describe, expect, it } from "vitest";
import { asService, createBusiness, createDb, createProduct, createUser, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// Wave-2 seam (20261221000000): payload "meta" lands on sales_invoices.meta and items[i].meta on line i+1.
let db: Db;
let owner: string;
let biz: TestBusiness;
let tea: string, sugar: string;

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "meta-owner@test.dev");
  biz = await createBusiness(db, owner, { name: "Meta Traders" });
  tea = await createProduct(db, biz, { name: "Tea", sale_price_paise: 100_00, gst_rate: 5 });
  sugar = await createProduct(db, biz, { name: "Sugar", sale_price_paise: 50_00, gst_rate: 5 });
}, 600_000);

function payload(meta?: Record<string, unknown>, itemMeta: (Record<string, unknown> | undefined)[] = []) {
  const p: any = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [
      { productId: tea, unitPricePaise: 100_00, gstRate: 5 },
      { productId: sugar, unitPricePaise: 50_00, gstRate: 5 },
    ],
  });
  if (meta) p.meta = meta;
  p.items = p.items.map((item: any, i: number) => (itemMeta[i] ? { ...item, meta: itemMeta[i] } : item));
  return p;
}

describe("invoice meta seam", () => {
  it("stores the bill's meta and each line's meta on the right rows", async () => {
    const r = await asService(db, (s) =>
      s.rpc("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(payload({ order: "SO-1" }, [undefined, { batch: "B7" }])) }),
    );
    const id = r.invoice_id;
    const bill = await asService(db, (s) => s.one("select meta from public.sales_invoices where id = $1", [id]));
    expect(bill.meta).toEqual({ order: "SO-1" });
    const lines = await asService(db, (s) => s.query("select line_no, meta from public.sales_invoice_items where invoice_id = $1 order by line_no", [id]));
    expect(lines).toEqual([
      { line_no: 1, meta: null },
      { line_no: 2, meta: { batch: "B7" } },
    ]);
  });

  it("a bill without meta stays null, even right after a bill with meta in the same transaction", async () => {
    const ids = await asService(db, async (s) => {
      const a = await s.rpc("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(payload({ x: 1 }, [{ y: 2 }])) });
      const b = await s.rpc("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload()) });
      return [a.invoice_id, b.invoice_id];
    });
    const rows = await asService(db, (s) =>
      s.query("select s.id, s.meta as bill, (select jsonb_agg(i.meta order by i.line_no) from public.sales_invoice_items i where i.invoice_id = s.id) as lines from public.sales_invoices s where s.id = any($1::uuid[])", [ids]),
    );
    const a: any = rows.find((r: any) => r.id === ids[0]);
    const b: any = rows.find((r: any) => r.id === ids[1]);
    expect(a.bill).toEqual({ x: 1 });
    expect(a.lines).toEqual([{ y: 2 }, null]);
    expect(b.bill).toBeNull();
    expect(b.lines).toEqual([null, null]);
  });

  it("ignores meta that is not an object", async () => {
    const p = payload(undefined, [{ ok: true }]);
    p.meta = "not an object";
    p.items[1].meta = [1, 2];
    const r = await asService(db, (s) => s.rpc("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) }));
    const bill = await asService(db, (s) => s.one("select meta from public.sales_invoices where id = $1", [r.invoice_id]));
    expect(bill.meta).toBeNull();
    const lines = await asService(db, (s) => s.query("select meta from public.sales_invoice_items where invoice_id = $1 order by line_no", [r.invoice_id]));
    expect(lines.map((l: any) => l.meta)).toEqual([{ ok: true }, null]);
  });
});
