import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { PAGE_SIZE, pageRange } from "@/lib/list";
import { summariseLines } from "./format";
import type {
  TransferDetail,
  TransferDraftLine,
  TransferItemRow,
  TransferListRow,
  TransferProductOption,
  TransferRow,
  TransferStatus,
} from "./types";

/**
 * Server loaders for the transfer screens. They read with the signed-in user's
 * client, so RLS decides what is visible: `inventory.view` and access to either
 * outlet of a transfer. Every query is also filtered by business.
 */

type Ctx = Pick<AppContext, "supabase" | "business">;

const TRANSFER_COLUMNS =
  "id, business_id, transfer_no, from_outlet_id, to_outlet_id, from_outlet_name, to_outlet_name, status, note, " +
  "created_by, created_at, cancelled_at, cancelled_by, cancel_reason, doc_kind, in_transit, dispatched_on, received_at, " +
  "received_by, receive_note, sales_invoice_id, vehicle_no, from_gstin, to_gstin";

const ITEM_COLUMNS = "id, line_no, product_id, product_name, quantity, unit_code, rate_paise, gst_rate";

export class TransferLoadError extends Error {
  constructor() {
    super("Could not load the transfers. Please refresh the page.");
    this.name = "TransferLoadError";
  }
}

function toItem(row: Record<string, unknown>): TransferItemRow {
  return {
    id: String(row.id),
    line_no: Number(row.line_no),
    product_id: String(row.product_id),
    product_name: String(row.product_name),
    quantity: String(row.quantity),
    unit_code: String(row.unit_code),
    rate_paise: row.rate_paise === null || row.rate_paise === undefined ? null : Number(row.rate_paise),
    gst_rate: row.gst_rate === null || row.gst_rate === undefined ? null : Number(row.gst_rate),
  };
}

/** One page of transfers, newest first. `outletId` keeps transfers in or out of that outlet. */
export async function loadTransfers(
  ctx: Ctx,
  opts: { page: number; status?: TransferStatus | ""; outletId?: string },
): Promise<{ rows: TransferListRow[]; total: number }> {
  const [from, to] = pageRange(opts.page, PAGE_SIZE);
  let query = ctx.supabase
    .from("stock_transfers")
    .select(`${TRANSFER_COLUMNS}, items:stock_transfer_items(line_no, product_name, quantity, unit_code)`, { count: "exact" })
    .eq("business_id", ctx.business.id);
  if (opts.status) query = query.eq("status", opts.status);
  if (opts.outletId) query = query.or(`from_outlet_id.eq.${opts.outletId},to_outlet_id.eq.${opts.outletId}`);
  const { data, count, error } = await query
    .order("created_at", { ascending: false })
    .order("id", { ascending: false })
    .range(from, to);
  if (error) throw new TransferLoadError();

  type Raw = TransferRow & { items: Array<{ line_no: number; product_name: string; quantity: string; unit_code: string }> | null };
  const rows = ((data ?? []) as unknown as Raw[]).map((t): TransferListRow => {
    const lines = t.items ?? [];
    return {
      id: t.id,
      transfer_no: Number(t.transfer_no),
      from_outlet_id: t.from_outlet_id,
      to_outlet_id: t.to_outlet_id,
      from_outlet_name: t.from_outlet_name,
      to_outlet_name: t.to_outlet_name,
      status: t.status,
      note: t.note,
      created_at: t.created_at,
      cancelled_at: t.cancelled_at,
      cancel_reason: t.cancel_reason,
      doc_kind: t.doc_kind,
      in_transit: t.in_transit,
      itemCount: lines.length,
      summary: summariseLines(lines),
    };
  });
  return { rows, total: count ?? rows.length };
}

