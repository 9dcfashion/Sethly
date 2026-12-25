import { Fragment } from "react";
import {
  FREE_LABEL,
  INVOICE_PART_LABELS,
  codeLabel,
  isCountUnit,
  quantityLabels,
  quantitySummary,
  type InvoiceView,
  type InvoiceViewLine,
} from "@/lib/invoices/view";
import { formatINR, formatUnitPrice } from "@/lib/money";

const money = (paise: number) => (Number.isInteger(paise) ? formatINR(paise, { symbol: false }) : formatUnitPrice(paise, { symbol: false }));

function Row({ left, right, bold }: { left: React.ReactNode; right: React.ReactNode; bold?: boolean }) {
  return (
    <div className={`thermal-row${bold ? " thermal-bold" : ""}`}>
      <span>{left}</span>
      <span className="thermal-amount">{right}</span>
    </div>
  );
}

const Rule = () => <div className="thermal-rule" role="presentation" />;

/** What each line of the slip prints under its name. */
interface LineOptions {
  /** Units after counted quantities ("2 PCS"): shop slips print them, compact restaurant slips do not. */
  countUnits: boolean;
  /** HSN under each line (otherwise printed once for the bill). */
  hsn: boolean;
  /** GST rate under each line (otherwise it is in the GST summary). */
  gst: boolean;
}

function quantityText(line: InvoiceViewLine, options: LineOptions): string {
  return line.unit && (options.countUnits || !isCountUnit(line.unit)) ? `${line.quantity} ${line.unit}` : line.quantity;
}

function Detail({ parts }: { parts: Array<string | null | false> }) {
  const kept = parts.filter(Boolean);
  return kept.length > 0 ? <p className="thermal-small">{`  ${kept.join(" | ")}`}</p> : null;
}

/**
 * One line of the slip, drawn by kind (see InvoiceLineKind): an item takes a name row and a
 * "qty x price" row, an add-on one indented row under its dish, a free dish says "Free", and a
 * charge (service charge) is a single row with its GST explained when it is added on top.
 */
function SlipLine({ line, options }: { line: InvoiceViewLine; options: LineOptions }) {
  const qty = quantityText(line, options);
  const cess = line.cessPaise > 0 ? `Cess ${money(line.cessPaise)}` : null;
  const discount = line.discountPaise > 0 ? `Disc -${money(line.discountPaise)}` : null;
  const taxed = !!line.gstRate && line.cgstPaise + line.sgstPaise + line.igstPaise > 0;

  switch (line.kind ?? "item") {
    case "addon":
      return (
        <div className="thermal-item">
          <Row
            left={`  ${line.description}${line.quantity === "1" ? "" : ` ${qty} x ${money(line.unitPricePaise)}`}`}
            right={money(line.totalPaise)}
          />
          <Detail parts={[cess, discount]} />
        </div>
      );
    case "free":
      return (
        <div className="thermal-item">
          <p className="thermal-item-name">{line.description}</p>
          <Row left={`  ${qty}`} right={line.totalPaise === 0 ? FREE_LABEL : money(line.totalPaise)} />
        </div>
      );
    case "charge":
      return (
        <div className="thermal-item">
          <Row left={line.description} right={money(line.totalPaise)} />
          <Detail
            parts={[
              // "50.00 + GST 5%" says why 10% of the food shows as 52.50.
              taxed && !line.priceIncludesTax ? `${money(line.unitPricePaise)} + GST ${line.gstRate}` : null,
              taxed && line.priceIncludesTax && options.gst ? `GST ${line.gstRate}` : null,
              cess,
              discount,
            ]}
          />
        </div>
      );
    default:
      return (
        <div className="thermal-item">
          <p className="thermal-item-name">{line.description}</p>
          <Row left={`  ${qty} x ${money(line.unitPricePaise)}`} right={money(line.totalPaise)} />
          <Detail
            parts={[
              line.mrpPaise ? `MRP ${money(line.mrpPaise)}` : null,
              options.hsn && line.hsn ? `HSN ${line.hsn}` : null,
              options.gst && line.gstRate ? `GST ${line.gstRate}` : null,
              cess,
              discount,
            ]}
          />
        </div>
      );
  }
}

