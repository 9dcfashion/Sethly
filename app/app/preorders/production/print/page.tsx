import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { ProductionList } from "@/components/advances/production-list";
import { PrintToolbar } from "@/components/invoice/print-toolbar";
import { requireContext } from "@/lib/auth/context";
import { formatDateTime } from "@/lib/dates";
import { loadProductionList } from "@/lib/advances/production";

export const metadata: Metadata = {
  title: "Print production list",
  robots: { index: false, follow: false },
};

/** The production list on A4 for the bakery / kitchen wall. Opens the print dialog by itself. */
export default async function PrintProductionPage() {
  const ctx = await requireContext();
  if (!ctx.can(["sales.create", "orders.take", "kitchen.use"])) redirect("/app/no-access");
  const { groups, photos } = await loadProductionList(ctx);

  return (
    <div className="min-h-screen flex-1 bg-white">
      <style dangerouslySetInnerHTML={{ __html: "@page { size: A4; margin: 12mm; }" }} />
      <PrintToolbar formats={[]} backHref="/app/preorders/production" autoPrint logoToggle={null} />
      <main className="mx-auto max-w-3xl p-4 print:p-0">
        <h1 className="text-xl font-bold">Production list · {ctx.outlet?.name ?? ctx.business.trade_name ?? ctx.business.legal_name}</h1>
        <p className="mb-4 text-xs text-muted-foreground print:text-black">Printed {formatDateTime(new Date())}</p>
        {groups.length === 0 ? <p>Nothing to make for today or tomorrow.</p> : <ProductionList groups={groups} photos={photos} interactive={false} />}
      </main>
    </div>
  );
}
