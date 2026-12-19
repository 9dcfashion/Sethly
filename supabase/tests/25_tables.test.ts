import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { gstinCheckChar } from "@/lib/gst";
import { computeOrderBill, type BillItem } from "@/lib/restaurant/bill";
import type { OrderDiscount } from "@/lib/restaurant/types";
import { RESTAURANT_POS_REASON } from "@/lib/table-bills/company";
import {
  allOnOne,
  buildSplitPlan,
  dishLines,
  draftFrom,
  groupGiveOne,
  groupShare,
  dishGroups,
  splitEqually,
  type SplitDraft,
} from "@/lib/table-bills/split-plan";
import {
  addMember,
  asService,
  asUser,
  createBusiness,
  createDb,
  createDish,
  createUser,
  expectError,
  makeRestaurant,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, manager: string, cashier: string, senior: string, captain: string, kitchen: string, outsider: string, viewer: string;
let biz: TestBusiness, other: TestBusiness;
let paneer: string, dal: string, naan: string, biryani: string, soda: string, jamun: string;
let tables: string[] = [];

// ── helpers ─────────────────────────────────────────────────────────────────

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function expectHint(promise: Promise<unknown>, hint: string): Promise<void> {
  let error: (Error & { hint?: string }) | null = null;
  try {
    await promise;
  } catch (e) {
    error = e as Error & { hint?: string };
  }
  if (!error) throw new Error(`Expected an error with hint "${hint}", but the call succeeded`);
  expect(error.hint, error.message).toBe(hint);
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

async function paidBills(orderId: string): Promise<Set<number>> {
  const rows = (await db.query<Row>(`select bill_no from public.order_bills where order_id = $1 and invoice_id is not null`, [orderId])).rows;
  return new Set(rows.map((r) => Number(r.bill_no)));
}

async function billDiscounts(orderId: string): Promise<Record<number, OrderDiscount>> {
  const rows = (await db.query<Row>(`select bill_no, discount from public.order_bills where order_id = $1 and discount is not null`, [orderId])).rows;
  return Object.fromEntries(rows.map((r) => [Number(r.bill_no), r.discount]));
}

/** Save a split the way applySplitAction does: plan from the rows, then one RPC. */
async function saveSplit(user: string, orderId: string, draft: SplitDraft) {
  const plan = buildSplitPlan(asBillItems(await items(orderId)), draft, await paidBills(orderId));
  if (!plan.ok) throw new Error(plan.error);
  return rpc<{ changed: number }>(user, "apply_split_plan", { p_order_id: orderId, p_plan: JSON.stringify(plan.entries) });
}

function gstin(first14: string): string {
  return `${first14}${gstinCheckChar(first14)}`;
}

/** Take payment for bill n as the settle action does: key, price, post, link. */
async function payBill(
  actor: string,
  orderId: string,
  billNo: number,
  opts: { company?: { name: string; gstin: string; address: string }; payments?: Array<{ mode: string; amount_paise: number }> } = {},
) {
  const key = await rpc<string>(actor, "ensure_order_bill", { p_order_id: orderId, p_bill_no: billNo });
  const order = (await db.query<Row>(`select * from public.orders where id = $1`, [orderId])).rows[0];
  const bill = computeOrderBill(asBillItems(await items(orderId)), {
    chargeTax: true,
    roundOff: true,
    billNo,
    discount: order.discount,
    billDiscounts: await billDiscounts(orderId),
  });
  const buyerState = opts.company?.gstin.slice(0, 2);
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    clientUuid: key,
    sellerState: "27",
    // Restaurant service: the place of supply stays the restaurant's state.
    placeOfSupply: "27",
    supplyType: opts.company ? "b2b" : "b2c",
    customer: opts.company ? { name: opts.company.name, gstin: opts.company.gstin, address: opts.company.address, state_code: buyerState ?? null } : {},
    posOverrideReason: opts.company && buyerState !== "27" ? RESTAURANT_POS_REASON : undefined,
    payments: opts.payments,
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
  const posted = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) }));
  const linked = await rpc<{ settled: boolean }>(actor, "link_order_bill", { p_order_id: orderId, p_bill_no: billNo, p_invoice_id: posted.invoice_id });
  return { invoiceId: posted.invoice_id as string, settled: linked.settled, bill };
}

