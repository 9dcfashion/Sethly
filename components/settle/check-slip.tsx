import { VegMark } from "@/components/restaurant/veg-mark";
import { formatRate } from "@/lib/gst";
import { quantityLabels, quantitySummary } from "@/lib/invoices/view";
import { formatINR, formatQty } from "@/lib/money";
import type { OrderBill } from "@/lib/restaurant/bill";
import type { OrderDiscount } from "@/lib/restaurant/types";
import { billBreakdown, billDisplayLines, discountLabel, serviceChargeLabel, type DisplayItem } from "@/lib/settle/breakdown";
import type { FoodType } from "@/lib/types/db";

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

export interface CheckHeader {
  /** Trade name (or legal name). */
  name: string;
  /** Legal name when it differs from the trade name. */
  legalName: string | null;
  /** Outlet name when it differs from the business name. */
  outletName: string | null;
  addressLines: string[];
  phone: string | null;
  gstin: string | null;
  fssai: string | null;
  logoSrc: string | null;
}

export interface CheckMeta {
  /** "Table T4", "Token 12". */
  title: string;
  orderNo: number;
  /** "Dine-in", "Takeaway"… */
  orderType: string;
  area: string | null;
  guests: number | null;
  /** "Captain: Ravi" style line, or null. */
  staff: string | null;
  guestName: string | null;
  printedAt: string;
}

/**
 * The printed check (pre-bill) for one bill of an order, in the thermal slip
 * styles of `thermalCss`. Not a tax invoice: the GST invoice is made when the
 * guest pays. The amounts are the ones the settle action will post.
 */
