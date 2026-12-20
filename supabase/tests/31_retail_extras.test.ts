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
import { buildInvoicePayload, type PayloadOptions } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

let db: Db;
let owner: string, cashier: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let tee: string, biscuits: string, otherProduct: string;

type Extra = { offerDiscountPaise?: number; unitCode?: string };

/** Post a bill as `actor`; `extra[i]` adds the retail fields to line i, `offers` the offer shares. */
async function post(
  actor: string,
  opts: Omit<PayloadOptions, "businessId" | "outletId">,
  extra: Extra[] = [],
  offers: unknown[] = [],
) {
  const payload = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, ...opts });
  payload.items = payload.items.map((item, i) => ({
    ...item,
    offer_discount_paise: extra[i]?.offerDiscountPaise ?? 0,
    unit_code: extra[i]?.unitCode ?? item.unit_code,
  }));
  const full = { ...payload, offers };
  return asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: actor, p: JSON.stringify(full) })) as Promise<{
    invoice_id: string;
    invoice_number: string;
  }>;
}

async function items(invoiceId: string): Promise<Row[]> {
  return (
    await db.query<Row>(
      `select id, line_no, quantity::float8 as qty, unit_code, discount_paise::int as discount, offer_discount_paise::int as offer,
              unit_factor::float8 as factor, taxable_paise::int as taxable, total_paise::int as total
       from public.sales_invoice_items where invoice_id = $1 order by line_no`,
      [invoiceId],
    )
  ).rows;
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@threads.in", "Owner");
  cashier = await createUser(db, "cashier@threads.in", "Cashier");
  outsider = await createUser(db, "owner@other.in", "Other");
  biz = await createBusiness(db, owner, { name: "Threadline", prefix: "T" });
  other = await createBusiness(db, outsider, { name: "Other Shop", prefix: "O" });
  await addMember(db, biz, cashier, "cashier");
  // The cashier may give 5 % at most: an offer of 33 % must still go through.
  await db.query(`update public.roles set max_discount_percent = 5 where id = $1`, [biz.roles.cashier]);

  tee = await createProduct(db, biz, { name: "T-shirt", gst_rate: 5, sale_price_paise: 799_00, opening: 30 });
  biscuits = await createProduct(db, biz, { name: "Good Day", gst_rate: 5, sale_price_paise: 30_00, opening: 100 });
  otherProduct = await createProduct(db, other, { name: "Other item" });
  await db.query(`update public.products set gst_slab = 'apparel' where id = $1`, [tee]);
});

describe("offers: tables, guards and RLS", () => {
  let offerId: string;

  it("the owner saves an offer; it is audited", async () => {
    offerId = (
      await asUser(db, owner, (s) =>
        s.one<{ id: string }>(
          `insert into public.offers (business_id, name, kind, buy_qty, get_qty, get_percent, free_item, product_ids)
           values ($1, 'Buy 2 Get 1', 'buy_get', 2, 1, 100, 'cheapest', array[$2::uuid]) returning id`,
          [biz.id, tee],
        ),
      )
    ).id;
    const audit = await db.query<Row>(`select action from public.audit_log where entity = 'offers' and entity_id = $1`, [offerId]);
    expect(audit.rows.map((r) => r.action)).toEqual(["offer.added"]);
  });

  it("a cashier (billing) can read offers but not change them", async () => {
    const seen = await asUser(db, cashier, (s) => s.query(`select id from public.offers where id = $1`, [offerId]));
    expect(seen).toHaveLength(1);
    const changed = await asUser(db, cashier, (s) => s.query(`update public.offers set name = 'Free!' where id = $1 returning id`, [offerId]));
    expect(changed).toHaveLength(0);
    await expectError(
      asUser(db, cashier, (s) =>
        s.query(`insert into public.offers (business_id, name, kind, percent) values ($1, 'Sneaky', 'percent', 90)`, [biz.id]),
      ),
      /row-level security/,
    );
  });

  it("another business sees nothing and cannot write", async () => {
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.offers`))).toHaveLength(0);
    await expectError(
      asUser(db, outsider, (s) =>
        s.query(`insert into public.offers (business_id, name, kind, percent) values ($1, 'X', 'percent', 10)`, [biz.id]),
      ),
      /row-level security/,
    );
    await expectError(asAnon(db, (s) => s.query(`select id from public.offers`)), /permission denied/);
  });

  it("rejects items, suppliers and outlets of another business, and half-filled offers", async () => {
    await expectError(
      asUser(db, owner, (s) =>
        s.query(
          `insert into public.offers (business_id, name, kind, min_bill_paise, reward_product_id, reward_price_paise)
           values ($1, 'Sugar ₹1', 'bill_item', 100000, $2, 100)`,
          [biz.id, otherProduct],
        ),
      ),
      /same business/,
    );
    await expectError(
      asUser(db, owner, (s) =>
        s.query(`insert into public.offers (business_id, name, kind, combo_items, combo_price_paise) values ($1, 'Combo', 'combo', $2, 24900)`, [
          biz.id,
          JSON.stringify([{ product_id: otherProduct, quantity: 1 }]),
        ]),
      ),
      /combo item/,
    );
    await expectError(
      asUser(db, owner, (s) => s.query(`insert into public.offers (business_id, name, kind) values ($1, 'Empty', 'buy_get')`, [biz.id])),
      /offers_buy_get/,
    );
    await expectError(
      asUser(db, owner, (s) =>
        s.query(`insert into public.offers (business_id, name, kind, percent, outlet_ids) values ($1, 'X', 'percent', 5, array[$2::uuid])`, [
          biz.id,
          other.outletId,
        ]),
      ),
      /outlet/,
    );
  });
});

describe("pack sizes", () => {
  it("the owner adds a box of 12; its own unit is refused; RLS like products", async () => {
    await asUser(db, owner, (s) =>
      s.query(`insert into public.product_units (business_id, product_id, unit_code, factor, price_paise, barcode) values ($1, $2, 'BOX', 12, 34000, '8901063000120')`, [
        biz.id,
        biscuits,
      ]),
    );
    await expectError(
      asUser(db, owner, (s) =>
        s.query(`insert into public.product_units (business_id, product_id, unit_code, factor, price_paise) values ($1, $2, 'PCS', 12, 100)`, [biz.id, tee]),
      ),
      /other than the product's own unit/,
    );
    await expectError(
      asUser(db, owner, (s) =>
        s.query(`insert into public.product_units (business_id, product_id, unit_code, factor, price_paise) values ($1, $2, 'BOX', 1, 100)`, [biz.id, tee]),
      ),
      /check constraint/,
    );
    expect(await asUser(db, cashier, (s) => s.query(`select id from public.product_units`))).toHaveLength(1);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.product_units`))).toHaveLength(0);
    await expectError(
      asUser(db, outsider, (s) =>
        s.query(`insert into public.product_units (business_id, product_id, unit_code, factor, price_paise) values ($1, $2, 'CTN', 6, 100)`, [biz.id, biscuits]),
      ),
      /row-level security|same business/,
    );
  });
});

