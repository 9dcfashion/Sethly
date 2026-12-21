import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asUser, asService, createBusiness, createDb, createProduct, createUser, stockOf, type Db, type TestBusiness } from "./harness";

// Run 3 group d (20261224040000): the courier spread stays on the goods kept when a line goes back in full after it (D27).

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string;
let biz: TestBusiness;
let vendor: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
async function one(sql: string, params: unknown[] = []): Promise<Row> {
  return (await db.query<Row>(sql, params)).rows[0];
}

interface Line {
  productId: string | null;
  description?: string;
  qty: number;
  unit?: string;
  unitFactor?: string;
  free?: number;
  taxable: number;
  gstRate?: number;
  batch?: string | null;
  expiry?: string | null;
  mrp?: number | null;
}

function billPayload(lines: Line[], over: Record<string, unknown> = {}) {
  const items = lines.map((l) => {
    const rate = l.gstRate ?? 5;
    const half = Math.round((l.taxable * rate) / 200);
    return {
      product_id: l.productId,
      description: l.description ?? "Item",
      hsn_code: "3004",
      quantity: String(l.qty),
      unit_code: l.unit ?? "PCS",
      ...(l.unitFactor ? { unit_factor: l.unitFactor } : {}),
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
    vendor_invoice_number: `MAH-${randomUUID().slice(0, 6)}`,
    vendor_invoice_date: "2026-12-05",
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
async function items(billId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.purchase_bill_items where purchase_bill_id = $1 order by line_no`, [billId])).rows;
}
async function cost(productId: string): Promise<number> {
  return Number((await one(`select purchase_price_paise from public.product_costs where product_id = $1`, [productId])).purchase_price_paise);
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "kulkarni@wellness.in", "Dr Kulkarni");
  biz = await createBusiness(db, owner, { name: "Wellness Pharmacy", prefix: "W" });
  vendor = randomUUID();
  await db.query(`insert into public.vendors (id, business_id, name, credit_days) values ($1, $2, 'Mahavir Pharma', 30)`, [vendor, biz.id]);
}, 600_000);

describe("D27 in the order of the case: courier spread first, then the Calcium sent back", () => {
  let bill: string;
  let dolo: string, calcium: string, diapers: string, sanitizer: string;
  let lines: Row[];

  it("posts MAH/7721 and spreads the courier ₹300 over all four lines", async () => {
    dolo = await createProduct(db, biz, { name: "Paracetamol 650", gst_rate: 5 });
    calcium = await createProduct(db, biz, { name: "Calcium 500", gst_rate: 5 });
    diapers = await createProduct(db, biz, { name: "Diapers M", gst_rate: 5 });
    sanitizer = await createProduct(db, biz, { name: "Sanitizer 500 ml", gst_rate: 18 });
    bill = await postedBill([
      { productId: dolo, qty: 100, free: 10, taxable: 2_286_00, batch: "D5512", expiry: "2027-08-31", mrp: 32_00 },
      { productId: calcium, qty: 20, taxable: 1_904_80, batch: "S331", expiry: "2027-03-31", mrp: 125_00 },
      { productId: diapers, qty: 6, taxable: 3_672_00 },
      { productId: sanitizer, qty: 12, taxable: 1_440_00, gstRate: 18, batch: "H09", expiry: "2027-10-31", mrp: 249_00 },
    ]);
    lines = await items(bill);
    const courierBill = await postedBill([{ productId: null, description: "Courier SC/5512", qty: 1, taxable: 300_00, gstRate: 18 }], { vendor_invoice_number: "SC/5512" });
    const courierLine = (await items(courierBill))[0];
    const r = await rpc<Row>(owner, "add_landed_cost", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, amount_paise: 300_00, source_item_id: courierLine.id, description: "Courier" }) });
    const shares = Object.fromEntries((r.lines as Row[]).map((l) => [l.purchase_bill_item_id, Number(l.share_paise)]));
    expect(shares[lines[1].id]).toBe(61_43); // the Calcium is still on the shelf
    expect(await cost(dolo)).toBe(21_45);
  });

  it("the Calcium goes back in full: its courier share moves to the goods kept (₹21.62 / ₹636.82 / ₹124.87)", async () => {
    await rpc(owner, "post_purchase_return", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, items: [{ purchase_bill_item_id: lines[1].id, quantity: "20" }] }) });
    expect(await stockOf(db, calcium, biz.outletId)).toBe(0);
    expect(await cost(dolo)).toBe(21_62);
    expect(await cost(diapers)).toBe(636_82);
    expect(await cost(sanitizer)).toBe(124_87);
  });

  it("4 leaking bottles go back: their share stays on the 8 kept (₹127.30); the rate cut brings diapers to ₹604.82", async () => {
    await rpc(owner, "post_purchase_return", { p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, items: [{ purchase_bill_item_id: lines[3].id, quantity: "4" }] }) });
    expect(await cost(sanitizer)).toBe(127_30);
    expect(await cost(dolo)).toBe(21_62);
    await rpc(owner, "post_supplier_rate_credit", {
      p: JSON.stringify({ client_uuid: randomUUID(), purchase_bill_id: bill, vendor_credit_note_no: "CN-0468", vendor_credit_note_date: "2026-12-22", items: [{ purchase_bill_item_id: lines[2].id, quantity: "6", rate_cut_paise: 32_00 }] }),
    });
    expect(await cost(diapers)).toBe(604_82);
  });

  it("cancelling the Calcium return puts its share back on it", async () => {
    const ret = await one(`select id from public.purchase_returns where purchase_bill_id = $1 and kind = 'return' order by created_at limit 1`, [bill]);
    await rpc(owner, "cancel_purchase_return", { p_return_id: ret.id, p_reason: "Entered by mistake" });
    expect(await stockOf(db, calcium, biz.outletId)).toBe(20);
    expect(await cost(dolo)).toBe(21_45);
  });
});
