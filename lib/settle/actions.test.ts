import { beforeEach, describe, expect, it, vi } from "vitest";
import { computeOrderBill, orderBillOptions } from "@/lib/restaurant/bill";
import type { OrderBillRow, OrderDetail, OrderItemRow, OrderRow } from "@/lib/restaurant/types";
import type { SaleData } from "@/lib/validation/sales";

/**
 * settleOrderBillAction end to end with the database stood in: what it calls,
 * in which order, and what it refuses before anything is charged or cooked.
 * The SQL side (send_kot → ensure_order_bill → post_sales_invoice →
 * link_order_bill) is the foundation's and is covered by its PGlite tests.
 */

const BUSINESS = "b0000000-0000-4000-8000-000000000001";
const OUTLET = "0a000000-0000-4000-8000-000000000001";
const ORDER = "0d000000-0000-4000-8000-000000000001";
const USER = "05000000-0000-4000-8000-000000000001";
const KEY = "0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11";
const INVOICE = "1e000000-0000-4000-8000-000000000001";
const CUSTOMER = "7c1f0a6e-2b55-4f0e-8c51-1d2f3a4b5c6d";
const LATTE = "a3b1f6f0-52f5-4c0b-9a50-7a6d0c1e0001";

type RpcReply = { data: unknown; error: { message: string; code?: string; hint?: string | null } | null };

const h = vi.hoisted(() => ({
  ctx: null as unknown,
  detail: null as unknown,
  calls: [] as Array<{ name: string; args: unknown }>,
  rpc: {} as Record<string, () => { data: unknown; error: unknown }>,
  post: null as unknown as (ctx: unknown, data: unknown, source: string) => Promise<unknown>,
  found: null as unknown,
  linked: null as unknown,
  paid: {} as Record<string, unknown>,
  inserted: [] as unknown[],
  updated: [] as unknown[],
  sendSoon: 0,
  folio: null as unknown,
}));

vi.mock("@/lib/auth/context", () => ({ loadContext: async () => h.ctx }));
vi.mock("next/cache", () => ({ revalidatePath: () => undefined }));
vi.mock("@/lib/notifications/send-soon", () => ({ sendSoon: () => void (h.sendSoon += 1) }));
vi.mock("@/lib/restaurant/queries", () => ({ loadOrder: async () => h.detail }));
vi.mock("@/lib/sales/post", () => ({
  postInvoice: (ctx: unknown, data: unknown, source: string) => {
    h.calls.push({ name: "postInvoice", args: { data, source } });
    return h.post(ctx, data, source);
  },
}));
vi.mock("./load", () => ({
  SETTLE_GUEST_COLUMNS: "id, name, phone, email, whatsapp_opt_in, marketing_opt_in",
  loadGuest: async () => h.linked,
  findGuestByPhone: async () => h.found,
  loadPaidInvoices: async (_ctx: unknown, ids: string[]) => Object.fromEntries(ids.filter((id) => h.paid[id]).map((id) => [id, h.paid[id]])),
}));

const { settleOrderBillAction, settleOrderToRoomAction } = await import("./actions");

