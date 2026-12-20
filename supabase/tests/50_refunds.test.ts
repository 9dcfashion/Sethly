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
import { buildInvoicePayload, type PayloadLine } from "./payload";

/*
 * Wave 2 refunds (20261221030000, 20261221030100): one return paid back several
 * ways (store credit first), a refund that failed and was paid another way, the
 * cash-refund limit per role with the manager's PIN, "cannot be returned" items,
 * returns checked against the batch sold, and the exchange's new bill going
 * through the same path as a POS bill (discount approval, line meta, hand over at
 * another outlet).
 */

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

let db: Db;
let shop: TestBusiness, owner: string, manager: string, cashier: string, counter: string;
let other: TestBusiness, outsider: string;
let outletB: string;
let saree: string, jeans: string, dupatta: string, trimmer: string, tint: string, panto: string, pro: string, max: string, socks: string;
let counterRole: string;

const HASH = "scrypt$0123456789abcdef$0123456789abcdef0123456789abcdef";

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}
function service<T = any>(fn: string, args: Record<string, unknown>): Promise<T> {
  return asService(db, (s) => s.rpc<T>(fn, args));
}

async function expectHint(promise: Promise<unknown>, hint: string, message?: RegExp): Promise<void> {
  let error: (Error & { hint?: string }) | null = null;
  try {
    await promise;
  } catch (e) {
    error = e as Error & { hint?: string };
  }
  if (!error) throw new Error(`Expected an error with hint "${hint}", but the call succeeded`);
  expect(error.hint, error.message).toBe(hint);
  if (message) expect(error.message).toMatch(message);
}

async function grant(actor: string, approver: string, kind: string, extra: Record<string, unknown> = {}): Promise<string> {
  const r = await service<Row>("grant_manager_approval", {
    p_actor: actor,
    p: JSON.stringify({ business_id: shop.id, outlet_id: shop.outletId, approver_id: approver, kind, ...extra }),
    p_pin_ok: true,
  });
  expect(r.ok, JSON.stringify(r)).toBe(true);
  return r.approval_id as string;
}

async function bill(
  actor: string,
  lines: PayloadLine[],
  opts: { payments?: Row[]; meta?: Array<Row | null>; trade?: boolean } = {},
): Promise<{ id: string; number: string; total: number }> {
  const payload: Row = buildInvoicePayload({ businessId: shop.id, outletId: shop.outletId, lines });
  if (opts.payments) payload.payments = opts.payments;
  if (opts.meta) payload.items = payload.items.map((it: Row, i: number) => (opts.meta?.[i] ? { ...it, meta: opts.meta[i] } : it));
  const r = await service<Row>(opts.trade || opts.meta ? "post_sales_invoice_trade" : "post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) });
  return { id: r.invoice_id, number: r.invoice_number, total: payload.total_paise };
}

async function itemsOf(invoiceId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.sales_invoice_items where invoice_id = $1 order by line_no`, [invoiceId])).rows;
}

interface ReturnOpts {
  refunds?: Row[];
  refundMode?: string | null;
  overrideReason?: string;
  approvalId?: string;
  clientUuid?: string;
  newLines?: PayloadLine[];
  newMeta?: Array<Row | null>;
  pays?: Row[];
  discountApprovalId?: string;
  lineExtra?: Row;
}

function returnPayload(invoiceId: string, lines: Array<{ invoice_item_id: string; quantity: number }>, o: ReturnOpts = {}) {
  const clientUuid = o.clientUuid ?? randomUUID();
  const exchange: Row = {
    invoice_id: invoiceId,
    lines: lines.map((l) => ({ ...l, reason: "changed_mind", restock: true, ...(o.lineExtra ?? {}) })),
    refund_mode: o.refundMode === undefined ? null : o.refundMode,
    override_reason: o.overrideReason ?? null,
    approved_by: null,
    ...(o.refunds ? { refunds: o.refunds } : {}),
    ...(o.approvalId ? { approval_id: o.approvalId } : {}),
    ...(o.discountApprovalId ? { discount_approval_id: o.discountApprovalId } : {}),
  };
  if (o.newLines) {
    const p: Row = buildInvoicePayload({ businessId: shop.id, outletId: shop.outletId, lines: o.newLines, clientUuid, payments: (o.pays ?? []) as any });
    if (o.newMeta) p.items = p.items.map((it: Row, i: number) => (o.newMeta?.[i] ? { ...it, meta: o.newMeta[i] } : it));
    return { ...p, exchange };
  }
  return { business_id: shop.id, outlet_id: shop.outletId, client_uuid: clientUuid, exchange };
}

function exchange(actor: string, invoiceId: string, lines: Array<{ invoice_item_id: string; quantity: number }>, o: ReturnOpts = {}) {
  return service<Row>(o.approvalId ? "post_exchange_approved" : "post_exchange", { p_actor: actor, p: JSON.stringify(returnPayload(invoiceId, lines, o)) });
}

async function noteOf(id: string): Promise<Row> {
  return (await db.query<Row>(`select * from public.credit_notes where id = $1`, [id])).rows[0];
}

async function refundsOf(noteId: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.credit_note_refunds where credit_note_id = $1 order by created_at, (mode <> 'store_credit'), id`, [noteId])).rows;
}

