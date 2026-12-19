import Link from "next/link";
import { notFound } from "next/navigation";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { ReturnSerialButton, SerialStatusButtons } from "@/components/trade/serial-actions";
import { requirePage } from "@/lib/auth/context";
import { formatDate, formatDateTime, istDateString } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { loadSerial } from "@/lib/trade/queries";

export const metadata = { title: "Piece" };

/** One piece by its serial: where it is, the bill it went on, its warranty and its history. */
export default async function SerialPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage(["sales.create", "sales.view_all", "inventory.view", "products.view"]);
  const { id } = await params;
  const found = await loadSerial(ctx, id);
  if (!found) notFound();
  const { piece, events } = found;
  const today = istDateString();
  const warrantyOn = piece.warranty_until && piece.warranty_until >= today;

  return (
    <>
      <PageHeader backHref="/app/trade" title={piece.serial} description={piece.product_name} />
      <section className="mb-4 grid gap-2 rounded-xl border bg-card p-3 text-sm sm:p-4">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge tone={piece.status === "in_stock" ? "green" : piece.status === "sold" ? "blue" : piece.status === "defective" ? "red" : "gray"} label={piece.status_text} />
          {piece.condition === "used" ? <StatusBadge tone="amber" label="Second-hand" /> : null}
          {piece.serial2 ? <span className="font-mono text-xs text-muted-foreground">2nd IMEI {piece.serial2}</span> : null}
        </div>
        {piece.invoice ? (
          <p>
            Sold on{" "}
            <Link href={`/app/sales/${piece.invoice.id}`} className="font-medium underline-offset-4 hover:underline">
              {piece.invoice.number}
            </Link>{" "}
            · {formatDate(piece.invoice.date)}
            {piece.invoice.customer ? ` · ${piece.invoice.customer}` : ""}
            {piece.invoice.phone ? ` · ${piece.invoice.phone}` : ""}
          </p>
        ) : null}
        {piece.warranty_until ? <p className={warrantyOn ? "text-emerald-700" : "text-muted-foreground"}>{warrantyOn ? `Under warranty till ${formatDate(piece.warranty_until)}` : `Warranty ended ${formatDate(piece.warranty_until)}`}</p> : null}
        {piece.cost_paise !== null && piece.condition === "used" ? <p>Bought for {formatINR(piece.cost_paise)}</p> : null}
        <p className="text-muted-foreground">{piece.outlet_name}</p>
        <div className="mt-1 flex flex-wrap gap-2">
          {piece.status === "sold" && ctx.can("sales.credit_note") && piece.condition === "new" ? <ReturnSerialButton serialId={piece.id} serial={piece.serial} /> : null}
          {piece.status === "in_stock" && piece.condition === "used" && ctx.can("sales.create") ? (
            <Link href={`/app/trade/used/${piece.id}`} className="inline-flex h-8 items-center rounded-lg bg-saffron px-3 text-sm font-semibold text-navy">
              Sell
            </Link>
          ) : null}
          <SerialStatusButtons serialId={piece.id} status={piece.status} canAdjust={ctx.can("inventory.adjust")} />
        </div>
      </section>
      <section aria-label="History" className="rounded-xl border bg-card p-3 sm:p-4">
        <h2 className="text-base font-semibold">History</h2>
        <ol className="mt-2 grid gap-2">
          {events.map((e, i) => (
            <li key={i} className="text-sm">
              <span className="text-xs text-muted-foreground">{formatDateTime(e.created_at)}</span>
              <p>
                {e.note ?? e.event}
                {e.invoice_id ? (
                  <>
                    {" "}
                    ·{" "}
                    <Link href={`/app/sales/${e.invoice_id}`} className="underline-offset-4 hover:underline">
                      bill
                    </Link>
                  </>
                ) : null}
              </p>
            </li>
          ))}
        </ol>
      </section>
    </>
  );
}
