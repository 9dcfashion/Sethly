import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { PrintToolbar, type PrintFormatLink } from "@/components/invoice/print-toolbar";
import { thermalCss } from "@/components/invoice/thermal-receipt";
import { ReceiptShareButton } from "@/components/khata/receipt-share-button";
import { requireContext } from "@/lib/auth/context";
import { formatDate, formatDateTime } from "@/lib/dates";
import { amountInWords, formatMobile } from "@/lib/gst";
import { isUuid } from "@/lib/invoices/token";
import { loadReceipt } from "@/lib/khata/queries";
import { RECEIPT_MODE_LABELS } from "@/lib/khata/types";
import { formatINR } from "@/lib/money";

export const metadata: Metadata = {
  title: "Print receipt",
  robots: { index: false, follow: false },
};

type Paper = "thermal_80" | "thermal_58";
const FORMATS: readonly Paper[] = ["thermal_80", "thermal_58"];
const FORMAT_LABELS: Record<Paper, string> = { thermal_80: "80mm", thermal_58: "58mm" };

type SearchParams = Record<string, string | string[] | undefined>;
const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);
const money = (paise: number) => formatINR(paise, { symbol: false });

function Row({ left, right, bold }: { left: React.ReactNode; right: React.ReactNode; bold?: boolean }) {
  return (
    <div className={`thermal-row${bold ? " thermal-bold" : ""}`}>
      <span>{left}</span>
      <span className="thermal-amount">{right}</span>
    </div>
  );
}

const Rule = () => <div className="thermal-rule" role="presentation" />;

/** The receipt for money received against a customer's khata, on a roll printer. */
export default async function KhataReceiptPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const ctx = await requireContext();
  if (!ctx.can(["customers.view", "sales.create"])) redirect("/app/no-access");

  const { id } = await params;
  if (!isUuid(id)) notFound();
  const sp = await searchParams;

  // khata_receipt checks customers.view for the receipt's business.
  const receipt = await loadReceipt(ctx, id);
  if (!receipt) notFound();

  const requested = first(sp.format);
  const format: Paper = FORMATS.includes(requested as Paper)
    ? (requested as Paper)
    : ctx.business.default_print_format === "thermal_58"
      ? "thermal_58"
      : "thermal_80";
  const autoPrint = first(sp.print) === "1";
  const base = `/app/khata/receipts/${receipt.id}`;
  const formats: PrintFormatLink[] = FORMATS.map((f) => ({ label: FORMAT_LABELS[f], href: `${base}?format=${f}`, active: f === format }));

  const b = ctx.business;
  const shopName = b.trade_name?.trim() || b.legal_name;
  const address = [b.address_line1, b.address_line2, [b.city, b.pincode].filter(Boolean).join(" ")].filter(Boolean);
  const settledNow = receipt.settled.filter((s) => !s.reversed);
  const balance = receipt.balance_after_paise;

  return (
    <div className="min-h-screen flex-1 bg-zinc-100 print:bg-white">
      {/* Fixed CSS for two roll widths only (no user input), so injecting it as-is is safe. */}
      <style dangerouslySetInnerHTML={{ __html: thermalCss(format === "thermal_58" ? 58 : 80) }} />
      <PrintToolbar formats={formats} backHref={`/app/customers/${receipt.customer.id}`} autoPrint={autoPrint} logoToggle={null} />
      <ReceiptShareButton
        customerId={receipt.customer.id}
        phone={receipt.customer.phone}
        message={{
          shop: shopName,
          customerName: receipt.customer.name,
          receiptNumber: receipt.number,
          date: receipt.date,
          amountPaise: receipt.amount_paise,
          mode: receipt.mode,
          settled: settledNow.map((s) => ({ label: s.label, amountPaise: s.amount_paise })),
          balanceAfterPaise: balance,
          chequePending: receipt.cheque_status === "pending",
        }}
      />

      <article className="thermal my-4 shadow-sm print:my-0 print:shadow-none" aria-label={`Receipt ${receipt.number}`}>
        <header className="thermal-center">
          <p className="thermal-shop">{shopName}</p>
          {address.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
          {b.phone ? <p>Ph: {b.phone}</p> : null}
          {b.gstin ? <p className="thermal-bold">GSTIN: {b.gstin}</p> : null}
        </header>

        <Rule />
        <p className="thermal-center thermal-title">Payment receipt</p>
        <Row left={`No: ${receipt.number}`} right={formatDate(receipt.date)} />
        <p className="thermal-small">Saved {formatDateTime(receipt.created_at)}</p>
        <Rule />
        <p>Received from: <span className="thermal-bold">{receipt.customer.name}</span></p>
        {receipt.customer.phone ? <p>Ph: {formatMobile(receipt.customer.phone)}</p> : null}
        {receipt.customer.gstin ? <p>GSTIN: {receipt.customer.gstin}</p> : null}
        {receipt.payer_name ? <p>Paid by: {receipt.payer_name}</p> : null}

        <Rule />
        <div className="thermal-row thermal-total">
          <span>AMOUNT</span>
          <span className="thermal-amount">{formatINR(receipt.amount_paise)}</span>
        </div>
        <p className="thermal-small thermal-words">{amountInWords(receipt.amount_paise)}</p>
        <p>
          Mode: {RECEIPT_MODE_LABELS[receipt.mode]}
          {receipt.reference ? ` (${receipt.reference})` : ""}
        </p>
        {receipt.note ? <p className="thermal-wrap">Note: {receipt.note}</p> : null}
        {receipt.cheque_status === "pending" ? (
          <p className="thermal-bold thermal-wrap">Cheque not cleared yet: taken off the khata when it clears.</p>
        ) : receipt.cheque_status === "cleared" && receipt.cheque_cleared_on ? (
          <p className="thermal-wrap">Cheque cleared on {formatDate(receipt.cheque_cleared_on)}.</p>
        ) : receipt.cheque_status === "bounced" ? (
          <p className="thermal-bold thermal-wrap">
            Cheque returned unpaid{receipt.cheque_bounced_on ? ` on ${formatDate(receipt.cheque_bounced_on)}` : ""}. Nothing is paid by it.
          </p>
        ) : null}

        {receipt.settled.length > 0 ? (
          <>
            <Rule />
            <p className="thermal-bold">Set against</p>
            {receipt.settled.map((s, i) => (
              <div key={`${s.id}-${i}`} className="thermal-item">
                <Row left={`${s.label}${s.date ? ` ${formatDate(s.date)}` : ""}`} right={money(s.amount_paise)} />
                {s.reversed ? (
                  <p className="thermal-small">
                    {receipt.cheque_status === "bounced" ? "  (cheque returned; due again)" : "  (bill cancelled later; back on the khata)"}
                  </p>
                ) : null}
              </div>
            ))}
          </>
        ) : null}
        {receipt.advance_paise > 0 ? <Row left="Kept as advance" right={money(receipt.advance_paise)} /> : null}

        <Rule />
        <Row
          left={balance < 0 ? "Advance after this payment" : "Khata balance after this payment"}
          right={formatINR(Math.abs(balance))}
          bold
        />
        <Rule />
        {receipt.received_by ? <p>Received by: {receipt.received_by}</p> : null}
        {receipt.outlet ? <p>At: {receipt.outlet.name}</p> : null}
        <p className="thermal-small thermal-center thermal-declaration">
          This is a receipt for money received against your account. It is not a tax invoice.
        </p>
        <p className="thermal-center thermal-footer">Thank you</p>
      </article>
    </div>
  );
}