let tableNo = 0;
/** Table 7 of case C09: three KOTs, the biryani cancelled after cooking started. */
async function tableOfThree() {
  const table = tables[tableNo++];
  const order = await rpc<{ id: string }>(captain, "open_order", {
    p: JSON.stringify({ client_uuid: randomUUID(), outlet_id: biz.outletId, order_type: "dine_in", channel: "captain", table_id: table, guests: 3 }),
  });
  const add = (list: Array<{ product_id: string; quantity: number }>) =>
    rpc(captain, "add_order_items", { p_order_id: order.id, p_items: JSON.stringify(list) });
  await add([
    { product_id: paneer, quantity: 1 },
    { product_id: dal, quantity: 1 },
    { product_id: naan, quantity: 4 },
    { product_id: biryani, quantity: 1 },
    { product_id: soda, quantity: 3 },
  ]);
  await rpc(captain, "send_kot", { p_order_id: order.id });
  await add([{ product_id: naan, quantity: 2 }]);
  await rpc(captain, "send_kot", { p_order_id: order.id });
  const biryaniRow = (await items(order.id)).find((r) => r.product_id === biryani)!;
  await rpc(manager, "void_order_item", { p_item_id: biryaniRow.id, p_reason: "Customer changed mind - cooking started" });
  await add([{ product_id: jamun, quantity: 2 }]);
  await rpc(captain, "send_kot", { p_order_id: order.id });
  return { orderId: order.id, tableId: table };
}

/** C09's split: Priya (2) and Arjun (3) take 2 naan, a soda and a gulab jamun each; the dal is shared by all three. */
async function c09Draft(orderId: string): Promise<SplitDraft> {
  const lines = dishLines(asBillItems(await items(orderId)));
  let draft = draftFrom(lines);
  const group = (product: string) => dishGroups(lines, draft).find((g) => g.lines[0].head.product_id === product)!;
  for (const guest of [2, 3]) {
    draft = groupGiveOne(draft, group(naan), guest);
    draft = groupGiveOne(draft, group(naan), guest);
    draft = groupGiveOne(draft, group(soda), guest);
    draft = groupGiveOne(draft, group(jamun), guest);
  }
  return groupShare(draft, group(dal), [1, 2, 3]);
}