async function auditOf(action: string): Promise<Row[]> {
  return (await db.query<Row>(`select * from public.audit_log where business_id = $1 and action = $2 order by created_at`, [shop.id, action])).rows;
}

const line = (product: string, rupees: number, gst = 5, qty = 1, description = "Item"): PayloadLine => ({
  productId: product,
  unitPricePaise: rupees * 100,
  gstRate: gst,
  quantity: qty,
  description,
  hsnCode: gst === 18 ? "8510" : "6204",
});

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@thread.test", "Sourav Owner");
  manager = await createUser(db, "manager@thread.test", "Biswajit Manager");
  cashier = await createUser(db, "cashier@thread.test", "Lipsa Cashier");
  counter = await createUser(db, "counter@thread.test", "Vinod Counter");
  outsider = await createUser(db, "owner@other.test", "Other Owner");
  shop = await createBusiness(db, owner, { name: "Threadline", prefix: "T" });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });
  await addMember(db, shop, manager, "manager");
  await addMember(db, shop, cashier, "cashier", { outletIds: [shop.outletId] });

  // A counter role that issues credit notes on the older screen (sales.credit_note), no override.
  counterRole = (await db.query<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Counter') returning id`, [shop.id])).rows[0].id;
  await db.exec(`select set_config('ekdum.seeding', '1', false)`);
  await db.query(
    `insert into public.role_permissions (role_id, permission) select $1, unnest(array['sales.create', 'sales.view_own', 'sales.credit_note', 'products.view'])`,
    [counterRole],
  );
  await db.exec(`select set_config('ekdum.seeding', '0', false)`);
  await addMember(db, shop, counter, counterRole);

  for (const p of [owner, manager]) await service("set_staff_pin", { p_actor: owner, p_business_id: shop.id, p_user_id: p, p_pin_hash: HASH });

  outletB = (await db.query<{ id: string }>(`insert into public.outlets (business_id, name, state_code) values ($1, 'B Vesu', '27') returning id`, [shop.id])).rows[0].id;

  saree = await createProduct(db, shop, { name: "Silk saree", gst_rate: 5, sale_price_paise: 6000_00, opening: 5 });
  jeans = await createProduct(db, shop, { name: "Jeans", gst_rate: 5, sale_price_paise: 2000_00, opening: 5 });
  dupatta = await createProduct(db, shop, { name: "Dupatta", gst_rate: 5, sale_price_paise: 1200_00, opening: 5 });
  trimmer = await createProduct(db, shop, { name: "Trimmer", gst_rate: 18, sale_price_paise: 1999_00, opening: 10, hsn_code: "8510" });
  tint = await createProduct(db, shop, { name: "Sky Blue 20 L", gst_rate: 18, sale_price_paise: 4380_00, opening: 5, hsn_code: "3209" });
  panto = await createProduct(db, shop, { name: "Pantoprazole 40", gst_rate: 5, sale_price_paise: 160_00, hsn_code: "3004" });
  pro = await createProduct(db, shop, { name: "Stride Pro 9", gst_rate: 5, sale_price_paise: 2399_00, opening: 3, hsn_code: "6404" });
  max = await createProduct(db, shop, { name: "Stride Max 10", gst_rate: 18, sale_price_paise: 3299_00, hsn_code: "6404" });
  socks = await createProduct(db, shop, { name: "Sports socks", gst_rate: 5, sale_price_paise: 299_00, opening: 10, hsn_code: "6115" });
  await db.query(`update public.products set no_return = true, no_return_reason = 'Made to order' where id = $1`, [tint]);
  await db.query(
    `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 2, 'opening')`,
    [shop.id, outletB, max],
  );
});

// ── D10: store credit first, the rest to the card ───────────────────────────

