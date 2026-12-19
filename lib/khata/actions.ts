"use server";

import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { isoDate, mobileOptional, mobileRequired, optionalText, requiredText, uuid } from "@/lib/validation/common";
import { findCustomerIdByPhone, loadKhataSummary } from "./queries";
import { RECEIPT_MODES, type KhataStatus, type KhataSummary, type ReceivePaymentResult } from "./types";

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
    } | null;
    if (!result) throw new ActionError("The payment could not be saved. Please try again.");
    refreshCustomer(data.customer_id);
    return {
      receiptId: result.receipt_id,
      receiptNumber: result.receipt_number,
      duplicate: result.duplicate,
      advancePaise: Number(result.unapplied_paise),
      balanceAfterPaise: Number(result.balance_after_paise),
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
