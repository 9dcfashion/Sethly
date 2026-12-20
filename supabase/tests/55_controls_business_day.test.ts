/**
 * Wave 2 controls · business day (D24) and every rupee in the drawer.
 * Migrations 20261221040000 (records), 20261221040100 (business day), 20261221040300 (drawer).
 */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, manager: string, cashier: string, outsider: string, owner2: string;
let biz: TestBusiness, other: TestBusiness, biz2: TestBusiness;
let today: string, D: string, D1: string;
let raju: string, bittu: string;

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

/** A one-line bill (restaurant food, 5 %) paid as given; returns its id and first item id. */
async function bill(b: TestBusiness, actor: string, rupees: number, payments?: Array<{ mode: string; amount_paise: number }>) {
  const p = buildInvoicePayload({
    businessId: b.id,
    outletId: b.outletId,
    lines: [{ unitPricePaise: rupees * 100, gstRate: 5, description: "Momos", hsnCode: "996331" }],
    payments: payments ?? [{ mode: "cash", amount_paise: rupees * 100 }],
  });
  const r = await asService(db, (s) => s.rpc<Row>("post_sales_invoice", { p_actor: actor, p: JSON.stringify(p) }));
  const item = (await db.query<{ id: string }>(`select id from public.sales_invoice_items where invoice_id = $1`, [r.invoice_id])).rows[0];
  return { id: r.invoice_id as string, itemId: item.id };
}

/** Move a bill (and its payments) to another moment, as if it had been made then. Test-only: guards off. */
async function moveBill(id: string, at: string, date: string) {
  await db.exec(`set session_replication_role = replica`);
  try {
    await db.query(`update public.sales_invoices set created_at = $2, invoice_date = $3 where id = $1`, [id, at, date]);
    await db.query(`update public.sales_payments set created_at = $2, received_on = $3 where invoice_id = $1`, [id, at, date]);
  } finally {
    await db.exec(`set session_replication_role = origin`);
  }
}

const ist = (date: string, time: string) => `${date}T${time}:00+05:30`;

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "sandhu@momos.test", "Mr Sandhu");
  manager = await createUser(db, "gurleen@momos.test", "Gurleen");
  cashier = await createUser(db, "aman@momos.test", "Aman");
  outsider = await createUser(db, "outsider@momos.test");
  owner2 = await createUser(db, "owner2@momos.test", "Day Owner");
  biz = await createBusiness(db, owner, { name: "Midnight Momos" });
  other = await createBusiness(db, outsider, { name: "Other", prefix: "O" });
  biz2 = await createBusiness(db, owner2, { name: "Day Shop", prefix: "S" });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");

  const dates = (await db.query<Row>(`select public.ist_today()::text as t, (public.ist_today() - 5)::text as d, (public.ist_today() - 4)::text as d1`)).rows[0];
  today = dates.t;
  D = dates.d;
  D1 = dates.d1;

  raju = randomUUID();
  bittu = randomUUID();
  await db.query(
    `insert into public.riders (id, business_id, outlet_id, name, float_paise) values ($1, $3, $4, 'Raju', 0), ($2, $3, $4, 'Bittu', 50000)`,
    [raju, bittu, biz.id, biz.outletId],
  );
});

