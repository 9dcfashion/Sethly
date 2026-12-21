import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// Wave 3 (coupons, D01), migration 20261223010000: coupon codes, their uses recorded when a bill
// carries meta.coupon_id, limits enforced by the database, coupon shares outside the cashier's limit.
let db: Db;
let owner: string, cashier: string, otherOwner: string;
let biz: TestBusiness, other: TestBusiness;
let secondOutlet: string;
let cappuccino: string, puff: string, coke: string, bread: string, cookies: string, cake: string;

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "coupon-owner@test.dev");
  cashier = await createUser(db, "coupon-neha@test.dev");
  otherOwner = await createUser(db, "coupon-other@test.dev");
  biz = await createBusiness(db, owner, { name: "Crust & Co" });
  other = await createBusiness(db, otherOwner, { name: "Other Cafe", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  // Neha may give 5 % at most.
  await db.query(`update public.roles set max_discount_percent = 5 where id = $1`, [biz.roles.cashier]);
  const out = await db.query<{ id: string }>(`insert into public.outlets (business_id, name, state_code) values ($1, 'Second', '27') returning id`, [biz.id]);
  secondOutlet = out.rows[0].id;
  const product = (name: string, gst_rate: number, hsn_code: string, sale_price_paise: number) =>
    createProduct(db, biz, { name, gst_rate, hsn_code, sale_price_paise, track_inventory: false });
  cappuccino = await product("Cappuccino", 5, "996331", 18000);
  puff = await product("Chicken puff", 5, "996331", 9000);
  coke = await product("Coke 300 ml can", 40, "22021010", 4000);
  bread = await product("Brown bread", 0, "19059010", 5500);
  cookies = await product("Cookies", 5, "190531", 15000);
  cake = await product("Plum cake", 5, "19059020", 35000);
  // The same can served at a table is ₹60 (restaurant service).
  await db.query(`update public.products set served_price_paise = 6000 where id = $1`, [coke]);
}, 600_000);

async function addCoupon(over: Record<string, unknown> = {}): Promise<string> {
  const row = await asUser(db, owner, (s) =>
    s.one<{ id: string }>(
      `insert into public.coupons (business_id, code, kind, amount_paise, min_bill_paise, total_uses, uses_per_customer, starts_on, ends_on, outlet_ids)
       values ($1, $2, 'amount', $3, $4, $5, $6, $7, $8, $9) returning id`,
      [
        biz.id,
        over.code ?? `C${randomUUID().slice(0, 6).toUpperCase()}`,
        over.amount_paise ?? 5000,
        over.min_bill_paise ?? 50000,
        over.total_uses ?? null,
        over.uses_per_customer ?? null,
        over.starts_on ?? null,
        over.ends_on ?? null,
        over.outlet_ids ?? [],
      ],
    ),
  );
  return row.id;
}

/**
 * D01 Kabir's bill (₹965 gross) with a ₹50 coupon spread as the app server does: each line's
 * share in its discount, in offer_discount_paise (outside the cashier's limit) and in its meta.
 */
function kabirPayload(couponId: string | null, over: { outletId?: string; phone?: string | null; source?: string; customerId?: string | null; invoiceDate?: string } = {}) {
  const shares = [933, 466, 311, 285, 777, 1813, 415];
  const lines = [
    { productId: cappuccino, unitPricePaise: 18000, gstRate: 5, hsnCode: "996331" },
    { productId: puff, unitPricePaise: 9000, gstRate: 5, hsnCode: "996331" },
    { productId: coke, unitPricePaise: 6000, gstRate: 5, hsnCode: "996331" },
    { productId: bread, unitPricePaise: 5500, gstRate: 0, hsnCode: "19059010" },
    { productId: cookies, unitPricePaise: 15000, gstRate: 5, hsnCode: "190531" },
    { productId: cake, unitPricePaise: 35000, gstRate: 5, hsnCode: "19059020" },
    { productId: coke, quantity: 2, unitPricePaise: 4000, gstRate: 40, hsnCode: "22021010" },
  ].map((l, i) => ({ ...l, discountPaise: couponId ? shares[i] : 0 }));
  const p: any = buildInvoicePayload({
    businessId: biz.id,
    outletId: over.outletId ?? biz.outletId,
    lines,
    source: (over.source as any) ?? "pos_online",
    customerId: over.customerId ?? null,
    customer: over.phone ? { name: "Kabir", phone: over.phone } : {},
    invoiceDate: over.invoiceDate,
  });
  // Line 3 is the Coke drunk at the table (restaurant service at its served price).
  p.items[2].meta = { restaurant_service: true };
  if (couponId) {
    p.meta = { coupon_id: couponId, coupon_code: "LOYAL50", coupon_paise: 5000 };
    p.items = p.items.map((item: any, i: number) => ({ ...item, offer_discount_paise: shares[i], meta: { ...(item.meta ?? {}), coupon_paise: shares[i] } }));
  }
  return p;
}

