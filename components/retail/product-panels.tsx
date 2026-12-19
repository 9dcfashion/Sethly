import type { AppContext } from "@/lib/auth/context";
import type { Product } from "@/lib/types/db";
import { PackSizesPanel } from "./pack-sizes-panel";
import { StylePanel } from "./style-panel";

/**
 * Retail sections under the product form (server component): box/pack sizes and
 * sizes/colours. Each panel loads what it needs and renders nothing when it
 * does not apply (e.g. no pack sizes for a menu dish).
 */
export async function RetailProductPanels({ ctx, product }: { ctx: AppContext; product: Product }) {
  return (
    <div className="mt-4 grid gap-4">
      <PackSizesPanel ctx={ctx} product={product} />
      <StylePanel ctx={ctx} product={product} />
    </div>
  );
}
