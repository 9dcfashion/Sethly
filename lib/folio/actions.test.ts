import { beforeEach, describe, expect, it, vi } from "vitest";
import type { FolioStatement } from "./types";
import type { SaleData } from "@/lib/validation/sales";
import { BUYER_MH } from "@/lib/gst-return/fixtures";

/**
 * checkOutAction with the database stood in: the room bill it builds (SAC 996311, the room's
 * price, the GST the price decides), how it splits the guest's money between the earlier bills
 * and the room bill, and what it refuses before anything is posted. The SQL side
 * (folio_check_out) is covered by supabase/tests/140_folio.test.ts.
 */

const BUSINESS = "b0000000-0000-4000-8000-000000000001";
const OUTLET = "0a000000-0000-4000-8000-000000000001";
const FOLIO = "0f000000-0000-4000-8000-000000000001";
const ROOM_KEY = "0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11";
const CUSTOMER = "7c1f0a6e-2b55-4f0e-8c51-1d2f3a4b5c6d";

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  statement: null as unknown,
  posts: [] as Array<{ data: unknown; source: string; opts: unknown }>,
  rpcs: [] as Array<{ name: string; args: unknown }>,
}));

vi.mock("@/lib/auth/context", () => ({ loadContext: async () => h.ctx }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/sales/post", () => ({
  postInvoice: async (_ctx: unknown, data: unknown, source: string, opts: unknown) => {
    h.posts.push({ data, source, opts });
    return { ok: true, invoiceId: "1e000000-0000-4000-8000-000000000001", invoiceNumber: "B/2627/00002", publicToken: "t", duplicate: false, warnings: [] };
  },
}));
vi.mock("./queries", () => ({ loadFolioStatement: async () => h.statement, loadOpenRooms: async () => [] }));

const { checkOutAction } = await import("./actions");

function makeCtx(gstin: string | null = "30AAJFB3031A1ZI") {
  return {
    user: { id: "05000000-0000-4000-8000-000000000001" },
    memberId: "m1",
    business: { id: BUSINESS, gst_scheme: "regular", gstin, round_off_enabled: true, onboarding_completed_at: "2026-11-01T00:00:00Z" },
    role: { max_discount_percent: 0 },
    outlets: [{ id: OUTLET, gstin: null, state_code: "30" }],
    can: (p: string | readonly string[]) => (Array.isArray(p) ? p.includes("sales.create") : p === "sales.create"),
    supabase: {
      rpc: async (name: string, args: unknown) => {
        h.rpcs.push({ name, args });
        return { data: { owed_paise: 0, duplicate: false }, error: null };
      },
    },
  };
}

function statement(over: Partial<FolioStatement["folio"]> = {}, owed = 413_00): FolioStatement {
  return {
    folio: {
      id: FOLIO,
      business_id: BUSINESS,
      outlet_id: OUTLET,
      outlet_name: "Assagao Boutique Stay",
      folio_no: 7,
      room_no: "203",
      guest_name: "Ankit Shah",
      guest_phone: "+919812345678",
      guest_gstin: null,
      guest_company: null,
      guest_address: null,
      guest_state_code: null,
      customer_id: CUSTOMER,
      nightly_rate_paise: 8_200_00,
      room_gst_rate: 18,
      check_in_at: "2026-12-17T08:30:00Z",
      check_in_date: "2026-12-17",
      expected_check_out: null,
      status: "open",
      nights: null,
      checked_out_at: null,
      room_invoice_id: null,
      room_client_uuid: ROOM_KEY,
      notes: null,
      ...over,
    },
    bills: [],
    payments: [],
    owed_paise: owed,
  };
}

const sale = () => h.posts[0]?.data as SaleData;
const opts = () => h.posts[0]?.opts as { rpc: string; extra: { folio: { folio_id: string; nights: number; collect: unknown[] } } };

beforeEach(() => {
  h.posts = [];
  h.rpcs = [];
  h.ctx = makeCtx();
  h.statement = statement();
});