// ── setup ───────────────────────────────────────────────────────────────────

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@punerestaurant.in", "Owner");
  manager = await createUser(db, "manager@punerestaurant.in", "Manager");
  cashier = await createUser(db, "cashier@punerestaurant.in", "Cashier");
  senior = await createUser(db, "senior@punerestaurant.in", "Senior Cashier");
  captain = await createUser(db, "captain@punerestaurant.in", "Ravi Captain");
  kitchen = await createUser(db, "kitchen@punerestaurant.in");
  viewer = await createUser(db, "viewer@punerestaurant.in");
  outsider = await createUser(db, "outsider@other.in");

  biz = await createBusiness(db, owner, { name: "Pune Family Restaurant", prefix: "R" });
  other = await createBusiness(db, outsider, { name: "Other Cafe", prefix: "Q" });
  await makeRestaurant(db, biz);
  await makeRestaurant(db, other);
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  await addMember(db, biz, captain, "captain");
  await addMember(db, biz, kitchen, "kitchen");
  const viewerRole = await asUser(db, owner, async (s) => {
    const role = await s.one<{ id: string }>(`insert into public.roles (business_id, name) values ($1, 'Viewer') returning id`, [biz.id]);
    await s.query(`insert into public.role_permissions (role_id, permission) values ($1, 'products.view')`, [role.id]);
    return role.id;
  });
  await addMember(db, biz, viewer, viewerRole);
  // A senior cashier may give discounts up to 5 %.
  const seniorRole = await asUser(db, owner, async (s) => {
    const role = await s.one<{ id: string }>(
      `insert into public.roles (business_id, name, max_discount_percent) values ($1, 'Senior cashier', 5) returning id`,
      [biz.id],
    );
    for (const perm of ["orders.take", "sales.create", "sales.discount", "customers.view"]) {
      await s.query(`insert into public.role_permissions (role_id, permission) values ($1, $2)`, [role.id, perm]);
    }
    return role.id;
  });
  await addMember(db, biz, senior, seniorRole);

  // Menu prices exclude GST (5 %), as in case C09.
  const dish = (name: string, paise: number) => createDish(db, biz, { name, sale_price_paise: paise, price_includes_tax: false });
  paneer = await dish("Paneer tikka", 32000);
  dal = await dish("Dal makhani", 28000);
  naan = await dish("Butter naan", 6000);
  biryani = await dish("Veg biryani", 30000);
  soda = await dish("Fresh lime soda", 11000);
  jamun = await dish("Gulab jamun", 12000);

  tables = await asUser(db, manager, async (s) => {
    const out: string[] = [];
    for (let i = 1; i <= 12; i++) {
      out.push(
        (await s.one<{ id: string }>(`insert into public.dining_tables (business_id, outlet_id, name, is_active) values ($1, $2, $3, true) returning id`, [
          biz.id,
          biz.outletId,
          `T${i}`,
        ])).id,
      );
    }
    return out;
  });
});

// ── C09 end to end ──────────────────────────────────────────────────────────

