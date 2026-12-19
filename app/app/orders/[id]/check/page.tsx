import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { CircleSlash, Clock, ReceiptText } from "lucide-react";
import type { PrintFormatLink } from "@/components/invoice/print-toolbar";
import { thermalCss } from "@/components/invoice/thermal-receipt";
import { CheckSlip, type CheckHeader, type CheckMeta } from "@/components/settle/check-slip";
import { CheckToolbar } from "@/components/settle/check-toolbar";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDateTime } from "@/lib/dates";
import { upiPaymentUri } from "@/lib/gst";
import { qrDataUrl } from "@/lib/invoices/qr";
import { orderBillOptions } from "@/lib/restaurant/bill";
import { ORDER_TYPE, orderTitle } from "@/lib/restaurant/labels";
import { loadOrder } from "@/lib/restaurant/queries";
import { loadFoodTypes, loadStaffName } from "@/lib/settle/load";
import { isPlaceholderGuestName } from "@/lib/settle/sale";
import { splitBills, unpaidBills } from "@/lib/settle/split";
import { loadTableBillExtras, withSplitColumns } from "@/lib/table-bills/load";
import { logoUrl } from "@/lib/storage";
import { uuid } from "@/lib/validation/common";

export const metadata: Metadata = {
  title: "Print check",
  robots: { index: false, follow: false },
};

type SearchParams = Record<string, string | string[] | undefined>;
type Paper = "thermal_80" | "thermal_58";

const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
const PAPERS: Array<{ format: Paper; label: string }> = [
  { format: "thermal_80", label: "80mm" },
  { format: "thermal_58", label: "58mm" },
];

/** Extra slip styles for the check, on top of the invoice's thermal styles. */
function checkCss(paper: 80 | 58): string {
  const font = paper === 80 ? 12 : 10;
  return `
.check-break { break-after: page; page-break-after: always; }
.thermal .check-mark { margin-right: 1.2mm; vertical-align: -0.12em; width: ${font}px; height: ${font}px; }
.check-banner { margin-top: 2.5mm !important; padding: 1.5mm 1mm; border: 2px solid #000; text-align: center; font-weight: 800; font-size: ${font + 2}px; letter-spacing: 0.03em; }
@media print {
  html, body { height: auto !important; min-height: 0 !important; overflow: visible !important; }
}
`;
}

/** The time the check is printed, in IST (kept out of the component body: it changes on every render). */
function printedAt(): string {
  return `Printed ${formatDateTime(new Date())}`;
}

function Message({ icon, title, description, href, label }: { icon: typeof ReceiptText; title: string; description: string; href: string; label: string }) {
  return (
    <div className="mx-auto w-full max-w-lg px-4 py-10">
      <EmptyState
        icon={icon}
        title={title}
        description={description}
        action={
          <Button asChild>
            <Link href={href}>{label}</Link>
          </Button>
        }
      />
    </div>
  );
}

/**
 * The printed check (pre-bill) of an order: what the guest will pay, the UPI
 * QR with the amount, and "This is not a tax invoice". Printing it marks the
 * order as "check printed". `?bill=n` prints one split bill; `?print=0` opens
 * it without printing.
 */
