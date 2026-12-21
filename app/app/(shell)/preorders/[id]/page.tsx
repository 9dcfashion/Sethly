import Link from "next/link";
import { notFound } from "next/navigation";
import { CheckCircle2 } from "lucide-react";
import { AdvanceOrderActions } from "@/components/advances/order-actions";
import { OrderCreditCapCard } from "@/components/advances/order-credit-cap";
import { OrderProgress } from "@/components/advances/order-progress";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { requirePage } from "@/lib/auth/context";
import {
  dueLabel,
  historyText,
  FULFILMENT_LABELS,
  istClock,
  itemLine,
  KIND_LABELS,
  MONEY_MODE_LABELS,
  orderShareText,
  statusLabel,
} from "@/lib/advances/format";
import { loadOrderCreditCap } from "@/lib/advances/order-extras";
import { loadAdvanceOrder, loadOrderProgress } from "@/lib/advances/queries";
import { formatDate, formatDateTime } from "@/lib/dates";
import { chargesTax, formatMobile, stateName } from "@/lib/gst";
import { param, type SearchParams } from "@/lib/list";
import { formatINR } from "@/lib/money";
import { uuid } from "@/lib/validation/common";

export const metadata = { title: "Pre-order" };

function Detail({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 text-sm break-words">{children}</dd>
    </div>
  );
}

function MoneyRow({ label, value, strong, muted }: { label: React.ReactNode; value: number; strong?: boolean; muted?: boolean }) {
  return (
    <div className={`flex items-baseline justify-between gap-3 ${muted ? "text-muted-foreground" : ""}`}>
      <dt className="text-sm">{label}</dt>
      <dd className={`tabular ${strong ? "text-lg font-bold" : "text-sm font-medium"}`}>{formatINR(value)}</dd>
    </div>
  );
}

