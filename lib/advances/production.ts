import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { BUCKETS } from "@/lib/storage";
import { productionGroups, type ProductionGroup } from "./format";
import { loadProduction } from "./queries";

/** The production list of the active outlet with signed design-photo URLs (an hour). */
export async function loadProductionList(ctx: AppContext): Promise<{ groups: ProductionGroup[]; photos: Record<string, string> }> {
  const rows = await loadProduction(ctx, ctx.outlet?.id ?? null);
  const groups = productionGroups(rows);
  const paths = [...new Set(groups.flatMap((g) => g.rows.map((r) => r.photo_path)).filter((p): p is string => !!p))];
  const photos: Record<string, string> = {};
  if (paths.length > 0) {
    const { data } = await ctx.supabase.storage.from(BUCKETS.orderPhotos).createSignedUrls(paths, 3600);
    for (const item of data ?? []) if (item.path && item.signedUrl) photos[item.path] = item.signedUrl;
  }
  return { groups, photos };
}