describe("C09: table of three, split by quantity, one dish shared, a company bill", () => {
  it("splits in one save, bills each guest, and frees the table only when all three are paid", async () => {
    const { orderId, tableId } = await tableOfThree();
    const before = await items(orderId);
    const kotOfNaan = before.find((r) => r.product_id === naan && Number(r.quantity) === 4)!.kot_id;

    const saved = await saveSplit(cashier, orderId, await c09Draft(orderId));
    expect(saved.changed).toBe(5); // naan × 2 lines, soda, jamun, dal (the paneer stays)

    const after = (await items(orderId)).filter((r) => r.status !== "void");
    const byBill = (bill: number) => after.filter((r) => Number(r.bill_no) === bill);
    const qty = (bill: number, product: string) => byBill(bill).filter((r) => r.product_id === product).reduce((s, r) => s + Number(r.quantity), 0);
    expect([1, 2, 3].map((b) => qty(b, naan))).toEqual([2, 2, 2]);
    expect([1, 2, 3].map((b) => qty(b, soda))).toEqual([1, 1, 1]);
    expect([1, 2, 3].map((b) => qty(b, jamun))).toEqual([0, 1, 1]);
    expect([1, 2, 3].map((b) => qty(b, dal))).toEqual([0.333, 0.333, 0.334]);
    expect(after.filter((r) => r.product_id === dal).every((r) => Number(r.share_parts) === 3)).toBe(true);
    // Parts are copies: same price, kitchen ticket and state, linked to the line they came from.
    const naanParts = after.filter((r) => r.product_id === naan && r.kot_id === kotOfNaan);
    expect(naanParts.length).toBe(3);
    expect(new Set(naanParts.map((r) => r.split_from ?? r.id)).size).toBe(1);
    expect(naanParts.every((r) => Number(r.unit_price_paise) === 6000 && r.status === "sent")).toBe(true);
    expect(
      (await db.query<Row>(`select * from public.audit_log where action = 'order.split' and entity_id = $1`, [orderId])).rows,
    ).toHaveLength(1);

    // Rohit: his company's GST bill (GSTIN from Karnataka), paid by company card.
    const rohitCo = { name: "Rohit Tech Pvt Ltd", gstin: gstin("29AABCR1234Q1Z"), address: "MG Road, Bengaluru 560001" };
    const rohit = await payBill(cashier, orderId, 1, { company: rohitCo, payments: [{ mode: "card", amount_paise: 67500 }] });
    expect(rohit.settled).toBe(false);
    const inv1 = (await db.query<Row>(`select * from public.sales_invoices where id = $1`, [rohit.invoiceId])).rows[0];
    expect(inv1).toMatchObject({
      supply_type: "b2b",
      customer_gstin: rohitCo.gstin,
      customer_name: rohitCo.name,
      customer_address: rohitCo.address,
      place_of_supply_state: "27",
      is_inter_state: false,
      pos_override_reason: RESTAURANT_POS_REASON,
    });
    expect(Number(inv1.subtotal_paise)).toBe(32000 + 9324 + 12000 + 11000);
    expect(Number(inv1.igst_paise)).toBe(0);
    expect(Number(inv1.cgst_paise)).toBe(Number(inv1.sgst_paise));
    expect(Number(inv1.total_paise)).toBe(67500);

    // The table stays taken until every bill is paid.
    const busy = await db.query<Row>(`select status, table_id from public.orders where id = $1`, [orderId]);
    expect(busy.rows[0]).toMatchObject({ status: "open", table_id: tableId });

    const priya = await payBill(cashier, orderId, 2, { payments: [{ mode: "upi", amount_paise: 46500 }] });
    expect(priya.settled).toBe(false);
    const arjun = await payBill(cashier, orderId, 3, { payments: [{ mode: "cash", amount_paise: 46600 }] });
    expect(arjun.settled).toBe(true);
    expect((await db.query<Row>(`select status from public.orders where id = $1`, [orderId])).rows[0].status).toBe("settled");

    // ₹675 + ₹465 + ₹466 = ₹1,606; the food adds up to the paisa (₹1,530).
    const invoices = (await db.query<Row>(
      `select i.subtotal_paise, i.total_paise, i.round_off_paise from public.sales_invoices i
       join public.order_bills b on b.invoice_id = i.id where b.order_id = $1 order by b.bill_no`,
      [orderId],
    )).rows;
    expect(invoices.map((i) => Number(i.total_paise))).toEqual([67500, 46500, 46600]);
    expect(invoices.reduce((s, i) => s + Number(i.subtotal_paise), 0)).toBe(153000);
    // The dal share on each invoice keeps the menu price and says it is shared.
    const dalLines = (await db.query<Row>(
      `select l.description, l.quantity, l.unit_price_paise from public.sales_invoice_items l
       join public.order_bills b on b.invoice_id = l.invoice_id where b.order_id = $1 and l.product_id = $2 order by b.bill_no`,
      [orderId, dal],
    )).rows;
    expect(dalLines.map((l) => [l.description, Number(l.quantity), Number(l.unit_price_paise)])).toEqual([
      ["Dal makhani (shared by 3)", 0.333, 28000],
      ["Dal makhani (shared by 3)", 0.333, 28000],
      ["Dal makhani (shared by 3)", 0.334, 28000],
    ]);
  });

  it("joins the parts back when everything goes on one bill again", async () => {
    const { orderId } = await tableOfThree();
    await saveSplit(cashier, orderId, splitEqually(dishLines(asBillItems(await items(orderId))), [1, 2, 3]));
    const split = (await items(orderId)).filter((r) => r.status !== "void");
    expect(split.length).toBeGreaterThan(6);

    const lines = dishLines(asBillItems(await items(orderId)));
    await saveSplit(cashier, orderId, allOnOne(lines, 1));
    const back = (await items(orderId)).filter((r) => r.status !== "void");
    const summary = back.map((r) => `${r.product_id}:${Number(r.quantity)}:${Number(r.bill_no)}:${r.share_parts}`).sort();
    expect(summary).toEqual(
      [`${paneer}:1:1:null`, `${dal}:1:1:null`, `${naan}:4:1:null`, `${soda}:3:1:null`, `${naan}:2:1:null`, `${jamun}:2:1:null`].sort(),
    );
    // A device still holding a joined row is told the order changed.
    const gone = split.filter((r) => !back.some((b) => b.id === r.id)).map((r) => r.id);
    const removed = (await db.query<Row>(`select item_id from public.order_item_removals where order_id = $1`, [orderId])).rows.map((r) => r.item_id);
    expect(removed).toEqual(expect.arrayContaining(gone));
    await expectHint(rpc(captain, "update_order_item", { p_item_id: gone[0], p_quantity: 1, p_note: null }), "stale");
  });
});

