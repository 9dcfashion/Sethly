"use server";

import { revalidatePath } from "next/cache";
import { ActionError, describeDbError, runAction, type ActionResult } from "@/lib/actions";
import { z } from "zod";
import { APPROVAL_HINT_MESSAGES, type ApprovalKind } from "@/lib/approvals/types";
import {
  dayEndSchema,
  decideRequestSchema,
  heartbeatSchema,
  recordAttemptSchema,
  refusalSchema,
  remoteRequestSchema,
  requestIdSchema,
  reviewDuplicateSchema,
  reviewEventSchema,
  updateAttemptSchema,
} from "./schema";
import type { ApprovalLine, PendingRequest, RequestState, RequestStatus } from "./types";

/**
 * Wave 2 controls (supabase/migrations/20261221040000 … 040400). Every action calls a
 * security-definer function as the signed-in user; the function checks the business,
 * the outlet and who may do what.
 */

interface RpcError {
  message?: string;
  code?: string;
  details?: string | null;
  hint?: string | null;
}

/** Hints whose database message already says exactly what to do. */
const OWN_MESSAGE = new Set(["invalid", "not_allowed", "day_closed", "shift_open", "too_many"]);

function rpc<T>(result: { data: T; error: RpcError | null }): T {
  const e = result.error;
  if (e) {
    if (e.hint && OWN_MESSAGE.has(e.hint) && e.message) throw new ActionError(e.message);
    throw new ActionError((e.hint && APPROVAL_HINT_MESSAGES[e.hint]) || describeDbError(e));
  }
  return result.data;
}

function ensureOutlet(ctx: { outlets: Array<{ id: string }> }, outletId: string) {
  if (!ctx.outlets.some((o) => o.id === outletId)) throw new ActionError("You do not have access to this outlet.");
}

const num = (v: unknown): number | null => (v === null || v === undefined || v === "" ? null : Number(v));

function toLines(raw: unknown): ApprovalLine[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.map((l: { key: string; label: string; amount_paise: number | string }) => ({
    key: String(l.key),
    label: String(l.label ?? ""),
    amountPaise: Number(l.amount_paise) || 0,
  }));
}

// ── Remote approval ─────────────────────────────────────────────────────────

/** The cashier: "Ask on their phone". Returns the request id and who it went to. */
export async function requestRemoteApprovalAction(input: unknown): Promise<ActionResult<{ requestId: string; approvers: string[] }>> {
  return runAction(remoteRequestSchema, input, {}, async (data, ctx) => {
    ensureOutlet(ctx, data.outlet_id);
    const r = rpc(
      await ctx.supabase.rpc("request_remote_approval", {
        p: {
          ...data,
          lines: data.lines ?? null,
          device_key: data.device_key ?? null,
          device_label: data.device_label ?? null,
        },
      }),
    ) as { request_id: string; approvers: string[] | null };
    return { requestId: r.request_id, approvers: r.approvers ?? [] };
  });
}

/** What the cashier's screen polls every few seconds. */
export async function approvalRequestStatusAction(input: unknown): Promise<ActionResult<RequestState>> {
  return runAction(requestIdSchema, input, {}, async (data, ctx) => {
    const r = rpc(await ctx.supabase.rpc("approval_request_status", { p_request_id: data.request_id })) as {
      status: RequestStatus;
      decided_by_name: string | null;
      decision_note: string | null;
      approval: { id: string; approver_name: string | null; percent: number | string | null; amount_paise: number | string | null; lines: unknown } | null;
    };
    const lines = r.approval ? toLines(r.approval.lines) : null;
    return {
      status: r.status,
      decidedByName: r.decided_by_name,
      note: r.decision_note,
      approval: r.approval
        ? {
            id: r.approval.id,
            approverName: r.approval.approver_name ?? "Owner",
            percent: num(r.approval.percent),
            amountPaise: num(r.approval.amount_paise),
            lineKeys: lines ? lines.map((l) => l.key) : null,
          }
        : null,
    };
  });
}

/** The cashier stops waiting. */
export async function cancelApprovalRequestAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(requestIdSchema, input, {}, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("cancel_approval_request", { p_request_id: data.request_id }));
    return null;
  });
}

/** The approver's inbox. */
export async function pendingRequestsAction(): Promise<ActionResult<PendingRequest[]>> {
  return runAction(z.object({}), {}, { perm: "approvals.grant" }, async (_data, ctx) => {
    const rows = rpc(await ctx.supabase.rpc("pending_approval_requests", { p_business_id: ctx.business.id })) as Array<Record<string, unknown>> | null;
    return (rows ?? []).map((r) => ({
      id: String(r.id),
      kind: r.kind as ApprovalKind,
      outletName: (r.outlet_name as string | null) ?? null,
      requestedByName: (r.requested_by_name as string | null) ?? null,
      percent: num(r.percent),
      amountPaise: num(r.amount_paise),
      reason: (r.reason as string | null) ?? null,
      summary: (r.summary as string | null) ?? null,
      documentType: (r.document_type as string | null) ?? null,
      documentId: (r.document_id as string | null) ?? null,
      documentLabel: (r.document_label as string | null) ?? null,
      lines: toLines(r.lines),
      deviceLabel: (r.device_label as string | null) ?? null,
      createdAt: String(r.created_at),
      expiresAt: String(r.expires_at),
      can: !!r.can,
      maxDiscountPercent: Number(r.max_discount_percent) || 0,
    }));
  });
}