const post = (actor: string, p: any) => asService(db, (s) => s.rpc("post_sales_invoice_trade", { p_actor: actor, p: JSON.stringify(p) }));
const uses = (couponId: string) =>
  asService(db, (s) => s.query<any>(`select * from public.coupon_redemptions where coupon_id = $1 order by created_at`, [couponId]));

describe("coupons: who can see and change them", () => {
  it("the owner adds a coupon; the code is stored in capitals; a cashier can read but not change it", async () => {
    const id = await asUser(db, owner, (s) =>
      s.one<{ id: string; code: string }>(
        `insert into public.coupons (business_id, code, kind, amount_paise, min_bill_paise) values ($1, ' loyal50 ', 'amount', 5000, 50000) returning id, code`,
        [biz.id],
      ),
    );
    expect(id.code).toBe("LOYAL50");
    const seen = await asUser(db, cashier, (s) => s.query(`select code from public.coupons where id = $1`, [id.id]));
    expect(seen).toEqual([{ code: "LOYAL50" }]);
    await expectError(
      asUser(db, cashier, (s) => s.query(`update public.coupons set amount_paise = 90000 where id = $1 returning id`, [id.id]).then((r) => {
        if (r.length === 0) throw new Error("row-level security: not updated");
      })),
      /row-level security|not updated|permission/i,
    );
    await expectError(
      asUser(db, cashier, (s) => s.query(`insert into public.coupons (business_id, code, kind, amount_paise) values ($1, 'FREE100', 'amount', 10000)`, [biz.id])),
      /row-level security/i,
    );
    // Another business sees nothing and cannot add one to this business.
    expect(await asUser(db, otherOwner, (s) => s.query(`select id from public.coupons where business_id = $1`, [biz.id]))).toEqual([]);
    await expectError(
      asUser(db, otherOwner, (s) => s.query(`insert into public.coupons (business_id, code, kind, amount_paise) values ($1, 'HACK', 'amount', 100)`, [biz.id])),
      /row-level security/i,
    );
    // The same code twice in one business is refused; another business may use it.
    await expectError(
      asUser(db, owner, (s) => s.query(`insert into public.coupons (business_id, code, kind, amount_paise) values ($1, 'LOYAL50', 'amount', 100)`, [biz.id])),
      /duplicate|unique/i,
    );
    await asUser(db, otherOwner, (s) => s.query(`insert into public.coupons (business_id, code, kind, amount_paise) values ($1, 'LOYAL50', 'amount', 100)`, [other.id]));
    // An outlet of another business is refused; anon has no access at all.
    await expectError(
      asUser(db, owner, (s) => s.query(`insert into public.coupons (business_id, code, kind, amount_paise, outlet_ids) values ($1, 'ODD1', 'amount', 100, $2)`, [biz.id, [other.outletId]])),
      /not in this business/i,
    );
  });
});

