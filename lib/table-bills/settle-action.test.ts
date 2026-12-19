import { beforeEach, describe, expect, it, vi } from "vitest";
import { gstinCheckChar } from "@/lib/gst";
import { computeOrderBill, orderBillOptions } from "@/lib/restaurant/bill";
import type { OrderDetail, OrderItemRow, OrderRow } from "@/lib/restaurant/types";
import type { SaleData } from "@/lib/validation/sales";
import { RESTAURANT_POS_REASON } from "./company";

/**
 * The table-bill parts of settleOrderBillAction with the database stood in:
 * a split bill's own discount priced in, "shared by N" on the invoice, a
 * company's GST bill (B2B, CGST + SGST for another state's GSTIN), and a tip
 * recorded apart from the invoice.
 */

const BUSINESS = "b0000000-0000-4000-8000-000000000001";
const OUTLET = "0a000000-0000-4000-8000-000000000001";
const ORDER = "0d000000-0000-4000-8000-000000000001";
const USER = "05000000-0000-4000-8000-000000000001";
const KEY = "0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11";
const INVOICE = "1e000000-0000-4000-8000-000000000001";
const COMPANY = "7c1f0a6e-2b55-4f0e-8c51-1d2f3a4b5c6d";
const DAL = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0001";
const KARNATAKA = `29AABCR1234Q1Z${gstinCheckChar("29AABCR1234Q1Z")}`;

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  detail: null as unknown,
  extras: { items: {}, billDiscounts: {} } as { items: Record<string, unknown>; billDiscounts: Record<number, unknown> },
  calls: [] as Array<{ name: string; args: unknown }>,
  rpc: {} as Record<string, () => { data: unknown; error: unknown }>,
  companies: [] as Array<Record<string, unknown>>,
  inserted: [] as Array<{ table: string; row: unknown }>,
}));

