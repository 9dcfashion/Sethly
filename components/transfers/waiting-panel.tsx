import Link from "next/link";
import { PackageOpen, Store } from "lucide-react";
import type { AppContext } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { formatQty } from "@/lib/money";
import { docTitle } from "@/lib/transfers/format";
import { HandOverButton } from "./hand-over-button";

/**
 * What is waiting at the user's outlets (D14, D21, D29): goods on the way to be received, and items
 * kept here for a bill made at another outlet, to hand over when the customer comes. Nothing when none.
 */
export async function WaitingPanel({ ctx }: { ctx: Pick<AppContext, "supabase" | "business" | "outlets" | "can"> }) {
  const mine = ctx.outlets.map((o) => o.id);
  if (mine.length === 0) return null;
  const [{ data: transit }, { data: kept }] = await Promise.all([
    ctx.supabase
      .from("stock_transfers")
      .select("id, transfer_no, doc_kind, from_outlet_name, to_outlet_name, dispatched_on, created_at")
      .eq("business_id", ctx.business.id)
      .eq("status", "posted")
      .eq("in_transit", true)
      .in("to_outlet_id", mine)
      .order("created_at")
      .limit(20),
    ctx.supabase
      .from("stock_reservations")
      .select("id, product_name, quantity, unit_code, outlet_name, billed_outlet_name, invoice_number, customer_name, customer_phone, created_at")
      .eq("business_id", ctx.business.id)
      .eq("status", "kept")
      .in("outlet_id", mine)
      .order("created_at")
      .limit(50),
  ]);
  const toReceive = (transit ?? []) as Array<{ id: string; transfer_no: number; doc_kind: string; from_outlet_name: string; to_outlet_name: string; dispatched_on: string | null; created_at: string }>;
  const toHand = (kept ?? []) as Array<{
    id: string;
    product_name: string;
    quantity: string | number;
    unit_code: string;
    outlet_name: string;
    billed_outlet_name: string;
    invoice_number: string | null;
    customer_name: string | null;
    customer_phone: string | null;
  }>;
  if (toReceive.length === 0 && toHand.length === 0) return null;

  return (
    <div className="mb-5 grid gap-3">
      {toReceive.length > 0 ? (
        <section className="rounded-xl border border-amber-300 bg-amber-50/60 p-3 sm:p-4" aria-labelledby="to-receive-heading">
          <h2 id="to-receive-heading" className="mb-2 flex items-center gap-2 text-sm font-semibold">
            <PackageOpen className="size-4" aria-hidden /> On the way to you: receive when it arrives
          </h2>
          <ul className="grid gap-2">
            {toReceive.map((t) => (
              <li key={t.id}>
                <Link href={`/app/transfers/${t.id}`} className="flex min-h-11 flex-wrap items-center gap-x-3 rounded-lg border bg-background px-3 py-2 text-sm hover:bg-muted/40">
                  <span className="font-medium">{docTitle(t.doc_kind, Number(t.transfer_no))}</span>
                  <span className="text-muted-foreground">
                    from {t.from_outlet_name} to {t.to_outlet_name} · sent {formatDate(t.dispatched_on ?? t.created_at)}
                  </span>
                  <span className="ml-auto font-medium text-primary">Receive</span>
                </Link>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
      {toHand.length > 0 ? (
        <section className="rounded-xl border border-primary/30 bg-primary/5 p-3 sm:p-4" aria-labelledby="to-hand-heading">
          <h2 id="to-hand-heading" className="mb-2 flex items-center gap-2 text-sm font-semibold">
            <Store className="size-4" aria-hidden /> Kept here for customers billed at another outlet
          </h2>
          <ul className="grid gap-2">
            {toHand.map((r) => (
              <li key={r.id} className="flex flex-wrap items-center gap-3 rounded-lg border bg-background px-3 py-2 text-sm">
                <div className="min-w-0 flex-1">
                  <p className="font-medium">
                    {formatQty(r.quantity)} {r.unit_code} {r.product_name}
                  </p>
                  <p className="text-xs text-muted-foreground">
                    Bill {r.invoice_number ?? ""} at {r.billed_outlet_name}
                    {r.customer_name ? ` · ${r.customer_name}` : ""}
                    {r.customer_phone ? ` · ${r.customer_phone}` : ""} · at {r.outlet_name}
                  </p>
                </div>
                {ctx.can("sales.create") || ctx.can("inventory.adjust") ? <HandOverButton id={r.id} label={r.product_name} /> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </div>
  );
}
