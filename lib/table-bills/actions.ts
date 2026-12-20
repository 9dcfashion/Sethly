"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, describeDbError, runAction, type ActionResult } from "@/lib/actions";
import { normaliseGstin } from "@/lib/gst";
import { formatQty } from "@/lib/money";
import { isBillableItem } from "@/lib/restaurant/bill";
import { itemDisplayName } from "@/lib/restaurant/labels";
import { loadOrder } from "@/lib/restaurant/queries";
import { paidBillNos } from "@/lib/settle/split";
import { orderDiscountSchema } from "@/lib/validation/restaurant";
import { uuid } from "@/lib/validation/common";
import { customerAddress, type SavedCompany } from "./company";
import { loadTableBillExtras, withSplitColumns } from "./load";
import { applySplitSchema, billNo } from "./split-input";
import { buildSplitPlan, toMilli, type SplitDraft } from "./split-plan";

/**
 * Server Actions of the table bill screens: save a split (by quantity, shared
 * dishes, equally), a discount on one split bill, and finding a saved company
 * for a GST bill. Each validates with Zod, checks the permission, and calls a
 * security-definer function that checks it again (RLS applies to reads).
 */

interface RpcError {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

const HINT_MESSAGES: Record<string, string> = {
  stale: "This order has just changed. Reload and split again.",
  bill_paid: "That bill has already been paid. Dishes on a paid bill stay where they are.",
  order_closed: "This order is already paid or cancelled.",
  order_pending: "Accept this order first. It is still waiting for staff.",
  bill_empty: "That bill has no dishes. Give it a dish first.",
  shared_discount: "A fixed discount is shared between the bills and part of the order is paid, so one bill cannot get its own discount now.",
};

function rpcError(error: RpcError, fallback: string): ActionError {
  const friendly = error.hint ? HINT_MESSAGES[error.hint] : undefined;
  if (friendly) return new ActionError(friendly);
  if (error.hint === "discount_over_limit" && error.message) return new ActionError(`${error.message}. Ask a manager for a bigger discount.`);
  const described = describeDbError(error);
  return new ActionError(described === "Something went wrong" ? fallback : described);
}

function refreshOrders() {
  revalidatePath("/app/orders", "layout");
}

// ── Save a split ────────────────────────────────────────────────────────────

/**
 * Save the split as drafted on the screen. The server reads the order again,
 * works out the parts with the same pure functions the screen used, and writes
 * them in one transaction. Nothing changes when the order changed meanwhile.
 */
export async function applySplitAction(input: unknown): Promise<ActionResult<{ changed: number }>> {
  return runAction(applySplitSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    const [detail, extras] = await Promise.all([loadOrder(ctx, data.order_id), loadTableBillExtras(ctx, data.order_id)]);
    if (!detail) throw new ActionError("This order was not found. Go back to the orders and open it again.");
    if (detail.order.status === "settled" || detail.order.status === "cancelled") throw new ActionError(HINT_MESSAGES.order_closed);
    if (detail.order.status === "pending") throw new ActionError(HINT_MESSAGES.order_pending);

    const draft: SplitDraft = {};
    for (const line of data.lines) {
      if (line.alloc.mode === "share") {
        const parts = line.alloc.parts ? Object.fromEntries(line.alloc.parts.map((p) => [p.bill_no, toMilli(p.quantity)])) : undefined;
        draft[line.key] = { mode: "share", bills: line.alloc.bills, offset: line.alloc.offset, ...(parts ? { parts } : {}) };
      } else {
        const byBill: Record<number, number> = {};
        for (const part of line.alloc.parts) byBill[part.bill_no] = (byBill[part.bill_no] ?? 0) + toMilli(part.quantity);
        draft[line.key] = { mode: "units", byBill };
      }
    }

    const items = withSplitColumns(detail.items, extras);
    const paid = paidBillNos(detail.bills);
    // Dishes added on another device (a waiter's handheld) while this split was open: say so
    // instead of saving a split that never showed them (they would land on bill 1 unseen).
    if (data.seen) {
      const seen = new Set(data.seen);
      const added = items.filter((i) => isBillableItem(i) && !paid.has(i.bill_no) && !seen.has(i.id));
      if (added.length > 0) {
        const what = added.map((i) => `${formatQty(i.quantity)} × ${itemDisplayName(i)}`).join(", ");
        throw new ActionError(
          `While you were splitting, ${what} ${added.length === 1 && Number(added[0].quantity) <= 1 ? "was" : "were"} added to this table. They are shown on Guest ${added[0].bill_no} now: give them to the right guest, then save again.`,
        );
      }
    }
    const plan = buildSplitPlan(items, draft, paid);
    if (!plan.ok) throw new ActionError(plan.error);
    if (plan.entries.length === 0) return { changed: 0 };

    const { data: result, error } = await ctx.supabase.rpc("apply_split_plan", { p_order_id: data.order_id, p_plan: plan.entries });
    if (error) throw rpcError(error, "Could not save the split. Please try again.");
    refreshOrders();
    return { changed: Number((result as { changed?: number } | null)?.changed ?? plan.entries.length) };
  });
}