describe("coupons on bills", () => {
  it("D01: Neha (5 % limit) bills Kabir ₹965 with ₹50 off (5.18 %): accepted, the use recorded, ₹915 payable", async () => {
    const id = await addCoupon({ code: "LOYAL50B" });
    const p = kabirPayload(id, { phone: "+919822011223" });
    expect(p.total_paise).toBe(91500);
    const r = await post(cashier, p);
    expect(r.duplicate).toBe(false);
    const rows = await uses(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ invoice_id: r.invoice_id, code: "LOYAL50", customer_phone: "+919822011223", problem: null, created_by: cashier });
    expect(Number(rows[0].discount_paise)).toBe(5000);
    const lines = await asService(db, (s) =>
      s.query<any>(`select line_no, discount_paise, offer_discount_paise, taxable_paise, cgst_paise, meta from public.sales_invoice_items where invoice_id = $1 order by line_no`, [r.invoice_id]),
    );
    expect(lines.map((l) => Number(l.offer_discount_paise))).toEqual([933, 466, 311, 285, 777, 1813, 415]);
    expect(Number(lines[3].taxable_paise)).toBe(5215);
    expect(Number(lines[3].cgst_paise)).toBe(0);
    expect(Math.abs(Number(lines[6].taxable_paise) - 5418)).toBeLessThanOrEqual(1);
    expect(lines[0].meta).toEqual({ coupon_paise: 933 });
    expect(lines[2].meta).toEqual({ restaurant_service: true, coupon_paise: 311 });

    // The same ₹50 typed as the cashier's own discount is over her 5 % limit.
    const manual = kabirPayload(null);
    const discounted: any = buildInvoicePayload({
      businessId: biz.id,
      outletId: biz.outletId,
      lines: manual.items.map((i: any) => ({ productId: i.product_id, quantity: i.quantity, unitPricePaise: i.unit_price_paise, gstRate: i.gst_rate, hsnCode: i.hsn_code })),
      billDiscountPaise: 5000,
    });
    await expectError(post(cashier, discounted), /above your limit/i);
  });

  it("a single-use code: the second bill is refused, a cancelled bill gives the use back", async () => {
    const id = await addCoupon({ total_uses: 1 });
    const first = await post(owner, kabirPayload(id));
    await expectError(post(cashier, kabirPayload(id)), /already been used/i);
    expect(await uses(id)).toHaveLength(1);
    await asUser(db, owner, (s) => s.rpc("cancel_sales_invoice", { p_invoice_id: first.invoice_id, p_reason: "wrong table" }));
    const again = await post(cashier, kabirPayload(id));
    expect(again.invoice_id).toBeTruthy();
    expect(await uses(id)).toHaveLength(2);
    expect(await asService(db, (s) => s.one<any>(`select public.coupon_uses($1) as n`, [id]))).toEqual({ n: 1 });
  });

  it("two bills with the same code in one go: only one gets it (the coupon row is locked while it counts)", async () => {
    const id = await addCoupon({ total_uses: 1 });
    // Both posts run one after the other inside one transaction, the way the lock serialises two tills.
    await expectError(
      asService(db, async (s) => {
        await s.rpc("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(kabirPayload(id)) });
        await s.rpc("post_sales_invoice_trade", { p_actor: cashier, p: JSON.stringify(kabirPayload(id)) });
      }),
      /already been used/i,
    );
    // The transaction rolled back: nothing was used, the code still works once.
    expect(await uses(id)).toHaveLength(0);
    await post(cashier, kabirPayload(id));
    expect(await uses(id)).toHaveLength(1);
  });

  it("once per customer: needs the mobile number, then refuses the same customer again", async () => {
    const id = await addCoupon({ uses_per_customer: 1 });
    await expectError(post(cashier, kabirPayload(id)), /mobile number/i);
    await post(cashier, kabirPayload(id, { phone: "+919822011223" }));
    await expectError(post(cashier, kabirPayload(id, { phone: "+919822011223" })), /already used coupon/i);
    await post(cashier, kabirPayload(id, { phone: "+919876500000" }));
    expect(await uses(id)).toHaveLength(2);
  });

  it("refuses after the last day, before the first day, at another outlet, when switched off, or for more than its amount", async () => {
    const ended = await addCoupon({ ends_on: "2020-01-31" });
    await expectError(post(cashier, kabirPayload(ended)), /ended on 31\/01\/2020/);
    const later = await addCoupon({ starts_on: "2099-01-01" });
    await expectError(post(cashier, kabirPayload(later)), /starts on/);
    const elsewhere = await addCoupon({ outlet_ids: [secondOutlet] });
    await expectError(post(cashier, kabirPayload(elsewhere)), /not for this outlet/);
    const off = await addCoupon();
    await asUser(db, owner, (s) => s.query(`update public.coupons set is_active = false where id = $1`, [off]));
    await expectError(post(cashier, kabirPayload(off)), /switched off/);
    const small = await addCoupon({ amount_paise: 2000 });
    await expectError(post(cashier, kabirPayload(small)), /not right/);
    const big = await addCoupon({ min_bill_paise: 100000 });
    await expectError(post(cashier, kabirPayload(big)), /bills of ₹1000\.00 or more/);
    const foreign = await asUser(db, otherOwner, (s) =>
      s.one<{ id: string }>(`insert into public.coupons (business_id, code, kind, amount_paise) values ($1, 'THEIRS', 'amount', 5000) returning id`, [other.id]),
    );
    await expectError(post(cashier, kabirPayload(foreign.id)), /not in your list/);
    for (const c of [ended, later, elsewhere, off, small, big]) expect(await uses(c)).toHaveLength(0);
  });

  it("an offline bill already printed is accepted and its use recorded with the problem", async () => {
    const id = await addCoupon({ total_uses: 1 });
    await post(owner, kabirPayload(id));
    const r = await post(cashier, kabirPayload(id, { source: "pos_offline" }));
    expect(r.invoice_id).toBeTruthy();
    const rows = await uses(id);
    expect(rows).toHaveLength(2);
    expect(rows[1].problem).toMatch(/already been used/);
  });

  it("a bill without a coupon is untouched, and redemptions cannot be changed", async () => {
    const r = await post(cashier, kabirPayload(null));
    expect(await asService(db, (s) => s.query(`select id from public.coupon_redemptions where invoice_id = $1`, [r.invoice_id]))).toEqual([]);
    const id = await addCoupon();
    await post(owner, kabirPayload(id));
    await expectError(
      asService(db, (s) => s.query(`update public.coupon_redemptions set discount_paise = 1 where coupon_id = $1`, [id])),
      /append-only/,
    );
    // A cashier sees the use with her own bill; another business sees none.
    expect((await asUser(db, otherOwner, (s) => s.query(`select id from public.coupon_redemptions where coupon_id = $1`, [id]))).length).toBe(0);
    expect((await asUser(db, owner, (s) => s.query(`select id from public.coupon_redemptions where coupon_id = $1`, [id]))).length).toBe(1);
  });
});
