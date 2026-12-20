import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = Record<string, any>;

// Wave 2 khata (20261221060000): customer groups (head office + branches), disputes, bills moved to another customer.
let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness;
let today: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function customer(name: string, phone: string, gstin: string | null = null): Promise<string> {
  const r = await db.query<{ id: string }>(`insert into public.customers (business_id, name, phone, gstin) values ($1, $2, $3, $4) returning id`, [
    biz.id,
    name,
    phone,
    gstin,
  ]);
  return r.rows[0].id;
}

function daysFromToday(days: number): string {
  const d = new Date(`${today}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

async function bill(customerId: string, rupees: number, opts: { credit?: number; actor?: string; meta?: Row } = {}) {
  const payload: Row = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ unitPricePaise: rupees * 100, gstRate: 0, description: "Goods" }],
    sellerState: "08",
    customerId,
    customer: { name: "Khata customer" },
  });
  const credit = (opts.credit ?? rupees) * 100;
  payload.payments = [
    ...(rupees * 100 - credit > 0 ? [{ mode: "cash", amount_paise: rupees * 100 - credit }] : []),
    ...(credit > 0 ? [{ mode: "credit", amount_paise: credit }] : []),
  ];
  if (opts.meta) payload.meta = opts.meta;
  const r = await asService(db, (s) => s.rpc("post_sales_invoice_trade", { p_actor: opts.actor ?? owner, p: JSON.stringify(payload) }));
  return { id: r.invoice_id as string, number: r.invoice_number as string };
}

function receive(user: string, customerId: string, rupees: number, over: Record<string, unknown> = {}) {
  return rpc<Row>(user, "receive_customer_payment", {
    p: JSON.stringify({ customer_id: customerId, outlet_id: biz.outletId, amount_paise: rupees * 100, mode: "bank_transfer", client_uuid: randomUUID(), ...over }),
  });
}

async function balance(customerId: string): Promise<number> {
  return Number((await db.query<{ b: string }>(`select public.khata_balance_of($1) as b`, [customerId])).rows[0].b);
}

async function due(id: string): Promise<number> {
  return Number((await db.query<{ d: string }>(`select amount_due_paise as d from public.sales_invoices where id = $1`, [id])).rows[0].d);
}

async function statement(customerId: string): Promise<Row> {
  return rpc(owner, "khata_statement", { p_customer_id: customerId, p_from: daysFromToday(-60), p_to: today });
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "mahesh@mithai.in", "Mahesh");
  cashier = await createUser(db, "sunil@mithai.in", "Sunil");
  outsider = await createUser(db, "x@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "Shree Mithai Bhandar", prefix: "M", gstin: "08AABCS1234M1ZC", stateCode: "08" });
  await createBusiness(db, outsider, { name: "Other", prefix: "O", gstin: "27AAACR5055K1Z6" });
  await addMember(db, biz, cashier, "cashier");
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;
}, 600_000);

describe("D07 Arora Pharma: head office pays the branch's bill; ₹500 short is disputed", () => {
  let hq: string, branch: string, group: string;
  let invA: { id: string; number: string }, invB: { id: string; number: string };

  beforeAll(async () => {
    hq = await customer("Arora Pharma (HQ Jaipur)", "+919829000001", "08AAACA1111B1ZQ");
    branch = await customer("Arora Pharma (Gurugram)", "+919829000002", "06AAACA1111B1ZU");
    invA = await bill(hq, 182700, { credit: 82700 }); // ₹1,00,000 of it was the advance
    invB = await bill(branch, 85680); // ₹89,250 less the ₹3,570 credit note
  });

  it("only someone who manages customers makes a group; another shop sees nothing", async () => {
    group = await rpc(owner, "save_customer_group", { p: JSON.stringify({ name: "Arora Pharma", head_customer_id: hq, member_ids: [branch] }) });
    const members = await asUser(db, owner, (s) => s.query(`select customer_id from public.customer_group_members where group_id = $1`, [group]));
    expect(members.map((m: Row) => m.customer_id).sort()).toEqual([hq, branch].sort());
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.customer_groups`))).toEqual([]);
    const lone = await customer("Lone buyer", "+919829000009");
    await expectError(
      rpc(owner, "save_customer_group", { p: JSON.stringify({ name: "Another", head_customer_id: lone, member_ids: [branch] }) }),
      /already in the group Arora Pharma/,
    );
  });

  it("without the group option the payment stays with the payer (old behaviour)", async () => {
    const s = await rpc<Row>(owner, "khata_customer_summary", { p_customer_id: hq });
    expect(s.group.members.map((m: Row) => m.name)).toEqual(["Arora Pharma (HQ Jaipur)", "Arora Pharma (Gurugram)"]);
    expect(s.group_open_items.map((i: Row) => i.label)).toEqual([invB.number]);
  });

  it("₹1,67,880 from HQ clears its own bill, then ₹85,180 of the branch's bill (recorded as paid by HQ)", async () => {
    const r = await receive(cashier, hq, 167880, { group: true });
    expect(Number(r.unapplied_paise)).toBe(0);
    expect(await due(invA.id)).toBe(0);
    expect(await due(invB.id)).toBe(500_00);
    expect(await balance(hq)).toBe(0);
    expect(await balance(branch)).toBe(500_00);
    const alloc = (await db.query<Row>(`select customer_id, for_customer_id, amount_paise from public.khata_allocations where invoice_id = $1`, [invB.id])).rows[0];
    expect(alloc).toMatchObject({ customer_id: hq, for_customer_id: branch, amount_paise: 8518000 });
    const pay = (await db.query<Row>(`select reference from public.sales_payments where invoice_id = $1 and is_collection`, [invB.id])).rows[0];
    expect(pay.reference).toContain("paid by Arora Pharma (HQ Jaipur)");
  });

  it("both statements add up: HQ shows what it paid for the branch, the branch shows it was paid by HQ", async () => {
    const hqSt = await statement(hq);
    expect(hqSt.rows.find((x: Row) => x.kind === "paid_for_member")).toMatchObject({ debit_paise: 85180_00, ref: invB.number, against: "Arora Pharma (Gurugram)" });
    expect(Number(hqSt.closing_paise)).toBe(0);
    const brSt = await statement(branch);
    expect(brSt.rows.find((x: Row) => x.kind === "paid_by_member")).toMatchObject({ credit_paise: 85180_00, against: "Arora Pharma (HQ Jaipur)" });
    expect(Number(brSt.closing_paise)).toBe(500_00);
  });

  it("the ₹500 is disputed: kept open, skipped by 'oldest first', flagged for who owes me", async () => {
    await expectError(rpc(cashier, "open_khata_dispute", { p: JSON.stringify({ customer_id: branch, kind: "invoice", id: invB.id, reason: "late delivery" }) }), /owner or a manager/);
    await rpc(owner, "open_khata_dispute", { p: JSON.stringify({ customer_id: branch, kind: "invoice", id: invB.id, reason: "Late delivery deduction" }) });
    await expectError(rpc(owner, "open_khata_dispute", { p: JSON.stringify({ customer_id: branch, kind: "invoice", id: invB.id, reason: "again" }) }), /already marked as disputed/);
    const s = await rpc<Row>(owner, "khata_customer_summary", { p_customer_id: branch });
    expect(Number(s.disputed_paise)).toBe(500_00);
    expect(s.open_items[0]).toMatchObject({ disputed_paise: 500_00 });
    const flags = await asUser(db, owner, (x) => x.query(`select * from public.khata_dues_flags($1)`, [biz.id]));
    expect(flags.find((f: Row) => f.customer_id === branch)).toMatchObject({ disputed_paise: 500_00, group_name: "Arora Pharma" });
    const st = await statement(branch);
    expect(st.rows.find((x: Row) => x.kind === "bill").dispute).toEqual({ amount_paise: 500_00, reason: "Late delivery deduction" });

    // A later payment does not touch the disputed bill by itself...
    const pay = await receive(cashier, branch, 1000);
    expect(Number(pay.unapplied_paise)).toBe(1000_00);
    expect(await due(invB.id)).toBe(500_00);
    // ...until the dispute is closed.
    const dispute = (await db.query<Row>(`select id from public.khata_disputes where invoice_id = $1`, [invB.id])).rows[0];
    await rpc(owner, "resolve_khata_dispute", { p_id: dispute.id, p_resolution: "Agreed to pay" });
    expect(await due(invB.id)).toBe(0);
    expect(await balance(branch)).toBe(-500_00);
  });

  it("an advance held by HQ can be used on the branch's next bill (Use group advance)", async () => {
    await receive(cashier, hq, 3000);
    expect(await balance(hq)).toBe(-3000_00);
    const b = await bill(branch, 2000); // the branch's own ₹500 advance goes first
    expect(await due(b.id)).toBe(1500_00);
    const used = await rpc<number>(owner, "khata_apply_group_advance", { p_group_id: group });
    expect(Number(used)).toBe(1500_00);
    expect(await due(b.id)).toBe(0);
    expect(await balance(hq)).toBe(-1500_00);
    expect(Number((await statement(branch)).closing_paise)).toBe(await balance(branch));
    expect(Number((await statement(hq)).closing_paise)).toBe(await balance(hq));
  });

  it("a payment cannot be set against a bill of a customer outside the group", async () => {
    const lone = (await db.query<Row>(`select id from public.customers where name = 'Lone buyer'`)).rows[0].id;
    const loneBill = await bill(lone, 100);
    await expectError(receive(cashier, hq, 100, { picks: [{ kind: "invoice", id: loneBill.id }] }), /not on this customer's khata/);
  });
});

