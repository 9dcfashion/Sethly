import { createHash, randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// D28 wave 3: billing tablets after the switch to regular GST (20261223060100_composition_device_roll.sql).
// The switch gives every tablet a successor with a new series; the tablet takes it over on its next online
// refresh; a bill of supply it printed before the switch still syncs into its old series as a composition bill.
let db: Db;
let owner: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let calculator: string;
let fy: string;
let oldDevice: string;
const KEY = "k".repeat(64);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

function bill(opts: { chargeTax: boolean; deviceId?: string; number?: string; meta?: Record<string, unknown> }) {
  const lines: PayloadLine[] = [{ productId: calculator, unitPricePaise: 650_00, gstRate: 18, hsnCode: "8470" }];
  const p: any = buildInvoicePayload({
    businessId: biz.id, outletId: biz.outletId, lines, chargeTax: opts.chargeTax, sellerState: "29", roundOff: true,
    source: "pos_offline", deviceId: opts.deviceId, invoiceNumber: opts.number,
  });
  if (opts.meta) p.meta = opts.meta;
  return asService(db, (x) => x.rpc<any>("post_sales_invoice_trade", { p_actor: owner, p: JSON.stringify(p) }));
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "cmpd-owner@test.dev");
  outsider = await createUser(db, "cmpd-outsider@test.dev");
  biz = await createBusiness(db, owner, { name: "Shree Ganesh Stationery", scheme: "composition", gstin: "29AACCG1234E1Z5", stateCode: "29", prefix: "BS" });
  other = await createBusiness(db, outsider, { name: "Other", gstin: "29AACCO1234E1Z5", stateCode: "29", prefix: "O" });
  calculator = await createProduct(db, biz, { name: "Calculator", gst_rate: 18, hsn_code: "8470", sale_price_paise: 650_00, opening: 100 });
  fy = (await db.query<{ fy: string }>(`select public.financial_year(public.ist_today()) as fy`)).rows[0].fy;
  oldDevice = await rpc<string>(owner, "register_pos_device", { p_outlet_id: biz.outletId, p_name: "Counter tablet", p_prefix: "C1", p_device_key_hash: sha(KEY) });
  expect(other.id).toBeTruthy();
}, 600_000);

