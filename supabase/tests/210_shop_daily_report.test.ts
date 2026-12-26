import { beforeAll, describe, expect, it } from "vitest";
import {
  addMember,
  asService,
  asUser,
  createBusiness,
  createDb,
  createUser,
  expectError,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload, type PayloadLine, type PayloadOptions } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, quiet: TestBusiness;
let today: string;
let dealer: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function report(date = today, businessId = biz.id): Promise<Row> {
  return (await db.query<{ r: Row }>(`select public.shop_daily_report($1, $2::date) as r`, [businessId, date])).rows[0].r;
}

async function post(o: Omit<PayloadOptions, "businessId" | "outletId">) {
  const payload = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, ...o });
  const r = await asService(db, (s) => s.rpc<{ invoice_id: string }>("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) }));
  return { id: r.invoice_id, total: payload.total_paise };
}

async function dailyJobs(businessId = biz.id): Promise<Row[]> {
  return (await db.query<Row>(
    `select recipient, payload, dedupe_key, created_by from public.notification_jobs
     where business_id = $1 and template = 'message' and payload ->> 'kind' = 'daily_sales' order by created_at, dedupe_key`,
    [businessId],
  )).rows;
}

const line = (description: string, rupees: number, quantity = 1): PayloadLine => ({
  description, unitPricePaise: rupees * 100, priceIncludesTax: false, gstRate: 3, quantity, hsnCode: "7117",
});

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@gems.in", "Meera");
  cashier = await createUser(db, "counter@gems.in", "Counter");
  outsider = await createUser(db, "owner@quiet.in", "Quiet");
  biz = await createBusiness(db, owner, { name: "Gem Jewellers Pvt Ltd", prefix: "G" });
  quiet = await createBusiness(db, outsider, { name: "Quiet Traders", prefix: "Q" });
  await addMember(db, biz, cashier, "cashier");
  await db.query(`update public.businesses set trade_name = 'GEM JEWELLERS', phone = '022 2222 3333' where id = $1`, [biz.id]);
  today = (await db.query<{ d: string }>(`select public.ist_today()::text as d`)).rows[0].d;

  dealer = await asUser(db, owner, async (s) =>
    (await s.one<{ id: string }>(
      `insert into public.customers (business_id, name, phone) values ($1, 'Shree Dealers', '+919811111111') returning id`,
      [biz.id],
    )).id,
  );

  // B2C, cash: 2 necklaces at ₹1,000 + 3 % GST.
  await post({ lines: [line("Necklace", 1000, 2)], payments: [{ mode: "cash", amount_paise: 2060_00 }] });
  // B2C, UPI, with a ₹100 bill discount.
  await post({ lines: [line("Earrings", 500)], billDiscountPaise: 100_00, payments: [{ mode: "upi", amount_paise: 412_00 }] });
  // B2B (buyer's GSTIN), half paid by card, half on credit.
  await post({
    lines: [line("Necklace", 5000, 4)],
    supplyType: "b2b",
    customerId: dealer,
    customer: { name: "Shree Dealers", gstin: "27AAGFP1111A1Z1" },
    payments: [{ mode: "card", amount_paise: 10300_00 }, { mode: "credit", amount_paise: 10300_00 }],
  });
}, 600_000);