describe("posting a Buy 2 Get 1 bill (C04)", () => {
  let invoiceId: string;

  it("an offer of 33 % goes through for a cashier limited to 5 %, stored per line", async () => {
    const offer = await db.query<{ id: string }>(`select id from public.offers where business_id = $1 and kind = 'buy_get'`, [biz.id]);
    const r = await post(
      cashier,
      { lines: [{ productId: tee, unitPricePaise: 799_00, gstRate: 5, quantity: 3, discountPaise: 799_00, description: "T-shirt" }] },
      [{ offerDiscountPaise: 799_00 }],
      [{ line_no: 1, offer_id: offer.rows[0].id, name: "Buy 2 Get 1", kind: "buy_get", discount_paise: 799_00, funded_by: "shop" }],
    );
    invoiceId = r.invoice_id;
    const [line] = await items(invoiceId);
    expect(line).toMatchObject({ qty: 3, discount: 799_00, offer: 799_00, factor: 1, taxable: 1521_90, total: 1598_00 });
    const recorded = await db.query<Row>(`select offer_id, offer_name, discount_paise::int as d, funded_by from public.sales_invoice_offers where invoice_id = $1`, [invoiceId]);
    expect(recorded.rows).toEqual([{ offer_id: offer.rows[0].id, offer_name: "Buy 2 Get 1", d: 799_00, funded_by: "shop" }]);
    expect(await stockOf(db, tee, biz.outletId)).toBe(27);
  });

  it("the same discount without the offer marking is over the cashier's limit", async () => {
    await expectError(
      post(cashier, { lines: [{ productId: tee, unitPricePaise: 799_00, gstRate: 5, quantity: 3, discountPaise: 799_00 }] }),
      /above your limit/,
    );
  });

  it("an offer share bigger than the line discount is refused", async () => {
    await expectError(
      post(cashier, { lines: [{ productId: tee, unitPricePaise: 799_00, gstRate: 5, quantity: 3, discountPaise: 100_00 }] }, [{ offerDiscountPaise: 799_00 }]),
      /Offer discount on a line is not valid/,
    );
  });

  it("returning one T-shirt credits its share (₹532.67), not the tag price", async () => {
    const [line] = await items(invoiceId);
    const noteId = await asUser(db, owner, (s) =>
      s.rpc<string>("create_credit_note", { p_invoice_id: invoiceId, p_items: JSON.stringify([{ invoice_item_id: line.id, quantity: 1 }]), p_reason: "Size" }),
    );
    const note = (await db.query<Row>(`select total_paise::int as total, taxable_paise::int as taxable from public.credit_notes where id = $1`, [noteId])).rows[0];
    // ₹532.67 paid for one T-shirt: taxable 507.31 + CGST 12.68 + SGST 12.68, rounded to the rupee like a bill.
    expect(note.taxable).toBe(507_31);
    expect(note.total).toBe(533_00);
    expect(await stockOf(db, tee, biz.outletId)).toBe(28);
  });

  it("the bill's offers are visible with the bill, and not to another business", async () => {
    expect(await asUser(db, owner, (s) => s.query(`select id from public.sales_invoice_offers where invoice_id = $1`, [invoiceId]))).toHaveLength(1);
    expect(await asUser(db, outsider, (s) => s.query(`select id from public.sales_invoice_offers`))).toHaveLength(0);
    await expectError(
      asService(db, (s) => s.query(`update public.sales_invoice_offers set discount_paise = 1 where invoice_id = $1`, [invoiceId])),
      /append-only/,
    );
  });
});