describe("a return paid back two ways (D10)", () => {
  let code: string;
  let sale: { id: string; total: number };

  it("makes the ₹1,200 store credit the real way, then a bill paid with it plus card", async () => {
    const first = await bill(owner, [line(dupatta, 1200)]);
    const [d] = await itemsOf(first.id);
    const kept = await exchange(cashier, first.id, [{ invoice_item_id: d.id, quantity: 1 }], { refundMode: null });
    code = kept.store_credit_code;
    expect(Number(kept.kept_paise)).toBe(1200_00);
    expect(kept.refunds).toHaveLength(1);
    expect(kept.refunds[0]).toMatchObject({ mode: "store_credit", status: "paid", store_credit_code: code });
    // Old encoding for a kept-only return: the credit note's refund columns hold it with no mode.
    const n = await noteOf(kept.credit_note_id);
    expect([Number(n.refund_paise), n.refund_mode, Number(n.adjusted_against_due_paise)]).toEqual([1200_00, null, 0]);

    sale = await bill(owner, [line(saree, 6000), line(jeans, 2000)], {
      payments: [
        { mode: "store_credit", amount_paise: 1200_00, reference: code },
        { mode: "card", amount_paise: 6800_00 },
      ],
    });
    const view = await rpc<Row>(cashier, "return_bill", { p_invoice_id: sale.id });
    expect(Number(view.store_credit_paid_paise)).toBe(1200_00);
    expect(Number(view.store_credit_back_paise)).toBe(0);
    expect(view.payments.map((p: Row) => [p.mode, Number(p.amount_paise)])).toEqual([["card", 6800_00], ["store_credit", 1200_00]]);
  });

  it("refuses paying the store credit part out as money, unless someone may override", async () => {
    const [, j] = await itemsOf(sale.id);
    await expectHint(exchange(cashier, sale.id, [{ invoice_item_id: j.id, quantity: 1 }], { refunds: [{ mode: "card", amount_paise: 2000_00 }] }), "store_credit_first", /₹1200\.00/);
    // The amounts must add up to what goes back.
    await expectHint(
      exchange(cashier, sale.id, [{ invoice_item_id: j.id, quantity: 1 }], { refunds: [{ mode: "store_credit", amount_paise: 1200_00 }, { mode: "card", amount_paise: 700_00 }] }),
      "amount_changed",
    );
    // Store credit plus one money mode only.
    await expectError(
      exchange(cashier, sale.id, [{ invoice_item_id: j.id, quantity: 1 }], {
        refunds: [{ mode: "store_credit", amount_paise: 1200_00 }, { mode: "card", amount_paise: 400_00 }, { mode: "cash", amount_paise: 400_00 }],
      }),
      /plus one other way/,
    );
  });

  it("gives ₹1,200 back as new store credit and the rest to the card, on one credit note", async () => {
    const [, j] = await itemsOf(sale.id);
    const r = await exchange(cashier, sale.id, [{ invoice_item_id: j.id, quantity: 1 }], {
      refunds: [{ mode: "store_credit", amount_paise: 1200_00 }, { mode: "card", amount_paise: 800_00, reference: "slip 4471" }],
    });
    expect([Number(r.return_paise), Number(r.kept_paise), Number(r.refund_paise), r.refund_mode]).toEqual([2000_00, 1200_00, 800_00, "card"]);
    expect(r.refunds.map((x: Row) => [x.mode, Number(x.amount_paise), x.status])).toEqual([["store_credit", 1200_00, "paid"], ["card", 800_00, "paid"]]);
    expect(r.refunds[1].reference).toBe("slip 4471");
    // The credit note's refund columns say only the money (so a cash drawer would count only cash).
    const n = await noteOf(r.credit_note_id);
    expect([Number(n.total_paise), Number(n.adjusted_against_due_paise), Number(n.refund_paise), n.refund_mode]).toEqual([2000_00, 1200_00, 800_00, "card"]);
    const sc = (await db.query<Row>(`select * from public.store_credits where credit_note_id = $1`, [r.credit_note_id])).rows[0];
    expect([Number(sc.original_paise), Number(sc.balance_paise), sc.code]).toEqual([1200_00, 1200_00, r.store_credit_code]);
    expect(await stockOf(db, jeans, shop.outletId)).toBe(5);
  });

  it("does not ask for store credit again once it was given back", async () => {
    const [s] = await itemsOf(sale.id);
    const view = await rpc<Row>(cashier, "return_bill", { p_invoice_id: sale.id });
    expect(Number(view.store_credit_back_paise)).toBe(1200_00);
    const r = await exchange(cashier, sale.id, [{ invoice_item_id: s.id, quantity: 1 }], { refunds: [{ mode: "card", amount_paise: 6000_00 }] });
    expect([Number(r.refund_paise), r.refund_mode, Number(r.kept_paise)]).toEqual([6000_00, "card", 0]);
  });
});

// ── D13: cash limit, manager's PIN, UPI refund failed → cash ────────────────