describe("when the day ends", () => {
  it("lets the owner set 5:00 am, refuses others and odd times", async () => {
    await expectError(rpc(cashier, "set_outlet_day_end", { p_outlet_id: biz.outletId, p_day_ends_at: "05:00" }), /Not allowed/);
    await expectError(rpc(outsider, "set_outlet_day_end", { p_outlet_id: biz.outletId, p_day_ends_at: "05:00" }), /Not allowed/);
    await expectHint(rpc(owner, "set_outlet_day_end", { p_outlet_id: biz.outletId, p_day_ends_at: "09:00" }), "invalid");
    await expectHint(rpc(owner, "set_outlet_day_end", { p_outlet_id: biz.outletId, p_day_ends_at: "05:15" }), "invalid");
    await rpc(owner, "set_outlet_day_end", { p_outlet_id: biz.outletId, p_day_ends_at: "05:00" });
    const o = (await db.query<Row>(`select to_char(day_ends_at, 'HH24:MI') as t from public.outlets where id = $1`, [biz.outletId])).rows[0];
    expect(o.t).toBe("05:00");
    const audit = await db.query(`select 1 from public.audit_log where business_id = $1 and action = 'settings.day_end_set'`, [biz.id]);
    expect(audit.rows).toHaveLength(1);
  });

  it("puts 1:30 am in the night that started the evening before, and other outlets keep the calendar day", async () => {
    const r = await asService(db, (s) => s.one<Row>(
      `select public.outlet_business_date($1, $3::timestamptz)::text as night, public.outlet_business_date($1, $4::timestamptz)::text as evening,
              public.outlet_business_date($1, $5::timestamptz)::text as morning, public.outlet_business_date($2, $3::timestamptz)::text as calendar`,
      [biz.outletId, biz2.outletId, ist(D1, "01:30"), ist(D, "20:00"), ist(D1, "06:00")]));
    expect(r).toEqual({ night: D, evening: D, morning: D1, calendar: D1 });
    const w = await asService(db, (s) => s.one<Row>(`select from_at, to_at from public.outlet_day_window($1, $2)`, [biz.outletId, D]));
    expect(new Date(w.from_at).toISOString()).toBe(new Date(ist(D, "05:00")).toISOString());
    expect(new Date(w.to_at).toISOString()).toBe(new Date(ist(D1, "05:00")).toISOString());
  });

  it("refuses the outlet's day for someone from another business", async () => {
    await expectError(rpc(outsider, "business_day_info", { p_outlet_id: biz.outletId }), /Not allowed/);
    const info = await rpc<Row>(owner, "business_day_info", { p_outlet_id: biz.outletId });
    expect(info.day_ends_at).toBe("05:00");
    expect(info.after_close).toBe(false);
  });
});

