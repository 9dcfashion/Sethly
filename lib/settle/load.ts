import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { FoodType } from "@/lib/restaurant/types";

/**
 * Small server loaders for the settle screen and the printed check, beyond
 * `loadOrder`: veg marks of the dishes, the invoices of bills already paid,
 * the guest record and a staff name. All read with the signed-in user's client
 * (RLS applies) and degrade to "unknown" instead of failing the page.
 */

type Ctx = Pick<AppContext, "supabase" | "business" | "can">;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CHUNK = 100;

function chunks<T>(list: readonly T[], size = CHUNK): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function isFoodType(value: unknown): value is FoodType {
  return value === "veg" || value === "non_veg" || value === "egg";
}

/**
 * Veg / non-veg / egg of each product on the order. A size (`variant_of` set)
 * without its own mark takes its main dish's mark.
 */
export async function loadFoodTypes(ctx: Ctx, productIds: readonly (string | null)[]): Promise<Record<string, FoodType | null>> {
  const ids = [...new Set(productIds.filter((id): id is string => !!id && UUID_RE.test(id)))];
  const result: Record<string, FoodType | null> = {};
  if (ids.length === 0) return result;

  const rows: Array<{ id: string; food_type: string | null; variant_of: string | null }> = [];
  for (const part of chunks(ids)) {
    const { data, error } = await ctx.supabase
      .from("products")
      .select("id, food_type, variant_of")
      .eq("business_id", ctx.business.id)
      .in("id", part);
    if (error) return result; // the marks are a nicety: never fail the page for them
    rows.push(...((data ?? []) as typeof rows));
  }

  const parents = [...new Set(rows.filter((r) => !isFoodType(r.food_type) && r.variant_of).map((r) => r.variant_of as string))];
  const parentTypes = new Map<string, FoodType>();
  for (const part of chunks(parents)) {
    const { data } = await ctx.supabase.from("products").select("id, food_type").eq("business_id", ctx.business.id).in("id", part);
    for (const p of (data ?? []) as Array<{ id: string; food_type: string | null }>) {
      if (isFoodType(p.food_type)) parentTypes.set(p.id, p.food_type);
    }
  }

  for (const r of rows) {
    result[r.id] = isFoodType(r.food_type) ? r.food_type : r.variant_of ? (parentTypes.get(r.variant_of) ?? null) : null;
  }
  return result;
}

export interface PaidInvoice {
  id: string;
  invoice_number: string;
  total_paise: number;
  public_token: string | null;
  status: string;
}

/** The invoices linked to paid bills (only those this user may see; others show as "Paid"). */
export async function loadPaidInvoices(ctx: Ctx, invoiceIds: readonly (string | null)[]): Promise<Record<string, PaidInvoice>> {
  const ids = [...new Set(invoiceIds.filter((id): id is string => !!id && UUID_RE.test(id)))];
  const result: Record<string, PaidInvoice> = {};
  if (ids.length === 0) return result;
  const { data, error } = await ctx.supabase
    .from("sales_invoices")
    .select("id, invoice_number, total_paise, public_token, status")
    .eq("business_id", ctx.business.id)
    .in("id", ids);
  if (error) return result;
  for (const row of (data ?? []) as Array<{ id: string; invoice_number: string; total_paise: number; public_token: string | null; status: string }>) {
    result[row.id] = { ...row, total_paise: Number(row.total_paise) };
  }
  return result;
}

export interface SettleGuestRecord {
  id: string;
  name: string;
  phone: string | null;
  email: string | null;
  whatsapp_opt_in: boolean;
  marketing_opt_in: boolean;
}

const GUEST_COLUMNS = "id, name, phone, email, whatsapp_opt_in, marketing_opt_in";

/** The guest saved on the order, when this user may see customers. */
export async function loadGuest(ctx: Ctx, customerId: string | null): Promise<SettleGuestRecord | null> {
  if (!customerId || !UUID_RE.test(customerId) || !ctx.can("customers.view")) return null;
  const { data } = await ctx.supabase
    .from("customers")
    .select(GUEST_COLUMNS)
    .eq("business_id", ctx.business.id)
    .eq("id", customerId)
    .maybeSingle();
  return (data as SettleGuestRecord | null) ?? null;
}

/** A guest found by mobile number (E.164), when this user may see customers. */
export async function findGuestByPhone(ctx: Ctx, phone: string): Promise<SettleGuestRecord | null> {
  if (!ctx.can("customers.view")) return null;
  const { data, error } = await ctx.supabase
    .from("customers")
    .select(GUEST_COLUMNS)
    .eq("business_id", ctx.business.id)
    .eq("phone", phone)
    .maybeSingle();
  // A failed lookup falls through to saving the guest, which the unique phone index keeps single.
  if (error) return null;
  if (data) return data as SettleGuestRecord;
  // Khata: a family member or office staff number linked to someone's account finds that account.
  const linked = await ctx.supabase
    .from("customer_linked_payers")
    .select("customer_id")
    .eq("business_id", ctx.business.id)
    .eq("phone", phone)
    .maybeSingle();
  const linkedId = (linked.data as { customer_id: string } | null)?.customer_id ?? null;
  return linkedId ? loadGuest(ctx, linkedId) : null;
}

export const SETTLE_GUEST_COLUMNS = GUEST_COLUMNS;

/** A staff member's name (captain on the check), or null. */
export async function loadStaffName(ctx: Ctx, userId: string | null): Promise<string | null> {
  if (!userId || !UUID_RE.test(userId)) return null;
  const { data } = await ctx.supabase.from("profiles").select("full_name").eq("id", userId).maybeSingle<{ full_name: string | null }>();
  return data?.full_name?.trim() || null;
}
