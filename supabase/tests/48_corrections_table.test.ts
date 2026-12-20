import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { gstinCheckChar } from "@/lib/gst";
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";
import { RESTAURANT_POS_REASON } from "@/lib/table-bills/company";
import { buildSplitPlan, dishGroups, dishLines, draftFrom, groupGiveOne, groupShare } from "@/lib/table-bills/split-plan";
import { asService, asUser, createBusiness, createDb, createDish, createUser, makeRestaurant, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Corrections (20261221020000), case D02 at the table: the company bill of a split table is
// reissued to the right GSTIN; the table order, its shared nachos and the card tip follow it.
let db: Db;
let owner: string;
let biz: TestBusiness;
let cappuccino: string, nachos: string, cheesecake: string, coldBrew: string;
let table: string;

const gstin = (first14: string) => `${first14}${gstinCheckChar(first14)}`;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function items(orderId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.order_items where order_id = $1 order by created_at, id`, [orderId])).rows;
}

function asBillItems(rows: Row[]): Array<BillItem & { split_from: string | null; share_parts: number | null }> {
  return rows.map((r) => ({
    id: r.id,
    product_id: r.product_id,
    name: r.name,
    variant_label: r.variant_label,
    unit_price_paise: Number(r.unit_price_paise),
    price_includes_tax: r.price_includes_tax,
    gst_rate: Number(r.gst_rate),
    cess_rate: Number(r.cess_rate),
    hsn_code: r.hsn_code,
    unit_code: r.unit_code,
    quantity: String(Number(r.quantity)),
    modifiers: r.modifiers,
    status: r.status,
    bill_no: Number(r.bill_no),
    is_comp: r.is_comp,
    split_from: r.split_from,
    share_parts: r.share_parts === null ? null : Number(r.share_parts),
  }));
}

async function payBill(orderId: string, billNo: number, opts: { company?: { name: string; gstin: string }; mode: string }) {
  const key = await rpc<string>(owner, "ensure_order_bill", { p_order_id: orderId, p_bill_no: billNo });
  const bill = computeOrderBill(asBillItems(await items(orderId)), { chargeTax: true, roundOff: true, billNo, discount: null, billDiscounts: {} });
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    clientUuid: key,
    placeOfSupply: "27",
    supplyType: opts.company ? "b2b" : "b2c",
    customer: opts.company ? { name: opts.company.name, gstin: opts.company.gstin, state_code: opts.company.gstin.slice(0, 2) } : {},
    posOverrideReason: opts.company ? RESTAURANT_POS_REASON : undefined,
    lines: bill.lines.map((l) => ({
      productId: l.product_id,
      description: l.description,
      quantity: l.quantity,
      unitPricePaise: l.unit_price_paise,
      priceIncludesTax: l.price_includes_tax,
      gstRate: l.gst_rate,
      discountPaise: l.discount_paise,
      hsnCode: l.hsn_code ?? "996331",
    })),
  });
  payload.payments = [{ mode: opts.mode, amount_paise: payload.total_paise }];
  const posted = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) }));
  await rpc(owner, "link_order_bill", { p_order_id: orderId, p_bill_no: billNo, p_invoice_id: posted.invoice_id });
  return { invoiceId: posted.invoice_id as string, total: payload.total_paise as number };
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "imran@beantheory.in", "Imran");
  biz = await createBusiness(db, owner, { name: "Bean Theory", prefix: "B" });
  await makeRestaurant(db, biz);
  cappuccino = await createDish(db, biz, { name: "Cappuccino", sale_price_paise: 210_00 });
  nachos = await createDish(db, biz, { name: "Loaded nachos", sale_price_paise: 350_00 });
  cheesecake = await createDish(db, biz, { name: "Cheesecake", sale_price_paise: 285_00 });
  coldBrew = await createDish(db, biz, { name: "Cold brew", sale_price_paise: 240_00 });
  table = (await db.query<{ id: string }>(`insert into public.dining_tables (business_id, outlet_id, name, is_active) values ($1, $2, 'T7', true) returning id`, [biz.id, biz.outletId])).rows[0].id;
}, 600_000);

describe("D02 at the table", () => {
  it("moves the company bill to the right GSTIN: the order points to the new bill, the shares and the tip go with it", async () => {
    const order = await rpc<{ id: string }>(owner, "open_order", {
      p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "dine_in", channel: "captain", table_id: table, guests: 3 }),
    });
    await rpc(owner, "add_order_items", {
      p_order_id: order.id,
      p_items: JSON.stringify([
        { product_id: cappuccino, quantity: 3 },
        { product_id: nachos, quantity: 1 },
        { product_id: cheesecake, quantity: 1 },
        { product_id: coldBrew, quantity: 1 },
      ]),
    });
    await rpc(owner, "send_kot", { p_order_id: order.id });
    // Vikram (guest 2): cappuccino + cheesecake; Sana (3): cappuccino + cold brew; the nachos shared by all three.
    const lines = dishLines(asBillItems(await items(order.id)));
    let draft = draftFrom(lines);
    const group = (product: string) => dishGroups(lines, draft).find((g) => g.lines[0].head.product_id === product)!;
    draft = groupGiveOne(draft, group(cappuccino), 2);
    draft = groupGiveOne(draft, group(cappuccino), 3);
    draft = groupGiveOne(draft, group(cheesecake), 2);
    draft = groupGiveOne(draft, group(coldBrew), 3);
    draft = groupShare(draft, group(nachos), [1, 2, 3]);
    const paid = new Set<number>();
    const plan = buildSplitPlan(asBillItems(await items(order.id)), draft, paid);
    if (!plan.ok) throw new Error(plan.error);
    await rpc(owner, "apply_split_plan", { p_order_id: order.id, p_plan: JSON.stringify(plan.entries) });

    const meera = await payBill(order.id, 1, { mode: "cash" });
    const vikram = await payBill(order.id, 2, { mode: "card", company: { name: "Northstar Analytics Pvt Ltd", gstin: gstin("29AABCN1234F1Z") } });
    const sana = await payBill(order.id, 3, { mode: "upi" });
    await rpc(owner, "record_bill_tip", { p_invoice_id: vikram.invoiceId, p_amount_paise: 60_00, p_mode: "card", p_reference: null });
    const orderBefore = (await db.query<Row>(`select status from public.orders where id = $1`, [order.id])).rows[0];

    const r = await rpc<Row>(owner, "reissue_sales_invoice", {
      p_invoice_id: vikram.invoiceId,
      p: JSON.stringify({
        client_uuid: randomUUID(),
        reason: "Company wants its Telangana GSTIN",
        buyer: { name: "Northstar Analytics Pvt Ltd", gstin: gstin("36AABCN1234F1Z"), address: "Hitech City" },
      }),
    });

    // The table order's bill 2 is the new bill, with the same client key.
    const link = (await db.query<Row>(`select invoice_id, client_uuid from public.order_bills where order_id = $1 and bill_no = 2`, [order.id])).rows[0];
    expect(link.invoice_id).toBe(r.new_invoice_id);
    const fresh = (await db.query<Row>(`select client_uuid, total_paise::int as total, place_of_supply_state, is_inter_state, igst_paise::int as igst from public.sales_invoices where id = $1`, [r.new_invoice_id])).rows[0];
    expect(link.client_uuid).toBe(fresh.client_uuid);
    expect(fresh).toMatchObject({ total: vikram.total, place_of_supply_state: "27", is_inter_state: false, igst: 0 });
    // Same lines, the nachos share included.
    const lineOf = (id: string) =>
      db.query<Row>(`select description, quantity::text as q, taxable_paise::int as t, total_paise::int as total from public.sales_invoice_items where invoice_id = $1 order by line_no`, [id]);
    expect((await lineOf(r.new_invoice_id)).rows).toEqual((await lineOf(vikram.invoiceId)).rows);
    // The tip went with it and still counts; the three bills still add up to the table.
    const tip = (await db.query<Row>(`select invoice_id from public.bill_tips where order_id = $1`, [order.id])).rows[0];
    expect(tip.invoice_id).toBe(r.new_invoice_id);
    const tips = await asUser(db, owner, (s) => s.query<Row>(`select sum(amount_paise)::int as a from public.report_tips($1, null, '2000-01-01', '2100-01-01')`, [biz.id]));
    expect(tips[0].a).toBe(60_00);
    const live = (await db.query<Row>(`select coalesce(sum(i.total_paise), 0)::int as t from public.order_bills b join public.sales_invoices i on i.id = b.invoice_id where b.order_id = $1 and i.status = 'posted'`, [order.id])).rows[0];
    expect(live.t).toBe(meera.total + vikram.total + sana.total);
    expect((await db.query<Row>(`select status from public.orders where id = $1`, [order.id])).rows[0].status).toBe(orderBefore.status);
    // The card payment moved; nothing was charged again.
    const pays = (await db.query<Row>(`select mode, amount_paise::int as a from public.sales_payments where invoice_id = $1`, [r.new_invoice_id])).rows;
    expect(pays).toEqual([{ mode: "card", a: vikram.total }]);
  });
});
