import Link from "next/link";
import { ScanBarcode } from "lucide-react";
import type { AppContext } from "@/lib/auth/context";
import { loadPurchaseSerials } from "@/lib/trade/queries";

/**
 * On a posted purchase bill: its serial-tracked items, with how many serials are recorded
 * and a link to scan the rest. Renders nothing when no item takes serial numbers.
 */
export async function PurchaseSerials({ ctx, billId }: { ctx: AppContext; billId: string }) {
  if (!ctx.can(["products.manage", "purchases.create", "inventory.adjust"])) return null;
  const { data } = await ctx.supabase
    .from("purchase_bill_items")
    .select("product_id, quantity, product:products(name, track_serials)")
    .eq("purchase_bill_id", billId);
  const rows = ((data ?? []) as unknown as Array<{ product_id: string | null; quantity: number; product: { name: string; track_serials: boolean } | null }>).filter(
    (r) => r.product_id && r.product?.track_serials,
  );
  if (rows.length === 0) return null;
  const recorded = await loadPurchaseSerials(ctx, billId);
  const byProduct = new Map<string, { name: string; qty: number }>();
  for (const r of rows) {
    const cur = byProduct.get(r.product_id!) ?? { name: r.product!.name, qty: 0 };
    byProduct.set(r.product_id!, { ...cur, qty: cur.qty + Number(r.quantity) });
  }
  return (
    <section aria-label="Serial numbers" className="mb-4 rounded-xl border bg-card p-3 sm:p-4">
      <h2 className="text-base font-semibold">Serial numbers</h2>
      <ul className="mt-2 grid gap-1.5">
        {[...byProduct].map(([id, p]) => {
          const done = recorded.get(id)?.length ?? 0;
          return (
            <li key={id} className="flex flex-wrap items-center gap-2 text-sm">
              <span className="min-w-0 flex-1">
                {p.name} · {done} of {p.qty} recorded
              </span>
              {done < p.qty ? (
                <Link
                  href={`/app/trade/receive?bill=${billId}&product=${id}`}
                  className="inline-flex h-9 items-center gap-1.5 rounded-lg border px-3 text-sm font-medium hover:bg-muted"
                >
                  <ScanBarcode className="size-4" aria-hidden /> Scan serials
                </Link>
              ) : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
