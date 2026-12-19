import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { ilikeTerm } from "@/lib/list";
import { normaliseSerial, SERIAL_PATTERN } from "./serials";

/** Loaders for the specialist-trade screens. All reads run as the user (RLS applies). */

export interface SerialHit {
  id: string;
  serial: string;
  serial2: string | null;
  product_id: string;
  product_name: string;
  outlet_id: string;
  outlet_name: string;
  status: "in_stock" | "sold" | "defective" | "gone";
  status_text: string;
  condition: "new" | "used";
  description: string | null;
  cost_paise: number | null;
  warranty_until: string | null;
  sold_on: string | null;
  invoice: { id: string; number: string; date: string; customer: string | null; phone: string | null } | null;
}

interface SerialRow {
  id: string;
  serial: string;
  serial2: string | null;
  product_id: string;
  outlet_id: string;
  status: SerialHit["status"];
  condition: SerialHit["condition"];
  description: string | null;
  cost_paise: number | null;
  warranty_until: string | null;
  sold_on: string | null;
  product: { name: string } | null;
  outlet: { name: string } | null;
  invoice: { id: string; invoice_number: string; invoice_date: string; customer_name: string | null; customer_phone: string | null } | null;
}

const SERIAL_SELECT =
  "id, serial, serial2, product_id, outlet_id, status, condition, description, cost_paise, warranty_until, sold_on, " +
  "product:products(name), outlet:outlets(name), invoice:sales_invoices(id, invoice_number, invoice_date, customer_name, customer_phone)";

export const STATUS_TEXT: Record<SerialHit["status"], string> = {
  in_stock: "in stock",
  sold: "sold",
  defective: "kept apart as faulty",
  gone: "no longer in stock",
};

function toHit(r: SerialRow, canSeeCost: boolean): SerialHit {
  return {
    id: r.id,
    serial: r.serial,
    serial2: r.serial2,
    product_id: r.product_id,
    product_name: r.condition === "used" && r.description ? r.description : (r.product?.name ?? "Item"),
    outlet_id: r.outlet_id,
    outlet_name: r.outlet?.name ?? "",
    status: r.status,
    status_text: r.status === "sold" && r.invoice ? `sold on bill ${r.invoice.invoice_number}` : STATUS_TEXT[r.status],
    condition: r.condition,
    description: r.description,
    // The price paid for a second-hand piece is known at the counter; for new stock it stays with cost viewers.
    cost_paise: r.condition === "used" || canSeeCost ? (r.cost_paise === null ? null : Number(r.cost_paise)) : null,
    warranty_until: r.warranty_until,
    sold_on: r.sold_on,
    invoice: r.invoice
      ? { id: r.invoice.id, number: r.invoice.invoice_number, date: r.invoice.invoice_date, customer: r.invoice.customer_name, phone: r.invoice.customer_phone }
      : null,
  };
}

/** Every piece whose serial or second IMEI is exactly `code`; else the ones that end with it (last 4-6 digits). */
export async function findSerials(ctx: AppContext, code: string): Promise<SerialHit[]> {
  const s = normaliseSerial(code);
  // Only serial characters reach the filter below.
  if (!s || !SERIAL_PATTERN.test(s)) return [];
  const canSeeCost = ctx.can("products.view_cost");
  const exact = await ctx.supabase
    .from("product_serials")
    .select(SERIAL_SELECT)
    .eq("business_id", ctx.business.id)
    .or(`serial.eq.${s},serial2.eq.${s}`)
    .order("updated_at", { ascending: false })
    .limit(20)
    .returns<SerialRow[]>();
  if (exact.error) throw new Error(`Could not look up the serial: ${exact.error.message}`);
  if ((exact.data ?? []).length > 0 || s.length < 4) return (exact.data ?? []).map((r) => toHit(r, canSeeCost));
  const partial = await ctx.supabase
    .from("product_serials")
    .select(SERIAL_SELECT)
    .eq("business_id", ctx.business.id)
    .ilike("serial", ilikeTerm(s))
    .order("updated_at", { ascending: false })
    .limit(20)
    .returns<SerialRow[]>();
  if (partial.error) throw new Error(`Could not look up the serial: ${partial.error.message}`);
  return (partial.data ?? []).map((r) => toHit(r, canSeeCost));
}

export interface SerialEvent {
  event: string;
  note: string | null;
  created_at: string;
  invoice_id: string | null;
}