export default async function CheckPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage(["orders.take", "sales.create"]);
  const { id } = await params;
  const sp = await searchParams;
  if (!uuid.safeParse(id).success) notFound();

  // Split parts ("shared by 3") and discounts of single split bills come with the order.
  const [detail, extras] = await Promise.all([loadOrder(ctx, id), loadTableBillExtras(ctx, id)]);
  if (!detail || detail.order.business_id !== ctx.business.id) notFound();
  const { order, table, bills } = detail;
  const items = withSplitColumns(detail.items, extras);
  const orderHref = `/app/orders/${order.id}`;
  const payHref = ctx.can("sales.create") ? `${orderHref}/settle` : null;

  if (order.status === "cancelled") {
    return <Message icon={CircleSlash} title="This order was cancelled" description="There is nothing to print." href="/app/orders" label="Back to orders" />;
  }
  if (order.status === "pending") {
    return (
      <Message
        icon={Clock}
        title="Accept this order first"
        description="It is still waiting for staff. Accept it, then print the check."
        href={orderHref}
        label="Open the order"
      />
    );
  }

  const business = ctx.business;
  const split = splitBills(items, bills, { ...orderBillOptions(order, business), billDiscounts: extras.billDiscounts });
  if (!split.ok) {
    return <Message icon={ReceiptText} title="The check could not be worked out" description={split.error} href={orderHref} label="Back to the order" />;
  }
  if (split.bills.length === 0) {
    return (
      <Message icon={ReceiptText} title="Nothing to print yet" description="Add dishes to the order first." href={orderHref} label="Open the order" />
    );
  }

  // ?bill=n prints one split bill; a number the order does not have prints every unpaid bill.
  const asked = Number(first(sp.bill));
  const wanted = Number.isInteger(asked) && split.bills.some((b) => b.billNo === asked) ? asked : 0;
  const unpaid = unpaidBills(split.bills);
  const toPrint = wanted > 0 ? unpaid.filter((b) => b.billNo === wanted) : unpaid;
  if (order.status === "settled" || toPrint.length === 0) {
    return (
      <Message
        icon={ReceiptText}
        title={unpaid.length === 0 ? "This order is paid" : "This bill is paid"}
        description="Print the GST bill from the order's payment screen or from Sales."
        href={payHref ?? orderHref}
        label={payHref ? "Open payment" : "Back to the order"}
      />
    );
  }

  const requested = first(sp.format);
  const format: Paper =
    requested === "thermal_58" || requested === "thermal_80"
      ? requested
      : business.default_print_format === "thermal_58"
        ? "thermal_58"
        : "thermal_80";
  const paper = format === "thermal_58" ? 58 : 80;

  const outlet = ctx.outlets.find((o) => o.id === order.outlet_id) ?? null;
  const name = business.trade_name || business.legal_name;
  const registered = business.gst_scheme !== "unregistered";
  const staffId = order.captain_id ?? order.created_by;
  // The outlet's own address when it has one, else the business address (never a mix of both).
  const address = outlet && (outlet.address_line1 || outlet.city) ? outlet : business;
  const payee = name;

  const [staffName, foodTypes, qrs] = await Promise.all([
    loadStaffName(ctx, staffId),
    loadFoodTypes(ctx, items.map((i) => i.product_id)),
    Promise.all(
      toPrint.map((b) =>
        business.upi_id && b.bill.totals.totalPaise > 0
          ? qrDataUrl(
              upiPaymentUri({ upiId: business.upi_id, payeeName: payee, amountPaise: b.bill.totals.totalPaise, note: `Order ${order.order_no}` }),
              320,
            )
          : Promise.resolve(null),
      ),
    ),
  ]);

  const header: CheckHeader = {
    name,
    legalName: business.trade_name && business.trade_name !== business.legal_name ? business.legal_name : null,
    outletName: outlet && outlet.name.trim().toLowerCase() !== name.trim().toLowerCase() ? outlet.name : null,
    addressLines: [address.address_line1, address.address_line2, [address.city, address.pincode].filter(Boolean).join(" ")].filter(
      (line): line is string => !!line && line.trim() !== "",
    ),
    phone: outlet?.phone ?? business.phone,
    gstin: registered ? (outlet?.gstin ?? business.gstin) : null,
    fssai: outlet?.fssai_number ?? business.fssai_number,
    logoSrc: logoUrl(business.logo_path),
  };
  const guestName = order.customer_name && !isPlaceholderGuestName(order.customer_name) ? order.customer_name : null;
  const meta: CheckMeta = {
    title: orderTitle({ order_type: order.order_type, order_no: order.order_no, table_name: table?.name ?? null }),
    orderNo: order.order_no,
    orderType: ORDER_TYPE[order.order_type].label,
    area: table?.area_name ?? null,
    guests: order.guests,
    staff: staffName ? `${order.captain_id ? "Captain" : "Staff"}: ${staffName}` : null,
    guestName,
    printedAt: printedAt(),
  };

  const autoPrint = first(sp.print) !== "0";
  // Changing the paper keeps the bill and the preview choice.
  const suffix = `${wanted > 0 ? `&bill=${wanted}` : ""}${autoPrint ? "" : "&print=0"}`;
  const formats: PrintFormatLink[] = PAPERS.map((p) => ({
    label: p.label,
    href: `${orderHref}/check?format=${p.format}${suffix}`,
    active: p.format === format,
  }));
  const canEdit = ctx.can("orders.take");

  return (
    <div className="min-h-screen flex-1 bg-zinc-100 print:min-h-0 print:bg-white">
      {/* Paper size and slip styles for the chosen roll width: built from two fixed widths, no user input. */}
      <style dangerouslySetInnerHTML={{ __html: thermalCss(paper) + checkCss(paper) }} />
      <CheckToolbar
        orderId={order.id}
        markBilled={canEdit && order.status === "open"}
        canReopen={canEdit && (order.status === "billed" || (order.status === "open" && autoPrint))}
        autoPrint={autoPrint}
        formats={formats}
        backHref={orderHref}
        payHref={payHref}
      />
      {toPrint.map((b, i) => (
        <CheckSlip
          key={b.billNo}
          header={header}
          meta={meta}
          bill={b.bill}
          billNo={b.billNo}
          billCount={split.bills.length}
          items={items}
          foodTypes={foodTypes}
          discount={extras.billDiscounts[b.billNo] ?? order.discount}
          serviceChargePercent={order.service_charge_percent}
          upi={business.upi_id && qrs[i] ? { qr: qrs[i] as string, id: business.upi_id } : null}
          breakAfter={i < toPrint.length - 1}
        />
      ))}
    </div>
  );
}
