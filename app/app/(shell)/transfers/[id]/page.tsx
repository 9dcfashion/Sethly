import Link from "next/link";
import { notFound } from "next/navigation";
import { Repeat } from "lucide-react";
import { MobileList, MobileListItem } from "@/components/shared/mobile-list";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { CancelTransferDialog } from "@/components/transfers/cancel-transfer-dialog";
import { ReceiveTransferForm } from "@/components/transfers/receive-form";
import { PrintButton } from "@/components/purchase-returns/return-actions";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDate, formatDateTime } from "@/lib/dates";
import { formatINR, formatQty } from "@/lib/money";
import { docTitle, itemsLabel, qtyWithUnit, transferState } from "@/lib/transfers/format";
import { RECEIVE_REASONS } from "@/lib/transfers/pricing";
import { loadTransfer } from "@/lib/transfers/queries";
import { uuid } from "@/lib/validation/common";

export const metadata = { title: "Transfer" };

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm break-words">{children}</dd>
    </div>
  );
}

export default async function TransferPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("inventory.view");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const detail = await loadTransfer(ctx, id);
  if (!detail) notFound();
  const { transfer: t, items } = detail;

  const mine = new Set(ctx.outlets.map((o) => o.id));
  // Moving or cancelling needs inventory.adjust and both outlets (the database checks this too).
  const canAct = ctx.can("inventory.adjust") && mine.has(t.from_outlet_id) && (mine.has(t.to_outlet_id) || !!t.in_transit);
  const isPosted = t.status === "posted";
  const status = transferState(t);
  const isInvoice = t.doc_kind === "tax_invoice";
  const inTransit = isPosted && !!t.in_transit;
  // Receiving: at the receiving outlet, by someone who adjusts stock or bills there (the database checks too).
  const canReceive = inTransit && mine.has(t.to_outlet_id) && (ctx.can("inventory.adjust") || ctx.can("sales.create"));
  const valued = items.some((i) => i.rate_paise !== null && i.rate_paise !== undefined);
  const valuePaise = items.reduce((a, i) => a + Math.round(Number(i.quantity) * Number(i.rate_paise ?? 0)), 0);
  const notAccepted = items.filter((i) => Number(i.damaged ?? 0) > 0);
  const reasonLabel = (r: string | null | undefined) => RECEIVE_REASONS.find((x) => x.value === r)?.label ?? "Not received";
  // The stock ledger of an item, at an outlet of this transfer the user can open.
  const ledgerOutlet = mine.has(t.to_outlet_id) ? t.to_outlet_id : mine.has(t.from_outlet_id) ? t.from_outlet_id : null;
  const canSeeLedger = ledgerOutlet !== null && ctx.can("inventory.view");
  const ledgerHref = (productId: string) => `/app/inventory/${productId}?outlet=${ledgerOutlet}`;
  const who = (name: string | null) => name || "a team member";

  const actions = canAct ? (
    <>
      {t.doc_kind === "challan" ? <PrintButton /> : null}
      {isInvoice && t.sales_invoice_id ? (
        <Button variant="outline" asChild>
          <Link href={`/app/sales/${t.sales_invoice_id}`}>Tax invoice {detail.invoiceNumber ?? ""}</Link>
        </Button>
      ) : null}
      <Button variant="outline" asChild>
        <Link href={`/app/transfers/new?copy=${t.id}`}>
          <Repeat aria-hidden /> Send again
        </Link>
      </Button>
      {isPosted && !isInvoice ? (
        <CancelTransferDialog
          transferId={t.id}
          transferNo={t.transfer_no}
          fromName={t.from_outlet_name}
          toName={t.to_outlet_name}
          allowNegative={ctx.business.allow_negative_stock}
        />
      ) : null}
    </>
  ) : null;

  return (
    <>
      <PageHeader
        title={
          <span className="flex flex-wrap items-center gap-2">
            <span className="truncate">{docTitle(t.doc_kind, t.transfer_no)}</span>
            <StatusBadge label={status.label} tone={status.tone} />
          </span>
        }
        description={
          isPosted
            ? `Made by ${who(detail.createdByName)} on ${formatDateTime(t.created_at)}`
            : `Cancelled by ${who(detail.cancelledByName)} on ${formatDateTime(t.cancelled_at)}`
        }
        backHref="/app/transfers"
        actions={actions}
      />

      {!isPosted && t.cancel_reason ? (
        <p className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
          Reason for cancelling: {t.cancel_reason}. The stock went back to {t.from_outlet_name}.
        </p>
      ) : null}

      <div className="grid gap-5">
        {canReceive ? (
          <ReceiveTransferForm
            transferId={t.id}
            fromName={t.from_outlet_name}
            lines={items.map((i) => ({ id: i.id, name: i.product_name, unit: i.unit_code, sent: i.quantity }))}
          />
        ) : null}
        {isInvoice && notAccepted.length > 0 && t.sales_invoice_id ? (
          <p className="rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-950">
            {t.to_outlet_name} did not accept {notAccepted.map((i) => `${formatQty(i.damaged)} ${i.unit_code} ${i.product_name}`).join(", ")}.{" "}
            <Link href={`/app/sales/${t.sales_invoice_id}/credit-note?restock=0`} className="font-medium underline">
              Make a credit note on bill {detail.invoiceNumber}
            </Link>{" "}
            for it, without putting it back into stock.
          </p>
        ) : null}
        <section className="rounded-xl border bg-card p-4 sm:p-5" aria-label="Transfer details">
          <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
            <Detail label="From">{t.from_outlet_name}</Detail>
            <Detail label="To">{t.to_outlet_name}</Detail>
            <Detail label="Made by">
              {who(detail.createdByName)}
              <span className="tabular block text-xs text-muted-foreground">{formatDateTime(t.created_at)}</span>
            </Detail>
            <Detail label="Items">{itemsLabel(items.length)}</Detail>
            {t.doc_kind && t.doc_kind !== "move" ? (
              <Detail label={isInvoice ? "Document" : "Delivery challan"}>
                {isInvoice ? `Tax invoice ${detail.invoiceNumber ?? ""}` : "No tax (same GSTIN)"}
                {t.from_gstin || t.to_gstin ? (
                  <span className="tabular block text-xs text-muted-foreground">
                    {t.from_gstin ?? "—"} → {t.to_gstin ?? "—"}
                  </span>
                ) : null}
              </Detail>
            ) : null}
            {t.dispatched_on ? <Detail label="Sent on">{formatDate(t.dispatched_on)}</Detail> : null}
            {t.vehicle_no ? <Detail label="Vehicle">{t.vehicle_no}</Detail> : null}
            {valued ? <Detail label={isInvoice ? "Value before GST" : "Value at cost"}>{formatINR(valuePaise)}</Detail> : null}
            {t.received_at ? (
              <Detail label="Received">
                {who(detail.receivedByName ?? null)}
                <span className="tabular block text-xs text-muted-foreground">{formatDateTime(t.received_at)}</span>
              </Detail>
            ) : null}
            {t.note ? (
              <div className="col-span-2 sm:col-span-4">
                <Detail label="Note">{t.note}</Detail>
              </div>
            ) : null}
            {!isPosted ? (
              <Detail label="Cancelled by">
                {who(detail.cancelledByName)}
                <span className="tabular block text-xs text-muted-foreground">{formatDateTime(t.cancelled_at)}</span>
              </Detail>
            ) : null}
          </dl>
        </section>

        <section aria-labelledby="items-heading">
          <h2 id="items-heading" className="mb-2 text-sm font-semibold">
            Items moved
          </h2>
          <MobileList label="Items moved">
            {items.map((item) => (
              <MobileListItem
                key={item.id}
                href={canSeeLedger ? ledgerHref(item.product_id) : undefined}
                title={item.product_name}
                value={qtyWithUnit(item.quantity, item.unit_code)}
              />
            ))}
          </MobileList>
          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <table className="w-full min-w-[480px] text-sm">
              <thead className="border-b bg-muted/50 text-left text-xs text-muted-foreground">
                <tr>
                  <th scope="col" className="w-12 px-3 py-2 font-medium">#</th>
                  <th scope="col" className="px-3 py-2 font-medium">Product</th>
                  <th scope="col" className="px-3 py-2 text-right font-medium">Quantity</th>
                  {t.received_at ? <th scope="col" className="px-3 py-2 text-right font-medium">Received</th> : null}
                  {valued ? <th scope="col" className="px-3 py-2 text-right font-medium">Value</th> : null}
                </tr>
              </thead>
              <tbody className="divide-y">
                {items.map((item) => (
                  <tr key={item.id}>
                    <td className="tabular px-3 py-2.5 text-muted-foreground">{item.line_no}</td>
                    <td className="px-3 py-2.5 font-medium">
                      {canSeeLedger ? (
                        <Link href={ledgerHref(item.product_id)} className="hover:underline">
                          {item.product_name}
                        </Link>
                      ) : (
                        item.product_name
                      )}
                    </td>
                    <td className="tabular px-3 py-2.5 text-right font-medium">{qtyWithUnit(item.quantity, item.unit_code)}</td>
                    {t.received_at ? (
                      <td className="tabular px-3 py-2.5 text-right">
                        {qtyWithUnit(item.received ?? item.quantity, item.unit_code)}
                        {Number(item.damaged ?? 0) > 0 ? (
                          <span className="block text-xs text-[#b85f00]">
                            {formatQty(item.damaged)} {reasonLabel(item.damage_reason).toLowerCase()}
                          </span>
                        ) : null}
                      </td>
                    ) : null}
                    {valued ? (
                      <td className="tabular px-3 py-2.5 text-right">{formatINR(Math.round(Number(item.quantity) * Number(item.rate_paise ?? 0)))}</td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-muted-foreground">
            {!isPosted
              ? `This transfer was cancelled, so the stock is back at ${t.from_outlet_name}.`
              : inTransit
                ? `Stock left ${t.from_outlet_name}. It is on the way until ${t.to_outlet_name} receives it.`
                : `Stock went down at ${t.from_outlet_name} and up at ${t.to_outlet_name}.`}
          </p>
        </section>
      </div>
    </>
  );
}