export async function loadSerial(ctx: AppContext, id: string): Promise<{ piece: SerialHit; events: SerialEvent[] } | null> {
  const [{ data: row, error }, { data: events }] = await Promise.all([
    ctx.supabase.from("product_serials").select(SERIAL_SELECT).eq("id", id).eq("business_id", ctx.business.id).maybeSingle<SerialRow>(),
    ctx.supabase.from("serial_events").select("event, note, created_at, invoice_id").eq("serial_id", id).order("created_at", { ascending: true }).returns<SerialEvent[]>(),
  ]);
  if (error) throw new Error(`Could not load the piece: ${error.message}`);
  if (!row) return null;
  return { piece: toHit(row, ctx.can("products.view_cost")), events: events ?? [] };
}

export interface InvoiceSerialRow {
  item_id: string;
  line_no: number;
  description: string;
  quantity: number;
  product_id: string | null;
  track_serials: boolean;
  serials: Array<{ id: string; serial: string; state: string; replaced: string | null; serial_status: string | null }>;
}

/** The serial-tracked lines of a bill with their pieces (for the bill page: swap, return, add a missing serial). */
export async function loadInvoiceSerials(ctx: AppContext, invoiceId: string): Promise<InvoiceSerialRow[]> {
  const [items, rows] = await Promise.all([
    ctx.supabase
      .from("sales_invoice_items")
      .select("id, line_no, description, quantity, product_id, product:products(track_serials)")
      .eq("invoice_id", invoiceId)
      .order("line_no", { ascending: true })
      .returns<Array<{ id: string; line_no: number; description: string; quantity: number; product_id: string | null; product: { track_serials: boolean } | null }>>(),
    ctx.supabase
      .from("sales_item_serials")
      .select("id, invoice_item_id, serial, state, replaces_id, serial_id, piece:product_serials(status)")
      .eq("invoice_id", invoiceId)
      .order("created_at", { ascending: true })
      .returns<Array<{ id: string; invoice_item_id: string; serial: string; state: string; replaces_id: string | null; serial_id: string; piece: { status: string } | null }>>(),
  ]);
  if (items.error || rows.error) return [];
  const all = rows.data ?? [];
  const serialOf = new Map(all.map((r) => [r.id, r.serial]));
  return (items.data ?? [])
    .map((i) => ({
      item_id: i.id,
      line_no: i.line_no,
      description: i.description,
      quantity: Number(i.quantity),
      product_id: i.product_id,
      track_serials: !!i.product?.track_serials,
      serials: all
        .filter((r) => r.invoice_item_id === i.id && r.state !== "replaced")
        .map((r) => ({ id: r.serial_id, serial: r.serial, state: r.state, replaced: r.replaces_id ? (serialOf.get(r.replaces_id) ?? null) : null, serial_status: r.piece?.status ?? null })),
    }))
    .filter((l) => l.track_serials || l.serials.length > 0);
}

export interface UsedPieceRow {
  id: string;
  serial: string;
  description: string | null;
  cost_paise: number;
  gst_rate: number;
  hsn_code: string | null;
  created_at: string;
  outlet_id: string;
}

export async function loadUsedPieces(ctx: AppContext, outletId: string | null): Promise<UsedPieceRow[]> {
  let q = ctx.supabase
    .from("product_serials")
    .select("id, serial, description, cost_paise, gst_rate, hsn_code, created_at, outlet_id")
    .eq("business_id", ctx.business.id)
    .eq("condition", "used")
    .eq("status", "in_stock")
    .order("created_at", { ascending: false })
    .limit(200);
  if (outletId) q = q.eq("outlet_id", outletId);
  const { data, error } = await q.returns<UsedPieceRow[]>();
  if (error) throw new Error(`Could not load the old items: ${error.message}`);
  return (data ?? []).map((r) => ({ ...r, cost_paise: Number(r.cost_paise), gst_rate: Number(r.gst_rate ?? 0) }));
}

export interface DueRow {
  id: string;
  kind: "finance" | "bank_offer";
  amount_paise: number;
  reference: string | null;
  customer_paid_paise: number;
  status: "open" | "received" | "cancelled";
  received_paise: number | null;
  charges_paise: number | null;
  received_on: string | null;
  created_at: string;
  partner: { id: string; name: string } | null;
  invoice: { id: string; invoice_number: string; invoice_date: string; customer_name: string | null } | null;
}

