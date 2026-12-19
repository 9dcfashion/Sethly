import "server-only";
import { istDateString } from "@/lib/dates";
import { createAdminClient } from "@/lib/supabase/admin";
import type { SaleData } from "@/lib/validation/sales";
import { checkRetailSale, type CheckProduct, type RetailCheck } from "./check";
import { loadLiveOffers } from "./queries";

/**
 * Loads what the retail re-check needs (the bill's products and the live
 * offers, read with the service role but always scoped to the business) and
 * runs it. Called by lib/sales/post.ts before the bill is written.
 */
export async function verifyRetailSale(args: {
  businessId: string;
  outletId: string;
  data: SaleData;
  chargeTax: boolean;
}): Promise<RetailCheck> {
  const { data } = args;
  const admin = createAdminClient();
  const ids = [...new Set(data.lines.map((l) => l.product_id).filter((id): id is string => !!id))];
  const claimsOffers = data.lines.some((l) => (l.offer_discount_paise ?? 0) > 0);
  const [productsResult, offers] = await Promise.all([
    ids.length
      ? admin
          .from("products")
          .select("id, name, unit_code, category_id, gst_slab, is_style, variant_of")
          .eq("business_id", args.businessId)
          .in("id", ids)
      : Promise.resolve({ data: [], error: null }),
    // Offers only matter when the till says it gave one (a share counts only up to what the server works out).
    claimsOffers ? loadLiveOffers(admin, args.businessId) : Promise.resolve([]),
  ]);
  const products = new Map(
    ((productsResult.error ? [] : (productsResult.data ?? [])) as CheckProduct[]).map((p) => [p.id, p]),
  );
  return checkRetailSale({
    lines: data.lines,
    billDiscountPaise: data.bill_discount_paise,
    products,
    offers,
    // An offline bill is checked against the day it was printed.
    today: data.invoice_date ?? istDateString(),
    outletId: args.outletId,
    chargeTax: args.chargeTax,
  });
}
