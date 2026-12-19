import Link from "next/link";
import { TriangleAlert } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { SerialStatusButtons } from "@/components/trade/serial-actions";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";

export const metadata = { title: "Faulty pieces" };

/** Pieces kept apart as faulty (swapped or returned): not on sale, waiting to go back to the brand. */
export default async function FaultyPage() {
  const ctx = await requirePage(["inventory.view", "products.manage"]);
  const { data } = await ctx.supabase
    .from("product_serials")
    .select("id, serial, note, updated_at, product:products(name)")
    .eq("business_id", ctx.business.id)
    .eq("status", "defective")
    .order("updated_at", { ascending: true })
    .limit(300);
  const rows = (data ?? []) as unknown as Array<{ id: string; serial: string; note: string | null; updated_at: string; product: { name: string } | null }>;

  return (
    <>
      <PageHeader backHref="/app/trade" title="Faulty pieces" description="Kept apart, not on sale. Mark each one when it goes back to the brand." />
      {rows.length === 0 ? (
        <EmptyState icon={TriangleAlert} title="No faulty pieces" />
      ) : (
        <ul className="grid gap-2">
          {rows.map((r) => (
            <li key={r.id} className="flex flex-wrap items-center gap-3 rounded-xl border bg-card p-3">
              <div className="min-w-0 flex-1 text-sm">
                <Link href={`/app/trade/serials/${r.id}`} className="font-mono font-semibold underline-offset-4 hover:underline">
                  {r.serial}
                </Link>{" "}
                · {r.product?.name}
                <p className="text-xs text-muted-foreground">
                  Since {formatDate(r.updated_at)}
                  {r.note ? ` · ${r.note}` : ""}
                </p>
              </div>
              <SerialStatusButtons serialId={r.id} status="defective" canAdjust={ctx.can("inventory.adjust")} />
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