describe("check-out (D19 room 203)", () => {
  it("2 nights + room service, ₹19,765 by card: one room bill and the money split in one call", async () => {
    const r = await checkOutAction({ folio_id: FOLIO, nights: 2, expected_total_paise: 19_765_00, payments: [{ mode: "card", amount_paise: 19_765_00, reference: "4242" }] });
    expect(r.ok).toBe(true);
    expect(h.posts).toHaveLength(1);
    const d = sale();
    expect(d.client_uuid).toBe(ROOM_KEY);
    expect(d.customer_id).toBe(CUSTOMER);
    expect(d.supply_type).toBe("b2c");
    expect(d.lines).toHaveLength(1);
    expect(d.lines[0]).toMatchObject({ product_id: null, hsn_code: "996311", quantity: "2", unit_price_paise: 8_200_00, price_includes_tax: false, gst_rate: 18, discount_paise: 0 });
    expect(d.totals).toMatchObject({ taxablePaise: 16_400_00, cgstPaise: 1_476_00, sgstPaise: 1_476_00, totalPaise: 19_352_00 });
    expect(d.payments).toEqual([expect.objectContaining({ mode: "card", amount_paise: 19_352_00, reference: "4242" })]);
    expect(d.meta).toEqual({ folio_id: FOLIO, folio_room: true });
    expect(opts().rpc).toBe("folio_check_out");
    expect(opts().extra.folio).toEqual({ folio_id: FOLIO, nights: 2, collect: [{ mode: "card", amount_paise: 413_00, reference: "4242" }] });
  });

  it("a company from another state gets a GST bill in its name, taxed where the hotel is (CGST + SGST)", async () => {
    h.statement = statement({ guest_gstin: BUYER_MH, guest_company: "Bluefin Systems Pvt Ltd" }, 0);
    const r = await checkOutAction({ folio_id: FOLIO, nights: 2, expected_total_paise: 19_352_00, payments: [{ mode: "card", amount_paise: 19_352_00 }] });
    expect(r.ok).toBe(true);
    const d = sale();
    expect(d.supply_type).toBe("b2b");
    expect(d.customer).toMatchObject({ name: "Bluefin Systems Pvt Ltd", gstin: BUYER_MH, state_code: "27" });
    expect(d.place_of_supply_override).toMatchObject({ state_code: "30" });
  });

  it("pay later: the room bill is owed on the folio (credit in the guest's name), nothing collected", async () => {
    const r = await checkOutAction({ folio_id: FOLIO, nights: 2, expected_total_paise: 19_765_00, payments: [] });
    expect(r.ok && r.data.owedPaise).toBe(19_765_00);
    expect(sale().payments).toEqual([expect.objectContaining({ mode: "credit", amount_paise: 19_352_00, reference: "Room 203" })]);
    expect(opts().extra.folio.collect).toEqual([]);
  });

  it("refuses when the folio changed since the screen was read, or more money than it comes to", async () => {
    const changed = await checkOutAction({ folio_id: FOLIO, nights: 2, expected_total_paise: 19_352_00, payments: [{ mode: "card", amount_paise: 19_352_00 }] });
    expect(changed).toMatchObject({ ok: false, error: expect.stringMatching(/just changed.*₹19,765/) });
    const over = await checkOutAction({ folio_id: FOLIO, nights: 2, expected_total_paise: 19_765_00, payments: [{ mode: "cash", amount_paise: 20_000_00 }] });
    expect(over).toMatchObject({ ok: false, error: expect.stringMatching(/more than the room bill/) });
    expect(h.posts).toHaveLength(0);
  });

  it("refuses a stay that has already checked out", async () => {
    h.statement = statement({ status: "checked_out" });
    const r = await checkOutAction({ folio_id: FOLIO, nights: 2, expected_total_paise: 19_765_00, payments: [] });
    expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/already checked out/) });
  });

  it("no night (day use): the earlier bills are paid and the room is freed, no room bill", async () => {
    const r = await checkOutAction({ folio_id: FOLIO, nights: 0, expected_total_paise: 413_00, payments: [{ mode: "cash", amount_paise: 413_00 }] });
    expect(r.ok).toBe(true);
    expect(h.posts).toHaveLength(0);
    expect(h.rpcs).toEqual([
      { name: "folio_collect", args: { p_folio_id: FOLIO, p_payments: [{ mode: "cash", amount_paise: 413_00, reference: null }], p_client_uuid: ROOM_KEY, p_check_out: true } },
    ]);
  });
});