// ── Discount on one split bill ──────────────────────────────────────────────

const setBillDiscountSchema = z.object({
  order_id: uuid,
  bill_no: billNo,
  discount: orderDiscountSchema.nullable(),
});

/** A discount on one split bill only (null removes it). The role's limit applies, as for the order discount. */
export async function setBillDiscountAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(setBillDiscountSchema, input, { perm: ["orders.take"] }, async (data, ctx) => {
    if (!ctx.can("sales.discount")) throw new ActionError("Your role cannot give discounts. Ask a manager.");
    const { error } = await ctx.supabase.rpc("set_bill_discount", {
      p_order_id: data.order_id,
      p_bill_no: data.bill_no,
      p_discount: data.discount,
    });
    if (error) throw rpcError(error, "Could not save the discount. Please try again.");
    refreshOrders();
    return undefined;
  });
}

const setBillDiscountApprovedSchema = setBillDiscountSchema.extend({ approval_id: uuid });

/**
 * A discount on one split bill above my limit, approved on the spot by a manager's PIN
 * (lib/approvals, kind discount for this order). Any cashier can then take that bill.
 */
export async function setBillDiscountApprovedAction(input: unknown): Promise<ActionResult<undefined>> {
  return runAction(setBillDiscountApprovedSchema, input, { perm: ["orders.take"] }, async (data, ctx) => {
    const { error } = await ctx.supabase.rpc("set_bill_discount_approved", {
      p_order_id: data.order_id,
      p_bill_no: data.bill_no,
      p_discount: data.discount,
      p_approval_id: data.approval_id,
    });
    if (error) {
      if (error.hint === "approval_invalid" || error.hint === "approval_used" || error.hint === "approval_expired") {
        throw new ActionError(error.message || "Ask the manager again.");
      }
      throw rpcError(error, "Could not save the discount. Please try again.");
    }
    refreshOrders();
    return undefined;
  });
}

// ── Saved companies ─────────────────────────────────────────────────────────

const findCompaniesSchema = z.object({ query: z.string().trim().min(2).max(60) });

/** Saved customers with a GSTIN whose name or GSTIN matches (up to 6), for a company bill. */
export async function findCompaniesAction(input: unknown): Promise<ActionResult<SavedCompany[]>> {
  return runAction(findCompaniesSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    if (!ctx.can(["customers.view", "customers.manage"])) return [];
    // Characters that mean something to the filter syntax are dropped; the value is quoted.
    const text = data.query.replace(/[%_,()*"\\]/g, " ").trim();
    if (text.length < 2) return [];
    const gstinLike = normaliseGstin(text);
    const byName = `name.ilike."%${text}%"`;
    const filter = /^[0-9]{2}[A-Z0-9]*$/.test(gstinLike) ? `gstin.ilike."${gstinLike}%",${byName}` : byName;
    const { data: rows, error } = await ctx.supabase
      .from("customers")
      .select("id, name, gstin, address_line1, address_line2, city, pincode")
      .eq("business_id", ctx.business.id)
      .not("gstin", "is", null)
      .or(filter)
      .order("name", { ascending: true })
      .limit(6);
    if (error) return [];
    return ((rows ?? []) as Array<{
      id: string;
      name: string;
      gstin: string;
      address_line1: string | null;
      address_line2: string | null;
      city: string | null;
      pincode: string | null;
    }>).map((r) => ({ id: r.id, name: r.name, gstin: r.gstin, address: customerAddress(r), pincode: r.pincode }));
  });
}