/**
 * The thermal slip (80mm or 58mm). Plain markup styled by the print page's
 * <style> block: monospace, fixed width, no colours, nothing a receipt printer cannot draw.
 *
 * A restaurant bill (view.restaurant) is compact: its note ("Order #41 · Table 7", the pickup
 * token) prints large under the bill number, and when the whole bill shares one HSN/SAC code and
 * one GST rate they print once for the bill instead of under every dish.
 */
export function ThermalReceipt({
  view,
  logoSrc,
  upiQr,
  cashier,
  reprintNo = 0,
  irnQr = null,
}: {
  view: InvoiceView;
  logoSrc: string | null;
  upiQr: string | null;
  /** PNG data URL of the e-invoice's signed QR code (view.irn). */
  irnQr?: string | null;
  cashier: string | null;
  /** 1 for the first reprint of this bill, 2 for the next…: the slip then says DUPLICATE. */
  reprintNo?: number;
}) {
  const t = view.totals;
  // "Total Items: 3 / Total Qty: 7" under the items (add-ons and charges are not counted).
  const summary = quantitySummary(view.lines);
  const quantities = summary ? quantityLabels(summary) : null;
  const received = view.payments.filter((p) => p.mode !== "credit");
  const compact = !!view.restaurant;
  const codes = [...new Set(view.lines.map((l) => l.hsn).filter((code) => code.length > 0))];
  const options: LineOptions = {
    countUnits: !compact,
    hsn: !compact || codes.length > 1,
    gst: !compact || view.taxSummary.length > 1,
  };
  // The one code of a compact bill, printed once under the items.
  const billCode = compact && view.showHsn && codes.length === 1 ? `${codeLabel(view)}: ${codes[0]}` : null;

  return (
    <article className="thermal" aria-label={`${view.title} ${view.number}`}>
      {reprintNo > 0 ? <p className="thermal-center thermal-bold">*** DUPLICATE · reprint {reprintNo} ***</p> : null}
      <header className="thermal-center">
        {logoSrc ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={logoSrc} alt="" className="thermal-logo" />
        ) : null}
        <p className="thermal-shop">{view.seller.name}</p>
        {/* Optional: a slip saved on the device before taglines existed has none. */}
        {view.tagline ? <p className="thermal-small thermal-bold">{view.tagline}</p> : null}
        {view.seller.legalName ? <p>{view.seller.legalName}</p> : null}
        {view.seller.addressLines.map((line, i) => (
          <p key={i}>{line}</p>
        ))}
        {view.seller.state ? <p>{view.seller.state}</p> : null}
        {view.seller.phone ? <p>Ph: {view.seller.phone}</p> : null}
        {view.seller.gstin ? <p className="thermal-bold">GSTIN: {view.seller.gstin}</p> : null}
        {view.fssai ? <p className="thermal-bold">{view.fssai}</p> : null}
      </header>

      <Rule />
      <p className="thermal-center thermal-title">{view.title}</p>
      {view.cancelled ? <p className="thermal-center thermal-bold">*** CANCELLED ***</p> : null}
      <Row left={`No: ${view.number}`} right={view.date} />
      {view.notes ? (
        compact ? (
          <p className="thermal-center thermal-note">{view.notes}</p>
        ) : (
          <p className="thermal-wrap">Note: {view.notes}</p>
        )
      ) : null}
      {cashier ? <p>Cashier: {cashier}</p> : null}
      {view.recipient ? (
        <div>
          {view.recipient.name ? <p>Customer: {view.recipient.name}</p> : null}
          {view.recipient.phone ? <p>Ph: {view.recipient.phone}</p> : null}
          {view.recipient.addressLines.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
          {view.recipient.state ? <p>State: {view.recipient.state}</p> : null}
          {view.recipient.gstin ? <p>GSTIN: {view.recipient.gstin}</p> : null}
        </div>
      ) : null}
      {view.placeOfSupply ? <p>Place of supply: {view.placeOfSupply}</p> : null}
      {view.reverseCharge === "Yes" ? <p>Reverse charge: Yes</p> : null}

      <Rule />
      <Row left="Item" right="Amount" bold />
      <Rule />
      {view.lines.map((line, i) => (
        <Fragment key={line.lineNo}>
          {/* D01: a bill with restaurant service and goods prints each part under its own heading. */}
          {line.part && line.part !== view.lines[i - 1]?.part ? <p className="thermal-bold">{INVOICE_PART_LABELS[line.part]}</p> : null}
          <SlipLine line={line} options={options} />
        </Fragment>
      ))}
      {billCode ? <p className="thermal-small">{billCode}</p> : null}
      <Rule />
      {quantities ? (
        <>
          <Row left={quantities.items} right={quantities.quantity} bold />
          <Rule />
        </>
      ) : null}

      {view.showTax ? (
        <Row left="Taxable value" right={money(t.taxablePaise)} />
      ) : (
        <Row left="Subtotal" right={money(t.subtotalPaise)} />
      )}
      {t.discountPaise > 0 ? <Row left={view.showTax ? "Discount given" : "Discount"} right={`-${money(t.discountPaise)}`} /> : null}
      {/* Wave 3: the coupon code given (part of the discount above). */}
      {view.coupon ? <p className="thermal-small">{`  incl. coupon ${view.coupon.code} -${money(view.coupon.discountPaise)}`}</p> : null}
      {view.showTax && !view.interState ? <Row left="CGST" right={money(t.cgstPaise)} /> : null}
      {view.showTax && !view.interState ? <Row left={view.stateTax ?? "SGST"} right={money(t.sgstPaise)} /> : null}
      {view.showTax && view.interState ? <Row left="IGST" right={money(t.igstPaise)} /> : null}
      {view.showCess ? <Row left="Cess" right={money(t.cessPaise)} /> : null}
      {t.roundOffPaise !== 0 ? (
        <Row left="Round off" right={`${t.roundOffPaise > 0 ? "+" : ""}${money(t.roundOffPaise)}`} />
      ) : null}
      <Rule />
      <div className="thermal-row thermal-total">
        <span>TOTAL</span>
        <span className="thermal-amount">{formatINR(t.totalPaise)}</span>
      </div>
      <Rule />
      {view.savedPaise && view.savedPaise > 0 ? (
        <p className="thermal-center thermal-bold">You saved {formatINR(view.savedPaise)} on MRP</p>
      ) : null}

      {view.taxSummary.length > 0 ? (
        <div className="thermal-small">
          <p className="thermal-bold">GST summary</p>
          {view.taxSummary.map((row) => (
            <Row
              key={row.gstRate}
              left={`${row.rateLabel} on ${money(row.taxablePaise)}`}
              right={
                view.interState
                  ? `IGST ${money(row.igstPaise)}`
                  : `C ${money(row.cgstPaise)} ${view.stateTax === "UTGST" ? "U" : "S"} ${money(row.sgstPaise)}`
              }
            />
          ))}
          <Rule />
        </div>
      ) : null}

      {view.cancelled ? null : (
        <div>
          {received.map((p, i) => (
            <Row key={i} left={`${p.isCollection ? "Received" : "Paid"}: ${p.label}`} right={money(p.amountPaise)} />
          ))}
          {view.amountDuePaise > 0 ? <Row left="BALANCE DUE" right={formatINR(view.amountDuePaise)} bold /> : null}
        </div>
      )}

      <p className="thermal-small thermal-words">{view.amountInWords}</p>

      {view.upi && upiQr ? (
        <div className="thermal-center thermal-qr-block">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={upiQr} alt={`UPI QR code to pay ${formatINR(view.upi.amountPaise)}`} className="thermal-qr" />
          <p>{view.upi.due ? "Scan to pay" : "UPI"} {formatINR(view.upi.amountPaise)}</p>
          <p className="thermal-small">{view.upi.id}</p>
        </div>
      ) : null}

      {view.irn ? (
        <div className="thermal-center thermal-qr-block">
          {irnQr ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={irnQr} alt="E-invoice QR code" className="thermal-qr" />
          ) : null}
          <p className="thermal-small" style={{ wordBreak: "break-all" }}>IRN: {view.irn.irn}</p>
          <p className="thermal-small">Ack No: {view.irn.ackNo}</p>
        </div>
      ) : null}

      {view.declaration ? <p className="thermal-small thermal-center thermal-declaration">{view.declaration}</p> : null}
      {view.cancelled && view.cancelReason ? <p className="thermal-small">Cancelled: {view.cancelReason}</p> : null}
      {view.terms.length > 0 ? (
        <div className="thermal-small thermal-terms">
          {view.terms.map((line, i) => (
            <p key={i}>{line}</p>
          ))}
        </div>
      ) : null}
      <div className="thermal-sign">
        <p className="thermal-bold">{view.signatoryFor}</p>
        <p>{view.signatoryLabel}</p>
      </div>
      {view.footer ? <p className="thermal-center thermal-footer">{view.footer}</p> : null}
    </article>
  );
}

