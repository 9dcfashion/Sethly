import Link from "next/link";
import { notFound } from "next/navigation";
import { CancelProductionDialog } from "@/components/production/cancel-production-dialog";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { requirePage } from "@/lib/auth/context";
import { formatDateTime } from "@/lib/dates";
import { movementLabel, signedQty } from "@/lib/inventory/ledger";
import { formatQty } from "@/lib/money";
import { loadProduction } from "@/lib/production/queries";
import { unitShort } from "@/lib/recipes/units";
import { cn } from "@/lib/utils";
import { uuid } from "@/lib/validation/common";

export const metadata = { title: "Production" };

export default async function ProductionEntryPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("inventory.view");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const entry = await loadProduction(ctx, id);
  if (!entry) notFound();

  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-2">
            Production #{entry.entry_no} <StatusBadge status={entry.status} />
          </span>
        }
        description={`${entry.outlet_name} · ${formatDateTime(entry.created_at)}${entry.note ? ` · ${entry.note}` : ""}`}
        backHref="/app/inventory/production"
        actions={entry.status === "posted" && ctx.can("inventory.adjust") ? <CancelProductionDialog entryId={entry.id} entryNo={entry.entry_no} /> : null}
      />
      {entry.status === "cancelled" && entry.cancel_reason ? (
        <p className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">Cancelled: {entry.cancel_reason}</p>
      ) : null}
      <section className="mb-5" aria-labelledby="made-heading">
        <h2 id="made-heading" className="mb-2 text-sm font-semibold">
          Made
        </h2>
        <ul className="grid gap-2 sm:grid-cols-2">
          {entry.items.map((i) => (
            <li key={i.line_no} className="flex justify-between rounded-xl border bg-card px-3 py-2 text-sm">
              <span className="font-medium">{i.product_name}</span>
              <span className="tabular">
                {formatQty(i.quantity)} {unitShort(i.unit_code)}
              </span>
            </li>
          ))}
        </ul>
      </section>
      <section aria-labelledby="moves-heading">
        <h2 id="moves-heading" className="mb-2 text-sm font-semibold">
          Stock movements
        </h2>
        <div className="overflow-x-auto rounded-xl border bg-card">
          <table className="w-full min-w-[480px] text-sm">
            <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
              <tr>
                <th scope="col" className="px-3 py-2 font-medium">Item</th>
                <th scope="col" className="px-3 py-2 font-medium">Type</th>
                <th scope="col" className="px-3 py-2 text-right font-medium">Quantity</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {entry.movements.map((m, idx) => (
                <tr key={`${m.product_id}-${idx}`}>
                  <td className="px-3 py-2">
                    <Link href={`/app/inventory/${m.product_id}?outlet=${entry.outlet_id}`} className="hover:underline">
                      {m.product?.name ?? "Item"}
                    </Link>
                  </td>
                  <td className="px-3 py-2">{movementLabel(m.movement_type)}</td>
                  <td className={cn("tabular px-3 py-2 text-right", Number(m.quantity_delta) < 0 ? "text-red-700" : "text-emerald-700")}>
                    {signedQty(m.quantity_delta)} {unitShort(m.product?.unit_code)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
