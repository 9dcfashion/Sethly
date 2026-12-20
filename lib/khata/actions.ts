"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { isoDate, mobileOptional, mobileRequired, optionalText, requiredText, uuid } from "@/lib/validation/common";
import { findCustomerIdByPhone, loadKhataSummary } from "./queries";
import { RECEIPT_MODES, type BillMoveNotice, type KhataStatus, type KhataSummary, type ReceivePaymentResult } from "./types";

const MAX_PAISE = 100_000_000_000;
const paise = (label: string) =>
  z
    .number({ error: `${label} must be a number` })
    .int(`${label} must be in whole paise`)
    .positive(`${label} must be more than zero`)
    .max(MAX_PAISE, `${label} is too large`);

function refreshCustomer(customerId: string) {
  revalidatePath(`/app/customers/${customerId}`);
  revalidatePath("/app/customers");
  revalidatePath("/app/khata");
}

// ── Receive payment ─────────────────────────────────────────────────────────

const receiveSchema = z.object({
  customer_id: uuid,
  outlet_id: uuid,
  amount_paise: paise("Amount"),
  mode: z.enum(RECEIPT_MODES, { error: "Choose how the money was paid" }),
  receipt_date: isoDate.optional(),
  reference: optionalText(100),
  payer_name: optionalText(100),
  note: optionalText(300),
  client_uuid: uuid,
  picks: z
    .array(
      z.object({
        kind: z.enum(["invoice", "opening", "debit"]),
        id: uuid,
        amount_paise: paise("Amount").optional(),
      }),
    )
    .max(200)
    .optional(),
  /** A cheque: shown on the khata but counted only when it clears. */
  cheque_pending: z.boolean().optional(),
  /** After the payer's own oldest, settle the bills of the payer's group (head office paying for a branch). */
  group: z.boolean().optional(),
});

/**
 * Money received against the customer's khata. Settles the picked bills first,
 * then the oldest; what is left stays as an advance. Safe to retry (client_uuid).
 */
export async function receivePaymentAction(input: unknown): Promise<ActionResult<ReceivePaymentResult>> {
  return runAction(receiveSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to this outlet");
    const result = unwrap(await ctx.supabase.rpc("receive_customer_payment", { p: data })) as {
      receipt_id: string;
      receipt_number: string;
      duplicate: boolean;
      unapplied_paise: number;
      balance_after_paise: number;
      cheque_pending?: boolean;
    } | null;
    if (!result) throw new ActionError("The payment could not be saved. Please try again.");
    refreshCustomer(data.customer_id);
    return {
      receiptId: result.receipt_id,
      receiptNumber: result.receipt_number,
      duplicate: result.duplicate,
      advancePaise: Number(result.unapplied_paise),
      balanceAfterPaise: Number(result.balance_after_paise),
      chequePending: !!result.cheque_pending,
    };
  });
}

/** Fresh summary for a dialog opened from a list (POS, customers list, who owes me). */
export async function khataSummaryAction(customerId: unknown): Promise<ActionResult<KhataSummary>> {
  return runAction(uuid, customerId, { perm: ["customers.view", "sales.create"] }, async (id, ctx) => {
    const summary = await loadKhataSummary(ctx, id);
    if (!summary) throw new ActionError("Customer not found");
    return summary;
  });
}

// ── Opening balance, corrections, credit limit ──────────────────────────────

const openingSchema = z.object({
  customer_id: uuid,
  amount_paise: paise("Opening balance"),
  date: isoDate,
  note: optionalText(300),
});

export async function setOpeningBalanceAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(openingSchema, input, { perm: "khata.manage" }, async (data, ctx) => {
    unwrap(
      await ctx.supabase.rpc("set_khata_opening_balance", {
        p_customer_id: data.customer_id,
        p_amount_paise: data.amount_paise,
        p_date: data.date,
        p_note: data.note,
      }),
    );
    refreshCustomer(data.customer_id);
    return null;
  });
}