/** The owner / manager answers: approve (a lower %, some lines) or say no. */
export async function decideRequestAction(input: unknown): Promise<ActionResult<{ status: "approved" | "denied"; amountPaise: number | null }>> {
  return runAction(decideRequestSchema, input, { perm: "approvals.grant" }, async (data, ctx) => {
    const r = rpc(
      await ctx.supabase.rpc("decide_approval_request", {
        p_request_id: data.request_id,
        p_approve: data.approve,
        p: { percent: data.percent ?? null, lines: data.lines ?? null, note: data.note ?? null },
      }),
    ) as { status: "approved" | "denied"; amount_paise?: number | string | null };
    revalidatePath("/app/approvals");
    return { status: r.status, amountPaise: num(r.amount_paise) };
  });
}

/** The approvals bell: "I am on this device" + what waits for me. */
export async function approvalsHeartbeatAction(input: unknown): Promise<ActionResult<{ pending: number; alerts: number }>> {
  return runAction(heartbeatSchema, input, {}, async (data, ctx) => {
    const outlet = data.outlet_id && ctx.outlets.some((o) => o.id === data.outlet_id) ? data.outlet_id : null;
    const r = rpc(
      await ctx.supabase.rpc("approvals_heartbeat", {
        p_business_id: ctx.business.id,
        p_device_key: data.device_key ?? null,
        p_device_label: data.device_label ?? null,
        p_outlet_id: outlet,
      }),
    ) as { pending: number | string; alerts: number | string };
    return { pending: Number(r.pending) || 0, alerts: Number(r.alerts) || 0 };
  });
}

// ── Refused attempts and the "needs attention" list ─────────────────────────

/** A refused attempt (the cashier closed "needs manager", opened a page their role cannot use …). Never fails loudly. */
export async function logRefusalAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(refusalSchema, input, {}, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) return null;
    const { error } = await ctx.supabase.rpc("log_control_event", {
      p: { ...data, detail: data.detail ?? {} },
    });
    if (error) console.error("[controls] refusal not logged", error.message);
    return null;
  });
}

export async function reviewEventAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(reviewEventSchema, input, { perm: ["approvals.grant", "day.close"] }, async (data, ctx) => {
    rpc(await ctx.supabase.rpc("review_control_event", { p_event_id: data.event_id, p_detail: data.note ? { note: data.note } : null }));
    revalidatePath("/app/day-close");
    revalidatePath("/app/approvals");
    return null;
  });
}

export async function reviewDuplicateAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(reviewDuplicateSchema, input, { perm: ["approvals.grant", "day.close"] }, async (data, ctx) => {
    ensureOutlet(ctx, data.outlet_id);
    rpc(await ctx.supabase.rpc("review_duplicate_pair", { p_outlet_id: data.outlet_id, p_a: data.a, p_b: data.b }));
    revalidatePath("/app/day-close");
    return null;
  });
}

// ── Payment attempts ────────────────────────────────────────────────────────

/** "Waiting for UPI / card" at the counter, or a payment that came in for a bill already paid. */
export async function recordAttemptAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(recordAttemptSchema, input, { perm: ["sales.create", "day.close"] }, async (data, ctx) => {
    ensureOutlet(ctx, data.outlet_id);
    const id = rpc(await ctx.supabase.rpc("record_payment_attempt", { p: data })) as string;
    if (data.status === "late_success") revalidatePath("/app/day-close");
    return { id };
  });
}

/** Received / did not come / came in late / given back / kept / checked. */
export async function updateAttemptAction(input: unknown): Promise<ActionResult<{ status: string }>> {
  return runAction(updateAttemptSchema, input, { perm: ["sales.create", "day.close"] }, async (data, ctx) => {
    const r = rpc(
      await ctx.supabase.rpc("update_payment_attempt", {
        p_attempt_id: data.attempt_id,
        p_status: data.status,
        p: {
          refund_mode: data.refund_mode ?? null,
          refund_reference: data.refund_reference ?? null,
          reference: data.reference ?? null,
          note: data.note ?? null,
        },
      }),
    ) as { status: string };
    revalidatePath("/app/day-close");
    return { status: r.status };
  });
}

// ── Business day ────────────────────────────────────────────────────────────

/** "The day ends at 5:00 am" for an outlet open past midnight. */
export async function setDayEndAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(dayEndSchema, input, { perm: "settings.manage" }, async (data, ctx) => {
    ensureOutlet(ctx, data.outlet_id);
    rpc(await ctx.supabase.rpc("set_outlet_day_end", { p_outlet_id: data.outlet_id, p_day_ends_at: data.day_ends_at }));
    revalidatePath("/app/day-close");
    return null;
  });
}
