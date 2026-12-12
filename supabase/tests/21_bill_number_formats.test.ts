import { beforeAll, describe, expect, it } from "vitest";
import {
  asService,
  asUser,
  createBusiness,
  createDb,
  createProduct,
  createUser,
  expectError,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload } from "./payload";

let db: Db;
let owner: string;
let biz: TestBusiness;
let shirt: string;
let fy: string;

async function post() {
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [
      { productId: shirt, unitPricePaise: 499_00, gstRate: 5, quantity: 1, description: "Shirt" },
    ],
  });
  return (await asService(db, (s) =>
    s.rpc("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) }),
  )) as { invoice_number: string };
}

async function setFormat(format: string | null, next: number) {
  await asUser(db, owner, (s) =>
    s.query(
      `update public.invoice_series set number_format = $1, next_number = $2
       where business_id = $3 and document_type = 'invoice' and pos_device_id is null`,
      [format, next, biz.id],
    ),
  );
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@formats.in", "Owner");
  biz = await createBusiness(db, owner, { prefix: "A" });
  shirt = await createProduct(db, biz, {
    name: "Shirt",
    gst_rate: 5,
    sale_price_paise: 499_00,
    opening: 100,
  });
  fy = (await db.query<{ fy: string }>(`select public.financial_year(public.ist_today()) as fy`))
    .rows[0].fy;
});

describe("format helpers", () => {
  it("formats and reads back numbers", async () => {
    const q = async (sql: string) =>
      (await db.query<{ v: unknown }>(`select ${sql} as v`)).rows[0].v;
    expect(await q(`public.format_series_number('B/1312/{N:2}', 'B', '2627', 2)`)).toBe(
      "B/1312/02",
    );
    expect(await q(`public.format_series_number('A{N:6}', 'A', '2627', 657584)`)).toBe("A657584");
    expect(await q(`public.format_series_number('INV-{FY}-{N:4}', 'I', '2627', 42)`)).toBe(
      "INV-2627-0042",
    );
    expect(await q(`public.format_series_number(null, 'A', '2627', 42)`)).toBe("A/2627/00042");
    expect(
      Number(await q(`public.series_sequence_of('B/1312/{N:2}', 'B', '2627', 'B/1312/07')`)),
    ).toBe(7);
    expect(Number(await q(`public.series_sequence_of(null, 'A', '2627', 'A/2627/00042')`))).toBe(
      42,
    );
    expect(await q(`public.series_sequence_of(null, 'A', '2627', 'A/2627/000042')`)).toBeNull();
    expect(await q(`public.series_sequence_of('A{N:6}', 'A', '2627', 'B657584')`)).toBeNull();
  });

  it("accepts only usable formats", async () => {
    const valid = async (f: string) =>
      (await db.query<{ v: boolean }>(`select public.valid_number_format($1) as v`, [f])).rows[0].v;
    expect(await valid("B/1312/{N:2}")).toBe(true);
    expect(await valid("{P}/{FY}/{N:5}")).toBe(true);
    expect(await valid("A{N:6}")).toBe(true);
    expect(await valid("A/B")).toBe(false); // no running number
    expect(await valid("{N}{N}")).toBe(false); // two
    expect(await valid("B/{N:2}1")).toBe(false); // a digit right after the number
    expect(await valid("b/{N}")).toBe(false); // lower case
    expect(await valid("A {N}")).toBe(false); // space
  });
});

describe("bills in a custom format", () => {
  it("continues an old bill book: B/1312/01 was the last, so the next is B/1312/02", async () => {
    await setFormat("B/1312/{N:2}", 2);
    expect((await post()).invoice_number).toBe("B/1312/02");
    expect((await post()).invoice_number).toBe("B/1312/03");
  });

  it("cannot change the format after it issued a bill", async () => {
    await expectError(setFormat("C{N:4}", 10), /already issued numbers/);
  });

  it("refuses a second series whose numbers could clash", async () => {
    const otherOutlet = (
      await asService(db, (s) =>
        s.one<{ id: string }>(
          `insert into public.outlets (business_id, name, state_code) values ($1, 'Second', '27') returning id`,
          [biz.id],
        ),
      )
    ).id;
    const insert = (prefix: string, format: string) =>
      asService(db, (s) =>
        s.query(
          `insert into public.invoice_series (business_id, outlet_id, document_type, prefix, number_format, financial_year)
           values ($1, $2, 'invoice', $3, $4, $5)`,
          [biz.id, otherOutlet, prefix, format, fy],
        ),
      );
    // Same text around the number.
    await expectError(insert("Z", "B/1312/{N:2}"), /could clash/);
    // "B/1312/1{N}" numbers (B/1312/15) look like the first series' B/1312/15.
    await expectError(insert("Z", "B/1312/1{N}"), /could clash/);
    // A different tail can never match.
    await insert("Z", "B/1312/{N:2}-R");
  });

  it("a running number without the year carries on into the next year", async () => {
    const other = await createBusiness(db, owner, { prefix: "K" });
    await asUser(db, owner, (s) =>
      s.query(
        `update public.invoice_series set number_format = 'K{N:6}', next_number = 657584
         where business_id = $1 and document_type = 'invoice'`,
        [other.id],
      ),
    );
    const next = await asService(db, (s) =>
      s.one<{ next_number: string; number_format: string }>(
        `select (public.lock_series($1, $2, null, 'invoice', '9900')).*`,
        [other.id, other.outletId],
      ),
    );
    expect(next.number_format).toBe("K{N:6}");
    expect(Number(next.next_number)).toBe(657584);
  });
});
