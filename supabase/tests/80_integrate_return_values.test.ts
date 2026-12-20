import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, addMember, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/*
 * Wave 2 integration (20261221090000): what a returned item is worth back.
 *   * an exchange return of part of a line is worked out like gst's create_credit_note
 *     (credit_line_split, CGST = SGST, rupee round-off): ₹144.00, not ₹144.01;
 *   * a return after a price drop never gives back more than was charged in the end
 *     (post_exchange and create_credit_note), and a price drop after a partial return
 *     is limited to what is left;
 *   * a price drop paid back in cash above the person's cash-refund limit goes through
 *     with a manager's approval (create_value_credit_note_approved).
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

let db: Db;
let shop: TestBusiness, owner: string, manager: string, counter: string;
let strips: string, tv: string, shirt: string, kurta: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
function service<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  return asService(db, (s) => s.rpc<T>(fn, args));
}

async function hintOf(promise: Promise<unknown>): Promise<string | undefined> {
  try {
    await promise;
  } catch (e) {
    return (e as { hint?: string }).hint ?? (e as Error).message;
  }
  throw new Error("Expected the call to fail");
}

const line = (product: string, rupees: number, gst: number, qty = 1): PayloadLine => ({
  productId: product,
  unitPricePaise: rupees * 100,
  gstRate: gst,
  quantity: qty,
  description: "Item",
  hsnCode: gst === 18 ? "8528" : "3004",
});

async function bill(lines: PayloadLine[], payments?: Row[]): Promise<{ id: string; total: number; items: Row[] }> {
  const payload: Row = buildInvoicePayload({ businessId: shop.id, outletId: shop.outletId, lines });
  payload.payments = payments ?? [{ mode: "card", amount_paise: payload.total_paise }];
  const r = await service<Row>("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) });
  const items = (await db.query<Row>(`select * from public.sales_invoice_items where invoice_id = $1 order by line_no`, [r.invoice_id])).rows;
  return { id: r.invoice_id, total: payload.total_paise, items };
}

function giveBack(invoiceId: string, lines: Array<{ invoice_item_id: string; quantity: number }>, refundMode = "card") {
  return service<Row>("post_exchange", {
    p_actor: owner,
    p: JSON.stringify({
      business_id: shop.id,
      outlet_id: shop.outletId,
      client_uuid: randomUUID(),
      exchange: { invoice_id: invoiceId, lines: lines.map((l) => ({ ...l, reason: "changed_mind", restock: true })), refund_mode: refundMode },
    }),
  });
}

function priceDrop(user: string, invoiceId: string, itemId: string, paise: number, mode = "card") {
  return rpc<Row>(user, "create_value_credit_note", {
    p_invoice_id: invoiceId,
    p: JSON.stringify({ client_uuid: randomUUID(), reason: "Price drop", kind: "price_drop", lines: [{ invoice_item_id: itemId, amount_paise: paise }], refund_mode: mode }),
  });
}

async function note(id: string): Promise<Row> {
  return (await db.query<Row>(`select * from public.credit_notes where id = $1`, [id])).rows[0];
}
async function notesTotal(invoiceId: string): Promise<number> {
  const r = await db.query<{ t: string }>(`select coalesce(sum(total_paise), 0) as t from public.credit_notes where invoice_id = $1`, [invoiceId]);
  return Number(r.rows[0].t);
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@integrate.test", "Asha Owner");
  manager = await createUser(db, "manager@integrate.test", "Manoj Manager");
  counter = await createUser(db, "counter@integrate.test", "Ravi Counter");
  shop = await createBusiness(db, owner, { name: "Integrate Mart", prefix: "I" });
  await addMember(db, shop, manager, "manager");
  await service("set_staff_pin", { p_actor: owner, p_business_id: shop.id, p_user_id: manager, p_pin_hash: "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef" });
  const counterRole = (await db.query<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Counter') returning id`, [shop.id])).rows[0].id;
  await db.exec(`select set_config('ekdum.seeding', '1', false)`);
  await db.query(
    `insert into public.role_permissions (role_id, permission) select $1, unnest(array['sales.create', 'sales.view_own', 'sales.credit_note', 'products.view'])`,
    [counterRole],
  );
  await db.exec(`select set_config('ekdum.seeding', '0', false)`);
  await db.query(`update public.roles set max_cash_refund_paise = 1000_00 where id = $1`, [counterRole]);
  await addMember(db, shop, counter, counterRole);
  strips = await createProduct(db, shop, { name: "Pantoprazole strip", gst_rate: 5, sale_price_paise: 144_00, opening: 20, hsn_code: "3004" });
  tv = await createProduct(db, shop, { name: "LED TV 43", gst_rate: 18, sale_price_paise: 50_000_00, opening: 5, hsn_code: "8528" });
  shirt = await createProduct(db, shop, { name: "Oxford shirt", gst_rate: 5, sale_price_paise: 1000_00, opening: 10, hsn_code: "6205" });
  kurta = await createProduct(db, shop, { name: "Kurta", gst_rate: 5, sale_price_paise: 1000_00, opening: 10, hsn_code: "6211" });
});

describe("part of a line comes back like an invoice line (gst credit_line_split)", () => {
  it("D09: 1 of 2 strips that cost ₹288 is ₹144.00 with CGST = SGST, on the exchange screen and the older one", async () => {
    const sale = await bill([line(strips, 144, 5, 2)]);
    expect(sale.total).toBe(288_00);
    const r = await giveBack(sale.id, [{ invoice_item_id: sale.items[0].id, quantity: 1 }]);
    const n = await note(r.credit_note_id);
    expect([Number(n.total_paise), Number(n.taxable_paise), Number(n.cgst_paise), Number(n.sgst_paise), Number(n.round_off_paise)]).toEqual([
      144_00, 137_14, 3_43, 3_43, 0,
    ]);

    const sale2 = await bill([line(strips, 144, 5, 2)]);
    const id = await rpc<string>(owner, "create_credit_note", {
      p_invoice_id: sale2.id,
      p_items: JSON.stringify([{ invoice_item_id: sale2.items[0].id, quantity: 1 }]),
      p_reason: "Strip returned",
      p_restock: true,
      p_refund_mode: "cash",
    });
    const n2 = await note(id);
    expect([Number(n2.total_paise), Number(n2.taxable_paise), Number(n2.cgst_paise), Number(n2.sgst_paise)]).toEqual([144_00, 137_14, 3_43, 3_43]);
  });
});

describe("a return after a price drop", () => {
  it("gives back only what was charged in the end (exchange screen)", async () => {
    const sale = await bill([line(tv, 50_000, 18)]);
    const drop = await priceDrop(owner, sale.id, sale.items[0].id, 2000_00);
    expect(Number(drop.total_paise)).toBe(2000_00);
    const view = await rpc<Row>(owner, "return_bill", { p_invoice_id: sale.id });
    expect(Number(view.lines[0].value_credited.total_paise)).toBe(2000_00);
    expect(view.lines[0].price_includes_tax).toBe(true);
    const r = await giveBack(sale.id, [{ invoice_item_id: sale.items[0].id, quantity: 1 }]);
    const n = await note(r.credit_note_id);
    expect(Number(n.total_paise)).toBe(48_000_00);
    expect(await notesTotal(sale.id)).toBe(sale.total);
    // GST given back over both notes is exactly the bill's.
    const tax = await db.query<{ cgst: string; taxable: string }>(
      `select sum(cgst_paise) as cgst, sum(taxable_paise) as taxable from public.credit_notes where invoice_id = $1`,
      [sale.id],
    );
    const inv = (await db.query<Row>(`select * from public.sales_invoices where id = $1`, [sale.id])).rows[0];
    expect(Number(tax.rows[0].cgst)).toBe(Number(inv.cgst_paise));
    expect(Number(tax.rows[0].taxable)).toBe(Number(inv.taxable_paise));
  });

  it("gives back only what was charged in the end (older credit note screen)", async () => {
    const sale = await bill([line(tv, 50_000, 18)]);
    await priceDrop(owner, sale.id, sale.items[0].id, 2000_00);
    const id = await rpc<string>(owner, "create_credit_note", {
      p_invoice_id: sale.id,
      p_items: JSON.stringify([{ invoice_item_id: sale.items[0].id, quantity: 1 }]),
      p_reason: "TV returned",
      p_restock: true,
      p_refund_mode: "card",
    });
    expect(Number((await note(id)).total_paise)).toBe(48_000_00);
    expect(await notesTotal(sale.id)).toBe(sale.total);
  });

  it("part of a line after a price drop: what is left is shared over the pieces still here", async () => {
    const sale = await bill([line(shirt, 1000, 5, 3)]);
    const item = sale.items[0].id;
    const first = await giveBack(sale.id, [{ invoice_item_id: item, quantity: 1 }]);
    expect(Number((await note(first.credit_note_id)).total_paise)).toBe(1000_00);
    await priceDrop(owner, sale.id, item, 500_00);
    const second = await giveBack(sale.id, [{ invoice_item_id: item, quantity: 1 }]);
    // (₹3,000 − ₹1,000 − ₹500) over the 2 still here = ₹750, rounded to the rupee like a bill.
    expect(Number((await note(second.credit_note_id)).total_paise)).toBe(750_00);
    const last = await giveBack(sale.id, [{ invoice_item_id: item, quantity: 1 }]);
    expect(Number((await note(last.credit_note_id)).total_paise)).toBe(750_00);
    expect(await notesTotal(sale.id)).toBe(sale.total);
  });

  it("a price drop after a partial return is limited to what is left", async () => {
    const sale = await bill([line(kurta, 1000, 5, 2)]);
    const item = sale.items[0].id;
    await giveBack(sale.id, [{ invoice_item_id: item, quantity: 1 }]);
    expect(await hintOf(priceDrop(owner, sale.id, item, 1000_01))).toBe("too_much");
    await priceDrop(owner, sale.id, item, 1000_00);
    expect(await notesTotal(sale.id)).toBe(sale.total);
    // Nothing is left to give back for the last kurta.
    const r = await giveBack(sale.id, [{ invoice_item_id: item, quantity: 1 }]);
    expect(Number((await note(r.credit_note_id)).total_paise)).toBe(0);
    expect(await notesTotal(sale.id)).toBe(sale.total);
  });
});

describe("a price drop paid back in cash above the cash-refund limit", () => {
  it("asks for the manager's approval, then goes through on the same screen", async () => {
    const sale = await bill([line(tv, 50_000, 18)]);
    expect(await hintOf(priceDrop(counter, sale.id, sale.items[0].id, 2000_00, "cash"))).toBe("cash_refund_limit");
    const granted = await service<Row>("grant_manager_approval", {
      p_actor: counter,
      p: JSON.stringify({
        business_id: shop.id,
        outlet_id: shop.outletId,
        approver_id: manager,
        kind: "return_override",
        document_type: "bill",
        document_id: sale.id,
        amount_paise: 2000_00,
      }),
      p_pin_ok: true,
    });
    expect(granted.ok, JSON.stringify(granted)).toBe(true);
    const r = await rpc<Row>(counter, "create_value_credit_note_approved", {
      p_invoice_id: sale.id,
      p: JSON.stringify({
        client_uuid: randomUUID(),
        reason: "Price drop",
        kind: "price_drop",
        lines: [{ invoice_item_id: sale.items[0].id, amount_paise: 2000_00 }],
        refund_mode: "cash",
      }),
      p_approval_id: granted.approval_id,
    });
    const n = await note(r.credit_note_id);
    expect([n.refund_mode, Number(n.refund_paise)]).toEqual(["cash", 2000_00]);
    const audit = await db.query(`select 1 from public.audit_log where action = 'sale.cash_refund_approved' and entity_id = $1`, [r.credit_note_id]);
    expect(audit.rows).toHaveLength(1);
  });
});