describe("cash refunds above the role's limit and a failed UPI refund (D13)", () => {
  beforeAll(async () => {
    await db.query(`update public.roles set max_cash_refund_paise = 1000_00 where id = $1`, [shop.roles.cashier]);
  });

  it("knows each person's limit; the owner never has one", async () => {
    await db.query(`update public.roles set max_cash_refund_paise = 0 where id = $1`, [shop.roles.owner]);
    const limits = await asService(db, (s) =>
      s.query<Row>(
        `select public.cash_refund_limit_for($1, $4) as cashier, public.cash_refund_limit_for($2, $4) as owner,
                public.cash_refund_limit_for($3, $4) as manager, public.cash_refund_limit_for(null, $4) as nobody`,
        [cashier, owner, manager, shop.id],
      ),
    );
    expect([Number(limits[0].cashier), limits[0].owner, limits[0].manager, limits[0].nobody]).toEqual([1000_00, null, null, null]);
    await expectError(rpc(cashier, "cash_refund_limit_for", { p_user: cashier, p_business_id: shop.id }), /permission denied/);
  });

  it("refuses ₹1,999 in cash from the cashier, and takes it with the manager's PIN for that amount", async () => {
    const sale = await bill(owner, [line(trimmer, 1999, 18)]);
    const [t] = await itemsOf(sale.id);
    const cash = [{ mode: "cash", amount_paise: 1999_00 }];
    await expectHint(exchange(cashier, sale.id, [{ invoice_item_id: t.id, quantity: 1 }], { refunds: cash }), "cash_refund_limit", /above ₹1000\.00/);
    // The old one-mode call obeys the same limit (the credit_notes trigger).
    await expectHint(exchange(cashier, sale.id, [{ invoice_item_id: t.id, quantity: 1 }], { refundMode: "cash" }), "cash_refund_limit");

    // An approval for less than the cash does not cover it.
    const small = await grant(cashier, manager, "return_override", { document_type: "bill", document_id: sale.id, amount_paise: 1500_00 });
    await expectHint(exchange(cashier, sale.id, [{ invoice_item_id: t.id, quantity: 1 }], { refunds: cash, approvalId: small }), "cash_refund_limit");

    // A manager whose own limit is lower cannot approve it; the owner can.
    await db.query(`update public.roles set max_cash_refund_paise = 500_00 where id = $1`, [shop.roles.manager]);
    const low = await grant(cashier, manager, "return_override", { document_type: "bill", document_id: sale.id, amount_paise: 1999_00 });
    await expectHint(exchange(cashier, sale.id, [{ invoice_item_id: t.id, quantity: 1 }], { refunds: cash, approvalId: low }), "cash_refund_limit", /Biswajit Manager may approve/);
    await db.query(`update public.roles set max_cash_refund_paise = null where id = $1`, [shop.roles.manager]);

    const ok = await grant(cashier, manager, "return_override", { document_type: "bill", document_id: sale.id, amount_paise: 1999_00 });
    const clientUuid = randomUUID();
    const r = await exchange(cashier, sale.id, [{ invoice_item_id: t.id, quantity: 1 }], { refunds: cash, approvalId: ok, clientUuid });
    expect([Number(r.refund_paise), r.refund_mode]).toEqual([1999_00, "cash"]);
    const ex = (await db.query<Row>(`select approved_by, outside_window from public.exchanges where client_uuid = $1`, [clientUuid])).rows[0];
    expect(ex).toMatchObject({ approved_by: manager, outside_window: false });
    const refunds = await refundsOf(r.credit_note_id);
    expect(refunds.map((x) => [x.mode, x.approval_id])).toEqual([["cash", ok]]);
    const audit = await auditOf("sale.cash_refund_approved");
    expect(audit.at(-1)?.after).toMatchObject({ cash_paise: 1999_00, limit_paise: 1000_00, approved_by: manager });
  });

  it("lets the cashier give back up to the limit in cash without anyone", async () => {
    const sale = await bill(owner, [line(socks, 299)]);
    const [s] = await itemsOf(sale.id);
    const r = await exchange(cashier, sale.id, [{ invoice_item_id: s.id, quantity: 1 }], { refundMode: "cash" });
    expect([Number(r.refund_paise), r.refund_mode]).toEqual([299_00, "cash"]);
    // Old callers: the credit note looks exactly as before.
    const n = await noteOf(r.credit_note_id);
    expect([Number(n.refund_paise), n.refund_mode, Number(n.adjusted_against_due_paise)]).toEqual([299_00, "cash", 0]);
  });

  it("records the UPI refund that failed and pays it in cash with the manager's PIN, in the drawer", async () => {
    // Mohanty: ₹500 of store credit + UPI on the bill; the return gives ₹500 back as store credit and ₹1,499 by UPI.
    const credit = await bill(owner, [line(dupatta, 500)]);
    const [cd] = await itemsOf(credit.id);
    const kept = await exchange(owner, credit.id, [{ invoice_item_id: cd.id, quantity: 1 }], { refundMode: null });
    const sale = await bill(owner, [line(trimmer, 1999, 18)], {
      payments: [
        { mode: "store_credit", amount_paise: 500_00, reference: kept.store_credit_code },
        { mode: "upi", amount_paise: 1499_00 },
      ],
    });
    const [t] = await itemsOf(sale.id);
    const r = await exchange(cashier, sale.id, [{ invoice_item_id: t.id, quantity: 1 }], {
      refunds: [{ mode: "store_credit", amount_paise: 500_00 }, { mode: "upi", amount_paise: 1499_00 }],
    });
    const [scRow, upiRow] = await refundsOf(r.credit_note_id);
    expect([scRow.mode, upiRow.mode, Number(upiRow.amount_paise)]).toEqual(["store_credit", "upi", 1499_00]);

    const fail = (extra: Row = {}) =>
      service<Row>("refund_failed", {
        p_actor: cashier,
        p: JSON.stringify({ credit_note_id: r.credit_note_id, mode: "cash", note: "Bank rejected it", client_uuid: randomUUID(), ...extra }),
      });
    // Above Lipsa's ₹1,000: the manager approves ₹1,499 for this bill.
    await expectHint(fail(), "cash_refund_limit");
    const approval = await grant(cashier, manager, "return_override", { document_type: "bill", document_id: sale.id, amount_paise: 1499_00 });
    const clientUuid = randomUUID();
    const paid = await fail({ approval_id: approval, client_uuid: clientUuid });
    expect([paid.mode, Number(paid.amount_paise), paid.failed_id, paid.duplicate]).toEqual(["cash", 1499_00, upiRow.id, false]);
    expect(paid.refunds.map((x: Row) => [x.mode, x.status])).toEqual([["store_credit", "paid"], ["upi", "failed"], ["cash", "paid"]]);
    expect(paid.refunds[1]).toMatchObject({ failure_note: "Bank rejected it", failed_by_name: "Lipsa Cashier" });
    expect(paid.refunds[2]).toMatchObject({ replaces_id: upiRow.id, approved_by_name: "Biswajit Manager" });

    // The cash went out of this counter's drawer as a "Refund" paid out.
    const rows = await refundsOf(r.credit_note_id);
    const cashRow = rows.find((x) => x.mode === "cash");
    const move = (await db.query<Row>(`select * from public.cash_movements where id = $1`, [cashRow?.cash_movement_id])).rows[0];
    expect(move).toMatchObject({ kind: "paid_out", category: "Refund", approval_id: approval, outlet_id: shop.outletId });
    expect(Number(move.amount_paise)).toBe(1499_00);
    expect(move.note).toMatch(/UPI failed/);
    const drawer = await asService(db, (s) =>
      s.query<Row>(`select source, amount_paise from public.drawer_cash_entries($1, '2000-01-01', '2100-01-01') where ref_id = $2`, [shop.outletId, move.id]),
    );
    expect(drawer.map((d) => [d.source, Number(d.amount_paise)])).toEqual([["paid_out", -1499_00]]);
    // The credit note itself is unchanged (GST document).
    expect((await noteOf(r.credit_note_id)).refund_mode).toBe("upi");

    // Safe to retry; and the same refund cannot fail twice.
    const again = await fail({ approval_id: approval, client_uuid: clientUuid });
    expect(again.duplicate).toBe(true);
    await expectHint(fail({ mode: "upi" }), "invalid", /no UPI, card or bank refund/);
    expect(await auditOf("sale.refund_failed")).toHaveLength(1);
  });

  it("marks a refund from the older credit note screen failed and gives store credit instead", async () => {
    const sale = await bill(owner, [line(socks, 299)]);
    const [s] = await itemsOf(sale.id);
    const noteId = await rpc<string>(owner, "create_credit_note", {
      p_invoice_id: sale.id,
      p_items: JSON.stringify([{ invoice_item_id: s.id, quantity: 1 }]),
      p_reason: "Wrong size",
      p_restock: true,
      p_refund_mode: "upi",
    });
    expect(await refundsOf(noteId)).toHaveLength(0);
    const r = await service<Row>("refund_failed", {
      p_actor: cashier,
      p: JSON.stringify({ credit_note_id: noteId, mode: "store_credit", client_uuid: randomUUID() }),
    });
    expect(r.store_credit_code).toBeTruthy();
    expect(r.refunds.map((x: Row) => [x.mode, x.status, Number(x.amount_paise)])).toEqual([
      ["upi", "failed", 299_00],
      ["store_credit", "paid", 299_00],
    ]);
    const sc = (await db.query<Row>(`select balance_paise from public.store_credits where credit_note_id = $1`, [noteId])).rows[0];
    expect(Number(sc.balance_paise)).toBe(299_00);
    // A cash note cannot fail; an unknown mode is refused.
    await expectHint(
      service("refund_failed", { p_actor: cashier, p: JSON.stringify({ credit_note_id: noteId, mode: "gold", client_uuid: randomUUID() }) }),
      "invalid",
    );
    // Another business cannot touch it.
    await expectError(
      service("refund_failed", { p_actor: outsider, p: JSON.stringify({ credit_note_id: noteId, mode: "cash", client_uuid: randomUUID() }) }),
      /Credit note not found/,
    );
  });
});

