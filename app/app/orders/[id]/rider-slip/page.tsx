import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PrintToolbar, type PrintFormatLink } from "@/components/invoice/print-toolbar";
import { thermalCss } from "@/components/invoice/thermal-receipt";
import { kotCss } from "@/components/orders/kot-slip";
import { requirePage } from "@/lib/auth/context";
import { buildRiderSlip } from "@/lib/delivery/delivery";
import { loadRiders } from "@/lib/delivery/queries";
import { formatMobile } from "@/lib/gst";
import { formatQty } from "@/lib/money";
import { computeOrderBill, isBillableItem, orderBillOptions } from "@/lib/restaurant/bill";
import { itemDisplayName } from "@/lib/restaurant/labels";
import { loadOrder } from "@/lib/restaurant/queries";

export const metadata: Metadata = {
  title: "Print rider slip",
  robots: { index: false, follow: false },
};

type Paper = "thermal_80" | "thermal_58";
const PAPERS: readonly Paper[] = ["thermal_80", "thermal_58"];
const PAPER_LABELS: Record<Paper, string> = { thermal_80: "80mm", thermal_58: "58mm" };

type SearchParams = Record<string, string | string[] | undefined>;
const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** The rider's slip for an own delivery: address, phone, dishes, what to collect and the change. */
export default async function RiderSlipPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("orders.take");
  const { id } = await params;
  const sp = await searchParams;
  const detail = await loadOrder(ctx, id);
  if (!detail || detail.order.order_type !== "delivery") notFound();
  const { order, items } = detail;
  const outlet = ctx.outlets.find((o) => o.id === order.outlet_id);
  const riders = order.rider_id ? await loadRiders(ctx, order.outlet_id, { includeInactive: true }) : [];
  const rider = riders.find((r) => r.id === order.rider_id) ?? null;
  let total = 0;
  try {
    total = computeOrderBill(items, orderBillOptions(order, ctx.business)).totals.totalPaise;
  } catch {
    total = 0;
  }
  const slip = buildRiderSlip({
    outletName: outlet?.name ?? ctx.business.legal_name,
    orderNo: order.order_no,
    customerName: order.customer_name,
    phone: order.customer_phone ? formatMobile(order.customer_phone) : null,
    address: order.delivery_address,
    note: order.note,
    items: items.filter(isBillableItem).map((i) => ({ quantity: formatQty(i.quantity), name: itemDisplayName(i) })),
    totalPaise: total,
    collectMode: order.collect_mode ?? null,
    paid: order.status === "settled",
    payWithPaise: order.pay_with_paise ?? null,
    riderName: rider?.name ?? null,
    riderFloatPaise: rider?.float_paise ?? null,
  });

  const requested = first(sp.format);
  const paper: Paper = PAPERS.includes(requested as Paper) ? (requested as Paper) : ctx.business.default_print_format === "thermal_58" ? "thermal_58" : "thermal_80";
  const base = `/app/orders/${order.id}/rider-slip`;
  const formats: PrintFormatLink[] = PAPERS.map((p) => ({ label: PAPER_LABELS[p], href: `${base}?format=${p}`, active: p === paper }));
  const width = paper === "thermal_58" ? 58 : 80;
  const [title, ...rest] = slip.lines;

  return (
    <div className="min-h-screen flex-1 bg-zinc-100 print:min-h-0 print:bg-white">
      {/* Fixed CSS for the two roll widths only (no user input). */}
      <style dangerouslySetInnerHTML={{ __html: thermalCss(width) + kotCss(width) }} />
      <PrintToolbar formats={formats} backHref={`/app/orders/${order.id}`} autoPrint={first(sp.print) !== "0"} logoToggle={null} />
      <article className="thermal" aria-label={slip.title}>
        <p className="thermal-center thermal-title">Rider slip</p>
        <p className="kot-heading">{slip.title.toUpperCase()}</p>
        <p className="thermal-center thermal-bold">{title}</p>
        <div className="thermal-rule" />
        {rest.map((line, i) => (
          <p key={i} className={line === slip.collect || line === slip.change ? "thermal-bold" : undefined}>
            {line}
          </p>
        ))}
        {slip.warning ? (
          <>
            <div className="thermal-rule" />
            <p className="thermal-bold">{slip.warning}</p>
          </>
        ) : null}
        <div className="thermal-rule" />
        <p className="thermal-center thermal-small">Rider slip — not a bill</p>
      </article>
    </div>
  );
}