describe("D18 bill on the wrong Ramesh, moved to the right one", () => {
  let rameshK: string, rameshKumar: string, wrong: { id: string; number: string };

  beforeAll(async () => {
    rameshK = await customer("Ramesh K", "+919843122045");
    rameshKumar = await customer("Ramesh Kumar", "+919843122054", "08ABCPK1234L1Z6");
    await rpc(owner, "set_khata_opening_balance", { p_customer_id: rameshK, p_amount_paise: 1500_00, p_date: daysFromToday(-10), p_note: "Bill of 2 Dec" });
    await rpc(owner, "set_khata_opening_balance", { p_customer_id: rameshKumar, p_amount_paise: 800_00, p_date: daysFromToday(-12) });
    await rpc(owner, "set_khata_credit_limit", { p_customer_id: rameshKumar, p_limit_paise: 2000_00 });
    wrong = await bill(rameshK, 2340, { actor: cashier });
  });

  it("his own ₹1,500 next morning goes to his old bill, not to the wrong one", async () => {
    await receive(cashier, rameshK, 1500, { mode: "upi" });
    expect(await due(wrong.id)).toBe(2340_00);
    expect(await balance(rameshK)).toBe(2340_00);
  });

  it("cancel + reissue to Ramesh Kumar: the move is recorded, both khatas are right, the over-limit is logged", async () => {
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: wrong.id, p_reason: "Wrong customer: should be Ramesh Kumar" });
    const fixed = await bill(rameshKumar, 2340, { meta: { replaces_invoice_id: wrong.id, move_reason: "Posted to the wrong Ramesh" } });
    const move = (await db.query<Row>(`select * from public.khata_bill_moves where from_invoice_id = $1`, [wrong.id])).rows[0];
    expect(move).toMatchObject({ to_invoice_id: fixed.id, from_customer_id: rameshK, to_customer_id: rameshKumar, reason: "Posted to the wrong Ramesh" });
    // Calling the seam again changes nothing.
    expect(await rpc(owner, "khata_note_bill_moved", { p_from_invoice: wrong.id, p_to_invoice: fixed.id, p_reason: "again" })).toBe(move.id);
    await expectError(rpc(cashier, "khata_note_bill_moved", { p_from_invoice: wrong.id, p_to_invoice: fixed.id, p_reason: "x" }), /Not allowed/);

    expect(await balance(rameshK)).toBe(0);
    expect(await balance(rameshKumar)).toBe(3140_00);
    const log = (await db.query<Row>(`select after from public.audit_log where action = 'khata.over_limit' and entity_id = $1`, [fixed.id])).rows[0];
    expect(log.after).toMatchObject({ allowed_by: "warning_only", over_by_paise: 114000 });
  });

  it("Ramesh K's statement keeps the bill and says it moved away; the notice gives the corrected message facts", async () => {
    const st = await statement(rameshK);
    const kinds = st.rows.map((r: Row) => r.kind);
    expect(kinds).toEqual(["opening", "bill", "receipt", "bill_moved"]);
    expect(st.rows.find((r: Row) => r.kind === "bill")).toMatchObject({ debit_paise: 2340_00, moved: true });
    expect(st.rows.find((r: Row) => r.kind === "bill_moved")).toMatchObject({ credit_paise: 2340_00, against: "Ramesh Kumar", note: "Posted to the wrong Ramesh" });
    expect(Number(st.closing_paise)).toBe(0);
    const notice = await rpc<Row>(owner, "khata_bill_move_notice", { p_from_invoice: wrong.id });
    expect(notice).toMatchObject({ moved: true, cancelled: true, invoice_number: wrong.number, khata_paise: 2340_00, balance_now_paise: 0 });
    expect(notice.customer.name).toBe("Ramesh K");
    const kumar = await statement(rameshKumar);
    expect(kumar.rows.find((r: Row) => r.kind === "bill").moved_from).toBe(wrong.number);
    expect(Number(kumar.closing_paise)).toBe(3140_00);
  });

  it("his ₹1,140 brings Ramesh Kumar to exactly his ₹2,000 limit", async () => {
    await receive(cashier, rameshKumar, 1140, { mode: "upi" });
    expect(await balance(rameshKumar)).toBe(2000_00);
  });
});