describe("D28 billing tablets and the switch to regular GST", () => {
  it("the switch rolls each tablet to a successor with a new series; the old one keeps its composition series", async () => {
    // A bill of supply the tablet printed (and synced) under composition.
    const bos = await bill({ chargeTax: false, deviceId: oldDevice, number: `C1/${fy}/00001` });
    expect(bos.invoice_number).toBe(`C1/${fy}/00001`);

    const r = await rpc(owner, "switch_to_regular", { p_business_id: biz.id, p_prefix: "INV" });
    expect(r.devices).toEqual([expect.objectContaining({ device_id: oldDevice, old_prefix: "C1", prefix: "INT1" })]);
    const roll = (await db.query<any>(`select * from public.device_series_rolls where old_device_id = $1`, [oldDevice])).rows[0];
    expect(roll).toMatchObject({ new_prefix: "INT1", picked_up_at: null });
    const devices = (await db.query<any>(`select id, name, device_key_hash, is_active from public.pos_devices where business_id = $1 order by created_at`, [biz.id])).rows;
    expect(devices).toEqual([
      expect.objectContaining({ id: oldDevice, name: "Counter tablet · composition bills", is_active: true }),
      expect.objectContaining({ id: roll.new_device_id, name: "Counter tablet", device_key_hash: `roll:${oldDevice}`, is_active: true }),
    ]);
    const series = (await db.query<any>(`select prefix, pos_device_id, is_active from public.invoice_series where business_id = $1 and document_type = 'invoice' order by prefix`, [biz.id])).rows;
    expect(series).toEqual([
      { prefix: "BS", pos_device_id: null, is_active: false },
      { prefix: "C1", pos_device_id: oldDevice, is_active: true },
      { prefix: "INT1", pos_device_id: roll.new_device_id, is_active: true },
      { prefix: "INV", pos_device_id: null, is_active: true },
    ]);
  });

  it("a bill of supply printed before the switch and synced after it stays in the composition period", async () => {
    const madeAt = (await db.query<{ t: string }>(`select (c.effective_at - interval '1 hour')::text as t from public.gst_scheme_changes c where c.business_id = $1`, [biz.id])).rows[0].t;
    const late = await bill({ chargeTax: false, deviceId: oldDevice, number: `C1/${fy}/00002`, meta: { offline: { made_at: madeAt }, composition_period: { made_at: madeAt } } });
    const row = (await db.query<any>(`select document_type, created_at < (select effective_at from public.gst_scheme_changes where business_id = $1) as before from public.sales_invoices where id = $2`, [biz.id, late.invoice_id])).rows[0];
    expect(row).toEqual({ document_type: "bill_of_supply", before: true });
    const period = (await db.query<{ d: string }>(`select to_char(public.ist_today(), 'YYYY-MM-DD') as d`)).rows[0].d;
    const pack = await rpc(owner, "gst_return_data", { p_business_id: biz.id, p_period: period, p_gstin: "29AACCG1234E1Z5" });
    expect(pack.counts.invoices).toBe(0); // neither composition bill is in GSTR-1
    const cmp = await rpc(owner, "composition_cmp08_data", { p_business_id: biz.id, p_period: period });
    expect(cmp.bills.count).toBe(2);

    // Marked as made before the switch but made after it: refused (the app turns those into tax invoices).
    const after = (await db.query<{ t: string }>(`select (now() + interval '1 minute')::text as t`)).rows[0].t;
    await expectError(bill({ chargeTax: false, deviceId: oldDevice, number: `C1/${fy}/00003`, meta: { composition_period: { made_at: after } } }), /must be a tax invoice/i);
  });

  it("the tablet takes over its successor once (service role, key derived from its own)", async () => {
    await expectError(rpc(owner, "pickup_device_roll", { p_old_device_id: oldDevice, p_key_hash: sha(`${KEY}.r`) }), /permission denied/i);
    await expectError(asService(db, (x) => x.rpc("pickup_device_roll", { p_old_device_id: oldDevice, p_key_hash: "nothex" })), /invalid device key/i);
    const first = await asService(db, (x) => x.rpc<any>("pickup_device_roll", { p_old_device_id: oldDevice, p_key_hash: sha(`${KEY}.r`) }));
    expect(first).toMatchObject({ prefix: "INT1", fy, next: 1 });
    const again = await asService(db, (x) => x.rpc<any>("pickup_device_roll", { p_old_device_id: oldDevice, p_key_hash: sha(`${KEY}.r`) }));
    expect(again.device_id).toBe(first.device_id);
    await expectError(asService(db, (x) => x.rpc("pickup_device_roll", { p_old_device_id: oldDevice, p_key_hash: sha("someone else") })), /taken by another device/i);
    expect(await asService(db, (x) => x.rpc("pickup_device_roll", { p_old_device_id: randomUUID(), p_key_hash: sha("x") }))).toBeNull();

    // The successor numbers tax invoices from its own new series.
    const inv = await bill({ chargeTax: true, deviceId: first.device_id, number: `INT1/${fy}/00001` });
    const row = (await db.query<any>(`select document_type, invoice_number, cgst_paise from public.sales_invoices where id = $1`, [inv.invoice_id])).rows[0];
    expect(row).toMatchObject({ document_type: "tax_invoice", invoice_number: `INT1/${fy}/00001` });
    expect(Number(row.cgst_paise)).toBeGreaterThan(0);
  });

  it("a bill the stale tablet printed after the switch is saved as a tax invoice in the regular series", async () => {
    // What the app server sends for it (lib/gst/composition-sync.ts): no device number, GST worked out of the price.
    const inv = await bill({ chargeTax: true, meta: { composition_switch: { printed_number: `C1/${fy}/00004`, printed_as: "bill_of_supply", device_id: oldDevice, renumbered: true } } });
    const row = (await db.query<any>(`select document_type, invoice_number, pos_device_id, total_paise from public.sales_invoices where id = $1`, [inv.invoice_id])).rows[0];
    expect(row).toMatchObject({ document_type: "tax_invoice", pos_device_id: null });
    expect(row.invoice_number).toMatch(/^INV\//);
    expect(Number(row.total_paise)).toBe(650_00);
  });

  it("another business cannot see the rolls", async () => {
    expect(await asUser(db, outsider, (x) => x.query(`select * from public.device_series_rolls`))).toEqual([]);
    expect((await asUser(db, owner, (x) => x.query(`select old_device_id from public.device_series_rolls`))).length).toBe(1);
  });
});