// ── D12: cannot be returned ─────────────────────────────────────────────────

describe("an item that cannot be returned (D12)", () => {
  let sale: { id: string };
  let tin: Row;

  beforeAll(async () => {
    sale = await bill(owner, [line(tint, 4380, 18, 2, "Sky Blue 20 L")]);
    [tin] = await itemsOf(sale.id);
  });

  it("is refused for the cashier, on the exchange screen and on the credit note screen", async () => {
    await expectHint(exchange(cashier, sale.id, [{ invoice_item_id: tin.id, quantity: 1 }], { refundMode: "upi" }), "no_return", /Sky Blue 20 L.*cannot be returned/);
    await expectHint(
      rpc(counter, "create_credit_note", {
        p_invoice_id: sale.id,
        p_items: JSON.stringify([{ invoice_item_id: tin.id, quantity: 1 }]),
        p_reason: "Customer changed mind",
        p_restock: true,
        p_refund_mode: "upi",
      }),
      "no_return",
      /\(made to order\)/,
    );
    const view = await rpc<Row>(cashier, "return_bill", { p_invoice_id: sale.id });
    expect(view.lines[0]).toMatchObject({ no_return: true, no_return_reason: "Made to order" });
  });

  it("needs a reason from the owner, and is logged", async () => {
    await expectHint(exchange(owner, sale.id, [{ invoice_item_id: tin.id, quantity: 1 }], { refundMode: "upi" }), "no_return", /Give a reason/);
    const r = await exchange(owner, sale.id, [{ invoice_item_id: tin.id, quantity: 1 }], { refundMode: "upi", overrideReason: "Tint was wrong, our mistake" });
    expect(Number(r.return_paise)).toBe(4380_00);
    const audit = await auditOf("sale.no_return_override");
    expect(audit.at(-1)?.after).toMatchObject({ product: "Sky Blue 20 L", reason: "Made to order" });
  });

  it("lets the cashier through with the manager's PIN, and the credit note screen too", async () => {
    const approval = await grant(cashier, manager, "return_override", { document_type: "bill", document_id: sale.id, reason: "Wrong shade mixed" });
    const r = await exchange(cashier, sale.id, [{ invoice_item_id: tin.id, quantity: 1 }], { refundMode: "upi", overrideReason: "Wrong shade mixed", approvalId: approval });
    expect(Number(r.return_paise)).toBeGreaterThan(0);
    const audit = await auditOf("sale.no_return_override");
    expect(audit.at(-1)?.after).toMatchObject({ approved_by: manager });

    const other2 = await bill(owner, [line(tint, 4380, 18, 1, "Sky Blue 20 L")]);
    const [t2] = await itemsOf(other2.id);
    const approval2 = await grant(counter, manager, "return_override", { document_type: "bill", document_id: other2.id });
    const noteId = await rpc<string>(counter, "create_credit_note_approved", {
      p_invoice_id: other2.id,
      p_items: JSON.stringify([{ invoice_item_id: t2.id, quantity: 1 }]),
      p_reason: "Wrong shade mixed",
      p_restock: false,
      p_refund_mode: "upi",
      p_approval_id: approval2,
    });
    expect((await noteOf(noteId)).total_paise).toBeTruthy();
    // The approval is used up.
    await expectHint(
      rpc(counter, "create_credit_note_approved", {
        p_invoice_id: other2.id,
        p_items: JSON.stringify([{ invoice_item_id: t2.id, quantity: 1 }]),
        p_reason: "Again",
        p_restock: false,
        p_refund_mode: "upi",
        p_approval_id: approval2,
      }),
      "approval_used",
    );
  });

  it("a value-only note can skip the rule for its transaction", async () => {
    const s = await bill(owner, [line(tint, 4380, 18, 1, "Sky Blue 20 L")]);
    const [t] = await itemsOf(s.id);
    const id = await asUser(db, counter, async (q) => {
      await q.query(`select set_config('sethly.allow_no_return', 'on', true)`);
      return q.rpc<string>("create_credit_note", {
        p_invoice_id: s.id,
        p_items: JSON.stringify([{ invoice_item_id: t.id, quantity: 1 }]),
        p_reason: "Price difference",
        p_restock: false,
        p_refund_mode: "upi",
      });
    });
    expect(id).toBeTruthy();
  });
});

