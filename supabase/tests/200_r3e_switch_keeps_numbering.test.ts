import { beforeAll, describe, expect, it } from "vitest";
import { asUser, createBusiness, createDb, createUser, type Db, type TestBusiness } from "./harness";

/* eslint-disable @typescript-eslint/no-explicit-any */

// D28 run 3: a composition shop that carried on its own numbering ("BOS/2627/4812") could not switch to
// regular GST: the new INV series copied the literal 'BOS/{FY}/{N:4}' and clashed with the old series
// (20261224050000_r3e_switch_keeps_numbering.sql).
let db: Db;
let owner: string;
let biz: TestBusiness;
let fy: string;

const rpc = <T = any>(user: string, fn: string, args: Record<string, unknown>) => asUser(db, user, (s) => s.rpc<T>(fn, args));

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "r3e-switch@test.dev");
  biz = await createBusiness(db, owner, { name: "Shree Ganesh Stationery", scheme: "composition", gstin: "29AACCG1234E1Z5", stateCode: "29", prefix: "BS" });
  fy = (await db.query<{ fy: string }>(`select public.financial_year(public.ist_today()) as fy`)).rows[0].fy;
  await db.query(`update public.invoice_series set number_format = 'BS/{FY}/{N:4}', next_number = 4813 where business_id = $1 and document_type = 'invoice'`, [biz.id]);
}, 600_000);

describe("switch to regular GST with the shop's own numbering", () => {
  it("maps the old layout onto the new prefix", async () => {
    const rows = (await db.query<any>(
      `select public.regular_series_format('BOS/{FY}/{N:4}', 'BOS') a, public.regular_series_format('{P}/{FY}/{N:5}', 'A') b,
              public.regular_series_format(null, 'A') c, public.regular_series_format('{N}/X', 'A') d, public.regular_series_format('A{N:6}', 'A') e`,
    )).rows[0];
    expect(rows).toEqual({ a: "{P}/{FY}/{N:4}", b: "{P}/{FY}/{N:5}", c: null, d: null, e: "{P}{N:6}" });
  });

  it("switches, and the first tax invoice is INV/<FY>/0001", async () => {
    const r = await rpc(owner, "switch_to_regular", { p_business_id: biz.id, p_prefix: "INV" });
    expect(r.series).toEqual([expect.objectContaining({ prefix: "INV", old_prefix: "BS" })]);
    const s = (await db.query<any>(
      `select prefix, number_format, is_active, public.format_series_number(number_format, prefix, financial_year, next_number) first
         from public.invoice_series where business_id = $1 and document_type = 'invoice' order by is_active, prefix`,
      [biz.id],
    )).rows;
    expect(s).toEqual([
      expect.objectContaining({ prefix: "BS", is_active: false, first: `BS/${fy}/4813` }),
      expect.objectContaining({ prefix: "INV", number_format: "{P}/{FY}/{N:4}", is_active: true, first: `INV/${fy}/0001` }),
    ]);
    const b = (await db.query<any>(`select gst_scheme from public.businesses where id = $1`, [biz.id])).rows[0];
    expect(b.gst_scheme).toBe("regular");
  });
});
