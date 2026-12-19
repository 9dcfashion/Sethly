import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { PrintToolbar, type PrintFormatLink } from "@/components/invoice/print-toolbar";
import { thermalCss } from "@/components/invoice/thermal-receipt";
import { requireContext } from "@/lib/auth/context";
import { istClock, istDateLabel, MONEY_MODE_LABELS } from "@/lib/advances/format";
import { loadVoucher } from "@/lib/advances/queries";
import { formatDate } from "@/lib/dates";
import { amountInWords, COMPOSITION_DECLARATION, formatMobile, formatRate, stateLabel } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { uuid } from "@/lib/validation/common";

export const metadata: Metadata = {
  title: "Print voucher",
  robots: { index: false, follow: false },
};

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);

function Row({ label, value, bold }: { label: string; value: string; bold?: boolean }) {
  return (
    <div className={`thermal-row${bold ? " thermal-bold" : ""}`}>
      <span>{label}</span>
      <span className="thermal-amount">{value}</span>
    </div>
  );
}

/**
 * Receipt voucher (advance received, Rule 50) or refund voucher (advance paid
 * back, Rule 51) on the shop's thermal roll. Opens the print dialog by itself.
 */
export default async function PrintVoucherPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const ctx = await requireContext();
  if (!ctx.can(["sales.create", "sales.view_all", "orders.take", "reports.view"])) redirect("/app/no-access");
  const { id } = await params;
  const sp = await searchParams;
  if (!uuid.safeParse(id).success) notFound();
  const found = await loadVoucher(ctx, id);
  if (!found) notFound();
  const { voucher: v, order, against, availablePaise } = found;

  const paper = first(sp.format) === "thermal_58" ? 58 : 80;
  const base = `/app/preorders/vouchers/${v.id}/print`;
  const formats: PrintFormatLink[] = [
    { label: "80mm", href: `${base}?format=thermal_80`, active: paper === 80 },
    { label: "58mm", href: `${base}?format=thermal_58`, active: paper === 58 },
  ];

  const b = ctx.business;
  const outlet = ctx.outlets.find((o) => o.id === v.outlet_id);
  const address = [outlet?.address_line1 ?? b.address_line1, outlet?.address_line2 ?? b.address_line2, outlet?.city ?? b.city, outlet?.pincode ?? b.pincode]
    .filter(Boolean)
    .join(", ");
  const tax = Number(v.cgst_paise) + Number(v.sgst_paise) + Number(v.igst_paise);
  const half = Number(v.gst_rate) / 2;
  const receipt = v.kind === "receipt";
  const balance = receipt && Number(order.estimate_paise) > 0 ? Math.max(Number(order.estimate_paise) - availablePaise, 0) : null;

  return (
    <div className="min-h-screen flex-1 bg-zinc-100 print:bg-white">
      {/* Fixed CSS for one of two roll widths (no user input). */}
      <style dangerouslySetInnerHTML={{ __html: thermalCss(paper) }} />
      <PrintToolbar formats={formats} backHref={`/app/preorders/${order.id}`} autoPrint={first(sp.print) !== "0"} logoToggle={null} />
      <article className="thermal my-4 shadow print:my-0 print:shadow-none">
        <p className="thermal-shop thermal-center">{b.trade_name || b.legal_name}</p>
        {b.trade_name && b.trade_name !== b.legal_name ? <p className="thermal-center thermal-small">{b.legal_name}</p> : null}
        {address ? <p className="thermal-center thermal-small">{address}</p> : null}
        {v.seller_gstin ? <p className="thermal-center">GSTIN {v.seller_gstin}</p> : null}
        {outlet?.phone || b.phone ? <p className="thermal-center thermal-small">Ph {formatMobile(outlet?.phone ?? b.phone)}</p> : null}
        <div className="thermal-rule" />
        <p className="thermal-title thermal-center">{receipt ? "Receipt voucher" : "Refund voucher"}</p>
        <p className="thermal-center thermal-small">{receipt ? "Advance received" : "Advance paid back"}</p>
        <div className="thermal-rule" />
        <Row label="No." value={v.voucher_number} bold />
        <Row label="Date" value={formatDate(v.voucher_date)} />
        {against ? <Row label="Against receipt" value={`${against.voucher_number} (${formatDate(against.voucher_date)})`} /> : null}
        <Row label={order.kind === "booking" ? "Booking" : "Order"} value={`#${order.order_no}`} />
        <div className="thermal-rule" />
        <p className="thermal-bold">{v.customer_name}</p>
        {v.customer_phone ? <p className="thermal-small">{formatMobile(v.customer_phone)}</p> : null}
        {v.customer_gstin ? <p className="thermal-small">GSTIN {v.customer_gstin}</p> : null}
        {v.customer_address ? <p className="thermal-small">{v.customer_address}</p> : null}
        <div className="thermal-rule" />
        <p>{v.description}</p>
        <p className="thermal-small">
          {order.kind === "booking" ? "On" : "Ready by"} {istDateLabel(order.due_at)}, {istClock(order.due_at)}
        </p>
        <div className="thermal-rule" />
        {tax > 0 ? (
          <>
            <Row label="Taxable value" value={formatINR(Number(v.taxable_paise))} />
            {Number(v.igst_paise) > 0 ? (
              <Row label={`IGST ${formatRate(v.gst_rate)}`} value={formatINR(Number(v.igst_paise))} />
            ) : (
              <>
                <Row label={`CGST ${formatRate(half)}`} value={formatINR(Number(v.cgst_paise))} />
                <Row label={`SGST ${formatRate(half)}`} value={formatINR(Number(v.sgst_paise))} />
              </>
            )}
          </>
        ) : null}
        <Row label={receipt ? "Advance received" : "Amount refunded"} value={formatINR(v.amount_paise)} bold />
        <p className="thermal-small">{amountInWords(v.amount_paise)}</p>
        <Row label={receipt ? "Paid by" : "Paid back by"} value={`${MONEY_MODE_LABELS[v.mode]}${v.reference ? ` · ${v.reference}` : ""}`} />
        {balance !== null && balance > 0 ? <Row label="Balance to pay" value={formatINR(balance)} /> : null}
        <div className="thermal-rule" />
        <p className="thermal-small">Place of supply: {stateLabel(v.place_of_supply_state)}</p>
        <p className="thermal-small">Tax payable on reverse charge: No</p>
        {tax === 0 && b.gst_scheme === "regular" && v.supply_kind === "goods" ? (
          <p className="thermal-small">No GST on an advance for goods. GST is charged on the final invoice.</p>
        ) : null}
        {b.gst_scheme === "composition" ? <p className="thermal-small">{COMPOSITION_DECLARATION}</p> : null}
        {tax > 0 && receipt ? <p className="thermal-small">GST on this advance is adjusted on the final invoice.</p> : null}
        {v.note ? <p className="thermal-small">Note: {v.note}</p> : null}
        <div className="thermal-rule" />
        <p className="thermal-center thermal-small">For {b.trade_name || b.legal_name}</p>
        <p className="thermal-center thermal-small" style={{ marginTop: "8mm" }}>
          {b.signatory_label || "Authorised Signatory"}
        </p>
      </article>
    </div>
  );
}