describe("box or piece (D08)", () => {
  it("1 box at ₹340 + 3 pieces: no price change for the cashier, 15 pieces out of stock", async () => {
    const before = await stockOf(db, biscuits, biz.outletId);
    const r = await post(
      cashier,
      {
        lines: [
          { productId: biscuits, unitPricePaise: 340_00, gstRate: 5, quantity: 1, description: "Good Day (Box of 12)" },
          { productId: biscuits, unitPricePaise: 30_00, gstRate: 5, quantity: 3, description: "Good Day" },
        ],
      },
      [{ unitCode: "BOX" }, {}],
    );
    const lines = await items(r.invoice_id);
    expect(lines.map((l) => [l.unit_code, l.qty, l.factor, l.total])).toEqual([
      ["BOX", 1, 12, 340_00],
      ["PCS", 3, 1, 90_00],
    ]);
    expect(await stockOf(db, biscuits, biz.outletId)).toBe(before - 15);

    // Returning the box puts 12 pieces back.
    const noteId = await asUser(db, owner, (s) =>
      s.rpc<string>("create_credit_note", { p_invoice_id: r.invoice_id, p_items: JSON.stringify([{ invoice_item_id: lines[0].id, quantity: 1 }]), p_reason: "Unopened box" }),
    );
    expect(noteId).toBeTruthy();
    expect(await stockOf(db, biscuits, biz.outletId)).toBe(before - 3);

  });

  it("the box price on a piece line is still a price change", async () => {
    await expectError(
      post(cashier, { lines: [{ productId: biscuits, unitPricePaise: 340_00, gstRate: 5, quantity: 1 }] }),
      /not allowed to change the price/,
    );
  });
});

describe("styles (size / colour)", () => {
  it("a style cannot be billed; its sizes can", async () => {
    const style = await createProduct(db, biz, { name: "Cotton kurta", track_inventory: false });
    await db.query(`update public.products set has_variants = true, is_style = true where id = $1`, [style]);
    const size = await createProduct(db, biz, { name: "Cotton kurta L Blue", sale_price_paise: 2999_00, opening: 2 });
    await db.query(
      `update public.products set variant_of = $2, variant_label = 'L / Blue', variant_size = 'L', variant_colour = 'Blue' where id = $1`,
      [size, style],
    );
    await expectError(post(owner, { lines: [{ productId: style, unitPricePaise: 118_00, gstRate: 18 }] }), /pick a size or colour/);
    const r = await post(owner, { lines: [{ productId: size, unitPricePaise: 2999_00, gstRate: 18 }] });
    expect(r.invoice_id).toBeTruthy();
    expect(await stockOf(db, size, biz.outletId)).toBe(1);
  });
});

describe("retail settings", () => {
  it("members read, settings.manage writes, others see nothing", async () => {
    await asUser(db, owner, (s) =>
      s.query(`insert into public.retail_settings (business_id, scale_enabled, scale_prefixes, scale_value) values ($1, true, '{21,22}', 'weight')`, [biz.id]),
    );
    expect(await asUser(db, cashier, (s) => s.query(`select scale_enabled from public.retail_settings`))).toEqual([{ scale_enabled: true }]);
    expect(await asUser(db, cashier, (s) => s.query(`update public.retail_settings set scale_enabled = false returning business_id`))).toHaveLength(0);
    expect(await asUser(db, outsider, (s) => s.query(`select business_id from public.retail_settings`))).toHaveLength(0);
    await expectError(
      asUser(db, owner, (s) => s.query(`update public.retail_settings set scale_prefixes = '{13}' where business_id = $1`, [biz.id])),
      /check constraint/,
    );
  });

  it("record_sale_offers is not callable from the browser", async () => {
    await expectError(
      asUser(db, owner, (s) => s.rpc("record_sale_offers", { p_invoice_id: randomUUID(), p_business_id: biz.id, p_offers: "[]" })),
      /permission denied/,
    );
  });
});