/** A transfer with its lines and the names of the people who made / cancelled it. Null when not visible. */
export async function loadTransfer(ctx: Ctx, id: string): Promise<TransferDetail | null> {
  const { data, error } = await ctx.supabase
    .from("stock_transfers")
    .select(TRANSFER_COLUMNS)
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  if (error) throw new TransferLoadError();
  if (!data) return null;
  const transfer = { ...(data as unknown as TransferRow) };
  transfer.transfer_no = Number(transfer.transfer_no);

  const { data: itemRows, error: itemError } = await ctx.supabase
    .from("stock_transfer_items")
    .select(ITEM_COLUMNS)
    .eq("transfer_id", id)
    .eq("business_id", ctx.business.id)
    .order("line_no");
  if (itemError) throw new TransferLoadError();

  // What arrived at the other outlet, and the tax invoice of a transfer to another GSTIN.
  const receivedBy = (transfer as unknown as { received_by?: string | null }).received_by ?? null;
  const [{ data: receiptRows }, { data: invoiceRow }] = await Promise.all([
    transfer.received_at
      ? ctx.supabase.from("stock_transfer_receipts").select("item_id, received_qty, damaged_qty, reason").eq("transfer_id", id)
      : Promise.resolve({ data: [] }),
    transfer.sales_invoice_id
      ? ctx.supabase.from("sales_invoices").select("invoice_number").eq("id", transfer.sales_invoice_id).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const receipts = new Map(
    ((receiptRows ?? []) as Array<{ item_id: string; received_qty: string | number; damaged_qty: string | number; reason: string | null }>).map((r) => [r.item_id, r]),
  );

  // created_by / cancelled_by point at auth.users, so names come from profiles.
  const userIds = [...new Set([transfer.created_by, transfer.cancelled_by, receivedBy].filter((v): v is string => !!v))];
  const names = new Map<string, string>();
  if (userIds.length > 0) {
    const { data: profiles } = await ctx.supabase.from("profiles").select("id, full_name, email").in("id", userIds);
    for (const p of (profiles ?? []) as Array<{ id: string; full_name: string | null; email: string | null }>) {
      names.set(p.id, p.full_name || p.email || "");
    }
  }
  const nameOf = (userId: string | null) => (userId ? names.get(userId) || null : null);

  return {
    transfer,
    items: ((itemRows ?? []) as Array<Record<string, unknown>>).map((row) => {
      const item = toItem(row);
      const r = receipts.get(item.id);
      return r ? { ...item, received: String(r.received_qty), damaged: String(r.damaged_qty), damage_reason: r.reason } : item;
    }),
    createdByName: nameOf(transfer.created_by),
    cancelledByName: nameOf(transfer.cancelled_by),
    invoiceNumber: (invoiceRow as { invoice_number?: string } | null)?.invoice_number ?? null,
    receivedByName: nameOf(receivedBy),
  };
}

/** Stock of some products at one outlet, as decimal strings ("0" when none was ever recorded). */
export async function loadStockAt(ctx: Ctx, outletId: string, productIds: string[]): Promise<Record<string, string>> {
  const stock: Record<string, string> = Object.fromEntries(productIds.map((id) => [id, "0"]));
  if (productIds.length === 0) return stock;
  const { data, error } = await ctx.supabase
    .from("stock_levels")
    .select("product_id, quantity")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .in("product_id", productIds);
  if (error) throw new TransferLoadError();
  for (const row of (data ?? []) as Array<{ product_id: string; quantity: string | number }>) {
    stock[row.product_id] = String(row.quantity);
  }
  return stock;
}

/**
 * The lines of a past transfer, to send the same load again, with today's stock
 * at `fromOutletId`. Products that no longer track stock or were switched off are left out.
 */
export async function loadCopyLines(ctx: Ctx, items: TransferItemRow[], fromOutletId: string): Promise<TransferDraftLine[]> {
  if (items.length === 0) return [];
  const ids = items.map((i) => i.product_id);
  const { data, error } = await ctx.supabase
    .from("products")
    .select("id, name, sku, unit_code, track_inventory, is_active")
    .eq("business_id", ctx.business.id)
    .in("id", ids);
  if (error) throw new TransferLoadError();
  const products = new Map(
    ((data ?? []) as Array<{ id: string; name: string; sku: string | null; unit_code: string; track_inventory: boolean; is_active: boolean }>)
      .filter((p) => p.track_inventory && p.is_active)
      .map((p) => [p.id, p]),
  );
  const stock = await loadStockAt(ctx, fromOutletId, [...products.keys()]);
  const lines: TransferDraftLine[] = [];
  for (const item of items) {
    const p = products.get(item.product_id);
    if (!p) continue;
    const option: TransferProductOption = { id: p.id, name: p.name, sku: p.sku, unit_code: p.unit_code, stock: stock[p.id] ?? "0" };
    lines.push({ product: option, quantity: String(Number(item.quantity)) });
  }
  return lines;
}