// ── D09: return checked against the batch sold ─────────────────────────────

describe("a return checked against the batch it was sold from (D09)", () => {
  let pt9: string, pt8: string;

  beforeAll(async () => {
    await db.query(`update public.products set track_batches = true where id = $1`, [panto]);
    const ins = async (no: string, exp: string) =>
      (
        await db.query<{ id: string }>(
          `insert into public.stock_batches (business_id, outlet_id, product_id, batch_no, expiry_date, mrp_paise, received_qty)
           values ($1, $2, $3, $4, $5, 16000, 12) returning id`,
          [shop.id, shop.outletId, panto, no, exp],
        )
      ).rows[0].id;
    pt9 = await ins("PT9", "2028-05-31");
    pt8 = await ins("PT8", "2027-01-31");
    await db.query(
      `insert into public.stock_movements (business_id, outlet_id, product_id, quantity_delta, movement_type) values ($1, $2, $3, 24, 'opening')`,
      [shop.id, shop.outletId, panto],
    );
  });

  it("shows the batch, refuses a strip from another batch, and puts the strip back into PT9", async () => {
    const sale = await bill(owner, [{ ...line(panto, 144, 5, 2, "Pantoprazole 40"), hsnCode: "3004" }], { meta: [{ batch_id: pt9 }] });
    const [l] = await itemsOf(sale.id);
    expect(l.meta).toEqual({ batch_id: pt9 });
    const view = await rpc<Row>(cashier, "return_bill", { p_invoice_id: sale.id });
    expect(view.lines[0].batch).toMatchObject({ id: pt9, batch_no: "PT9", expiry_date: "2028-05-31" });

    await expectHint(
      exchange(cashier, sale.id, [{ invoice_item_id: l.id, quantity: 1 }], { refundMode: "upi", lineExtra: { batch_no: "PT8" } }),
      "batch_mismatch",
      /batch PT8, but bill .* sold batch PT9/,
    );
    const before = await stockOf(db, panto, shop.outletId);
    const r = await exchange(cashier, sale.id, [{ invoice_item_id: l.id, quantity: 1 }], { refundMode: "upi", lineExtra: { batch_no: " pt9 " } });
    expect(Number(r.return_paise)).toBe(144_00);
    const item = (await db.query<Row>(`select batch_id from public.credit_note_items where credit_note_id = $1`, [r.credit_note_id])).rows[0];
    expect(item.batch_id).toBe(pt9);
    const move = (await db.query<Row>(
      `select batch_id, quantity_delta from public.stock_movements where source_table = 'credit_notes' and source_id = $1`,
      [r.credit_note_id],
    )).rows;
    expect(move.map((m) => [m.batch_id, Number(m.quantity_delta)])).toEqual([[pt9, 1]]);
    expect(await stockOf(db, panto, shop.outletId)).toBe(before + 1);
    expect(pt8).toBeTruthy();
  });

  it("the older credit note screen puts it back into the batch sold too", async () => {
    const sale = await bill(owner, [{ ...line(panto, 160, 5, 1, "Pantoprazole 40"), hsnCode: "3004" }], { meta: [{ batch_id: pt9 }] });
    const [l] = await itemsOf(sale.id);
    const noteId = await rpc<string>(owner, "create_credit_note", {
      p_invoice_id: sale.id,
      p_items: JSON.stringify([{ invoice_item_id: l.id, quantity: 1 }]),
      p_reason: "Doctor changed medicine",
      p_restock: true,
      p_refund_mode: "cash",
    });
    const item = (await db.query<Row>(`select batch_id from public.credit_note_items where credit_note_id = $1`, [noteId])).rows[0];
    expect(item.batch_id).toBe(pt9);
    const move = (await db.query<Row>(`select batch_id from public.stock_movements where source_table = 'credit_notes' and source_id = $1`, [noteId])).rows;
    expect(move.map((m) => m.batch_id)).toEqual([pt9]);
  });

  it("ignores a batch id of another business or product", async () => {
    const otherBatch = (
      await db.query<{ id: string }>(
        `insert into public.stock_batches (business_id, outlet_id, product_id, batch_no, received_qty) values ($1, $2, $3, 'X1', 5) returning id`,
        [shop.id, shop.outletId, socks],
      )
    ).rows[0].id;
    const sale = await bill(owner, [{ ...line(panto, 160, 5, 1, "Pantoprazole 40"), hsnCode: "3004" }], { meta: [{ batch_id: otherBatch }] });
    const view = await rpc<Row>(cashier, "return_bill", { p_invoice_id: sale.id });
    expect(view.lines[0].batch).toBeNull();
    const [l] = await itemsOf(sale.id);
    const r = await exchange(cashier, sale.id, [{ invoice_item_id: l.id, quantity: 1 }], { refundMode: "upi", lineExtra: { batch_no: "ZZ" } });
    const item = (await db.query<Row>(`select batch_id from public.credit_note_items where credit_note_id = $1`, [r.credit_note_id])).rows[0];
    expect(item.batch_id).toBeNull();
  });
});

