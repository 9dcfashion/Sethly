import "server-only";
import type { AppContext } from "@/lib/auth/context";
import type { ClearanceRule } from "./rules";

/**
 * Active clearance rules for an outlet (its own and the all-outlet ones), with
 * categories and main items turned into the product ids they cover. Read with
 * the user's client: every member may read the rules (RLS).
 */
export async function loadClearanceRules(ctx: Pick<AppContext, "supabase" | "business">, outletId: string): Promise<ClearanceRule[]> {
  const { data, error } = await ctx.supabase
    .from("clearance_rules")
    .select("id, name, percent_off, starts_at, ends_at, product_ids, category_ids, outlet_id")
    .eq("business_id", ctx.business.id)
    .eq("is_active", true)
    .or(`outlet_id.is.null,outlet_id.eq.${outletId}`)
    .limit(50);
  if (error || !data || data.length === 0) return [];
  const rows = data as Array<{ id: string; name: string; percent_off: number | string; starts_at: string; ends_at: string; product_ids: string[]; category_ids: string[] }>;

  const categoryIds = [...new Set(rows.flatMap((r) => r.category_ids ?? []))];
  const listedIds = [...new Set(rows.flatMap((r) => r.product_ids ?? []))];
  const byCategory = new Map<string, string[]>();
  const sizesOf = new Map<string, string[]>();
  if (categoryIds.length > 0) {
    const { data: inCats } = await ctx.supabase
      .from("products")
      .select("id, category_id")
      .eq("business_id", ctx.business.id)
      .eq("is_active", true)
      .in("category_id", categoryIds)
      .limit(5000);
    for (const p of (inCats ?? []) as { id: string; category_id: string }[]) {
      byCategory.set(p.category_id, [...(byCategory.get(p.category_id) ?? []), p.id]);
    }
  }
  if (listedIds.length > 0) {
    const { data: sizes } = await ctx.supabase
      .from("products")
      .select("id, variant_of")
      .eq("business_id", ctx.business.id)
      .in("variant_of", listedIds.slice(0, 300))
      .limit(3000);
    for (const p of (sizes ?? []) as { id: string; variant_of: string }[]) {
      sizesOf.set(p.variant_of, [...(sizesOf.get(p.variant_of) ?? []), p.id]);
    }
  }

  return rows.map((r) => {
    const ids = new Set<string>(r.product_ids ?? []);
    for (const id of r.product_ids ?? []) for (const size of sizesOf.get(id) ?? []) ids.add(size);
    for (const c of r.category_ids ?? []) for (const id of byCategory.get(c) ?? []) ids.add(id);
    return { id: r.id, name: r.name, percentOff: Number(r.percent_off), startsAt: r.starts_at, endsAt: r.ends_at, productIds: [...ids] };
  });
}