describe("shop_daily_report", () => {
  it("splits B2B and B2C and adds up the money", async () => {
    const r = await report();
    expect(r.bill_count).toBe(3);
    expect(r.total_paise).toBe(2060_00 + 412_00 + 20600_00);
    expect(r.has_activity).toBe(true);
    const text: string = r.text;
    expect(text).toContain("*Daily sales report*");
    expect(text).toContain("GEM JEWELLERS · ");
    expect(text).toContain("Sales: *₹23,072* from 3 bills");
    expect(text).toContain("B2B (buyer's GSTIN on bill): ₹20,600 · 1 bill · GST ₹600");
    expect(text).toContain("B2C (all other bills): ₹2,472 · 2 bills · GST ₹72");
    // Card ₹10,300 + cash ₹2,060 + UPI ₹412 (the credit half is not money in).
    expect(text).toContain("Money received: *₹12,772*");
    expect(text).toContain("Cash ₹2,060 · UPI ₹412 · Card ₹10,300");
    expect(text).toContain("On credit (udhaar): ₹10,300 on 1 bill");
    expect(text).toContain("Discount given: ₹100 on 1 bill");
    expect(text).toMatch(/Top items: Necklace ×6 ₹22,660, Earrings ×1 ₹412/);
    expect(text).toMatch(/ so far: ₹23,072 from 3 bills$/);
    expect(r.subject).toMatch(/^Daily sales · GEM JEWELLERS · \d+ \w+: ₹23,072 from 3 bills$/);
    expect(r.params).toHaveLength(10);
    expect(r.params[4]).toBe("₹20,600");
  });

  it("says so on a day without bills", async () => {
    const r = await report(today, quiet.id);
    expect(r.has_activity).toBe(false);
    expect(r.text).toContain("Sales: no bills");
    expect(r.text).toContain("B2B (buyer's GSTIN on bill): ₹0 · no bills");
    expect(r.text).toContain("Money received: *₹0*");
  });

  it("leaves cancelled bills out of the sales and lists them", async () => {
    const extra = await post({ lines: [line("Bangle", 100)], payments: [{ mode: "cash", amount_paise: 103_00 }] });
    await rpc(owner, "cancel_sales_invoice", { p_invoice_id: extra.id, p_reason: "Wrong item" });
    const r = await report();
    expect(r.bill_count).toBe(3);
    expect(r.text).toContain("Bills cancelled: 1, ₹103");
  });

  it("keeps the internals away from signed-in users", async () => {
    for (const fn of [
      "public.shop_daily_report(uuid, date)",
      "public.queue_shop_daily_report(uuid, date, uuid, boolean)",
      "public.queue_daily_shop_reports(date)",
    ]) {
      const r = await db.query<{ auth: boolean; anon: boolean }>(
        `select has_function_privilege('authenticated', '${fn}', 'execute') as auth, has_function_privilege('anon', '${fn}', 'execute') as anon`,
      );
      expect(r.rows[0], fn).toEqual({ auth: false, anon: false });
    }
  });
});