// ── D14: one-screen exchange with a discount, two payment modes, other outlet ─

describe("an exchange like a POS bill: discount, split payment, hand over at outlet B (D14)", () => {
  let neel: { id: string };
  let proLine: Row;
  const maxLine = (): PayloadLine => ({ ...line(max, 3299, 18, 1, "Stride Max 10"), discountPaise: 329_90, hsnCode: "6404" });
  const socksLine = (): PayloadLine => ({ ...line(socks, 299, 5, 1, "Sports socks"), hsnCode: "6115" });

  beforeAll(async () => {
    neel = await bill(owner, [{ ...line(pro, 2399, 5, 1, "Stride Pro 9"), hsnCode: "6404" }]);
    [proLine] = await itemsOf(neel.id);
  });

  it("refuses the 10 % from a cashier without a discount limit", async () => {
    await expectHint(
      exchange(cashier, neel.id, [{ invoice_item_id: proLine.id, quantity: 1 }], {
        newLines: [maxLine(), socksLine()],
        pays: [{ mode: "cash", amount_paise: 500_00 }, { mode: "upi", amount_paise: 369_00 }],
      }),
      "discount_over_limit",
    );
  });

  it("takes the manager's discount approval, cash + UPI, and takes the shoe from outlet B", async () => {
    const clientUuid = randomUUID();
    const p = returnPayload(neel.id, [{ invoice_item_id: proLine.id, quantity: 1 }], { clientUuid, newLines: [maxLine(), socksLine()] }) as Row;
    expect(p.total_paise).toBe(3268_00);
    const discount = await grant(cashier, manager, "discount", { percent: 10, amount_paise: 329_90, document_type: "cart", document_ref: clientUuid });
    const r = await exchange(cashier, neel.id, [{ invoice_item_id: proLine.id, quantity: 1 }], {
      clientUuid,
      newLines: [maxLine(), socksLine()],
      newMeta: [{ handover_outlet_id: outletB }, null],
      pays: [{ mode: "cash", amount_paise: 500_00 }, { mode: "upi", amount_paise: 369_00 }],
      discountApprovalId: discount,
    });
    expect([Number(r.return_paise), Number(r.applied_paise), Number(r.customer_pays_paise), Number(r.new_bill_paise)]).toEqual([2399_00, 2399_00, 869_00, 3268_00]);
    const pays = (await db.query<Row>(`select mode, amount_paise from public.sales_payments where invoice_id = $1 order by amount_paise desc`, [r.invoice_id])).rows;
    expect(pays.map((x) => [x.mode, Number(x.amount_paise)])).toEqual([["store_credit", 2399_00], ["cash", 500_00], ["upi", 369_00]]);
    const items = await itemsOf(r.invoice_id);
    expect(items[0].meta).toEqual({ handover_outlet_id: outletB });
    expect(Number(items[0].gst_rate)).toBe(18);
    // A never goes negative; B is one less; Stride Pro back at A.
    expect(await stockOf(db, max, shop.outletId)).toBe(0);
    expect(await stockOf(db, max, outletB)).toBe(1);
    expect(await stockOf(db, pro, shop.outletId)).toBe(3);
    const used = (await db.query<Row>(`select used_at, used_document_id from public.manager_approvals where id = $1`, [discount])).rows[0];
    expect(used.used_document_id).toBe(r.invoice_id);

    // Cancelling the new bill puts the pair back on B's shelf.
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: r.invoice_id, p_reason: "Test cancel" });
    expect(await stockOf(db, max, shop.outletId)).toBe(0);
    expect(await stockOf(db, max, outletB)).toBe(2);
  });

  it("checks B's stock when the shop refuses negative stock", async () => {
    await db.query(`update public.businesses set allow_negative_stock = false where id = $1`, [shop.id]);
    const sale = await bill(owner, [{ ...line(pro, 2399, 5, 1, "Stride Pro 9"), hsnCode: "6404" }]);
    const [pl] = await itemsOf(sale.id);
    await expectHint(
      exchange(owner, sale.id, [{ invoice_item_id: pl.id, quantity: 1 }], {
        newLines: [{ ...line(max, 3299, 18, 3, "Stride Max 10"), hsnCode: "6404" }],
        newMeta: [{ handover_outlet_id: outletB }],
        pays: [{ mode: "cash", amount_paise: 3 * 3299_00 - 2399_00 }],
      }),
      "insufficient_stock",
    );
    await db.query(`update public.businesses set allow_negative_stock = true where id = $1`, [shop.id]);
  });

  it("refuses an outlet of another business", async () => {
    const sale = await bill(owner, [{ ...line(socks, 299, 5, 1, "Sports socks"), hsnCode: "6115" }]);
    const [sl] = await itemsOf(sale.id);
    await expectHint(
      exchange(owner, sale.id, [{ invoice_item_id: sl.id, quantity: 1 }], {
        newLines: [{ ...line(socks, 299, 5, 1, "Sports socks"), hsnCode: "6115" }],
        newMeta: [{ handover_outlet_id: other.outletId }],
      }),
      "invalid",
    );
  });
});