const adjustmentSchema = z.object({
  customer_id: uuid,
  direction: z.enum(["debit", "credit"]),
  amount_paise: paise("Amount"),
  date: isoDate,
  note: requiredText("Reason", 300).refine((v) => v.length >= 3, "Write a reason for the correction"),
});

export async function addAdjustmentAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(adjustmentSchema, input, { perm: "khata.manage" }, async (data, ctx) => {
    unwrap(
      await ctx.supabase.rpc("add_khata_adjustment", {
        p_customer_id: data.customer_id,
        p_direction: data.direction,
        p_amount_paise: data.amount_paise,
        p_date: data.date,
        p_note: data.note,
      }),
    );
    refreshCustomer(data.customer_id);
    return null;
  });
}

const limitSchema = z.object({
  customer_id: uuid,
  limit_paise: z.number().int().min(0, "Enter zero or more").max(MAX_PAISE, "Too large").nullable(),
});

export async function setCreditLimitAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(limitSchema, input, { perm: "khata.manage" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("set_khata_credit_limit", { p_customer_id: data.customer_id, p_limit_paise: data.limit_paise }));
    refreshCustomer(data.customer_id);
    return null;
  });
}

export async function setBlockOverLimitAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(z.object({ block: z.boolean() }), input, { perm: "settings.manage" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("set_khata_block_over_limit", { p_business_id: ctx.business.id, p_block: data.block }));
    revalidatePath("/app/khata");
    return null;
  });
}

// ── Linked payers ───────────────────────────────────────────────────────────

const payerSchema = z.object({ customer_id: uuid, name: requiredText("Name", 100), phone: mobileRequired });

export async function addLinkedPayerAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(payerSchema, input, { perm: "customers.manage" }, async (data, ctx) => {
    const { data: row, error } = await ctx.supabase
      .from("customer_linked_payers")
      .insert({ business_id: ctx.business.id, customer_id: data.customer_id, name: data.name, phone: data.phone, created_by: ctx.user.id })
      .select("id")
      .single();
    if (error) {
      if (error.code === "23505") throw new ActionError("This number is already linked to a khata", { phone: ["Already linked to a khata"] });
      if (/already the number of customer/.test(error.message ?? "")) throw new ActionError(error.message, { phone: [error.message] });
      throw new ActionError(unwrapMessage(error));
    }
    refreshCustomer(data.customer_id);
    return { id: (row as { id: string }).id };
  });
}

function unwrapMessage(error: { message?: string; code?: string }): string {
  try {
    unwrap({ data: null, error });
  } catch (e) {
    if (e instanceof ActionError) return e.message;
  }
  return "Something went wrong";
}

export async function removeLinkedPayerAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(z.object({ id: uuid, customer_id: uuid }), input, { perm: "customers.manage" }, async (data, ctx) => {
    const result = await ctx.supabase
      .from("customer_linked_payers")
      .delete()
      .eq("id", data.id)
      .eq("customer_id", data.customer_id)
      .eq("business_id", ctx.business.id)
      .select("id");
    const rows = unwrap(result) as { id: string }[] | null;
    if (!rows?.length) throw new ActionError("Number not found");
    refreshCustomer(data.customer_id);
    return null;
  });
}

// ── Statement link ──────────────────────────────────────────────────────────

/** The customer's public statement link token (made on first share). The client adds its origin. */
export async function khataShareTokenAction(customerId: unknown): Promise<ActionResult<{ token: string }>> {
  return runAction(uuid, customerId, { perm: "customers.view" }, async (id, ctx) => {
    const token = unwrap(await ctx.supabase.rpc("khata_share_token", { p_customer_id: id })) as string | null;
    if (!token) throw new ActionError("The link could not be made");
    return { token };
  });
}

export async function revokeKhataShareAction(customerId: unknown): Promise<ActionResult<null>> {
  return runAction(uuid, customerId, { perm: "customers.manage" }, async (id, ctx) => {
    unwrap(await ctx.supabase.rpc("khata_revoke_share_token", { p_customer_id: id }));
    refreshCustomer(id);
    return null;
  });
}

