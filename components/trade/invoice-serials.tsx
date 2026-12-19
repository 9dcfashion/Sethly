import Link from "next/link";
import type { AppContext } from "@/lib/auth/context";
import { loadInvoiceSerials } from "@/lib/trade/queries";
import { ReturnSerialButton, SwapSerialButton } from "./serial-actions";
import { AddSaleSerial } from "./add-sale-serial";

/**
 * On a bill: the serial of each piece, with "Swap piece" (dead on arrival, no new bill) and
 * "Take back" (credit note for that piece), and a box for a piece that went out without one.
 * Renders nothing for bills with no serial-tracked items.
 */
export async function InvoiceSerials({ ctx, invoiceId, cancelled }: { ctx: AppContext; invoiceId: string; cancelled: boolean }) {
  const lines = await loadInvoiceSerials(ctx, invoiceId);
  if (lines.length === 0) return null;
  const canFix = !cancelled && ctx.can("sales.credit_note");
  return (
    <section aria-labelledby="bill-serials" className="rounded-xl border bg-card p-3 sm:p-4">
      <h2 id="bill-serials" className="text-base font-semibold">
        Serial numbers
      </h2>
      <ul className="mt-2 grid gap-3">
        {lines.map((l) => {
          const missing = Math.max(0, Math.round(l.quantity) - l.serials.filter((s) => s.state === "sold" || s.state === "returned").length);
          return (
            <li key={l.item_id} className="text-sm">
              <p className="font-medium">
                {l.line_no}. {l.description}
              </p>
              <ul className="mt-1 grid gap-1.5">
                {l.serials.map((s) => (
                  <li key={s.id} className="flex flex-wrap items-center gap-2">
                    <Link href={`/app/trade/serials/${s.id}`} className="font-mono underline-offset-4 hover:underline">
                      {s.serial}
                    </Link>
                    {s.replaced ? <span className="text-xs text-muted-foreground">replaced {s.replaced}</span> : null}
                    {s.state === "returned" ? <span className="text-xs text-muted-foreground">returned</span> : null}
                    {s.state === "sold" && canFix ? (
                      <>
                        <SwapSerialButton invoiceItemId={l.item_id} oldSerial={s.serial} />
                        <ReturnSerialButton serialId={s.id} serial={s.serial} />
                      </>
                    ) : null}
                  </li>
                ))}
              </ul>
              {missing > 0 && !cancelled && ctx.can("sales.create") && l.track_serials ? <AddSaleSerial invoiceItemId={l.item_id} missing={missing} /> : null}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
