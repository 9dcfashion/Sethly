import { notFound } from "next/navigation";
import { PageHeader } from "@/components/shared/page-header";
import { UsedSellForm } from "@/components/trade/used-sell-form";
import { requirePage } from "@/lib/auth/context";
import { chargesTax } from "@/lib/gst";

export const metadata = { title: "Sell an old item" };

export default async function SellUsedItemPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("sales.create");
  const { id } = await params;
  const { data: piece } = await ctx.supabase
    .from("product_serials")
    .select("id, serial, description, hsn_code, gst_rate, cost_paise, status, condition, outlet_id")
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle<{ id: string; serial: string; description: string | null; hsn_code: string | null; gst_rate: number | null; cost_paise: number | null; status: string; condition: string; outlet_id: string }>();
  if (!piece || piece.condition !== "used" || piece.cost_paise === null) notFound();

  const sellable = piece.status === "in_stock" && ctx.outlets.some((o) => o.id === piece.outlet_id);
  return (
    <>
      <PageHeader backHref="/app/trade/used" title={piece.description ?? "Second-hand item"} description={`Tag ${piece.serial}`} />
      {sellable ? (
        <UsedSellForm
          piece={{ id: piece.id, serial: piece.serial, description: piece.description ?? "Second-hand item", hsn_code: piece.hsn_code, gst_rate: Number(piece.gst_rate ?? 0), cost_paise: Number(piece.cost_paise) }}
          outletId={piece.outlet_id}
          chargeTax={chargesTax(ctx.business.gst_scheme)}
        />
      ) : (
        <p className="rounded-xl border p-4 text-sm text-muted-foreground">This piece is no longer in stock here.</p>
      )}
    </>
  );
}