// ── Billing: balance and limit of the customer on the bill ──────────────────

const statusSchema = z
  .object({ customer_id: uuid.nullish(), phone: mobileOptional })
  .refine((v) => !!v.customer_id || !!v.phone, "Pick a customer");

/**
 * What the POS / table settle shows when the bill goes on khata. The customer
 * comes from the bill, or from a mobile number (own or linked payer). Null when
 * that number has no khata yet.
 */
export async function khataStatusAction(input: unknown): Promise<ActionResult<KhataStatus | null>> {
  return runAction(statusSchema, input, { perm: ["customers.view", "sales.create"] }, async (data, ctx) => {
    const customerId = data.customer_id ?? (data.phone ? await findCustomerIdByPhone(ctx, data.phone) : null);
    if (!customerId) return null;
    const summary = await loadKhataSummary(ctx, customerId);
    if (!summary) return null;
    return {
      customerId,
      name: summary.name,
      balancePaise: Number(summary.balance_paise),
      advancePaise: Number(summary.advance_paise),
      limitPaise: summary.credit_limit_paise === null ? null : Number(summary.credit_limit_paise),
      blockOverLimit: summary.block_over_limit,
      canOverride: ctx.can("khata.manage"),
      outletId: ctx.outlet?.id ?? null,
      shopName: ctx.business.trade_name || ctx.business.legal_name,
    };
  });
}

// ── Wave 2: cheques ─────────────────────────────────────────────────────────

const clearSchema = z.object({ receipt_id: uuid, customer_id: uuid, cleared_on: isoDate.optional() });

/** The cheque cleared: it settles the bills now (oldest first, or the ones picked when it came). */
export async function clearChequeAction(input: unknown): Promise<ActionResult<{ balanceAfterPaise: number; advancePaise: number }>> {
  return runAction(clearSchema, input, { perm: "khata.manage" }, async (data, ctx) => {
    const r = unwrap(await ctx.supabase.rpc("clear_khata_cheque", { p_receipt_id: data.receipt_id, p_cleared_on: data.cleared_on ?? null })) as {
      balance_after_paise: number;
      advance_paise: number;
    };
    refreshCustomer(data.customer_id);
    return { balanceAfterPaise: Number(r.balance_after_paise), advancePaise: Number(r.advance_paise) };
  });
}

const bounceSchema = z.object({
  receipt_id: uuid,
  customer_id: uuid,
  bounced_on: isoDate.optional(),
  charge_paise: z.number().int().min(0, "Enter zero or more").max(10_000_000, "Too large").default(0),
  note: optionalText(300),
});

export interface BounceResult {
  balanceAfterPaise: number;
  wasCounted: boolean;
  reopened: Array<{ label: string; amountPaise: number }>;
}

/** The cheque came back unpaid: what it had settled is due again (old dates kept), plus an optional charge (no GST). */
export async function bounceChequeAction(input: unknown): Promise<ActionResult<BounceResult>> {
  return runAction(bounceSchema, input, { perm: "khata.manage" }, async (data, ctx) => {
    const r = unwrap(
      await ctx.supabase.rpc("bounce_khata_cheque", {
        p_receipt_id: data.receipt_id,
        p: { bounced_on: data.bounced_on ?? null, charge_paise: data.charge_paise, note: data.note },
      }),
    ) as { balance_after_paise: number; was_counted: boolean; reopened: Array<{ label: string; amount_paise: number }> };
    refreshCustomer(data.customer_id);
    return {
      balanceAfterPaise: Number(r.balance_after_paise),
      wasCounted: !!r.was_counted,
      reopened: (r.reopened ?? []).map((x) => ({ label: x.label, amountPaise: Number(x.amount_paise) })),
    };
  });
}

// ── Wave 2: money not matched yet ───────────────────────────────────────────