export async function loadDues(ctx: AppContext, status: "open" | "received"): Promise<DueRow[]> {
  const { data, error } = await ctx.supabase
    .from("partner_dues")
    .select(
      "id, kind, amount_paise, reference, customer_paid_paise, status, received_paise, charges_paise, received_on, created_at, " +
        "partner:finance_partners(id, name), invoice:sales_invoices(id, invoice_number, invoice_date, customer_name)",
    )
    .eq("business_id", ctx.business.id)
    .eq("status", status)
    .order("created_at", { ascending: status === "open" })
    .limit(300)
    .returns<DueRow[]>();
  if (error) throw new Error(`Could not load the dues: ${error.message}`);
  return (data ?? []).map((d) => ({
    ...d,
    amount_paise: Number(d.amount_paise),
    customer_paid_paise: Number(d.customer_paid_paise),
    received_paise: d.received_paise === null ? null : Number(d.received_paise),
    charges_paise: d.charges_paise === null ? null : Number(d.charges_paise),
  }));
}

export async function loadFinancePartners(ctx: AppContext): Promise<Array<{ id: string; name: string; kind: "finance" | "bank" }>> {
  const { data } = await ctx.supabase
    .from("finance_partners")
    .select("id, name, kind")
    .eq("business_id", ctx.business.id)
    .eq("is_active", true)
    .order("name", { ascending: true })
    .limit(100);
  return (data ?? []) as Array<{ id: string; name: string; kind: "finance" | "bank" }>;
}

export interface VoucherSaleRow {
  id: string;
  receipt_number: string;
  sale_date: string;
  customer_name: string | null;
  customer_phone: string | null;
  quantity: number;
  value_paise: number;
  total_paise: number;
  mode: string;
  expires_on: string | null;
}

export async function loadVoucherSales(ctx: AppContext): Promise<VoucherSaleRow[]> {
  const { data, error } = await ctx.supabase
    .from("gift_voucher_sales")
    .select("id, receipt_number, sale_date, customer_name, customer_phone, quantity, value_paise, total_paise, mode, expires_on")
    .eq("business_id", ctx.business.id)
    .order("created_at", { ascending: false })
    .limit(100)
    .returns<VoucherSaleRow[]>();
  if (error) throw new Error(`Could not load the vouchers: ${error.message}`);
  return (data ?? []).map((r) => ({ ...r, value_paise: Number(r.value_paise), total_paise: Number(r.total_paise) }));
}

/** Issued, used and still outstanding (the shop owes these as goods), and expired. */
export async function loadVoucherTotals(ctx: AppContext): Promise<{ issuedPaise: number; outstandingPaise: number; expiredPaise: number; count: number }> {
  const { data } = await ctx.supabase
    .from("gift_vouchers")
    .select("value_paise, balance_paise, expires_on, status")
    .eq("business_id", ctx.business.id)
    .limit(5000)
    .returns<Array<{ value_paise: number; balance_paise: number; expires_on: string | null; status: string }>>();
  const today = new Date(Date.now() + 5.5 * 3600 * 1000).toISOString().slice(0, 10);
  let issued = 0;
  let outstanding = 0;
  let expired = 0;
  for (const v of data ?? []) {
    if (v.status === "cancelled") continue;
    issued += Number(v.value_paise);
    if (v.expires_on && v.expires_on < today) expired += Number(v.balance_paise);
    else outstanding += Number(v.balance_paise);
  }
  return { issuedPaise: issued, outstandingPaise: outstanding, expiredPaise: expired, count: (data ?? []).length };
}

export interface VoucherSaleDetail extends VoucherSaleRow {
  vouchers: Array<{ id: string; code: string; value_paise: number; balance_paise: number; status: string; expires_on: string | null }>;
}

export async function loadVoucherSale(ctx: AppContext, id: string): Promise<VoucherSaleDetail | null> {
  const [{ data: sale }, { data: vouchers }] = await Promise.all([
    ctx.supabase
      .from("gift_voucher_sales")
      .select("id, receipt_number, sale_date, customer_name, customer_phone, quantity, value_paise, total_paise, mode, expires_on")
      .eq("id", id)
      .eq("business_id", ctx.business.id)
      .maybeSingle<VoucherSaleRow>(),
    ctx.supabase
      .from("gift_vouchers")
      .select("id, code, value_paise, balance_paise, status, expires_on")
      .eq("sale_id", id)
      .order("created_at", { ascending: true })
      .returns<VoucherSaleDetail["vouchers"]>(),
  ]);
  if (!sale) return null;
  return {
    ...sale,
    value_paise: Number(sale.value_paise),
    total_paise: Number(sale.total_paise),
    vouchers: (vouchers ?? []).map((v) => ({ ...v, value_paise: Number(v.value_paise), balance_paise: Number(v.balance_paise) })),
  };
}