describe("the report number", () => {
  it("accepts only an Indian mobile in +91 form", async () => {
    await expectError(
      asUser(db, owner, (s) => s.query(`update public.businesses set report_whatsapp = '9876543210' where id = $1`, [biz.id])),
      /businesses_report_whatsapp_check/,
    );
    await expectError(
      asUser(db, owner, (s) => s.query(`update public.businesses set report_whatsapp = '+915876543210' where id = $1`, [biz.id])),
      /businesses_report_whatsapp_check/,
    );
  });

  it("sends nothing until a number is set", async () => {
    expect(await asService(db, (s) => s.rpc<number>("queue_daily_shop_reports", { p_date: today }))).toBe(0);
    await expectError(rpc(owner, "send_daily_sales_report", { p_business_id: biz.id, p_date: today }), /number for reports first/);
  });

  it("queues the night job once per day, and skips a quiet shop", async () => {
    await asUser(db, owner, (s) => s.query(`update public.businesses set report_whatsapp = '+919876500001' where id = $1`, [biz.id]));
    await asUser(db, outsider, (s) => s.query(`update public.businesses set report_whatsapp = '+919876500002' where id = $1`, [quiet.id]));

    expect(await asService(db, (s) => s.rpc<number>("queue_daily_shop_reports", { p_date: null }))).toBe(1);
    expect(await asService(db, (s) => s.rpc<number>("queue_daily_shop_reports", { p_date: null }))).toBe(0);

    const jobs = await dailyJobs();
    expect(jobs).toHaveLength(1);
    expect(jobs[0].recipient).toBe("+919876500001");
    expect(jobs[0].dedupe_key).toBe(`daily_sales:${today}:+919876500001`);
    expect(jobs[0].payload.consent).toBe("none");
    expect(jobs[0].payload.text).toContain("B2B (buyer's GSTIN on bill)");
    expect(jobs[0].payload.meta_template.name_env).toBe("META_WA_DAILY_SALES_TEMPLATE_NAME");
    expect(await dailyJobs(quiet.id)).toHaveLength(0);
  });

  it("lets the owner send one now, once a minute, but not a cashier", async () => {
    await expectError(rpc(cashier, "send_daily_sales_report", { p_business_id: biz.id, p_date: today }), /not allowed/i);
    await expectError(rpc(outsider, "send_daily_sales_report", { p_business_id: biz.id, p_date: today }), /not allowed/i);
    const job = await rpc<string>(owner, "send_daily_sales_report", { p_business_id: biz.id, p_date: today });
    expect(job).toMatch(/^[0-9a-f-]{36}$/);
    await expectError(rpc(owner, "send_daily_sales_report", { p_business_id: biz.id, p_date: today }), /a moment ago/);
    await expectError(rpc(owner, "send_daily_sales_report", { p_business_id: biz.id, p_date: "2099-01-01" }), /last two months/);
    // A quiet day is still sent when asked for.
    expect(await rpc<string>(outsider, "send_daily_sales_report", { p_business_id: quiet.id, p_date: null })).toMatch(/^[0-9a-f-]{36}$/);
    const jobs = await dailyJobs();
    expect(jobs).toHaveLength(2);
    expect(jobs[1].created_by).toBe(owner);
  });

  it("sends nothing when WhatsApp is switched off", async () => {
    await db.query(`update public.businesses set notify_whatsapp_enabled = false where id = $1`, [biz.id]);
    const yesterday = (await db.query<{ d: string }>(`select (public.ist_today() - 1)::text as d`)).rows[0].d;
    expect(await asService(db, (s) => s.rpc("queue_shop_daily_report", { p_business_id: biz.id, p_date: yesterday, p_actor: null, p_manual: true }))).toBeNull();
    await expectError(rpc(owner, "send_daily_sales_report", { p_business_id: biz.id, p_date: today }), /switched off/);
    await db.query(`update public.businesses set notify_whatsapp_enabled = true where id = $1`, [biz.id]);
  });

  it("tells the old number when the report is moved, and audits it", async () => {
    await asUser(db, cashier, (s) => s.query(`update public.businesses set report_whatsapp = '+919800000099' where id = $1`, [biz.id]));
    // A cashier cannot change business settings (RLS): nothing happened.
    expect((await db.query<Row>(`select report_whatsapp from public.businesses where id = $1`, [biz.id])).rows[0].report_whatsapp).toBe("+919876500001");

    await asUser(db, owner, (s) => s.query(`update public.businesses set report_whatsapp = '+919800000099' where id = $1`, [biz.id]));
    const notice = (await db.query<Row>(
      `select recipient, payload from public.notification_jobs where business_id = $1 and payload ->> 'kind' = 'generic'`,
      [biz.id],
    )).rows;
    expect(notice).toHaveLength(1);
    expect(notice[0].recipient).toBe("+919876500001");
    expect(notice[0].payload.text).toContain("moved to 98000 00099 by Meera");
    const audit = (await db.query<Row>(
      `select actor_id, before, after from public.audit_log where business_id = $1 and action = 'settings.report_whatsapp_changed'`,
      [biz.id],
    )).rows;
    expect(audit).toEqual([
      { actor_id: owner, before: { report_whatsapp: null }, after: { report_whatsapp: "+919876500001" } },
      { actor_id: owner, before: { report_whatsapp: "+919876500001" }, after: { report_whatsapp: "+919800000099" } },
    ]);
    // Saving other settings does not repeat the notice.
    await asUser(db, owner, (s) => s.query(`update public.businesses set report_whatsapp = report_whatsapp, city = 'Pune' where id = $1`, [biz.id]));
    expect((await db.query(`select 1 from public.notification_jobs where business_id = $1 and payload ->> 'kind' = 'generic'`, [biz.id])).rows).toHaveLength(1);
  });

  it("sends the night report after Day close to the report number", async () => {
    await rpc(owner, "close_day", { p_outlet_id: biz.outletId, p_date: today, p_counted_cash_paise: 2060_00, p_note: null });
    const night = (await db.query<Row>(
      `select recipient from public.notification_jobs where business_id = $1 and channel = 'whatsapp' and payload ->> 'kind' = 'night_report'`,
      [biz.id],
    )).rows;
    expect(night).toEqual([{ recipient: "+919800000099" }]);
  });
});
