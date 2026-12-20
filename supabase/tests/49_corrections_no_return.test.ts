import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload } from "./payload";

type Row = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

// Corrections (20261221020000) next to the refunds builder's "cannot be returned" guard: a buyer change
// through a credit note and a price-drop credit note bring nothing back, so they set
// `sethly.allow_no_return` for their own transaction. The guard here is a stand-in with the same rule as
// the refunds migration (products.no_return, refused on credit_note_items unless the flag is on).
let db: Db;
let owner: string;
let biz: TestBusiness;
let earbuds: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

async function sell(): Promise<{ id: string; itemId: string; total: number }> {
  const payload = buildInvoicePayload({
    businessId: biz.id,
    outletId: biz.outletId,
    lines: [{ productId: earbuds, unitPricePaise: 2_360_00, gstRate: 18, hsnCode: "8518", description: "Earbuds" }],
    customer: { name: "Walk-in" },
  });
  payload.payments = [{ mode: "upi", amount_paise: payload.total_paise }];
  const r = await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: owner, p: JSON.stringify(payload) }));
  const item = (await db.query<Row>(`select id from public.sales_invoice_items where invoice_id = $1`, [r.invoice_id])).rows[0];
  return { id: r.invoice_id, itemId: item.id, total: payload.total_paise };
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@soundbox.in", "Farah");
  biz = await createBusiness(db, owner, { name: "Sound Box", prefix: "S" });
  earbuds = await createProduct(db, biz, { name: "Earbuds (hygiene: no returns)", sale_price_paise: 2_360_00, gst_rate: 18, opening: 5 });
  await db.exec(`
    alter table public.products add column if not exists no_return boolean not null default false;
    create or replace function public.test_guard_no_return() returns trigger language plpgsql as $$
    begin
      if new.product_id is null or coalesce(current_setting('sethly.allow_no_return', true), '') = 'on' then
        return new;
      end if;
      if coalesce((select p.no_return from public.products p where p.id = new.product_id), false) then
        raise exception 'This item cannot be returned';
      end if;
      return new;
    end $$;
    create trigger test_credit_note_items_no_return before insert on public.credit_note_items
      for each row execute function public.test_guard_no_return();
  `);
  await db.query(`update public.products set no_return = true where id = $1`, [earbuds]);
}, 600_000);

describe("a product that cannot be returned", () => {
  it("the stand-in guard refuses a credit note line for it when the flag is off", async () => {
    const bill = await sell();
    await expectError(
      db.query(
        `insert into public.credit_note_items (credit_note_id, business_id, invoice_item_id, line_no, product_id, description, quantity,
                                               unit_price_paise, taxable_paise, gst_rate, total_paise)
         values (gen_random_uuid(), $1, $2, 1, $3, 'Earbuds', 1, 2000_00, 2000_00, 18, 2360_00)`,
        [biz.id, bill.itemId, earbuds],
      ),
      /cannot be returned/,
    );
  });

  it("a buyer change through a credit note still goes through (nothing comes back)", async () => {
    const bill = await sell();
    // The IRN is older than 24 hours, so the change uses a credit note with the same lines.
    await db.exec(`alter table public.sales_invoices disable trigger sales_invoices_guard`);
    await db.query(`update public.sales_invoices set invoice_date = public.ist_today() - 3 where id = $1`, [bill.id]);
    await db.exec(`alter table public.sales_invoices enable trigger sales_invoices_guard`);
    await rpc(owner, "save_invoice_irn", {
      p_invoice_id: bill.id,
      p: JSON.stringify({
        irn: randomUUID().replace(/-/g, "") + randomUUID().replace(/-/g, ""),
        ack_no: "112410000000009",
        ack_date: new Date(Date.now() - 40 * 3_600_000).toISOString(),
      }),
    });
    const r = await rpc<Row>(owner, "reissue_sales_invoice", {
      p_invoice_id: bill.id,
      p: JSON.stringify({ client_uuid: randomUUID(), reason: "Bill was for the company", buyer: { name: "Kite Media LLP", gstin: "27AAPFU0939F1ZV" } }),
    });
    expect(r.method).toBe("credit_note");
    const lines = (await db.query<Row>(`select product_id from public.credit_note_items where credit_note_id = $1`, [r.credit_note_id])).rows;
    expect(lines).toEqual([{ product_id: earbuds }]);
  });

  it("a price-drop credit note for it goes through and takes nothing back", async () => {
    const bill = await sell();
    const r = await rpc<Row>(owner, "create_value_credit_note", {
      p_invoice_id: bill.id,
      p: JSON.stringify({
        client_uuid: randomUUID(),
        reason: "Price dropped",
        refund_mode: "upi",
        lines: [{ invoice_item_id: bill.itemId, amount_paise: 236_00 }],
      }),
    });
    expect(r.total_paise).toBe(236_00);
    const restock = (await db.query<Row>(`select restock from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(restock.restock).toBe(false);
  });
});