const parkSchema = z.object({
  outlet_id: uuid,
  amount_paise: paise("Amount"),
  mode: z.enum(["upi", "bank_transfer", "cash", "card", "cheque"]).default("upi"),
  received_on: isoDate.optional(),
  payer_name: optionalText(100),
  reference: optionalText(100),
  note: optionalText(300),
  client_uuid: uuid,
});

/** Money came in with no name (UPI "ROHIT S"): keep it here until someone knows whose it is. */
export async function parkUnmatchedAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(parkSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    if (!ctx.outlets.some((o) => o.id === data.outlet_id)) throw new ActionError("You do not have access to this outlet");
    const r = unwrap(await ctx.supabase.rpc("park_unmatched_receipt", { p: data })) as { id: string };
    revalidatePath("/app/khata");
    return { id: r.id };
  });
}

const matchSchema = z.object({
  id: uuid,
  customer_id: uuid,
  client_uuid: uuid,
  group: z.boolean().optional(),
});

/** It was Rohit's: the money goes on that khata (dated the day it came), oldest bills first. */
export async function matchUnmatchedAction(input: unknown): Promise<ActionResult<ReceivePaymentResult>> {
  return runAction(matchSchema, input, { perm: "sales.create" }, async (data, ctx) => {
    const r = unwrap(
      await ctx.supabase.rpc("match_unmatched_receipt", {
        p_id: data.id,
        p: { customer_id: data.customer_id, client_uuid: data.client_uuid, group: data.group ?? false },
      }),
    ) as { receipt_id: string; receipt_number: string; duplicate: boolean; unapplied_paise: number; balance_after_paise: number };
    refreshCustomer(data.customer_id);
    return {
      receiptId: r.receipt_id,
      receiptNumber: r.receipt_number,
      duplicate: r.duplicate,
      advancePaise: Number(r.unapplied_paise),
      balanceAfterPaise: Number(r.balance_after_paise),
    };
  });
}

/** Not our customer's money (sent back, or a test credit). */
export async function closeUnmatchedAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(
    z.object({ id: uuid, note: requiredText("What happened", 300).refine((v) => v.length >= 3, "Say what happened to this money") }),
    input,
    { perm: "khata.manage" },
    async (data, ctx) => {
      unwrap(await ctx.supabase.rpc("close_unmatched_receipt", { p_id: data.id, p_note: data.note }));
      revalidatePath("/app/khata");
      return null;
    },
  );
}

const customerSearchSchema = z.object({ q: z.string().trim().min(1).max(60) });

/** Customers by name, phone or GSTIN, for matching money or making a group. */
export async function searchKhataCustomersAction(
  input: unknown,
): Promise<ActionResult<Array<{ id: string; name: string; phone: string | null; gstin: string | null }>>> {
  return runAction(customerSearchSchema, input, { perm: ["customers.view", "sales.create"] }, async ({ q }, ctx) => {
    const term = q.replace(/[%_,()]/g, " ").trim();
    const digits = term.replace(/\D/g, "");
    const filters = [`name.ilike.%${term}%`, `gstin.ilike.%${term.toUpperCase()}%`];
    if (digits.length >= 3) filters.push(`phone.ilike.%${digits.slice(-10)}%`);
    const { data, error } = await ctx.supabase
      .from("customers")
      .select("id, name, phone, gstin")
      .eq("business_id", ctx.business.id)
      .or(filters.join(","))
      .order("name")
      .limit(10);
    if (error) throw new ActionError("Could not search customers. Check your connection.");
    return (data ?? []) as Array<{ id: string; name: string; phone: string | null; gstin: string | null }>;
  });
}

// ── Wave 2: customer groups ─────────────────────────────────────────────────

const groupSchema = z.object({
  id: uuid.optional(),
  name: requiredText("Group name", 100),
  head_customer_id: uuid,
  member_ids: z.array(uuid).max(50).default([]),
});