function fakeSupabase() {
  const query = (result: () => { data: unknown; error: unknown }) => {
    const q = {
      select: () => q,
      eq: () => q,
      single: () => q,
      then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve(result()).then(resolve, reject),
    };
    return q;
  };
  return {
    rpc: (name: string, args: unknown) => {
      h.calls.push({ name, args });
      const reply = h.rpc[name]?.() ?? { data: null, error: { message: `unexpected rpc ${name}` } };
      return Promise.resolve(reply);
    },
    from: (table: string) => ({
      insert: (row: unknown) => {
        h.inserted.push({ table, row });
        return query(() => ({
          data: { id: CUSTOMER, name: (row as { name: string }).name, phone: (row as { phone: string }).phone, email: null, whatsapp_opt_in: false, marketing_opt_in: false },
          error: null,
        }));
      },
      update: (patch: unknown) => {
        h.updated.push({ table, patch });
        return query(() => ({ data: null, error: null }));
      },
      select: () => {
        // Rows with eq filters applied (order_items only; the guest loaders are stood in above).
        let rows: Array<Record<string, unknown>> =
          table === "order_items" ? [...(h.detail as OrderDetail).items] as never : table === "folios" && h.folio ? [h.folio as Record<string, unknown>] : [];
        const q = {
          eq: (column: string, value: unknown) => {
            rows = rows.filter((r) => !(column in r) || r[column] === value);
            return q;
          },
          maybeSingle: () => Promise.resolve({ data: rows[0] ?? null, error: null }),
          then: (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => Promise.resolve({ data: rows, error: null }).then(resolve, reject),
        };
        return q;
      },
    }),
  };
}

function makeCtx(perms: string[], maxDiscount = 0) {
  const set = new Set(perms);
  return {
    user: { id: USER },
    memberId: "m1",
    business: {
      id: BUSINESS,
      gst_scheme: "regular",
      round_off_enabled: true,
      notify_whatsapp_enabled: true,
      notify_email_enabled: true,
      onboarding_completed_at: "2026-11-01T00:00:00Z",
    },
    role: { max_discount_percent: maxDiscount },
    outlets: [{ id: OUTLET }],
    can: (p: string | readonly string[]) => (Array.isArray(p) ? p.some((x) => set.has(x)) : set.has(p as string)),
    supabase: fakeSupabase(),
  };
}

const OWNER = ["sales.create", "sales.discount", "orders.take", "customers.view", "customers.manage"];
const CASHIER = ["sales.create", "orders.take", "customers.view", "customers.manage"];

let seq = 0;
function item(over: Partial<OrderItemRow> = {}): OrderItemRow {
  seq += 1;
  return {
    id: `0e000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    order_id: ORDER,
    business_id: BUSINESS,
    outlet_id: OUTLET,
    product_id: LATTE,
    name: "Latte",
    variant_label: null,
    unit_price_paise: 19000,
    price_includes_tax: true,
    gst_rate: 5,
    cess_rate: 0,
    hsn_code: "996331",
    unit_code: "PCS",
    quantity: 2,
    modifiers: [{ modifier_id: "m1", group_id: "g1", name: "Extra shot", price_paise: 4000 }],
    note: null,
    station_id: null,
    status: "sent",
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
    created_at: "2026-12-08T10:00:00Z",
    updated_at: "2026-12-08T10:00:00Z",
    ...over,
  };
}

function order(over: Partial<OrderRow> = {}): OrderRow {
  return {
    id: ORDER,
    business_id: BUSINESS,
    outlet_id: OUTLET,
    order_date: "2026-12-08",
    order_no: 12,
    order_type: "dine_in",
    channel: "captain",
    status: "open",
    table_id: null,
    guests: 2,
    customer_id: null,
    customer_name: null,
    customer_phone: null,
    delivery_address: null,
    note: null,
    discount: null,
    service_charge_percent: 10,
    captain_id: null,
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
    created_at: "2026-12-08T10:00:00Z",
    updated_at: "2026-12-08T10:00:00Z",
    ...over,
  };
}

function setOrder(o: OrderRow, items: OrderItemRow[], bills: Partial<OrderBillRow>[] = []) {
  h.detail = {
    order: o,
    items,
    kots: [],
    table: { id: "t1", name: "T4", seats: 4, area_id: null, area_name: "Indoor" },
    bills: bills.map((b) => ({ id: "x", business_id: BUSINESS, outlet_id: OUTLET, order_id: ORDER, client_uuid: KEY, invoice_id: null, created_at: "", updated_at: "", bill_no: 1, ...b })),
  } satisfies OrderDetail;
}

function totalOf(billNo = 1): number {
  const d = h.detail as OrderDetail;
  return computeOrderBill(d.items, { ...orderBillOptions(d.order, { gst_scheme: "regular", round_off_enabled: true }), billNo }).totals.totalPaise;
}

const ok = (data: unknown = null): RpcReply => ({ data, error: null });
const names = () => h.calls.map((c) => c.name);
const posted = () => (h.calls.find((c) => c.name === "postInvoice")?.args as { data: SaleData; source: string } | undefined) ?? null;

beforeEach(() => {
  h.calls = [];
  h.inserted = [];
  h.updated = [];
  h.sendSoon = 0;
  h.found = null;
  h.linked = null;
  h.paid = {};
  h.folio = null;
  h.ctx = makeCtx(OWNER, 100);
  h.rpc = {
    send_kot: () => ok({ kot_id: "0f000000-0000-4000-8000-000000000001", kot_no: 7, item_count: 1 }),
    ensure_order_bill: () => ok(KEY),
    link_order_bill: () => ok({ settled: true }),
  };
  h.post = async () => ({ ok: true, invoiceId: INVOICE, invoiceNumber: "A/2627/00042", publicToken: "pt", duplicate: false, warnings: [] });
  setOrder(order(), [item(), item({ status: "new", name: "Brownie", modifiers: [], quantity: 1, unit_price_paise: 12000 })]);
});

function pay(over: Record<string, unknown> = {}) {
  const total = totalOf((over.bill_no as number | undefined) ?? 1);
  return settleOrderBillAction({
    order_id: ORDER,
    bill_no: 1,
    expected_total_paise: total,
    payments: [{ mode: "cash", amount_paise: total }],
    ...over,
  });
}

describe("settleOrderBillAction", () => {
  it("sends new dishes to the kitchen, then posts with the bill's key, then links the invoice", async () => {
    const result = await pay();
    expect(result.ok).toBe(true);
    expect(names()).toEqual(["send_kot", "ensure_order_bill", "postInvoice", "link_order_bill"]);

    const post = posted();
    expect(post?.source).toBe("pos_online");
    expect(post?.data.client_uuid).toBe(KEY);
    expect(post?.data.outlet_id).toBe(OUTLET);
    expect(post?.data.notes).toBe("Order #12 · Table T4");
    expect(post?.data.totals.totalPaise).toBe(totalOf());
    expect(post?.data.lines.some((l) => l.description.startsWith("Service charge") && l.hsn_code === "996331")).toBe(true);
    if (result.ok) {
      expect(result.data).toMatchObject({ invoiceId: INVOICE, settled: true, remainingBills: [], duplicate: false, kot: { no: 7 } });
      expect(result.data.totalPaise).toBe(totalOf());
    }
  });

  it("charges nothing when the bill changed after the cashier read it out", async () => {
    const result = await settleOrderBillAction({
      order_id: ORDER,
      bill_no: 1,
      expected_total_paise: totalOf() - 100,
      payments: [{ mode: "cash", amount_paise: totalOf() - 100 }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/has just changed/);
    expect(names()).toEqual([]);
  });

  it("refuses a discount above the cashier's limit before anything goes to the kitchen", async () => {
    h.ctx = makeCtx(CASHIER, 0);
    setOrder(order({ discount: { kind: "percent", percent: 10 } }), (h.detail as OrderDetail).items);
    const result = await pay();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/Ask a manager to take this payment/);
    expect(names()).toEqual([]);
  });

  it("is safe to retry: the same key comes back and nothing new is charged or sent", async () => {
    h.post = async () => ({ ok: true, invoiceId: INVOICE, invoiceNumber: "A/2627/00042", publicToken: "pt", duplicate: true, warnings: [] });
    h.paid[INVOICE] = { id: INVOICE, invoice_number: "A/2627/00042", total_paise: totalOf(), public_token: "pt", status: "posted" };
    const result = await pay({ notify: { whatsapp: false, email: true }, email: "a@b.in" });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.duplicate).toBe(true);
      expect(result.data.emailQueued).toBe(false);
      expect(result.data.warnings.join(" ")).toMatch(/already been paid/);
      expect(result.data.warnings.join(" ")).not.toMatch(/saved earlier/);
    }
    expect(h.sendSoon).toBe(0);
  });

  it("reports the earlier invoice's own total when the order changed between tries", async () => {
    h.post = async () => ({ ok: true, invoiceId: INVOICE, invoiceNumber: "A/2627/00042", publicToken: "pt", duplicate: true, warnings: [] });
    h.paid[INVOICE] = { id: INVOICE, invoice_number: "A/2627/00042", total_paise: 30000, public_token: "pt", status: "posted" };
    const result = await pay();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.data.totalPaise).toBe(30000);
      expect(result.data.warnings.join(" ")).toMatch(/saved earlier for ₹300\.00/);
    }
  });

  it("skips the changed-total check for a bill already linked (a retry after it was paid)", async () => {
    setOrder(order(), (h.detail as OrderDetail).items, [{ bill_no: 1, invoice_id: INVOICE }]);
    h.post = async () => ({ ok: true, invoiceId: INVOICE, invoiceNumber: "A/2627/00042", publicToken: "pt", duplicate: true, warnings: [] });
    const result = await settleOrderBillAction({ order_id: ORDER, bill_no: 1, expected_total_paise: 100, payments: [{ mode: "cash", amount_paise: 100 }] });
    expect(result.ok).toBe(true);
    expect(names()).toContain("link_order_bill");
  });

  it("puts a tab on a guest saved from the mobile number", async () => {
    const result = await pay({
      payments: [{ mode: "credit", amount_paise: totalOf() }],
      customer: { name: "Mehta", phone: "98765 43210" },
      marketing_opt_in: true,
    });
    expect(result.ok).toBe(true);
    expect(h.inserted).toEqual([{ table: "customers", row: expect.objectContaining({ business_id: BUSINESS, name: "Mehta", phone: "+919876543210" }) }]);
    expect(posted()?.data.customer_id).toBe(CUSTOMER);
    expect(posted()?.data.payments).toEqual([{ mode: "credit", amount_paise: totalOf(), reference: null }]);
    expect(h.updated).toEqual([{ table: "customers", patch: { marketing_opt_in: true } }]);
  });

  it("uses the guest already saved with that number", async () => {
    h.found = { id: CUSTOMER, name: "Mehta", phone: "+919876543210", email: null, whatsapp_opt_in: true, marketing_opt_in: false };
    const result = await pay({ customer: { phone: "9876543210" }, notify: { whatsapp: true, email: false }, whatsapp_opt_in: true });
    expect(result.ok).toBe(true);
    expect(h.inserted).toEqual([]);
    expect(posted()?.data).toMatchObject({ customer_id: CUSTOMER, notify: { whatsapp: true, email: false }, whatsapp_opt_in: true });
    expect(posted()?.data.customer.name).toBe("Mehta");
    expect(h.sendSoon).toBe(1);
  });

  it("sends queued messages at once when the bill has a guest, even with no receipt (reward points message)", async () => {
    h.found = { id: CUSTOMER, name: "Mehta", phone: "+919876543210", email: null, whatsapp_opt_in: true, marketing_opt_in: false };
    const result = await pay({ customer: { phone: "9876543210" } });
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.data.whatsappQueued).toBe(false);
    expect(posted()?.data.customer_id).toBe(CUSTOMER);
    expect(h.sendSoon).toBe(1);
  });

  it("does not wake the sender for a guest when WhatsApp is off for the business", async () => {
    const ctx = makeCtx(OWNER, 100);
    h.ctx = { ...ctx, business: { ...ctx.business, notify_whatsapp_enabled: false } };
    h.found = { id: CUSTOMER, name: "Mehta", phone: "+919876543210", email: null, whatsapp_opt_in: true, marketing_opt_in: false };
    const result = await pay({ customer: { phone: "9876543210" } });
    expect(result.ok).toBe(true);
    expect(h.sendSoon).toBe(0);
  });

  it("does not wake the sender for a bill with no guest and no receipt", async () => {
    const result = await pay();
    expect(result.ok).toBe(true);
    expect(h.sendSoon).toBe(0);
  });

  it("will not open a tab when the role cannot save the guest (nothing sent or charged)", async () => {
    h.ctx = makeCtx(["sales.create", "orders.take", "customers.view"], 0);
    const result = await pay({ payments: [{ mode: "credit", amount_paise: totalOf() }], customer: { name: "Mehta", phone: "9876543210" } });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/cannot go on a tab/);
    expect(names()).toEqual([]);
  });

  it("needs a mobile number for a tab", async () => {
    const result = await pay({ payments: [{ mode: "credit", amount_paise: totalOf() }] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/mobile number to put this on a tab/);
    expect(names()).toEqual([]);
  });

  it("goes on when the kitchen already has everything, and warns a role that cannot send KOTs", async () => {
    h.rpc.send_kot = () => ({ data: null, error: { message: "There is nothing new to send to the kitchen", hint: "nothing_to_send" } });
    expect((await pay()).ok).toBe(true);

    h.calls = [];
    h.ctx = makeCtx(["sales.create", "customers.view"], 0);
    const result = await pay();
    expect(result.ok).toBe(true);
    expect(names()).not.toContain("send_kot");
    if (result.ok) expect(result.data.warnings.join(" ")).toMatch(/not sent to the kitchen/);
  });

  it("pays split bills one at a time and says what is left", async () => {
    setOrder(order(), [item(), item({ bill_no: 2, quantity: 1, modifiers: [] })]);
    h.rpc.link_order_bill = () => ok({ settled: false });
    const result = await pay();
    expect(result.ok).toBe(true);
    expect(h.calls.find((c) => c.name === "ensure_order_bill")?.args).toEqual({ p_order_id: ORDER, p_bill_no: 1 });
    expect(posted()?.data.totals.totalPaise).toBe(totalOf(1));
    if (result.ok) {
      expect(result.data.settled).toBe(false);
      expect(result.data.remainingBills).toEqual([{ billNo: 2, totalPaise: totalOf(2) }]);
    }
  });

  it("turns posting failures and RPC hints into plain words", async () => {
    h.post = async () => ({ ok: false, code: "price_override_denied", message: 'Line 1: you are not allowed to change the price of "Latte"' });
    let result = await pay();
    if (!result.ok) expect(result.error).toMatch(/menu price changed/);

    h.rpc.ensure_order_bill = () => ({ data: null, error: { message: "Bill 1 of this order has no items", hint: "bill_empty" } });
    result = await pay();
    if (!result.ok) expect(result.error).toBe("This bill has no items. Pick another bill.");
    expect(result.ok).toBe(false);
  });

  it("says the bill is saved when only the link failed, so a retry finishes it", async () => {
    h.rpc.link_order_bill = () => ({ data: null, error: { message: "boom", code: "XX000" } });
    const result = await pay();
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toMatch(/A\/2627\/00042 is saved.*Tap Pay again.*not be charged twice/);
  });

  it("refuses pending and cancelled orders and an empty bill", async () => {
    setOrder(order({ status: "pending" }), [item({ status: "pending" })]);
    expect(await pay({ expected_total_paise: 0, payments: [] })).toMatchObject({ ok: false, error: expect.stringMatching(/Accept this order/) });
    setOrder(order({ status: "cancelled" }), [item()]);
    expect(await pay()).toMatchObject({ ok: false, error: expect.stringMatching(/cancelled/) });
    setOrder(order(), [item({ status: "void" })]);
    expect(await pay({ expected_total_paise: 0, payments: [] })).toMatchObject({ ok: false, error: expect.stringMatching(/no items/) });
    expect(names()).toEqual([]);
  });

  it("needs sales.create", async () => {
    h.ctx = makeCtx(["orders.take"], 0);
    expect(await pay()).toMatchObject({ ok: false, error: expect.stringMatching(/permission/) });
    expect(names()).toEqual([]);
  });
});

describe("settleOrderToRoomAction (D19 room service on the folio)", () => {
  const FOLIO = "0f000000-0000-4000-8000-0000000000f1";
  const GUEST = "7c1f0a6e-2b55-4f0e-8c51-1d2f3a4b5c99";

  it("puts the bill on the guest of room 203: credit in the guest's name, linked by meta.folio_id, no money now", async () => {
    h.folio = { id: FOLIO, business_id: BUSINESS, outlet_id: OUTLET, room_no: "203", guest_name: "Ankit Shah", guest_phone: "+919812345678", customer_id: GUEST, status: "open" };
    const total = totalOf();
    const result = await settleOrderToRoomAction({ order_id: ORDER, bill_no: 1, expected_total_paise: total, folio_id: FOLIO });
    expect(result.ok).toBe(true);
    const post = posted();
    expect(post?.data.customer_id).toBe(GUEST);
    expect(post?.data.customer).toMatchObject({ name: "Ankit Shah", phone: "+919812345678" });
    expect(post?.data.payments).toEqual([expect.objectContaining({ mode: "credit", amount_paise: total, reference: "Room 203" })]);
    expect(post?.data.meta).toMatchObject({ folio_id: FOLIO });
    // No guest record is searched for or created: the stay already has one.
    expect(h.inserted).toEqual([]);
  });

  it("refuses a room whose guest has checked out, before anything is cooked or charged", async () => {
    h.folio = { id: FOLIO, business_id: BUSINESS, outlet_id: OUTLET, room_no: "203", guest_name: "Ankit Shah", guest_phone: null, customer_id: GUEST, status: "checked_out" };
    const result = await settleOrderToRoomAction({ order_id: ORDER, bill_no: 1, expected_total_paise: totalOf(), folio_id: FOLIO });
    expect(result).toMatchObject({ ok: false, error: expect.stringMatching(/Room 203 has checked out/) });
    expect(names()).toEqual([]);
  });
});