// ── apply_split_plan guards ─────────────────────────────────────────────────

describe("apply_split_plan refuses what would make the bills wrong", () => {
  it("checks who may split, quantities, paid bills, free dishes and other lines", async () => {
    const { orderId } = await tableOfThree();
    const rows = (await items(orderId)).filter((r) => r.status !== "void");
    const soda1 = rows.find((r) => r.product_id === soda)!;
    const naan4 = rows.find((r) => r.product_id === naan && Number(r.quantity) === 4)!;
    const naan2 = rows.find((r) => r.product_id === naan && Number(r.quantity) === 2)!;
    const plan = (entry: Record<string, unknown>) => JSON.stringify([{ absorb: [], share_parts: null, ...entry }]);

    // Kitchen staff and another business cannot split.
    const ok = plan({ keep: soda1.id, parts: [{ bill_no: 1, quantity: 2 }, { bill_no: 2, quantity: 1 }] });
    await expectError(rpc(kitchen, "apply_split_plan", { p_order_id: orderId, p_plan: ok }), /not allowed/i);
    await expectError(rpc(outsider, "apply_split_plan", { p_order_id: orderId, p_plan: ok }), /not allowed/i);
    await expectError(rpc(viewer, "apply_split_plan", { p_order_id: orderId, p_plan: ok }), /not allowed/i);

    // Quantities must add up to what the line holds; 3 decimals at most.
    await expectHint(rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: soda1.id, parts: [{ bill_no: 1, quantity: 2 }] }) }), "stale");
    await expectHint(
      rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: soda1.id, parts: [{ bill_no: 1, quantity: 2.9995 }, { bill_no: 2, quantity: 0.0005 }] }) }),
      "invalid",
    );
    await expectHint(rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: soda1.id, parts: [{ bill_no: 21, quantity: 3 }] }) }), "invalid");
    // A share must give each guest one share.
    await expectHint(
      rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: soda1.id, share_parts: 3, parts: [{ bill_no: 1, quantity: 1.5 }, { bill_no: 2, quantity: 1.5 }] }) }),
      "invalid",
    );
    // Lines of two different orders lines cannot be joined (the two naan tickets stay two lines).
    await expectHint(
      rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: naan4.id, absorb: [naan2.id], parts: [{ bill_no: 1, quantity: 6 }] }) }),
      "stale",
    );
    // An item of another order, a void item, the same row twice.
    const voided = (await items(orderId)).find((r) => r.status === "void")!;
    await expectHint(rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: voided.id, parts: [{ bill_no: 2, quantity: 1 }] }) }), "stale");
    await expectHint(
      rpc(cashier, "apply_split_plan", {
        p_order_id: orderId,
        p_plan: JSON.stringify([
          { keep: soda1.id, absorb: [], share_parts: null, parts: [{ bill_no: 2, quantity: 3 }] },
          { keep: soda1.id, absorb: [], share_parts: null, parts: [{ bill_no: 3, quantity: 3 }] },
        ]),
      }),
      "stale",
    );
    // Nothing above changed anything.
    expect((await items(orderId)).filter((r) => r.status !== "void").length).toBe(rows.length);

    // A free dish moves only as a whole.
    await rpc(manager, "comp_order_item", { p_item_id: naan2.id, p_comp: true, p_reason: "Complaint - cold" });
    await expectHint(
      rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: naan2.id, parts: [{ bill_no: 1, quantity: 1 }, { bill_no: 2, quantity: 1 }] }) }),
      "invalid",
    );
    expect(await rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: naan2.id, parts: [{ bill_no: 2, quantity: 2 }] }) })).toEqual({ changed: 1 });

    // Bill 1 paid: nothing moves onto it or off it.
    await saveSplit(cashier, orderId, { [soda1.id]: { mode: "units", byBill: { 1: 1000, 2: 2000 } } });
    await payBill(cashier, orderId, 1);
    const sodaOn2 = (await items(orderId)).find((r) => r.product_id === soda && Number(r.bill_no) === 2)!;
    await expectHint(rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: sodaOn2.id, parts: [{ bill_no: 1, quantity: 2 }] }) }), "bill_paid");
    await expectHint(rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: plan({ keep: soda1.id, parts: [{ bill_no: 2, quantity: 1 }] }) }), "bill_paid");
  });

  it("does nothing on a paid or cancelled order", async () => {
    const { orderId } = await tableOfThree();
    const row = (await items(orderId)).find((r) => r.product_id === paneer)!;
    for (const bill of [1]) await payBill(cashier, orderId, bill);
    await expectHint(
      rpc(cashier, "apply_split_plan", { p_order_id: orderId, p_plan: JSON.stringify([{ keep: row.id, parts: [{ bill_no: 2, quantity: 1 }] }]) }),
      "order_closed",
    );
  });
});

