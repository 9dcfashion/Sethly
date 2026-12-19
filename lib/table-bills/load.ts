import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { OrderDiscount } from "@/lib/restaurant/types";

/**
 * The split details of an order that `loadOrder` does not read: which line a
 * part was cut from, "shared by N", and the discounts of single split bills.
 * Read with the signed-in user's client (RLS applies). A failure degrades to
 * "nothing split, no bill discounts" instead of failing the page.
 */

type Ctx = Pick<AppContext, "supabase" | "business">;

export interface ItemSplitColumns {
  split_from: string | null;
  share_parts: number | null;
}

export interface TableBillExtras {
  /** Split columns per order item id (items not listed are not split). */
  items: Record<string, ItemSplitColumns>;
  /** Discount of each split bill that has its own, by bill number. */
  billDiscounts: Record<number, OrderDiscount>;
}

function isDiscount(value: unknown): value is OrderDiscount {
  if (!value || typeof value !== "object") return false;
  const d = value as { kind?: unknown; paise?: unknown; percent?: unknown };
  return (d.kind === "amount" && typeof d.paise === "number") || (d.kind === "percent" && typeof d.percent === "number");
}

export async function loadTableBillExtras(ctx: Ctx, orderId: string): Promise<TableBillExtras> {
  try {
    return await readExtras(ctx, orderId);
  } catch {
    return { items: {}, billDiscounts: {} };
  }
}

async function readExtras(ctx: Ctx, orderId: string): Promise<TableBillExtras> {
  const biz = ctx.business.id;
  const [itemsResult, billsResult] = await Promise.all([
    ctx.supabase
      .from("order_items")
      .select("id, split_from, share_parts")
      .eq("business_id", biz)
      .eq("order_id", orderId)
      .or("split_from.not.is.null,share_parts.not.is.null"),
    ctx.supabase.from("order_bills").select("bill_no, discount").eq("business_id", biz).eq("order_id", orderId).not("discount", "is", null),
  ]);

  const items: TableBillExtras["items"] = {};
  if (!itemsResult.error) {
    for (const row of (itemsResult.data ?? []) as Array<{ id: string; split_from: string | null; share_parts: number | null }>) {
      items[row.id] = { split_from: row.split_from ?? null, share_parts: row.share_parts === null ? null : Number(row.share_parts) };
    }
  }
  const billDiscounts: TableBillExtras["billDiscounts"] = {};
  if (!billsResult.error) {
    for (const row of (billsResult.data ?? []) as Array<{ bill_no: number; discount: unknown }>) {
      if (isDiscount(row.discount)) billDiscounts[Number(row.bill_no)] = row.discount;
    }
  }
  return { items, billDiscounts };
}

/** The order's items with their split columns filled in. */
export function withSplitColumns<T extends { id: string }>(items: readonly T[], extras: TableBillExtras): Array<T & ItemSplitColumns> {
  return items.map((item) => ({ ...item, split_from: extras.items[item.id]?.split_from ?? null, share_parts: extras.items[item.id]?.share_parts ?? null }));
}
