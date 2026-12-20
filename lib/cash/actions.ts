"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction, type ActionResult } from "@/lib/actions";
import { APPROVAL_HINT_MESSAGES } from "@/lib/approvals/types";
import { sendSoon } from "@/lib/notifications/actions";
import { cleanCounts, type NoteCounts } from "./drawer";
import { cashMovementSchema, closeDayCountedSchema, closeShiftSchema, fixPaymentModeSchema, openShiftSchema, voidMovementSchema } from "./schema";

/**
 * The cash drawer (supabase/migrations/20261219060100_controls_cash.sql). Each action
 * validates, then calls the security-definer function as the signed-in user; the
 * function checks the permission, the outlet and the day lock itself.
 */

interface RpcError {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

/** Hints whose database message already says exactly what to do (it names the amount). */
const OWN_MESSAGE_HINTS = new Set(["expected_changed", "reason_needed", "shift_open", "day_closed", "shift_closed", "already_fixed", "invalid"]);

const HINT_MESSAGES: Record<string, string> = {
  ...APPROVAL_HINT_MESSAGES,
  already_closed: "This day has already been closed, maybe from another phone. Its report is shown now.",
};

function rpc<T>(result: { data: T; error: RpcError | null }): T {
  const e = result.error;
  if (e) {
    if (e.hint && OWN_MESSAGE_HINTS.has(e.hint) && e.message) throw new ActionError(e.message);
    throw new ActionError((e.hint && HINT_MESSAGES[e.hint]) || describeDbError(e));
  }
  return result.data;
}

function counts(v: Record<string, number> | null | undefined): NoteCounts | null {
  if (!v) return null;
  const c = cleanCounts(v as NoteCounts);
  return Object.keys(c).length > 0 ? c : null;
}

function refresh() {
  revalidatePath("/app/day-close");
}

function ensureOutlet(ctx: { outlets: Array<{ id: string }> }, outletId: string) {
  if (!ctx.outlets.some((o) => o.id === outletId)) throw new ActionError("You do not have access to this outlet.");
}

/** Start a shift with the cash counted in the drawer. */
export async function openShiftAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(openShiftSchema, input, { perm: ["day.close", "sales.create"] }, async (data, ctx) => {
    ensureOutlet(ctx, data.outlet_id);
    const id = rpc(
      await ctx.supabase.rpc("open_cash_shift", {
        p_outlet_id: data.outlet_id,
        p_float_paise: data.float_paise,
        p_denominations: counts(data.denominations),
      }),
    ) as string;
    refresh();
    return { id };
  });
}

/** Paid out / taken out / put in. Taking cash out needs the taker's PIN (approval_id) unless I can approve. */
export async function recordCashMovementAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(cashMovementSchema, input, { perm: ["day.close", "sales.create"] }, async (data, ctx) => {
    ensureOutlet(ctx, data.outlet_id);
    const id = rpc(
      await ctx.supabase.rpc("record_cash_movement", {
        p_outlet_id: data.outlet_id,
        p: {
          kind: data.kind,
          amount_paise: data.amount_paise,
          category: data.category ?? null,
          note: data.note ?? null,
          approval_id: data.approval_id ?? null,
          ...(data.rider_id ? { rider_id: data.rider_id } : {}),
        },
      }),
    ) as string;
    refresh();
    return { id };
  });
}

/** Take back a cash entry made by mistake. */
export async function voidCashMovementAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(voidMovementSchema, input, { perm: ["day.close", "sales.create"] }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("void_cash_movement", { p_movement_id: data.movement_id, p_reason: data.reason }));
    refresh();
    return null;
  });
}

/** Close my shift with the count (the next cashier starts from it). */
export async function closeShiftAction(
  input: unknown,
): Promise<ActionResult<{ expectedPaise: number; countedPaise: number; differencePaise: number }>> {
  return runAction(closeShiftSchema, input, { perm: ["day.close", "sales.create"] }, async (data, ctx) => {
    const r = rpc(
      await ctx.supabase.rpc("close_cash_shift", {
        p_shift_id: data.shift_id,
        p: {
          counted_cash_paise: data.counted_cash_paise,
          denominations: counts(data.denominations),
          variance_reason: data.variance_reason ?? null,
          expected_cash_paise: data.expected_cash_paise ?? null,
        },
      }),
    ) as { expected_cash_paise: number; counted_cash_paise: number; difference_paise: number };
    refresh();
    return {
      expectedPaise: Number(r.expected_cash_paise),
      countedPaise: Number(r.counted_cash_paise),
      differencePaise: Number(r.difference_paise),
    };
  });
}

/** "This was really UPI": move a payment to another mode (manager's PIN unless I can approve). */
export async function fixPaymentModeAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(fixPaymentModeSchema, input, { perm: ["day.close", "approvals.grant"] }, async (data, ctx) => {
    rpc(
      await ctx.supabase.rpc("correct_payment_mode", {
        p_payment_id: data.payment_id,
        p: {
          to_mode: data.to_mode,
          amount_paise: data.amount_paise ?? null,
          reason: data.reason,
          approval_id: data.approval_id ?? null,
        },
      }),
    );
    refresh();
    revalidatePath("/app/sales");
    return null;
  });
}

/**
 * Count the drawer and close the day (and the open shift): stores the note count, the
 * reason for a difference and the cash left for tomorrow, locks the day's bills, and the
 * night report and the exceptions go to the owner right after.
 */
export async function closeDayCountedAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(closeDayCountedSchema, input, { perm: "day.close" }, async (data, ctx) => {
    ensureOutlet(ctx, data.outlet_id);
    const id = rpc(
      await ctx.supabase.rpc("close_day_counted", {
        p_outlet_id: data.outlet_id,
        p_date: data.date,
        p: {
          counted_cash_paise: data.counted_cash_paise,
          denominations: counts(data.denominations),
          variance_reason: data.variance_reason ?? null,
          note: data.note ?? null,
          closing_float_paise: data.closing_float_paise ?? null,
          expected_cash_paise: data.expected_cash_paise ?? null,
        },
      }),
    ) as string;
    await sendSoon();
    refresh();
    return { id };
  });
}