vi.mock("@/lib/auth/context", () => ({ loadContext: async () => h.ctx }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/notifications/send-soon", () => ({ sendSoon: () => undefined }));
vi.mock("@/lib/restaurant/queries", () => ({ loadOrder: async () => h.detail }));
vi.mock("@/lib/table-bills/load", async (orig) => ({
  ...(await orig<typeof import("./load")>()),
  loadTableBillExtras: async () => h.extras,
}));
vi.mock("@/lib/sales/post", () => ({
  postInvoice: (_ctx: unknown, data: unknown, source: string) => {
    h.calls.push({ name: "postInvoice", args: { data, source } });
    return Promise.resolve({ ok: true, invoiceId: INVOICE, invoiceNumber: "R/2627/00007", publicToken: "pt", duplicate: false, warnings: [] });
  },
}));
vi.mock("@/lib/settle/load", () => ({
  SETTLE_GUEST_COLUMNS: "id, name, phone, email, whatsapp_opt_in, marketing_opt_in",
  loadGuest: async () => null,
  findGuestByPhone: async () => null,
  loadPaidInvoices: async () => ({}),
}));

const { settleOrderBillAction } = await import("@/lib/settle/actions");

function fakeSupabase() {
  const result = (rows: unknown) => ({
    then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve, reject),
  });
  return {
    rpc: (name: string, args: unknown) => {
      h.calls.push({ name, args });
      return Promise.resolve(h.rpc[name]?.() ?? { data: null, error: { message: `unexpected rpc ${name}` } });
    },
    from: (table: string) => ({
      select: () => {
        let rows = table === "customers" ? [...h.companies] : [];
        const q = {
          eq: (column: string, value: unknown) => {
            rows = rows.filter((r) => !(column in r) || r[column] === value);
            return q;
          },
          limit: () => q,
          maybeSingle: () => result(rows[0] ?? null),
          ...result(rows),
        };
        return q;
      },
      insert: (row: Record<string, unknown>) => {
        h.inserted.push({ table, row });
        const saved = { id: COMPANY, phone: null, email: null, whatsapp_opt_in: false, marketing_opt_in: false, ...row };
        return { select: () => ({ single: () => result(saved) }) };
      },
      update: () => ({ eq: () => ({ eq: () => result(null) }) }),
    }),
  };
}

function makeCtx(perms: string[]) {
  const set = new Set(perms);
  return {
    user: { id: USER },
    memberId: "m1",
    business: {
      id: BUSINESS,
      gst_scheme: "regular",
      gstin: "27AAPFU0939F1ZV",
      round_off_enabled: true,
      notify_whatsapp_enabled: false,
      notify_email_enabled: false,
      onboarding_completed_at: "2026-11-01T00:00:00Z",
    },
    role: { max_discount_percent: 100 },
    outlets: [{ id: OUTLET, gstin: null, state_code: "27" }],
    can: (p: string | readonly string[]) => (Array.isArray(p) ? p.some((x) => set.has(x)) : set.has(p as string)),
    supabase: fakeSupabase(),
  };
}

let seq = 0;
function item(over: Partial<OrderItemRow> = {}): OrderItemRow {
  seq += 1;
  return {
    id: `0e000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    order_id: ORDER,
    business_id: BUSINESS,
    outlet_id: OUTLET,
    product_id: DAL,
    name: "Dal makhani",
    variant_label: null,
    unit_price_paise: 28000,
    price_includes_tax: false,
    gst_rate: 5,
    cess_rate: 0,
    hsn_code: "996331",
    unit_code: "NOS",
    quantity: 1,
    modifiers: [],
    note: null,
    station_id: null,
    status: "served",
    kot_id: null,
    bill_no: 1,
    is_comp: false,
    comp_reason: null,
    void_reason: null,
    voided_by: null,
    voided_at: null,
    sent_at: null,
    ready_at: null,
    served_at: null,
    client_uuid: null,
    created_by: USER,
    created_at: "2026-12-19T13:00:00Z",
    updated_at: "2026-12-19T13:00:00Z",
    ...over,
  };
}

function order(): OrderRow {
  return {
    id: ORDER,
    business_id: BUSINESS,
    outlet_id: OUTLET,
    order_date: "2026-12-19",
    order_no: 7,
    order_type: "dine_in",
    channel: "captain",
    status: "open",
    table_id: "t7",
    guests: 3,
    customer_id: null,
    customer_name: null,
    customer_phone: null,
    delivery_address: null,
    note: null,
    discount: null,
    service_charge_percent: 0,
    captain_id: USER,
    ready_at: null,
    handed_over_at: null,
    billed_at: null,
    settled_at: null,
    payment_claimed_at: null,
    cancelled_at: null,
    cancelled_by: null,
    cancel_reason: null,
    public_token: "t",
    client_uuid: "0c000000-0000-4000-8000-000000000001",
    created_by: USER,
    created_at: "2026-12-19T13:00:00Z",
    updated_at: "2026-12-19T13:00:00Z",
  };
}

const ok = (data: unknown = null) => ({ data, error: null });
const posted = () => (h.calls.find((c) => c.name === "postInvoice")?.args as { data: SaleData } | undefined)?.data ?? null;

// Two shares of one dal (bills 1 and 2) and a paneer on bill 2.
const share1 = item({ quantity: 0.5, bill_no: 1 });
const share2 = item({ quantity: 0.5, bill_no: 2 });
const paneer = item({ product_id: "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0002", name: "Paneer tikka", unit_price_paise: 32000, bill_no: 2 });

function totalOf(billNo: number): number {
  const d = h.detail as OrderDetail;
  const items = d.items.map((i) => ({ ...i, share_parts: (h.extras.items[i.id] as { share_parts?: number } | undefined)?.share_parts ?? null }));
  return computeOrderBill(items, {
    ...orderBillOptions(d.order, { gst_scheme: "regular", round_off_enabled: true }),
    billNo,
    billDiscounts: h.extras.billDiscounts as never,
  }).totals.totalPaise;
}

beforeEach(() => {
  h.calls = [];
  h.inserted = [];
  h.companies = [];
  h.ctx = makeCtx(["sales.create", "sales.discount", "orders.take", "customers.view", "customers.manage"]);
  h.rpc = {
    ensure_order_bill: () => ok(KEY),
    link_order_bill: () => ok({ settled: false }),
    record_bill_tip: () => ok({ id: "tip1", amount_paise: 20000, mode: "card", duplicate: false }),
  };
  h.detail = {
    order: order(),
    items: [share1, share2, paneer],
    kots: [],
    table: { id: "t7", name: "T7", seats: 4, area_id: null, area_name: null },
    bills: [],
  } satisfies OrderDetail;
  h.extras = {
    items: { [share2.id]: { split_from: share1.id, share_parts: 2 }, [share1.id]: { split_from: null, share_parts: 2 } },
    billDiscounts: { 2: { kind: "percent", percent: 10 } },
  };
});

describe("settling a split table bill", () => {
  it("prices the bill's own discount and names the shared dish on the invoice", async () => {
    const total = totalOf(2);
    const result = await settleOrderBillAction({
      order_id: ORDER,
      bill_no: 2,
      expected_total_paise: total,
      payments: [{ mode: "upi", amount_paise: total }],
    });
    expect(result.ok, result.ok ? "" : result.error).toBe(true);
    const sale = posted()!;
    expect(sale.lines.map((l) => l.description)).toEqual(["Dal makhani (shared by 2)", "Paneer tikka"]);
    // 10 % off bill 2's food (₹140 + ₹320), before GST.
    expect(sale.totals.discountPaise).toBe(4600);
    expect(sale.supply_type).toBe("b2c");
  });

  it("posts a company's GST bill with CGST + SGST for a GSTIN from another state, and saves the company", async () => {
    const total = totalOf(1);
    const result = await settleOrderBillAction({
      order_id: ORDER,
      bill_no: 1,
      expected_total_paise: total,
      payments: [{ mode: "card", amount_paise: total }],
      customer: { name: "Rohit", phone: "9876543210" },
      company: { gstin: KARNATAKA, name: "Rohit Tech Pvt Ltd", address: "MG Road, Bengaluru" },
    });
    expect(result.ok, result.ok ? "" : result.error).toBe(true);
    const sale = posted()!;
    expect(sale.supply_type).toBe("b2b");
    expect(sale.customer).toMatchObject({ name: "Rohit Tech Pvt Ltd", gstin: KARNATAKA, state_code: "29", address: "MG Road, Bengaluru", phone: "+919876543210" });
    expect(sale.place_of_supply_override).toEqual({ state_code: "27", reason: RESTAURANT_POS_REASON });
    expect(sale.customer_id).toBe(COMPANY);
    expect(h.inserted).toEqual([{ table: "customers", row: expect.objectContaining({ gstin: KARNATAKA, name: "Rohit Tech Pvt Ltd", state_code: "29" }) }]);
  });

  it("uses the company saved before (found by its GSTIN) and lets the bill go on its tab", async () => {
    h.companies = [{ id: COMPANY, business_id: BUSINESS, name: "Rohit Tech", gstin: KARNATAKA, address_line1: "MG Road", phone: null, email: null, whatsapp_opt_in: false, marketing_opt_in: false }];
    const total = totalOf(1);
    const result = await settleOrderBillAction({
      order_id: ORDER,
      bill_no: 1,
      expected_total_paise: total,
      payments: [{ mode: "credit", amount_paise: total }],
      company: { gstin: KARNATAKA, name: "Rohit Tech Pvt Ltd", address: "MG Road, Bengaluru" },
    });
    expect(result.ok, result.ok ? "" : result.error).toBe(true);
    expect(posted()!.customer_id).toBe(COMPANY);
    expect(h.inserted).toEqual([]);
  });

  it("refuses a company tab when the role cannot save companies", async () => {
    h.ctx = makeCtx(["sales.create", "orders.take"]);
    const total = totalOf(1);
    const result = await settleOrderBillAction({
      order_id: ORDER,
      bill_no: 1,
      expected_total_paise: total,
      payments: [{ mode: "credit", amount_paise: total }],
      company: { gstin: KARNATAKA, name: "Rohit Tech Pvt Ltd", address: "MG Road, Bengaluru" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/cannot go on a tab/);
    expect(posted()).toBeNull();
  });

  it("records the tip after the bill, never on it", async () => {
    const total = totalOf(1);
    const result = await settleOrderBillAction({
      order_id: ORDER,
      bill_no: 1,
      expected_total_paise: total,
      payments: [{ mode: "card", amount_paise: total }],
      tip: { amount_paise: 20000, mode: "card" },
    });
    expect(result.ok, result.ok ? "" : result.error).toBe(true);
    expect(h.calls.map((c) => c.name)).toEqual(["ensure_order_bill", "postInvoice", "link_order_bill", "record_bill_tip"]);
    expect(posted()!.payments).toEqual([{ mode: "card", amount_paise: total, reference: null }]);
    expect(h.calls.at(-1)?.args).toEqual({ p_invoice_id: INVOICE, p_amount_paise: 20000, p_mode: "card", p_reference: null });
    if (result.ok) expect(result.data.tip).toEqual({ amountPaise: 20000, mode: "card" });
  });

  it("keeps the paid bill when the tip cannot be saved, and says so", async () => {
    h.rpc.record_bill_tip = () => ({ data: null, error: { message: "boom" } });
    const total = totalOf(1);
    const result = await settleOrderBillAction({
      order_id: ORDER,
      bill_no: 1,
      expected_total_paise: total,
      payments: [{ mode: "cash", amount_paise: total }],
      tip: { amount_paise: 5000, mode: "cash" },
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.tip).toBeNull();
      expect(result.data.warnings.join(" ")).toMatch(/tip of ₹50.00 was not saved/);
    }
  });
});