/** Print CSS for the slip. `paper` is the roll width in mm; the printable width is narrower. */
export function thermalCss(paper: 80 | 58): string {
  const printable = paper === 80 ? 72 : 48;
  const side = (paper - printable) / 2;
  const font = paper === 80 ? 12 : 10;
  return `
@page { size: ${paper}mm auto; margin: 0; }
.thermal {
  box-sizing: border-box;
  width: ${paper}mm;
  padding: 3mm ${side}mm 6mm;
  margin: 0 auto;
  background: #fff;
  color: #000;
  font-family: ui-monospace, "SFMono-Regular", Menlo, Consolas, "Liberation Mono", "Courier New", monospace;
  font-size: ${font}px;
  line-height: 1.35;
  font-variant-numeric: tabular-nums;
  overflow-wrap: anywhere;
}
.thermal p { margin: 0; }
.thermal-center { text-align: center; }
.thermal-bold { font-weight: 700; }
.thermal-small { font-size: ${font - 1.5}px; }
.thermal-shop { font-size: ${font + 4}px; font-weight: 700; line-height: 1.2; }
.thermal-title { font-size: ${font + 1}px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.04em; }
.thermal-logo { display: block; margin: 0 auto 1.5mm; max-width: ${paper === 80 ? 30 : 22}mm; max-height: 18mm; object-fit: contain; filter: grayscale(1); }
.thermal-rule { border-top: 1px dashed #000; margin: 1.2mm 0; }
.thermal-row { display: flex; justify-content: space-between; gap: 2mm; white-space: pre-wrap; }
.thermal-amount { flex-shrink: 0; text-align: right; white-space: nowrap; }
.thermal-item { margin-bottom: 0.8mm; break-inside: avoid; }
.thermal-item-name { font-weight: 600; }
.thermal-item .thermal-small { white-space: pre-wrap; }
.thermal-wrap { white-space: pre-wrap; }
.thermal-note { font-size: ${font + 2}px; font-weight: 700; line-height: 1.25; white-space: pre-wrap; margin: 1mm 0 !important; }
.thermal-total { font-size: ${font + 3}px; font-weight: 700; }
.thermal-words { margin-top: 1.2mm !important; }
.thermal-qr-block { margin-top: 2mm; break-inside: avoid; }
.thermal-qr { display: block; margin: 0 auto; width: ${paper === 80 ? 34 : 28}mm; height: ${paper === 80 ? 34 : 28}mm; image-rendering: pixelated; }
.thermal-declaration { margin-top: 2mm !important; }
.thermal-terms { margin-top: 2mm; }
.thermal-footer { margin-top: 2mm !important; }
.thermal-sign { margin-top: 3mm; text-align: right; break-inside: avoid; }
.thermal-sign p + p { margin-top: ${paper === 80 ? 9 : 7}mm !important; }
@media screen {
  .thermal { margin: 16px auto 32px; box-shadow: 0 1px 3px rgb(0 0 0 / 0.15); }
}
@media print {
  html, body { margin: 0 !important; padding: 0 !important; width: ${paper}mm; background: #fff !important; }
  .thermal { margin: 0; box-shadow: none; }
}
`;
}
