import type { Metadata } from "next";
import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { PrintToolbar } from "@/components/invoice/print-toolbar";
import { thermalCss } from "@/components/invoice/thermal-receipt";
import { requireContext } from "@/lib/auth/context";
import { formatDateTime } from "@/lib/dates";
import { formatQty } from "@/lib/money";
import { uuid } from "@/lib/validation/common";

export const metadata: Metadata = {
  title: "Cancel slip",
  robots: { index: false, follow: false },
};

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

/**
 * Wave 3 controls (D23 16:05): the slip for the decorating table / kitchen when a pre-order that
 * was already being made is cancelled: STOP, what it was, who cancelled it and who approved it.
 * Opens the print dialog by itself (a thermal slip).
 */
export default async function CancelSlipPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const ctx = await requireContext();
  if (!ctx.can(["sales.create", "orders.take", "kitchen.use"])) redirect("/app/no-access");
  const { id } = await params;
  const sp = await searchParams;
  if (!uuid.safeParse(id).success) notFound();

  const { data: orderRow } = await ctx.supabase
    .from("advance_orders")
    .select("id, order_no, status, customer_name, due_at, cancelled_at, cancelled_by, cancel_reason, outlet_id")
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  if (!orderRow) notFound();
  const order = orderRow as {
    id: string;
    order_no: number;
    status: string;
    customer_name: string;
    due_at: string;
    cancelled_at: string | null;
    cancelled_by: string | null;
    cancel_reason: string | null;
    outlet_id: string;
  };
  const [itemsRes, logRes, personRes] = await Promise.all([
    ctx.supabase.from("advance_order_items").select("line_no, description, quantity, unit_code, note").eq("order_id", id).order("line_no"),
    ctx.supabase
      .from("advance_order_changes")
      .select("summary, created_at")
      .eq("order_id", id)
      .like("summary", "Cancelled after it went for making%")
      .order("created_at", { ascending: false })
      .limit(1),
    order.cancelled_by ? ctx.supabase.from("profiles").select("full_name, email").eq("id", order.cancelled_by).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const items = (itemsRes.data ?? []) as Array<{ line_no: number; description: string; quantity: number | string; unit_code: string; note: string | null }>;
  const approvedLine = ((logRes.data ?? []) as Array<{ summary: string }>)[0]?.summary ?? null;
  const approvedBy = approvedLine?.match(/approved by (.+)$/)?.[1] ?? null;
  const person = personRes.data as { full_name: string | null; email: string | null } | null;
  const cancelledBy = person ? person.full_name?.trim() || person.email?.split("@")[0] || "Staff" : null;
  const outletName = ctx.outlets.find((o) => o.id === order.outlet_id)?.name ?? ctx.business.trade_name ?? ctx.business.legal_name;

  return (
    <div className="flex min-h-screen flex-1 flex-col items-center bg-zinc-100 print:bg-white">
      <style dangerouslySetInnerHTML={{ __html: thermalCss(80) }} />
      <PrintToolbar formats={[]} backHref={`/app/preorders/${order.id}`} autoPrint={first(sp.print) !== "0" && order.status === "cancelled"} logoToggle={null} />
      <article className="thermal my-4 shadow print:my-0 print:shadow-none">
        <p className="thermal-shop thermal-center">*** CANCELLED ***</p>
        <p className="thermal-center">STOP MAKING · ORDER #{order.order_no}</p>
        <p className="thermal-center thermal-small">{outletName}</p>
        <hr />
        <p>For: {order.customer_name}</p>
        <p>Was due: {formatDateTime(order.due_at)}</p>
        <hr />
        {items.map((i) => (
          <div key={i.line_no}>
            <p>
              {formatQty(i.quantity)} {i.unit_code} × {i.description}
            </p>
            {i.note ? <p className="thermal-small">{i.note}</p> : null}
          </div>
        ))}
        <hr />
        {order.status === "cancelled" ? (
          <>
            <p>
              Cancelled {order.cancelled_at ? formatDateTime(order.cancelled_at) : ""}
              {cancelledBy ? ` by ${cancelledBy}` : ""}
            </p>
            {approvedBy ? <p>Approved by {approvedBy}</p> : null}
            {order.cancel_reason ? <p className="thermal-small">Reason: {order.cancel_reason}</p> : null}
            <hr />
            <p className="thermal-small">Base or parts already made? Keep them for the display: enter them in Made today so they are sold, not lost.</p>
          </>
        ) : (
          <p>This order is not cancelled.</p>
        )}
      </article>
      {ctx.can("inventory.adjust") && order.status === "cancelled" ? (
        <p className="no-print mb-6 text-sm">
          <Link href={`/app/inventory/production?outlet=${order.outlet_id}`} className="font-medium text-primary underline-offset-4 hover:underline">
            Put what was already made into display stock (Made today)
          </Link>
        </p>
      ) : null}
    </div>
  );
}