// ── Discount on one split bill ──────────────────────────────────────────────

describe("set_bill_discount: a discount on one split bill only (C10)", () => {
  it("applies to that bill, within the role's limit, and never to a paid bill", async () => {
    const { orderId } = await tableOfThree();
    await saveSplit(cashier, orderId, await c09Draft(orderId));

    // Over the senior cashier's 5 % → refused (the manager may); a cashier without discounts cannot at all.
    await expectError(rpc(cashier, "set_bill_discount", { p_order_id: orderId, p_bill_no: 2, p_discount: JSON.stringify({ kind: "percent", percent: 1 }) }), /not allowed/i);
    await expectHint(rpc(senior, "set_bill_discount", { p_order_id: orderId, p_bill_no: 2, p_discount: JSON.stringify({ kind: "percent", percent: 10 }) }), "discount_over_limit");
    await expectError(rpc(captain, "set_bill_discount", { p_order_id: orderId, p_bill_no: 2, p_discount: JSON.stringify({ kind: "percent", percent: 1 }) }), /not allowed/i);
    await expectError(rpc(outsider, "set_bill_discount", { p_order_id: orderId, p_bill_no: 2, p_discount: JSON.stringify({ kind: "percent", percent: 1 }) }), /not allowed/i);
    await expectHint(rpc(manager, "set_bill_discount", { p_order_id: orderId, p_bill_no: 9, p_discount: JSON.stringify({ kind: "percent", percent: 10 }) }), "bill_empty");
    await expectHint(rpc(manager, "set_bill_discount", { p_order_id: orderId, p_bill_no: 2, p_discount: JSON.stringify({ kind: "free" }) }), "invalid");

    await rpc(manager, "set_bill_discount", { p_order_id: orderId, p_bill_no: 2, p_discount: JSON.stringify({ kind: "percent", percent: 10 }) });
    expect(await billDiscounts(orderId)).toEqual({ 2: { kind: "percent", percent: 10 } });
    const audit = (await db.query<Row>(`select * from public.audit_log where action = 'order.bill_discount' and entity_id = $1`, [orderId])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].after).toEqual({ bill_no: 2, discount: { kind: "percent", percent: 10 } });

    // Bill 1 has no discount; bill 2 is ₹443.24 − 10 % before GST.
    const one = await payBill(manager, orderId, 1);
    expect(one.bill.discountPaise).toBe(0);
    const two = await payBill(manager, orderId, 2, { payments: undefined });
    expect(two.bill.discountPaise).toBe(4432);
    const inv2 = (await db.query<Row>(`select discount_paise, taxable_paise from public.sales_invoices where id = $1`, [two.invoiceId])).rows[0];
    expect(Number(inv2.discount_paise)).toBe(4432);
    expect(Number(inv2.taxable_paise)).toBe(44324 - 4432);

    await expectHint(rpc(manager, "set_bill_discount", { p_order_id: orderId, p_bill_no: 2, p_discount: null }), "bill_paid");
  });

  it("drops a bill's own discount when the bill is left empty by a new split", async () => {
    const { orderId } = await tableOfThree();
    await saveSplit(cashier, orderId, await c09Draft(orderId));
    await rpc(senior, "set_bill_discount", { p_order_id: orderId, p_bill_no: 3, p_discount: JSON.stringify({ kind: "amount", paise: 5000 }) });
    expect(await billDiscounts(orderId)).toEqual({ 3: { kind: "amount", paise: 5000 } });
    await saveSplit(cashier, orderId, allOnOne(dishLines(asBillItems(await items(orderId))), 1));
    expect(await billDiscounts(orderId)).toEqual({});
  });

  it("is refused while a fixed order discount is shared and part of the order is paid", async () => {
    const { orderId } = await tableOfThree();
    await saveSplit(cashier, orderId, await c09Draft(orderId));
    await rpc(manager, "update_order", { p_order_id: orderId, p: JSON.stringify({ discount: { kind: "amount", paise: 3000 } }) });
    await payBill(manager, orderId, 1);
    await expectHint(rpc(manager, "set_bill_discount", { p_order_id: orderId, p_bill_no: 2, p_discount: JSON.stringify({ kind: "percent", percent: 5 }) }), "shared_discount");
  });
});