describe("D24: one night shift across midnight is one business day", () => {
  let shiftId: string;
  let closeId: string;

  beforeAll(async () => {
    // 18:00 Aman opens the shift with ₹3,000 (10 × 100, 20 × 50, 50 × 20).
    shiftId = randomUUID();
    await db.query(
      `insert into public.cash_shifts (id, business_id, outlet_id, shift_date, shift_no, opened_by, opened_at, opening_float_paise, opening_denominations)
       values ($1, $2, $3, $4, 1, $5, $6, 300000, '{"100":10,"50":20,"20":50}')`,
      [shiftId, biz.id, biz.outletId, D, cashier, ist(D, "18:00")],
    );
    const move = (kind: string, rupees: number, at: string, extra: { category?: string; note?: string; taken_by?: string; rider_id?: string } = {}) =>
      db.query(
        `insert into public.cash_movements (business_id, outlet_id, shift_id, movement_date, kind, amount_paise, category, note, taken_by, rider_id, created_by, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [biz.id, biz.outletId, shiftId, D, kind, rupees * 100, extra.category ?? null, extra.note ?? null, extra.taken_by ?? null, extra.rider_id ?? null, cashier, at],
      );
    await move("paid_out", 850, ist(D, "19:30"), { category: "Milk", note: "bill 4471" });
    await move("pickup", 10000, ist(D, "21:00"), { category: "Owner", taken_by: owner });
    await move("paid_out", 300, ist(D, "22:15"), { category: "Ice" });

    // Counter before midnight: cash ₹18,460 (one ₹180 bill is refunded at 23:30), UPI ₹22,300, card ₹6,140.
    const c1 = await bill(biz, cashier, 18280);
    const c2 = await bill(biz, cashier, 180);
    const u1 = await bill(biz, cashier, 22300, [{ mode: "upi", amount_paise: 2230000 }]);
    const k1 = await bill(biz, cashier, 6140, [{ mode: "card", amount_paise: 614000 }]);
    await moveBill(c1.id, ist(D, "20:00"), D);
    await moveBill(c2.id, ist(D, "21:30"), D);
    await moveBill(u1.id, ist(D, "20:05"), D);
    await moveBill(k1.id, ist(D, "20:10"), D);
    // Raju's 4 cash-on-delivery orders: ₹1,920 cash + ₹420 paid to the shop's UPI QR.
    const r1 = await bill(biz, cashier, 1920);
    const r2 = await bill(biz, cashier, 420, [{ mode: "upi", amount_paise: 42000 }]);
    await moveBill(r1.id, ist(D, "22:30"), D);
    await moveBill(r2.id, ist(D, "22:40"), D);
    // After midnight (dated the next calendar day): cash ₹4,980, UPI ₹7,250, Bittu's ₹1,560 cash.
    const a1 = await bill(biz, cashier, 4980);
    const a2 = await bill(biz, cashier, 7250, [{ mode: "upi", amount_paise: 725000 }]);
    const b1 = await bill(biz, cashier, 1560);
    await moveBill(a1.id, ist(D1, "00:30"), D1);
    await moveBill(a2.id, ist(D1, "00:40"), D1);
    await moveBill(b1.id, ist(D1, "01:00"), D1);

    // 23:30 cash refund ₹180 (credit note against a 31 Dec bill).
    const cn = await rpc<string>(owner, "create_credit_note", {
      p_invoice_id: c2.id, p_items: JSON.stringify([{ invoice_item_id: c2.itemId, quantity: 1 }]), p_reason: "wrong order",
    });
    await db.exec(`set session_replication_role = replica`);
    try {
      await db.query(`update public.credit_notes set created_at = $2, credit_note_date = $3 where id = $1`, [cn, ist(D, "23:30"), D]);
    } finally {
      await db.exec(`set session_replication_role = origin`);
    }

    // Riders: Raju hands in ₹1,900 (₹20 short, his own). Bittu takes a ₹500 float at 00:05 and brings
    // ₹2,060 back at 01:45 (₹1,560 + the float).
    await move("rider_float", 500, ist(D1, "00:05"), { category: "Float · Bittu", rider_id: bittu });
    await db.query(
      `insert into public.rider_handovers (business_id, outlet_id, rider_id, order_count, orders_total_paise, prepaid_paise, expected_cash_paise,
                                           cash_paise, float_paise, short_paise, client_uuid, created_by, created_at)
       values ($1, $2, $3, 4, 234000, 42000, 192000, 190000, 0, 2000, $5, $6, $7),
              ($1, $2, $4, 3, 156000, 0, 156000, 206000, 50000, 0, $8, $6, $9)`,
      [biz.id, biz.outletId, raju, bittu, randomUUID(), cashier, ist(D, "23:50"), randomUUID(), ist(D1, "01:45")],
    );
  });

  it("expects ₹18,570 in the drawer: float, both halves of the night, riders, paid-outs, pickup, refund", async () => {
    const day = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: D });
    expect(Number(day.float.float_paise)).toBe(300000);
    expect(Number(day.drawer.expected_paise)).toBe(1857000);
    const parts = Object.fromEntries((day.drawer.components as Row[]).map((c) => [c.source, Number(c.amount_paise)]));
    expect(parts).toMatchObject({
      cash_sale: 2692000, // 18,280 + 180 + 1,920 + 4,980 + 1,560
      rider_difference: -2000, // Raju short ₹20: not the cashier's
      rider_float: -50000,
      rider_float_back: 50000, // the float out and back counts once each way
      cash_refund: -18000,
      paid_out: -115000,
      pickup: -1000000, // a transfer to the safe, not an expense
    });
    // Money by mode over the whole night; the business day's window runs 5 am to 5 am.
    const modes = Object.fromEntries((day.modes.modes as Row[]).map((m) => [m.mode, Number(m.amount_paise)]));
    expect(modes).toEqual({ cash: 2692000, upi: 2997000, card: 614000 });
    expect(day.window.day_ends_at).toBe("05:00");
    expect(day.exceptions.cash).toMatchObject({ paid_out_paise: 115000, pickup_paise: 1000000, rider_float_paise: 50000 });
  });

  it("totals ₹63,030 for the business day while each bill keeps its calendar date (GST month)", async () => {
    const s = await rpc<Row>(owner, "day_close_summary", { p_outlet_id: biz.outletId, p_date: D });
    expect(Number(s.sales.total_paise)).toBe(6303000);
    expect(Number(s.sales.bill_count)).toBe(9);
    const byDate = await db.query<Row>(
      `select invoice_date::text as d, sum(total_paise)::bigint as t from public.sales_invoices where outlet_id = $1 group by 1 order by 1`, [biz.outletId]);
    expect(byDate.rows.map((r) => [r.d, Number(r.t)])).toEqual([[D, 4924000], [D1, 1379000]]);
    const upi = (s.payments.modes as Row[]).find((m) => m.mode === "upi");
    expect(Number(upi?.total_paise)).toBe(2997000);
  });

  it("closes with ₹18,520 counted: ₹50 short (the cashier's), ₹15,520 to the safe, the shift closed with it", async () => {
    const notes = { "500": 20, "200": 15, "100": 38, "50": 22, "20": 21, "10": 20 };
    closeId = await rpc<string>(manager, "close_day_counted", {
      p_outlet_id: biz.outletId, p_date: D,
      p: JSON.stringify({ counted_cash_paise: 1852000, denominations: notes, expected_cash_paise: 1857000, closing_float_paise: 300000,
                          variance_reason: "₹50 short, Aman to explain" }),
    });
    const close = (await db.query<Row>(`select * from public.day_closes where id = $1`, [closeId])).rows[0];
    expect(Number(close.difference_paise)).toBe(-5000);
    expect(close.summary.z).toMatchObject({ taken_out_paise: 1552000, closing_float_paise: 300000 });
    expect(Number(close.summary.sales.total_paise)).toBe(6303000);
    const shift = (await db.query<Row>(`select status, difference_paise from public.cash_shifts where id = $1`, [shiftId])).rows[0];
    expect(shift.status).toBe("closed");
    expect(Number(shift.difference_paise)).toBe(-5000);
  });

  it("puts a bill found after the 02:30 lock in the next business day, never in the closed one", async () => {
    // The close happened at 02:30 on the calendar day after D (test: move the row there).
    await db.exec(`set session_replication_role = replica`);
    try {
      await db.query(`update public.day_closes set created_at = $2 where id = $1`, [closeId, ist(D1, "02:30")]);
    } finally {
      await db.exec(`set session_replication_role = origin`);
    }
    const found = await bill(biz, manager, 260);
    await moveBill(found.id, ist(D1, "02:40"), D1);

    const r = await asService(db, (s) => s.one<Row>(
      `select public.outlet_business_date($1, $2::timestamptz)::text as after_lock, public.outlet_business_date($1, $3::timestamptz)::text as before_lock`,
      [biz.outletId, ist(D1, "02:40"), ist(D1, "02:20")]));
    expect(r).toEqual({ after_lock: D1, before_lock: D });

    const closed = await rpc<Row>(owner, "day_close_summary", { p_outlet_id: biz.outletId, p_date: D });
    expect(Number(closed.sales.total_paise)).toBe(6303000);
    const next = await rpc<Row>(owner, "day_close_summary", { p_outlet_id: biz.outletId, p_date: D1 });
    expect(Number(next.sales.total_paise)).toBe(26000);
    const drawer = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: D1 });
    expect(drawer.float).toMatchObject({ source: "carried", float_paise: 300000 });
    expect(Number(drawer.drawer.expected_paise)).toBe(326000);
  });
});

describe("closing early at a midnight outlet", () => {
  it("sends everything after Day close to tomorrow and lists the bill for the owner", async () => {
    await bill(biz2, owner2, 500);
    await rpc<string>(owner2, "close_day_counted", {
      p_outlet_id: biz2.outletId, p_date: today, p: JSON.stringify({ counted_cash_paise: 50000 }),
    });
    const tomorrow = (await db.query<Row>(`select (public.ist_today() + 1)::text as d`)).rows[0].d;
    const info = await rpc<Row>(owner2, "business_day_info", { p_outlet_id: biz2.outletId });
    expect(info).toMatchObject({ today: tomorrow, after_close: true, closed_date: today });

    const late = await bill(biz2, owner2, 260);
    const ev = await db.query<Row>(`select kind, detail from public.control_events where document_id = $1`, [late.id]);
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0]).toMatchObject({ kind: "after_close", detail: { closed_date: today, business_date: tomorrow } });

    const day = await rpc<Row>(owner2, "cash_drawer_day", { p_outlet_id: biz2.outletId, p_date: null });
    expect(day.date).toBe(tomorrow);
    expect(Number(day.drawer.expected_paise)).toBe(26000);
    expect(day.closed).toBe(false);

    // Tomorrow cannot be closed before it starts on paper; a shift opened now is tomorrow's.
    await expectHint(rpc(owner2, "close_day_counted", { p_outlet_id: biz2.outletId, p_date: tomorrow, p: JSON.stringify({ counted_cash_paise: 26000 }) }), "invalid");
    const shift = await rpc<string>(owner2, "open_cash_shift", { p_outlet_id: biz2.outletId, p_float_paise: 0 });
    const row = (await db.query<Row>(`select shift_date::text as d from public.cash_shifts where id = $1`, [shift])).rows[0];
    expect(row.d).toBe(tomorrow);
    // The day's end cannot change under an open shift.
    await expectHint(rpc(owner2, "set_outlet_day_end", { p_outlet_id: biz2.outletId, p_day_ends_at: "04:00" }), "shift_open");
  });
});

describe("float handed to a rider", () => {
  it("needs a rider of this outlet and shows the rider on the movement", async () => {
    await expectHint(rpc(cashier, "record_cash_movement", { p_outlet_id: biz.outletId, p: JSON.stringify({ kind: "rider_float", amount_paise: 50000 }) }), "invalid");
    await expectHint(rpc(cashier, "record_cash_movement", { p_outlet_id: biz.outletId, p: JSON.stringify({ kind: "paid_out", amount_paise: 500, category: "Tea", rider_id: raju }) }), "invalid");
    const otherRider = randomUUID();
    await db.query(`insert into public.riders (id, business_id, outlet_id, name) values ($1, $2, $3, 'Not ours')`, [otherRider, other.id, other.outletId]);
    await expectHint(rpc(cashier, "record_cash_movement", { p_outlet_id: biz.outletId, p: JSON.stringify({ kind: "rider_float", amount_paise: 50000, rider_id: otherRider }) }), "invalid");
    const id = await rpc<string>(cashier, "record_cash_movement", { p_outlet_id: biz.outletId, p: JSON.stringify({ kind: "rider_float", amount_paise: 50000, rider_id: raju }) });
    const m = (await db.query<Row>(`select kind, rider_id, category from public.cash_movements where id = $1`, [id])).rows[0];
    expect(m).toMatchObject({ kind: "rider_float", rider_id: raju, category: "Float · Raju" });
    const day = await rpc<Row>(owner, "cash_drawer_day", { p_outlet_id: biz.outletId, p_date: null });
    expect((day.movements as Row[]).find((x) => x.id === id)?.rider_name).toBe("Raju");
  });
});