// ── Other outlets' stock, privacy, records ──────────────────────────────────

describe("other outlets' stock and who sees refunds", () => {
  it("shows a cashier of outlet A how many outlet B has, and nobody outside the business", async () => {
    const list = await asUser(db, cashier, (s) => s.query<Row>(`select * from public.outlet_stock_for($1, $2)`, [shop.id, [max]]));
    expect(list.map((r) => [r.outlet_name, Number(r.quantity)])).toEqual([["B Vesu", 2], ["Main Shop", 0]]);
    await expectError(asUser(db, outsider, (s) => s.query(`select * from public.outlet_stock_for($1, $2)`, [shop.id, [max]])), /Not allowed/);
    await expectError(asAnon(db, (s) => s.query(`select * from public.outlet_stock_for($1, $2)`, [shop.id, [max]])), /permission denied/);
  });

  it("keeps refund records to the business, read only", async () => {
    const mine = await asUser(db, owner, (s) => s.query<Row>(`select id from public.credit_note_refunds`));
    expect(mine.length).toBeGreaterThan(5);
    const theirs = await asUser(db, outsider, (s) => s.query<Row>(`select id from public.credit_note_refunds`));
    expect(theirs).toHaveLength(0);
    // The cashier sees only the notes they made (sales.view_own).
    const own = await asUser(db, cashier, (s) =>
      s.query<Row>(`select distinct c.created_by from public.credit_note_refunds r join public.credit_notes c on c.id = r.credit_note_id`),
    );
    expect(own.map((r) => r.created_by)).toEqual([cashier]);
    await expectError(asAnon(db, (s) => s.query(`select id from public.credit_note_refunds`)), /permission denied/);
    await expectError(asUser(db, owner, (s) => s.query(`update public.credit_note_refunds set amount_paise = 1`)), /permission denied/);
    const id = mine[0].id;
    await expectError(db.query(`update public.credit_note_refunds set amount_paise = 1 where id = $1`, [id]), /cannot be changed/);
    await expectError(db.query(`delete from public.credit_note_refunds where id = $1`, [id]), /cannot be deleted/);
    await expectError(rpc(cashier, "refund_failed", { p_actor: cashier, p: "{}" }), /permission denied/);
  });

  it("lists a note's refunds for whoever may see it", async () => {
    const note = (await db.query<Row>(`select credit_note_id from public.credit_note_refunds where status = 'failed' limit 1`)).rows[0];
    const r = await rpc<Row>(owner, "credit_note_refunds_of", { p_credit_note_id: note.credit_note_id });
    expect(r.refunds.some((x: Row) => x.status === "failed")).toBe(true);
    await expectError(rpc(outsider, "credit_note_refunds_of", { p_credit_note_id: note.credit_note_id }), /Credit note not found/);
  });
});