// ── Tips ────────────────────────────────────────────────────────────────────

describe("tips: recorded apart from the bill, reported per day and waiter", () => {
  it("records a card tip once, with the waiter of the table, and keeps it off the invoice", async () => {
    const { orderId } = await tableOfThree();
    const paid = await payBill(cashier, orderId, 1, { payments: [{ mode: "card", amount_paise: 160700 }] });
    const inv = (await db.query<Row>(`select total_paise, taxable_paise from public.sales_invoices where id = $1`, [paid.invoiceId])).rows[0];
    expect(Number(inv.total_paise)).toBe(160700);

    const first = await rpc(cashier, "record_bill_tip", { p_invoice_id: paid.invoiceId, p_amount_paise: 20000, p_mode: "card", p_reference: "slip 4411" });
    expect(first).toMatchObject({ amount_paise: 20000, mode: "card", duplicate: false });
    // A retried settle does not record it twice.
    const again = await rpc(cashier, "record_bill_tip", { p_invoice_id: paid.invoiceId, p_amount_paise: 99900, p_mode: "cash", p_reference: null });
    expect(again).toMatchObject({ amount_paise: 20000, mode: "card", duplicate: true });

    const tip = (await db.query<Row>(`select * from public.bill_tips where invoice_id = $1`, [paid.invoiceId])).rows;
    expect(tip).toHaveLength(1);
    expect(tip[0]).toMatchObject({ order_id: orderId, bill_no: 1, staff_id: captain, mode: "card", reference: "slip 4411" });
    // The invoice did not change.
    const after = (await db.query<Row>(`select total_paise, taxable_paise from public.sales_invoices where id = $1`, [paid.invoiceId])).rows[0];
    expect(after).toEqual(inv);
    expect((await db.query<Row>(`select * from public.audit_log where action = 'sale.tip_recorded' and entity_id = $1`, [paid.invoiceId])).rows).toHaveLength(1);
  });

  it("checks who records it, the amount, the mode and a cancelled bill", async () => {
    const { orderId } = await tableOfThree();
    const paid = await payBill(cashier, orderId, 1);
    await expectError(rpc(outsider, "record_bill_tip", { p_invoice_id: paid.invoiceId, p_amount_paise: 100, p_mode: "cash", p_reference: null }), /not allowed/i);
    await expectError(rpc(captain, "record_bill_tip", { p_invoice_id: paid.invoiceId, p_amount_paise: 100, p_mode: "cash", p_reference: null }), /not allowed/i);
    await expectHint(rpc(cashier, "record_bill_tip", { p_invoice_id: paid.invoiceId, p_amount_paise: 0, p_mode: "cash", p_reference: null }), "invalid");
    await expectHint(rpc(cashier, "record_bill_tip", { p_invoice_id: paid.invoiceId, p_amount_paise: 100, p_mode: "credit", p_reference: null }), "invalid");
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: paid.invoiceId, p_reason: "Wrong table billed" });
    await expectHint(rpc(cashier, "record_bill_tip", { p_invoice_id: paid.invoiceId, p_amount_paise: 100, p_mode: "cash", p_reference: null }), "invoice_cancelled");
  });

  it("only staff who may see the bills read tips; the report groups by day, waiter and mode", async () => {
    const { orderId } = await tableOfThree();
    const paid = await payBill(cashier, orderId, 1);
    await rpc(cashier, "record_bill_tip", { p_invoice_id: paid.invoiceId, p_amount_paise: 5000, p_mode: "cash", p_reference: null });

    const seen = (user: string) => asUser(db, user, (s) => s.query<Row>(`select id from public.bill_tips where invoice_id = $1`, [paid.invoiceId]));
    expect(await seen(owner)).toHaveLength(1);
    expect(await seen(outsider)).toHaveLength(0);
    expect(await seen(viewer)).toHaveLength(0);
    expect(await seen(kitchen)).toHaveLength(0);
    // Nobody writes tips directly.
    await expectError(
      asUser(db, owner, (s) =>
        s.query(`insert into public.bill_tips (business_id, outlet_id, invoice_id, amount_paise, mode) values ($1, $2, $3, 100, 'cash')`, [
          biz.id,
          biz.outletId,
          paid.invoiceId,
        ]),
      ),
      /permission denied|row-level security/i,
    );

    const today = (await db.query<Row>(`select public.ist_today()::text as d`)).rows[0].d;
    const report = await asUser(db, owner, (s) =>
      s.query<Row>(`select * from public.report_tips($1, null, $2::date, $2::date)`, [biz.id, today]),
    );
    const ravi = report.filter((r) => r.staff_name === "Ravi Captain");
    expect(ravi.length).toBeGreaterThanOrEqual(1);
    const cash = ravi.find((r) => r.mode === "cash")!;
    expect(Number(cash.amount_paise)).toBeGreaterThanOrEqual(5000);
    await expectError(
      asUser(db, viewer, (s) => s.query(`select * from public.report_tips($1, null, $2::date, $2::date)`, [biz.id, today])),
      /not allowed to view reports/i,
    );
    await expectError(
      asUser(db, outsider, (s) => s.query(`select * from public.report_tips($1, null, $2::date, $2::date)`, [biz.id, today])),
      /not allowed to view reports/i,
    );
  });
});

// ── Migration safety ────────────────────────────────────────────────────────

describe("migration", () => {
  it("adds only nullable columns and keeps grants tight", async () => {
    const cols = (await db.query<Row>(
      `select table_name, column_name, is_nullable from information_schema.columns
       where table_schema = 'public' and ((table_name = 'order_items' and column_name in ('split_from', 'share_parts'))
          or (table_name = 'order_bills' and column_name = 'discount'))`,
    )).rows;
    expect(cols).toHaveLength(3);
    expect(cols.every((c) => c.is_nullable === "YES")).toBe(true);
    const anon = (await db.query<Row>(
      `select has_table_privilege('anon', 'public.bill_tips', 'select') as t,
              has_function_privilege('anon', 'public.apply_split_plan(uuid, jsonb)', 'execute') as f,
              has_function_privilege('anon', 'public.record_bill_tip(uuid, bigint, text, text)', 'execute') as g`,
    )).rows[0];
    expect(anon).toEqual({ t: false, f: false, g: false });
  });
});