/** Head office + branches: one payment can settle the group's bills; one statement for the group. */
export async function saveGroupAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(groupSchema, input, { perm: "customers.manage" }, async (data, ctx) => {
    const id = unwrap(await ctx.supabase.rpc("save_customer_group", { p: data })) as string;
    for (const c of new Set([data.head_customer_id, ...data.member_ids])) revalidatePath(`/app/customers/${c}`);
    revalidatePath("/app/khata");
    return { id };
  });
}

export async function deleteGroupAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(z.object({ id: uuid, customer_id: uuid }), input, { perm: "customers.manage" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("delete_customer_group", { p_group_id: data.id }));
    refreshCustomer(data.customer_id);
    return null;
  });
}

/** An advance held by one member settles the group's unpaid bills. Returns how much was used. */
export async function applyGroupAdvanceAction(input: unknown): Promise<ActionResult<{ usedPaise: number }>> {
  return runAction(z.object({ group_id: uuid, customer_id: uuid }), input, { perm: "sales.create" }, async (data, ctx) => {
    const used = unwrap(await ctx.supabase.rpc("khata_apply_group_advance", { p_group_id: data.group_id })) as number;
    refreshCustomer(data.customer_id);
    return { usedPaise: Number(used) };
  });
}

// ── Wave 2: disputes ────────────────────────────────────────────────────────

const disputeSchema = z.object({
  customer_id: uuid,
  kind: z.enum(["invoice", "opening", "debit"]),
  id: uuid,
  amount_paise: paise("Amount").optional(),
  reason: requiredText("Reason", 300).refine((v) => v.length >= 3, "Write what the dispute is about"),
});

/** The customer disputes part of a bill (late delivery, short supply): it stays open, out of reminders. */
export async function openDisputeAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(disputeSchema, input, { perm: "khata.manage" }, async (data, ctx) => {
    const id = unwrap(await ctx.supabase.rpc("open_khata_dispute", { p: data })) as string;
    refreshCustomer(data.customer_id);
    return { id };
  });
}

export async function resolveDisputeAction(input: unknown): Promise<ActionResult<null>> {
  return runAction(z.object({ id: uuid, customer_id: uuid, resolution: optionalText(300) }), input, { perm: "khata.manage" }, async (data, ctx) => {
    unwrap(await ctx.supabase.rpc("resolve_khata_dispute", { p_id: data.id, p_resolution: data.resolution }));
    refreshCustomer(data.customer_id);
    return null;
  });
}

// ── Wave 2: a bill moved to another customer (seam for the corrections work) ─

/**
 * Record that `from_invoice_id` (cancelled) was reissued as `to_invoice_id` to
 * another customer. Safe to call twice. Alternatively put
 * meta.replaces_invoice_id (and meta.move_reason) on the new bill.
 */
export async function noteBillMovedAction(input: unknown): Promise<ActionResult<{ id: string }>> {
  return runAction(
    z.object({ from_invoice_id: uuid, to_invoice_id: uuid, reason: optionalText(300) }),
    input,
    { perm: "sales.cancel" },
    async (data, ctx) => {
      const id = unwrap(
        await ctx.supabase.rpc("khata_note_bill_moved", { p_from_invoice: data.from_invoice_id, p_to_invoice: data.to_invoice_id, p_reason: data.reason }),
      ) as string;
      revalidatePath("/app/khata");
      return { id };
    },
  );
}

/** Facts for the corrected statement to the customer a bill was posted to by mistake (billMovedMessage). */
export async function billMoveNoticeAction(invoiceId: unknown): Promise<ActionResult<BillMoveNotice>> {
  return runAction(uuid, invoiceId, { perm: "customers.view" }, async (id, ctx) => {
    const r = unwrap(await ctx.supabase.rpc("khata_bill_move_notice", { p_from_invoice: id })) as BillMoveNotice | null;
    if (!r) throw new ActionError("Bill not found");
    return { ...r, khata_paise: Number(r.khata_paise), balance_now_paise: r.balance_now_paise === null ? null : Number(r.balance_now_paise) };
  });
}
