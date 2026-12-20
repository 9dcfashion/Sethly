"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction, type ActionResult } from "@/lib/actions";
import { createAdminClient } from "@/lib/supabase/admin";
import { hashPin, verifyPin } from "./pin";
import {
  cancelBillApprovedSchema,
  cancelOrderApprovedSchema,
  compItemApprovedSchema,
  controlSettingsSchema,
  grantApprovalSchema,
  listApproversSchema,
  newPinSchema,
  orderDiscountApprovedSchema,
  setStaffPinSchema,
  voidItemApprovedSchema,
} from "./schema";
import { APPROVAL_HINT_MESSAGES, grantErrorMessage, type ApprovalKind, type ApproverOption, type GrantedApproval } from "./types";

interface RpcError {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

/** Like `unwrap`, with the approval hints in plain words. */
function rpcResult<T>(result: { data: T; error: RpcError | null }): T {
  if (result.error) {
    const friendly = result.error.hint ? APPROVAL_HINT_MESSAGES[result.error.hint] : undefined;
    throw new ActionError(friendly ?? describeDbError(result.error));
  }
  return result.data;
}

/** People who can approve at this outlet (the "Ask manager" list). */
export async function listApproversAction(input: unknown): Promise<ActionResult<ApproverOption[]>> {
  return runAction(listApproversSchema, input, {}, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to this outlet.");
    const rows = rpcResult(
      await ctx.supabase.rpc("approvers_for", { p_outlet_id: data.outlet_id, p_kind: data.kind, p_percent: data.percent ?? null }),
    ) as Array<{ user_id: string; name: string; role_name: string; has_pin: boolean; can: boolean; max_discount_percent: number; online?: boolean }> | null;
    return (rows ?? []).map((r) => ({
      userId: r.user_id,
      name: r.name,
      roleName: r.role_name,
      hasPin: r.has_pin,
      can: r.can,
      maxDiscountPercent: Number(r.max_discount_percent) || 0,
      online: !!r.online,
    }));
  });
}

/**
 * The manager typed their PIN on this device. The hash is checked here (never sent to
 * the browser); the database counts wrong tries (5 → locked 15 minutes) and records the
 * approval with both names. Returns the approval to pass to the action that needs it.
 */
export async function grantApprovalAction(input: unknown): Promise<ActionResult<GrantedApproval>> {
  return runAction(grantApprovalSchema, input, {}, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to this outlet.");
    if (data.approver_id === ctx.user.id) throw new ActionError("Someone else has to approve this.");
    const admin = createAdminClient();

    const pinRow = await admin.rpc("staff_pin_for_check", { p_business_id: ctx.business.id, p_user_id: data.approver_id });
    if (pinRow.error) throw new ActionError("Could not check the PIN. Please try again.");
    const stored = pinRow.data as { pin_hash: string; locked: boolean; locked_until: string | null } | null;
    // A locked PIN is not even compared: the database answers "locked".
    const pinOk = !!stored && !stored.locked && (await verifyPin(data.pin, stored.pin_hash));

    const result = await admin.rpc("grant_manager_approval", {
      p_actor: ctx.user.id,
      p: {
        business_id: ctx.business.id,
        outlet_id: data.outlet_id,
        approver_id: data.approver_id,
        kind: data.kind,
        percent: data.percent ?? null,
        amount_paise: data.amount_paise ?? null,
        reason: data.reason ?? null,
        document_type: data.document_type ?? null,
        document_id: data.document_id ?? null,
        document_ref: data.document_ref ?? null,
        document_label: data.document_label ?? null,
        device_key: data.device_key ?? null,
        device_label: data.device_label ?? null,
        lines: data.lines ?? null,
      },
      p_pin_ok: pinOk,
    });
    const r = rpcResult(result) as {
      ok: boolean;
      error?: string;
      attempts_left?: number;
      locked_until?: string;
      approval_id?: string;
      approver_name?: string;
      percent?: number | null;
      amount_paise?: number | null;
      flags?: string[] | null;
    } | null;
    if (!r?.ok || !r.approval_id) {
      throw new ActionError(grantErrorMessage(r?.error ?? "", { attemptsLeft: r?.attempts_left ?? null, lockedUntil: r?.locked_until ?? null }));
    }
    return {
      id: r.approval_id,
      approverName: r.approver_name ?? "Manager",
      kind: data.kind as ApprovalKind,
      percent: r.percent === null || r.percent === undefined ? null : Number(r.percent),
      amountPaise: r.amount_paise === null || r.amount_paise === undefined ? null : Number(r.amount_paise),
      lineKeys: null,
      flags: r.flags ?? [],
      via: "pin",
    };
  });
}

