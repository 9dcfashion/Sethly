import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { normaliseMobile } from "@/lib/gst";
import type { DuesFlags, DuesRow, KhataSummary, LinkedPayer, PendingChequeRow, ReceiptDetail, Statement, UnmatchedReceipt } from "./types";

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
export async function linkedPayersByDigits(ctx: Ctx, digits: string): Promise<Array<{ customer_id: string; phone: string; name: string }>> {
  if (digits.length < 3) return [];
  const { data } = await ctx.supabase
    .from("customer_linked_payers")
    .select("customer_id, phone, name")
    .eq("business_id", ctx.business.id)
    .ilike("phone", `%${digits.slice(-10)}%`)
    .limit(8);
  return (data ?? []) as Array<{ customer_id: string; phone: string; name: string }>;
}

// ── Wave 2 ──────────────────────────────────────────────────────────────────

/** Cheques not cleared, returned cheques, disputes and groups, per customer (for "Who owes me"). */
export async function loadDuesFlags(ctx: Ctx): Promise<Map<string, DuesFlags>> {
  const { data, error } = await ctx.supabase.rpc("khata_dues_flags", { p_business_id: ctx.business.id });
  if (error || !data) return new Map();
  return new Map(
    (data as DuesFlags[]).map((f) => [
      f.customer_id,
      { ...f, pending_cheque_paise: Number(f.pending_cheque_paise), disputed_paise: Number(f.disputed_paise), bounced_cheques: Number(f.bounced_cheques) },
    ]),
  );
}

/** Money waiting to be matched to a customer, oldest first. */
export async function loadUnmatched(ctx: Ctx): Promise<UnmatchedReceipt[]> {
  const { data } = await ctx.supabase
    .from("unmatched_receipts")
    .select("id, outlet_id, received_on, mode, amount_paise, payer_name, reference, note, created_at")
    .eq("business_id", ctx.business.id)
    .eq("status", "open")
    .order("received_on")
    .order("created_at")
    .limit(100);
  return ((data ?? []) as UnmatchedReceipt[]).map((r) => ({ ...r, amount_paise: Number(r.amount_paise) }));
}

/** Every cheque not cleared yet, oldest first (to deposit and mark cleared or returned). */
export async function loadPendingCheques(ctx: Ctx): Promise<PendingChequeRow[]> {
  const { data } = await ctx.supabase
    .from("customer_receipts")
    .select("id, receipt_number, receipt_date, amount_paise, reference, customer_id, customer:customers(name)")
    .eq("business_id", ctx.business.id)
    .eq("cheque_status", "pending")
    .order("receipt_date")
    .limit(200);
  return ((data ?? []) as unknown as Array<{
    id: string;
    receipt_number: string;
    receipt_date: string;
    amount_paise: number;
    reference: string | null;
    customer_id: string;
    customer: { name: string } | null;
  }>).map((r) => ({
    id: r.id,
    number: r.receipt_number,
    date: r.receipt_date,
    amount_paise: Number(r.amount_paise),
    reference: r.reference,
    customer_id: r.customer_id,
    customer_name: r.customer?.name ?? "Customer",
  }));
}

/** A group with its members (head first). Null when not found. */
export async function loadGroup(ctx: Ctx, groupId: string): Promise<{ id: string; name: string; head_customer_id: string; members: Array<{ id: string; name: string }> } | null> {
  const { data: group } = await ctx.supabase
    .from("customer_groups")
    .select("id, name, head_customer_id")
    .eq("business_id", ctx.business.id)
    .eq("id", groupId)
    .maybeSingle<{ id: string; name: string; head_customer_id: string }>();
  if (!group) return null;
  const { data: members } = await ctx.supabase
    .from("customer_group_members")
    .select("customer:customers(id, name)")
    .eq("group_id", groupId);
  const list = ((members ?? []) as unknown as Array<{ customer: { id: string; name: string } | null }>)
    .flatMap((m) => (m.customer ? [m.customer] : []))
    .sort((a, b) => Number(b.id === group.head_customer_id) - Number(a.id === group.head_customer_id) || a.name.localeCompare(b.name));
  return { ...group, members: list };
}
