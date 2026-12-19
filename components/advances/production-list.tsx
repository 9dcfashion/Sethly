import Link from "next/link";
import { StatusBadge } from "@/components/shared/status-badge";
import { FULFILMENT_LABELS, istClock, itemLine, statusLabel, type ProductionGroup } from "@/lib/advances/format";
import { formatMobile } from "@/lib/gst";
import { cn } from "@/lib/utils";
import { ProductionStatusButton } from "./status-button";

/**
 * What the kitchen / bakery must make, by day and time: weight, message, design
 * photo and how it leaves. Works on screen (with status buttons) and on paper.
 */
export function ProductionList({
  groups,
  photos,
  interactive,
}: {
  groups: ProductionGroup[];
  photos: Record<string, string>;
  /** Screen: links and status buttons. Paper: plain. */
  interactive: boolean;
}) {
  return (
    <div className="grid gap-6">
      {groups.map((g) => (
        <section key={g.key} aria-labelledby={`prod-${g.key}`} className="break-inside-avoid-page">
          <h2 id={`prod-${g.key}`} className={cn("mb-2 text-base font-bold", g.key === "late" && "text-red-700")}>
            {g.title} <span className="text-sm font-normal text-muted-foreground">· {g.rows.length}</span>
          </h2>
          <ol className="grid gap-2">
            {g.rows.map((r) => {
              const s = statusLabel(r.status, r.kind, r.fulfilment);
              const photo = r.photo_path ? photos[r.photo_path] : undefined;
              return (
                <li key={r.id} className="flex gap-3 rounded-xl border bg-card p-3 break-inside-avoid print:rounded-none print:border-x-0 print:border-t-0 print:p-2">
                  <div className="w-16 shrink-0 text-center">
                    <p className="tabular text-lg leading-tight font-bold">{istClock(r.due_at).replace(" ", " ")}</p>
                    <p className="text-xs text-muted-foreground">#{r.order_no}</p>
                  </div>
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-2">
                      {interactive ? (
                        <Link href={`/app/preorders/${r.id}`} className="font-semibold hover:underline">
                          {r.customer_name}
                        </Link>
                      ) : (
                        <span className="font-semibold">{r.customer_name}</span>
                      )}
                      <StatusBadge label={s.label} tone={s.tone} />
                      <span className="text-xs text-muted-foreground">
                        {r.kind === "booking"
                          ? `Table booking${r.party_size ? `, ${r.party_size} guests` : ""}${r.tables.length ? ` · ${r.tables.join(", ")}` : ""}`
                          : FULFILMENT_LABELS[r.fulfilment]}
                        {r.customer_phone ? ` · ${formatMobile(r.customer_phone)}` : ""}
                      </span>
                    </div>
                    <ul className="mt-1 grid gap-0.5">
                      {r.items.map((i, n) => (
                        <li key={n} className="text-[15px]">
                          <span className="font-medium">{itemLine(i)}</span>
                          {i.note ? <span className="ml-1 font-semibold text-amber-800 print:text-black">“{i.note}”</span> : null}
                        </li>
                      ))}
                    </ul>
                    {r.note ? <p className="mt-1 text-sm text-muted-foreground print:text-black">Note: {r.note}</p> : null}
                    {interactive ? (
                      <div className="mt-2 sm:hidden">
                        <ProductionStatusButton orderId={r.id} status={r.status} />
                      </div>
                    ) : null}
                  </div>
                  {photo ? (
                    // eslint-disable-next-line @next/next/no-img-element -- a signed, short-lived storage URL
                    <img src={photo} alt={`Design for order ${r.order_no}`} className="size-20 shrink-0 rounded-lg border object-cover print:size-28" />
                  ) : null}
                  {interactive ? (
                    <div className="hidden shrink-0 sm:block">
                      <ProductionStatusButton orderId={r.id} status={r.status} />
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ol>
        </section>
      ))}
    </div>
  );
}
