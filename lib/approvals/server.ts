import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";

/**
 * Server helpers for features that consume an approval in TypeScript before calling
 * their RPC. The database re-checks every approval (`use_approval()` and the
 * `*_approved` wrappers), so these only decide what to offer or which RPC to call.
 */

export interface OrderDiscountApproval {
  id: string;
  percent: number | null;
  amountPaise: number | null;
  approverName: string | null;
}

type OrderDiscount = { kind: "percent"; percent: number } | { kind: "amount"; paise: number } | null;

/** True when the approval covers the order's discount as it is now. */
export function approvalCoversDiscount(approval: Pick<OrderDiscountApproval, "percent" | "amountPaise">, discount: OrderDiscount): boolean {
  if (!discount) return true;
  if (discount.kind === "percent") return approval.percent !== null && discount.percent <= approval.percent;
  return approval.amountPaise !== null && discount.paise <= approval.amountPaise;
}

/**
 * The manager's approval for a running order's discount, when there is one that still
 * covers it: any cashier may then take payment for that order's bills (the posting
 * goes through `post_sales_invoice_approved`). Read with the service role because the
 * cashier settling may not be the one who asked. `billDiscounts`: discounts of split
 * bills (lib/table-bills) the approval must cover too.
 */
export async function findOrderDiscountApproval(
  ctx: Pick<AppContext, "business">,
  order: { id: string; discount: OrderDiscount },
  billDiscounts: ReadonlyArray<OrderDiscount | undefined> = [],
): Promise<OrderDiscountApproval | null> {
  const wanted = [order.discount, ...billDiscounts].filter((d): d is NonNullable<OrderDiscount> => !!d);
  if (wanted.length === 0) return null;
  let admin: ReturnType<typeof createAdminClient>;
  try {
    admin = createAdminClient();
  } catch {
    return null;
  }
  const { data, error } = await admin
    .from("manager_approvals")
    .select("id, percent, amount_paise, approved_by, used_at")
    .eq("business_id", ctx.business.id)
    .eq("kind", "discount")
    .eq("document_type", "order")
    .eq("document_id", order.id)
    .not("used_at", "is", null)
    .order("created_at", { ascending: false })
    .limit(5);
  if (error || !data) return null;
  for (const row of data as Array<{ id: string; percent: number | string | null; amount_paise: number | string | null; approved_by: string | null }>) {
    const approval = {
      id: row.id,
      percent: row.percent === null ? null : Number(row.percent),
      amountPaise: row.amount_paise === null ? null : Number(row.amount_paise),
      approverName: null,
    };
    if (wanted.every((d) => approvalCoversDiscount(approval, d))) return approval;
  }
  return null;
}