export function CheckSlip({
  header,
  meta,
  bill,
  billNo,
  billCount,
  items,
  foodTypes,
  discount,
  serviceChargePercent,
  upi,
  breakAfter,
}: {
  header: CheckHeader;
  meta: CheckMeta;
  bill: OrderBill;
  billNo: number;
  billCount: number;
  items: readonly DisplayItem[];
  foodTypes: Record<string, FoodType | null>;
  discount: OrderDiscount | null;
  serviceChargePercent: number;
  upi: { qr: string; id: string } | null;
  /** Start the next slip on a new page (several split bills printed together). */
  breakAfter: boolean;
}) {
  const lines = billDisplayLines(bill, items);
  const b = billBreakdown(bill);
  // "Total Items: 3 / Total Qty: 5": dishes only (an add-on goes with its dish).
  const summary = quantitySummary(lines.map((line) => ({ quantity: line.quantity })));
  const quantities = summary ? quantityLabels(summary) : null;

  return (
    <article className={`thermal${breakAfter ? " check-break" : ""}`} aria-label={`Check for ${meta.title}${billCount > 1 ? `, bill ${billNo}` : ""}`}>
      <header className="thermal-center">
        {header.logoSrc ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={header.logoSrc} alt="" className="thermal-logo" />
        ) : null}
        <p className="thermal-shop">{header.name}</p>
        {header.legalName ? <p>{header.legalName}</p> : null}
        {header.outletName ? <p className="thermal-bold">{header.outletName}</p> : null}
        {header.addressLines.map((line, i) => (
          <p key={i}>{line}</p>
        ))}
        {header.phone ? <p>Ph: {header.phone}</p> : null}
        {header.gstin ? <p>GSTIN: {header.gstin}</p> : null}
        {header.fssai ? <p className="thermal-bold">FSSAI Lic. No. {header.fssai}</p> : null}
      </header>

      <Rule />
      <p className="thermal-center thermal-title">Check</p>
      {billCount > 1 ? <p className="thermal-center thermal-bold">Bill {billNo} of {billCount}</p> : null}
      <Row left={<span className="thermal-bold">{meta.title}</span>} right={`#${meta.orderNo}`} />
      <Row left={[meta.orderType, meta.area].filter(Boolean).join(" · ")} right={meta.guests ? `Guests: ${meta.guests}` : ""} />
      {meta.staff ? <p>{meta.staff}</p> : null}
      {meta.guestName ? <p>Guest: {meta.guestName}</p> : null}
      <p>{meta.printedAt}</p>

      <Rule />
      <Row left="Item" right="Amount" bold />
      <Rule />
      {lines.map((line) => {
        const type = line.productId ? foodTypes[line.productId] : null;
        return (
          <div key={line.itemId} className="thermal-item">
            <p className="thermal-item-name">
              {type ? <VegMark type={type} className="check-mark" /> : null}
              {line.name}
            </p>
            <Row left={`  ${formatQty(line.quantity)} x ${money(line.unitPricePaise)}`} right={line.free ? "FREE" : money(line.grossPaise)} />
            {line.addons.map((addon, i) => (
              <Row
                key={i}
                left={`  + ${addon.name} ${formatQty(line.quantity)} x ${money(addon.unitPricePaise)}`}
                right={line.free ? "" : money(addon.grossPaise)}
              />
            ))}
            {line.freeAddons.length > 0 ? <p className="thermal-small">{`  ${line.freeAddons.join(", ")}`}</p> : null}
            {line.free ? <p className="thermal-small">{`  Complimentary${line.compReason ? `: ${line.compReason}` : ""}`}</p> : null}
          </div>
        );
      })}
      <Rule />
      {quantities ? (
        <>
          <Row left={quantities.items} right={quantities.quantity} bold />
          <Rule />
        </>
      ) : null}

      <Row left="Items" right={money(b.itemsPaise)} />
      {b.discountPaise > 0 ? <Row left={discountLabel(discount)} right={`-${money(b.discountPaise)}`} /> : null}
      {b.serviceChargePaise > 0 ? (
        <>
          <Row left={serviceChargeLabel(serviceChargePercent)} right={money(b.serviceChargePaise)} />
          <p className="thermal-small">  Optional. Ask us to remove it.</p>
        </>
      ) : null}
      {b.chargesPaise > 0 ? <Row left="Packing / delivery" right={money(b.chargesPaise)} /> : null}
      {b.taxAddedPaise > 0 ? <Row left="GST added" right={money(b.taxAddedPaise)} /> : null}
      {b.roundOffPaise !== 0 ? <Row left="Round off" right={`${b.roundOffPaise > 0 ? "+" : ""}${money(b.roundOffPaise)}`} /> : null}
      <Rule />
      <div className="thermal-row thermal-total">
        <span>TOTAL</span>
        <span className="thermal-amount">{formatINR(b.totalPaise)}</span>
      </div>
      <Rule />

      {b.operatorTaxedPaise > 0 ? <p className="thermal-small">No GST charged on food: paid by the app (sec. 9(5)).</p> : null}
      {b.rates.length > 0 ? (
        <div className="thermal-small">
          <p className="thermal-bold">{b.taxIncludedPaise > 0 ? "GST included in the total" : "GST in the total"}</p>
          {b.rates.map((row) => (
            <Row
              key={row.gstRate}
              left={`${formatRate(row.gstRate)} on ${money(row.taxablePaise)}`}
              right={row.igstPaise > 0 ? `IGST ${money(row.igstPaise)}` : `C ${money(row.cgstPaise)} S ${money(row.sgstPaise)}`}
            />
          ))}
          <Rule />
        </div>
      ) : null}

      {b.compCount > 0 ? (
        <p className="thermal-small">
          {b.compCount === 1 ? "1 dish" : `${b.compCount} dishes`} on the house, worth {money(b.compValuePaise)}.
        </p>
      ) : null}

      {upi ? (
        <div className="thermal-center thermal-qr-block">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={upi.qr} alt={`UPI QR code to pay ${formatINR(b.totalPaise)}`} className="thermal-qr" />
          <p>Scan to pay {formatINR(b.totalPaise)}</p>
          <p className="thermal-small">{upi.id}</p>
        </div>
      ) : null}

      <p className="check-banner">THIS IS NOT A TAX INVOICE</p>
      <p className="thermal-small thermal-center">Your GST bill is made when you pay.</p>
      <p className="thermal-center thermal-footer">Thank you. Please visit again!</p>
    </article>
  );
}
