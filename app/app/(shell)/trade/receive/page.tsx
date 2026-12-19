import Link from "next/link";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { ReceiveSerialsForm } from "@/components/trade/receive-form";
import { Button } from "@/components/ui/button";
import { PackagePlus } from "lucide-react";
import { requirePage } from "@/lib/auth/context";
import { param, type SearchParams } from "@/lib/list";
import { loadPurchaseSerials } from "@/lib/trade/queries";

export const metadata = { title: "Receive pieces" };

/** Scan the serials of pieces that came in (alone, or for a purchase bill: ?bill=…&product=…). */
export default async function ReceivePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage(["products.manage", "purchases.create", "inventory.adjust"]);
  const sp = await searchParams;
  const billId = param(sp, "bill") || null;
  const wanted = param(sp, "product") || null;

  const [{ data: products }, bill] = await Promise.all([
    ctx.supabase
      .from("products")
      .select("id, name")
      .eq("business_id", ctx.business.id)
      .eq("track_serials", true)
      .eq("is_second_hand", false)
      .eq("is_active", true)
      .order("name", { ascending: true })
      .limit(500),
    billId
      ? ctx.supabase
          .from("purchase_bills")
          .select("id, vendor_invoice_number, outlet_id, items:purchase_bill_items(product_id, quantity)")
          .eq("id", billId)
          .eq("business_id", ctx.business.id)
          .maybeSingle<{ id: string; vendor_invoice_number: string | null; outlet_id: string; items: Array<{ product_id: string | null; quantity: number }> }>()
      : Promise.resolve({ data: null }),
  ]);
  const list = (products ?? []) as Array<{ id: string; name: string }>;
  const outletId = bill.data?.outlet_id ?? ctx.outlet?.id ?? null;

  let purchaseBill = null;
  let shown = list;
  if (bill.data) {
    const quantities: Record<string, number> = {};
    for (const i of bill.data.items) if (i.product_id) quantities[i.product_id] = (quantities[i.product_id] ?? 0) + Number(i.quantity);
    const recordedMap = await loadPurchaseSerials(ctx, bill.data.id);
    const recorded: Record<string, number> = {};
    for (const [pid, serials] of recordedMap) recorded[pid] = serials.length;
    shown = list.filter((p) => quantities[p.id]);
    purchaseBill = { id: bill.data.id, label: bill.data.vendor_invoice_number ?? "", quantities, recorded };
  }

  return (
    <>
      <PageHeader backHref={billId ? `/app/purchases/${billId}` : "/app/trade"} title="Receive pieces" description="Scan the serial / IMEI of each piece. Sold pieces then show who bought them." />
      {shown.length === 0 || !outletId ? (
        <EmptyState
          icon={PackagePlus}
          title="No product takes serial numbers yet"
          description="Open a product (phone, TV, laptop) and turn on “Serial / IMEI numbers”."
          action={
            <Button asChild variant="outline">
              <Link href="/app/products">Open products</Link>
            </Button>
          }
        />
      ) : (
        <ReceiveSerialsForm products={shown} outletId={outletId} initialProductId={wanted && shown.some((p) => p.id === wanted) ? wanted : null} purchaseBill={purchaseBill} />
      )}
    </>
  );
}