export interface KitComponentRow {
  component_id: string;
  name: string;
  quantity: string;
  gst_rate: number;
  hsn_code: string | null;
  stock: number | null;
}

export async function loadKit(ctx: AppContext, kitId: string, outletId: string | null): Promise<KitComponentRow[]> {
  const { data } = await ctx.supabase
    .from("kit_components")
    .select("component_id, quantity, sort_order, component:products!kit_components_component_id_fkey(name, gst_rate, hsn_code, track_inventory)")
    .eq("kit_id", kitId)
    .order("sort_order", { ascending: true })
    .returns<Array<{ component_id: string; quantity: number; component: { name: string; gst_rate: number; hsn_code: string | null; track_inventory: boolean } | null }>>();
  const rows = data ?? [];
  const stock = new Map<string, number>();
  if (outletId && rows.length && ctx.can("inventory.view")) {
    const { data: levels } = await ctx.supabase
      .from("stock_levels")
      .select("product_id, quantity")
      .eq("outlet_id", outletId)
      .in("product_id", rows.map((r) => r.component_id));
    for (const l of (levels ?? []) as Array<{ product_id: string; quantity: number }>) stock.set(l.product_id, Number(l.quantity));
  }
  return rows.map((r) => ({
    component_id: r.component_id,
    name: r.component?.name ?? "Item",
    quantity: String(Number(r.quantity)),
    gst_rate: Number(r.component?.gst_rate ?? 0),
    hsn_code: r.component?.hsn_code ?? null,
    stock: r.component?.track_inventory && ctx.can("inventory.view") ? (stock.get(r.component_id) ?? 0) : null,
  }));
}

export interface MetalRate {
  metal: string;
  purity: string;
  rate_per_g_paise: number;
  rate_date: string;
}

/** The latest rate of each metal and purity (today's when set). */
export async function loadMetalRates(ctx: AppContext): Promise<MetalRate[]> {
  const { data } = await ctx.supabase
    .from("metal_rates")
    .select("metal, purity, rate_per_g_paise, rate_date")
    .eq("business_id", ctx.business.id)
    .order("rate_date", { ascending: false })
    .limit(200)
    .returns<MetalRate[]>();
  const latest = new Map<string, MetalRate>();
  for (const r of data ?? []) {
    const key = `${r.metal}:${r.purity}`;
    if (!latest.has(key)) latest.set(key, { ...r, rate_per_g_paise: Number(r.rate_per_g_paise) });
  }
  return [...latest.values()].sort((a, b) => a.metal.localeCompare(b.metal) || b.purity.localeCompare(a.purity));
}

/** Pieces recorded against a purchase bill, per product. */
export async function loadPurchaseSerials(ctx: AppContext, billId: string): Promise<Map<string, string[]>> {
  const { data } = await ctx.supabase
    .from("product_serials")
    .select("product_id, serial")
    .eq("purchase_bill_id", billId)
    .order("created_at", { ascending: true })
    .limit(2000)
    .returns<Array<{ product_id: string; serial: string }>>();
  const out = new Map<string, string[]>();
  for (const r of data ?? []) out.set(r.product_id, [...(out.get(r.product_id) ?? []), r.serial]);
  return out;
}

/** The hub's counters: pieces faulty, old items in stock, open dues. */
export async function loadTradeOverview(ctx: AppContext, outletId: string | null) {
  const used = ctx.supabase.from("product_serials").select("id, cost_paise", { count: "exact" }).eq("business_id", ctx.business.id).eq("condition", "used").eq("status", "in_stock");
  const faulty = ctx.supabase.from("product_serials").select("id", { count: "exact", head: true }).eq("business_id", ctx.business.id).eq("status", "defective");
  const dues = ctx.supabase.from("partner_dues").select("amount_paise").eq("business_id", ctx.business.id).eq("status", "open").limit(1000);
  const [u, f, d] = await Promise.all([outletId ? used.eq("outlet_id", outletId).limit(500) : used.limit(500), faulty, dues]);
  return {
    usedCount: u.count ?? (u.data ?? []).length,
    usedValuePaise: ((u.data ?? []) as Array<{ cost_paise: number }>).reduce((s, r) => s + Number(r.cost_paise ?? 0), 0),
    faultyCount: f.count ?? 0,
    duesPaise: ((d.data ?? []) as Array<{ amount_paise: number }>).reduce((s, r) => s + Number(r.amount_paise), 0),
    duesCount: (d.data ?? []).length,
  };
}
