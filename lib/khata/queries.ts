import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { normaliseMobile } from "@/lib/gst";
import type { DuesRow, KhataSummary, LinkedPayer, ReceiptDetail, Statement } from "./types";

type Ctx = Pick<AppContext, "supabase" | "business">;

/** Balance, limit, opening balance and unpaid items. Null when the customer is not found or not allowed. */
export async function loadKhataSummary(ctx: Ctx, customerId: string): Promise<KhataSummary | null> {
  const { data, error } = await ctx.supabase.rpc("khata_customer_summary", { p_customer_id: customerId });
  if (error || !data) return null;
  return data as KhataSummary;
}

export async function loadStatement(ctx: Ctx, customerId: string, from: string, to: string): Promise<Statement | null> {
  const { data, error } = await ctx.supabase.rpc("khata_statement", { p_customer_id: customerId, p_from: from, p_to: to });
  if (error || !data) return null;
  return data as Statement;
}

/** Every customer whose khata is not zero (owes, or holds an advance), with ageing. */
export async function loadDues(ctx: Ctx, asOf?: string): Promise<DuesRow[] | null> {
  const { data, error } = await ctx.supabase.rpc("khata_dues", { p_business_id: ctx.business.id, p_as_of: asOf ?? null });
  if (error) return null;
  return ((data ?? []) as DuesRow[]).map((r) => ({
    ...r,
    balance_paise: Number(r.balance_paise),
    age_0_30_paise: Number(r.age_0_30_paise),
    age_31_60_paise: Number(r.age_31_60_paise),
    age_61_90_paise: Number(r.age_61_90_paise),
    age_90_plus_paise: Number(r.age_90_plus_paise),
    credit_limit_paise: r.credit_limit_paise === null ? null : Number(r.credit_limit_paise),
  }));
}

/** Khata balance per customer (only non-zero ones are in the map). */
export async function loadKhataBalances(ctx: Ctx): Promise<Map<string, number>> {
  const rows = await loadDues(ctx);
  return new Map((rows ?? []).map((r) => [r.customer_id, r.balance_paise]));
}

export async function loadReceipt(ctx: Ctx, receiptId: string): Promise<ReceiptDetail | null> {
  const { data, error } = await ctx.supabase.rpc("khata_receipt", { p_receipt_id: receiptId });
  if (error || !data) return null;
  return data as ReceiptDetail;
}

export async function loadLinkedPayers(ctx: Ctx, customerId: string): Promise<LinkedPayer[]> {
  const { data } = await ctx.supabase
    .from("customer_linked_payers")
    .select("id, name, phone")
    .eq("business_id", ctx.business.id)
    .eq("customer_id", customerId)
    .order("created_at");
  return (data ?? []) as LinkedPayer[];
}

/**
 * The khata a mobile number belongs to: the customer's own number first, then a
 * linked payer's (husband, office staff). Null when nobody has it.
 */
export async function findCustomerIdByPhone(ctx: Ctx, phone: string): Promise<string | null> {
  const e164 = normaliseMobile(phone);
  if (!e164) return null;
  const own = await ctx.supabase.from("customers").select("id").eq("business_id", ctx.business.id).eq("phone", e164).maybeSingle();
  if (own.data) return (own.data as { id: string }).id;
  const linked = await ctx.supabase
    .from("customer_linked_payers")
    .select("customer_id")
    .eq("business_id", ctx.business.id)
    .eq("phone", e164)
    .maybeSingle();
  return linked.data ? (linked.data as { customer_id: string }).customer_id : null;
}

/** Linked payer numbers that contain these digits, with their khata (for the POS customer search). */
export async function linkedPayersByDigits(ctx: Ctx, digits: string): Promise<Array<{ customer_id: string; phone: string }>> {
  if (digits.length < 3) return [];
  const { data } = await ctx.supabase
    .from("customer_linked_payers")
    .select("customer_id, phone")
    .eq("business_id", ctx.business.id)
    .ilike("phone", `%${digits.slice(-10)}%`)
    .limit(8);
  return (data ?? []) as Array<{ customer_id: string; phone: string }>;
}