/** One pre-order or booking: what, when, the photo, the money (advance, refunds, bill) and its history. */
export default async function AdvanceOrderPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage(["sales.create", "sales.view_all", "orders.take", "kitchen.use", "reports.view"]);
  const { id } = await params;
  const sp = await searchParams;
  if (!uuid.safeParse(id).success) notFound();
  const detail = await loadAdvanceOrder(ctx, id);
  if (!detail) notFound();
  const { order, items, tables, vouchers, adjustments, changes, money } = detail;
  const progress = await loadOrderProgress(ctx, order.id);
  // D12: the khata limit and the extra credit the owner allowed for this order (shop orders on khata only).
  const [creditCap, khataLimit] =
    order.kind === "preorder" && order.customer_id
      ? await Promise.all([
          loadOrderCreditCap(ctx, order.id),
          ctx.supabase
            .from("customer_khata")
            .select("credit_limit_paise")
            .eq("customer_id", order.customer_id)
            .maybeSingle<{ credit_limit_paise: number | string | null }>()
            .then((r) => (r.data?.credit_limit_paise == null ? null : Number(r.data.credit_limit_paise))),
        ])
      : [null, null];
  const shipNames = new Map<string, string>();
  const shipIds = [...new Set(items.map((i) => i.ship_to_customer_id).filter((x): x is string => !!x))];
  if (shipIds.length) {
    const { data } = await ctx.supabase.from("customers").select("id, name").eq("business_id", ctx.business.id).in("id", shipIds);
    for (const c of (data ?? []) as Array<{ id: string; name: string }>) shipNames.set(c.id, c.name);
  }

  const booking = order.kind === "booking";
  const status = statusLabel(order.status, order.kind, order.fulfilment);
  const open = order.status !== "delivered" && order.status !== "cancelled";
  const businessName = ctx.business.trade_name || ctx.business.legal_name;
  const seated =
    detail.restaurantOrder && ["pending", "open", "billed"].includes(detail.restaurantOrder.status)
      ? { id: detail.restaurantOrder.id, order_no: detail.restaurantOrder.order_no }
      : null;
  // An order delivered in parts stays open: what its bills already cover (advance used and money taken on
  // them) is not owed again. Left to bill = order total − posted bills; the advance still held comes off that.
  const billedPaise = (progress?.bills ?? []).filter((b) => b.status === "posted").reduce((sum, b) => sum + b.total_paise, 0);
  const toBillPaise = Math.max(Number(order.estimate_paise) - billedPaise, 0);
  const balance = billedPaise > 0 ? Math.max(toBillPaise - money.availablePaise, 0) : Math.max(Number(order.estimate_paise) - money.availablePaise - money.usedPaise, 0);
  const invoiceUse = adjustments.filter((a) => a.kind === "invoice" && !a.reversed_at);
  const receiptVoucher = vouchers.find((v) => v.kind === "receipt") ?? null;
  const latestReceipt = [...vouchers].reverse().find((v) => v.kind === "receipt") ?? null;

  const shareText = orderShareText({
    businessName,
    kind: order.kind,
    orderNo: order.order_no,
    dueAt: order.due_at,
    items,
    partySize: order.party_size,
    tables: tables.map((t) => t.name),
    estimatePaise: Number(order.estimate_paise),
    advancePaise: money.availablePaise + money.usedPaise,
    changed: changes.length > 1,
  });

  return (
    <>
      <PageHeader
        backHref="/app/preorders"
        title={`${KIND_LABELS[order.kind].title} #${order.order_no} · ${order.customer_name}`}
        description={
          <span className="flex flex-wrap items-center gap-2">
            <StatusBadge label={status.label} tone={status.tone} />
            <span>
              {booking ? "From" : "Ready by"} {dueLabel(order.due_at)}
              {booking && order.ends_at ? ` to ${istClock(order.ends_at)}` : ""}
            </span>
          </span>
        }
      />

      {param(sp, "saved") === "1" ? (
        <p role="status" className="mb-4 flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-900">
          <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />
          <span>
            {booking ? "Booking" : "Order"} saved
            {latestReceipt ? `. Advance ${formatINR(latestReceipt.amount_paise)} on receipt ${latestReceipt.voucher_number}` : ""}. Print the receipt or send it on WhatsApp below.
          </span>
        </p>
      ) : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(320px,2fr)] lg:items-start">
        <div className="grid min-w-0 gap-4">
          <section className="rounded-xl border bg-card p-4 sm:p-5">
            <AdvanceOrderActions
              order={{
                id: order.id,
                order_no: order.order_no,
                kind: order.kind,
                status: order.status,
                customer_phone: order.customer_phone,
                restaurant_order_id: order.restaurant_order_id,
                supply_kind: order.supply_kind,
                service_gst_rate: Number(order.service_gst_rate),
                outlet_id: order.outlet_id,
              }}
              seatedOrder={seated}
              estimatePaise={toBillPaise}
              availablePaise={money.availablePaise}
              chargeTax={chargesTax(ctx.business.gst_scheme)}
              shareText={shareText}
              receiptVoucherId={latestReceipt?.id ?? null}
              can={{
                bill: ctx.can("sales.create"),
                takeMoney: ctx.can("sales.create"),
                refund: ctx.can("sales.credit_note"),
                seat: booking && ctx.can("orders.take"),
                status: ctx.can(["sales.create", "orders.take", "kitchen.use"]),
                edit: ctx.can("sales.create") || (booking && ctx.can("orders.take")),
                cancel: ctx.can("sales.create") || (booking && ctx.can("orders.take")),
                approve: ctx.can("approvals.grant"),
              }}
            />
          </section>

          {progress ? (
            <OrderProgress
              orderId={order.id}
              outletId={order.outlet_id}
              open={open}
              restClosedReason={progress.rest_closed_reason}
              lines={progress.lines.map((l) => {
                const item = items.find((i) => i.line_no === l.line_no);
                return {
                  line_no: l.line_no,
                  description: item?.description ?? `Line ${l.line_no}`,
                  unit: item?.unit_code ?? "",
                  ordered: l.ordered,
                  delivered: l.delivered,
                  remaining: l.remaining,
                  shipTo: [l.ship_to_customer_id ? (shipNames.get(l.ship_to_customer_id) ?? null) : null, l.ship_to_state ? stateName(l.ship_to_state) : null]
                    .filter(Boolean)
                    .join(", ") || null,
                };
              })}
              bills={progress.bills}
              attempts={progress.refund_attempts}
              can={{ close: ctx.can("sales.create"), refund: ctx.can("sales.credit_note"), approve: ctx.can("approvals.grant") }}
            />
          ) : null}

          <section className="rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="what-heading">
            <h2 id="what-heading" className="mb-3 text-sm font-semibold">
              {booking ? "Booked menu" : "What to make"}
            </h2>
            {items.length === 0 ? (
              <p className="text-sm text-muted-foreground">{booking ? "No menu booked. Add dishes on the table order." : "No items."}</p>
            ) : (
              <ul className="divide-y">
                {items.map((i) => (
                  <li key={i.id} className="flex items-start justify-between gap-3 py-2.5">
                    <div className="min-w-0">
                      <p className="font-medium">{itemLine(i)}</p>
                      {i.note ? <p className="text-sm font-medium text-amber-800">{i.note}</p> : null}
                    </div>
                    <span className="tabular shrink-0 text-sm text-muted-foreground">{formatINR(Math.round(Number(i.quantity) * Number(i.unit_price_paise)))}</span>
                  </li>
                ))}
              </ul>
            )}
            {detail.photoUrl ? (
              <a href={detail.photoUrl} target="_blank" rel="noopener noreferrer" className="mt-3 block w-fit">
                {/* eslint-disable-next-line @next/next/no-img-element -- a signed, short-lived storage URL */}
                <img src={detail.photoUrl} alt="Design photo" className="max-h-64 rounded-lg border object-contain" />
              </a>
            ) : null}
            {order.note ? <p className="mt-3 rounded-lg bg-muted/60 px-3 py-2 text-sm">{order.note}</p> : null}
          </section>

          <section className="rounded-xl border bg-card p-4 sm:p-5">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3">
              <Detail label="Customer">{order.customer_name}</Detail>
              {order.customer_phone ? (
                <Detail label="Mobile">
                  <a href={`tel:${order.customer_phone}`} className="underline-offset-2 hover:underline">
                    {formatMobile(order.customer_phone)}
                  </a>
                </Detail>
              ) : null}
              {order.customer_gstin ? <Detail label="GSTIN">{order.customer_gstin}</Detail> : null}
              {booking ? (
                <>
                  <Detail label="Guests">{order.party_size ?? "–"}</Detail>
                  <Detail label="Tables">{tables.length > 0 ? tables.map((t) => t.name).join(", ") : "Not chosen"}</Detail>
                </>
              ) : (
                <Detail label="How">{FULFILMENT_LABELS[order.fulfilment]}</Detail>
              )}
              {order.delivery_address ? <Detail label="Deliver to">{order.delivery_address}</Detail> : null}
              <Detail label="Taken">{formatDateTime(order.created_at)}</Detail>
              {order.cancel_reason ? <Detail label="Cancelled because">{order.cancel_reason}</Detail> : null}
            </dl>
          </section>
        </div>

        <div className="grid min-w-0 gap-4">
          {order.customer_id && (creditCap || (khataLimit !== null && open)) ? (
            <OrderCreditCapCard
              orderId={order.id}
              customerName={order.customer_name}
              limitPaise={khataLimit}
              cap={creditCap}
              canSet={open && ctx.can("approvals.grant") && ctx.can("khata.manage")}
            />
          ) : null}
          <section className="rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="money-heading">
            <h2 id="money-heading" className="mb-3 text-sm font-semibold">
              Money
            </h2>
            <dl className="grid gap-1.5">
              {Number(order.estimate_paise) > 0 ? <MoneyRow label="Order total" value={Number(order.estimate_paise)} /> : null}
              <MoneyRow label="Advance received" value={money.receivedPaise} />
              {money.refundedPaise > 0 ? <MoneyRow label="Given back" value={money.refundedPaise} muted /> : null}
              {money.keptPaise > 0 ? <MoneyRow label="Kept on cancelling" value={money.keptPaise} muted /> : null}
              {money.usedPaise > 0 ? (
                <MoneyRow
                  label={
                    order.invoice_id && detail.invoiceNumber ? (
                      <>
                        Used on bill{" "}
                        <Link href={`/app/sales/${order.invoice_id}`} className="font-medium underline underline-offset-2">
                          {detail.invoiceNumber}
                        </Link>
                      </>
                    ) : (
                      "Used on bill"
                    )
                  }
                  value={money.usedPaise}
                  muted
                />
              ) : null}
              {money.availablePaise > 0 ? <MoneyRow label={open ? "Advance with you" : "Advance left (refund it)"} value={money.availablePaise} strong={!open} /> : null}
              {open && Number(order.estimate_paise) > 0 ? <MoneyRow label="Balance to collect" value={balance} strong /> : null}
            </dl>
            {invoiceUse.length > 0 && !order.invoice_id ? <p className="mt-2 text-xs text-muted-foreground">Used on a bill.</p> : null}

            {vouchers.length > 0 ? (
              <ul className="mt-4 grid gap-2" aria-label="Receipts and refunds">
                {vouchers.map((v) => (
                  <li key={v.id} className="flex items-center justify-between gap-2 rounded-lg border px-3 py-2 text-sm">
                    <div className="min-w-0">
                      <Link href={`/app/preorders/vouchers/${v.id}/print`} target="_blank" className="font-medium underline-offset-2 hover:underline">
                        {v.kind === "receipt" ? "Receipt" : "Refund"} {v.voucher_number}
                      </Link>
                      <p className="text-xs text-muted-foreground">
                        {formatDate(v.voucher_date)} · {MONEY_MODE_LABELS[v.mode]}
                        {Number(v.cgst_paise) + Number(v.sgst_paise) + Number(v.igst_paise) > 0
                          ? ` · GST ${formatINR(Number(v.cgst_paise) + Number(v.sgst_paise) + Number(v.igst_paise))}`
                          : ""}
                      </p>
                    </div>
                    <span className={`tabular font-semibold ${v.kind === "refund" ? "text-red-700" : ""}`}>
                      {v.kind === "refund" ? "−" : ""}
                      {formatINR(v.amount_paise)}
                    </span>
                  </li>
                ))}
              </ul>
            ) : null}
            {!receiptVoucher && open ? <p className="mt-3 text-xs text-muted-foreground">No advance yet.</p> : null}
          </section>

          {changes.length > 0 ? (
            <section className="rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="history-heading">
              <h2 id="history-heading" className="mb-3 text-sm font-semibold">
                History
              </h2>
              <ol className="grid gap-2.5">
                {changes.map((c) => (
                  <li key={c.id} className="text-sm">
                    <p>{historyText(c.summary)}</p>
                    <p className="text-xs text-muted-foreground">
                      {formatDateTime(c.created_at)}
                      {c.by_name ? ` · ${c.by_name}` : ""}
                    </p>
                  </li>
                ))}
              </ol>
            </section>
          ) : null}
        </div>
      </div>
    </>
  );
}