/** Set (or change) my own approval PIN. */
export async function setMyPinAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(newPinSchema, input, { perm: "approvals.grant" }, async (data, ctx) => {
    const admin = createAdminClient();
    rpcResult(
      await admin.rpc("set_staff_pin", {
        p_actor: ctx.user.id,
        p_business_id: ctx.business.id,
        p_user_id: ctx.user.id,
        p_pin_hash: await hashPin(data.pin),
      }),
    );
    revalidatePath("/app/approvals");
    return null;
  });
}

/** The owner sets a manager's PIN (they can change it later themselves). Also unlocks it. */
export async function setStaffPinAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(setStaffPinSchema, input, { perm: "staff.manage" }, async (data, ctx) => {
    const admin = createAdminClient();
    rpcResult(
      await admin.rpc("set_staff_pin", {
        p_actor: ctx.user.id,
        p_business_id: ctx.business.id,
        p_user_id: data.user_id,
        p_pin_hash: await hashPin(data.pin),
      }),
    );
    revalidatePath("/app/staff");
    return null;
  });
}

/** Free reprints, the cash difference that needs a reason, the closed-day lock. */
export async function saveControlSettingsAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(controlSettingsSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    const row = {
      business_id: ctx.business.id,
      free_reprints: data.free_reprints,
      variance_reason_paise: Math.round(data.variance_reason_rupees * 100),
      lock_closed_days: data.lock_closed_days,
      ...(data.offline_backdate_hours === undefined ? {} : { offline_backdate_hours: data.offline_backdate_hours }),
      updated_by: ctx.user.id,
    };
    rpcResult(await ctx.supabase.from("control_settings").upsert(row, { onConflict: "business_id" }));
    revalidatePath("/app/approvals");
    revalidatePath("/app/day-close");
    return null;
  });
}

// ── Actions that go through with an approval ────────────────────────────────

function refreshOrders() {
  revalidatePath("/app/orders", "layout");
  revalidatePath("/app/kitchen");
  revalidatePath("/app/pickup");
}

/**
 * Cancel a dish after the KOT, approved by a manager's PIN. With a quantity only that
 * many are cancelled ("1 of 2 cappuccinos"): the rest stays on the order. Returns the
 * cancelled line (for the kitchen's cancel slip).
 */
export async function voidOrderItemApprovedAction(input: unknown): Promise<ActionResult<{ void_item_id: string }>> {
  return runAction(voidItemApprovedSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    let voidItemId = data.item_id;
    if (data.quantity) {
      const result = rpcResult(
        await ctx.supabase.rpc("void_order_item_part_approved", {
          p_item_id: data.item_id,
          p_quantity: Number(data.quantity),
          p_reason: data.reason,
          p_approval_id: data.approval_id,
        }),
      ) as { void_item_id?: string } | null;
      if (result?.void_item_id) voidItemId = result.void_item_id;
    } else {
      rpcResult(
        await ctx.supabase.rpc("void_order_item_approved", { p_item_id: data.item_id, p_reason: data.reason, p_approval_id: data.approval_id }),
      );
    }
    refreshOrders();
    return { void_item_id: voidItemId };
  });
}

/** Give a dish free, approved by a manager's PIN. */
export async function compOrderItemApprovedAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(compItemApprovedSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpcResult(
      await ctx.supabase.rpc("comp_order_item_approved", {
        p_item_id: data.item_id,
        p_comp: data.comp,
        p_reason: data.reason,
        p_approval_id: data.approval_id,
      }),
    );
    refreshOrders();
    return null;
  });
}

/** Cancel an order after food went to the kitchen, approved by a manager's PIN. */
export async function cancelOrderApprovedAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(cancelOrderApprovedSchema, input, { perm: "orders.take" }, async (data, ctx) => {
    rpcResult(
      await ctx.supabase.rpc("cancel_order_approved", { p_order_id: data.order_id, p_reason: data.reason, p_approval_id: data.approval_id }),
    );
    refreshOrders();
    return null;
  });
}

/** Cancel a bill (no cancel permission, or its day is closed), approved by a manager's PIN. */
export async function cancelInvoiceApprovedAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(cancelBillApprovedSchema, input, {}, async (data, ctx) => {
    rpcResult(
      await ctx.supabase.rpc("cancel_sales_invoice_approved", {
        p_invoice_id: data.invoice_id,
        p_reason: data.reason,
        p_approval_id: data.approval_id,
      }),
    );
    revalidatePath("/app/sales");
    revalidatePath(`/app/sales/${data.invoice_id}`);
    revalidatePath("/app/day-close");
    return null;
  });
}

/** A discount on a running order above my limit, approved by a manager's PIN (covers its bills too). */
export async function updateOrderDiscountApprovedAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(orderDiscountApprovedSchema, input, {}, async (data, ctx) => {
    rpcResult(
      await ctx.supabase.rpc("update_order_approved", {
        p_order_id: data.order_id,
        p: { discount: data.discount },
        p_approval_id: data.approval_id,
      }),
    );
    refreshOrders();
    return null;
  });
}
