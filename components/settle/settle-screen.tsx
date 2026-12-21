"use client";

import { useState } from "react";
import Link from "next/link";
import { ArrowLeft, BadgeCheck, ChefHat, CheckCircle2, CircleSlash, Clock, Printer, ReceiptText, Scissors, Users } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { formatRate, normaliseMobile } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { formatClock } from "@/lib/orders/time";
import { updateOrderAction } from "@/lib/restaurant/actions";
import { computeOrderBill, orderBillOptions, type OrderBill, type OrderBillOptions } from "@/lib/restaurant/bill";
import type { CouponTerms } from "@/lib/coupons/engine";
import { CouponEntry } from "@/components/coupons/coupon-entry";
import { servedValues } from "@/lib/cafe/tips";
import { ORDER_TYPE, orderTitle } from "@/lib/restaurant/labels";
import type { SettleResult } from "@/lib/settle/sale";
import { discountBlockMessage, isPlaceholderGuestName } from "@/lib/settle/sale";
import { anyBillPaid, defaultBillNo, splitBills, unpaidBills, type SplitBill } from "@/lib/settle/split";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { BillPreview } from "./bill-preview";
import { DiscountDialog } from "./discount-dialog";
import { PayForm, type PayFormDefaults } from "./pay-form";
import { SettleSuccess } from "./settle-success";
import { BillDiscountDialog } from "@/components/table-bills/bill-discount-dialog";
import { SplitEditor } from "@/components/table-bills/split-editor";
import type { PaidInvoiceView, SettleOrder, SettleScreenProps, SettleSettings } from "./types";
import { useOnline } from "./use-online";

const POPUP = "noopener,width=480,height=720";

function printInvoice(invoiceId: string, settings: SettleSettings) {
  window.open(`/app/sales/${invoiceId}/print?format=${settings.defaultPrintFormat}`, "_blank", POPUP);
}

function Header({ order, backHref }: { order: SettleOrder; backHref: string }) {
  const title = orderTitle({ order_type: order.order_type, order_no: order.order_no, table_name: order.table_name });
  const facts = [ORDER_TYPE[order.order_type].label, `Order #${order.order_no}`, order.area_name].filter(Boolean);
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <Button asChild variant="ghost" className="h-11 px-2.5 text-muted-foreground">
        <Link href={backHref}>
          <ArrowLeft aria-hidden /> <span className="hidden sm:inline">Order</span>
          <span className="sr-only sm:hidden">Back to the order</span>
        </Link>
      </Button>
      <div className="min-w-0 flex-1">
        <h1 className="truncate text-[22px] leading-tight font-bold sm:text-2xl">Pay · {title}</h1>
        <p className="flex flex-wrap items-center gap-x-2 text-sm text-muted-foreground">
          {facts.map((fact, i) => (
            <span key={i}>{fact}</span>
          ))}
          {order.guests ? (
            <span className="inline-flex items-center gap-1">
              <Users className="size-3.5" aria-hidden />
              {order.guests} {order.guests === 1 ? "guest" : "guests"}
            </span>
          ) : null}
        </p>
      </div>
      <Button type="button" variant="outline" className="h-11" onClick={() => window.open(`/app/orders/${order.id}/check`, "_blank", POPUP)}>
        <Printer aria-hidden /> Print check
      </Button>
    </div>
  );
}

function ServiceChargeButton({ orderId, percent, children }: { orderId: string; percent: number; children: React.ReactNode }) {
  const { run, pending } = useAction();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-9"
      disabled={pending}
      onClick={() =>
        run(() => updateOrderAction({ order_id: orderId, service_charge_percent: percent }), {
          success: percent === 0 ? "Service charge removed" : "Service charge added",
        })
      }
    >
      {children}
    </Button>
  );
}

function BillTabs({ bills, active, onPick }: { bills: readonly SplitBill[]; active: number; onPick: (billNo: number) => void }) {
  return (
    <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
      <div className="flex gap-2" role="tablist" aria-label="Bills of this order">
        {bills.map((b) => (
          <button
            key={b.billNo}
            type="button"
            role="tab"
            aria-selected={b.billNo === active}
            onClick={() => onPick(b.billNo)}
            className={cn(
              "flex h-14 shrink-0 flex-col items-start justify-center rounded-lg border px-3.5 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              b.billNo === active ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted",
            )}
          >
            <span className="flex items-center gap-1 text-xs font-medium opacity-80">
              Bill {b.billNo}
              {b.paid ? <CheckCircle2 className="size-3.5" aria-label="paid" /> : null}
            </span>
            <span className="tabular text-sm font-semibold">{b.paid ? "Paid" : formatINR(b.bill.totals.totalPaise)}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

function PaidBillCard({ bill, invoice, settings }: { bill: SplitBill; invoice: PaidInvoiceView | null; settings: SettleSettings }) {
  return (
    <section className="grid gap-3 rounded-xl border bg-card p-4">
      <p className="flex items-center gap-2 font-semibold">
        <CheckCircle2 className="size-5 text-emerald-600" aria-hidden /> Bill {bill.billNo} is paid
      </p>
      {invoice?.invoiceNumber ? (
        <p className="tabular text-sm text-muted-foreground">
          {invoice.invoiceNumber} · {formatINR(invoice.totalPaise ?? bill.bill.totals.totalPaise)}
        </p>
      ) : null}
      {bill.invoiceId ? (
        <Button type="button" variant="outline" className="h-11" onClick={() => printInvoice(bill.invoiceId as string, settings)}>
          <Printer aria-hidden /> Print bill
        </Button>
      ) : null}
    </section>
  );
}

function PaidSummary({
  bills,
  invoices,
  settings,
}: {
  bills: readonly SplitBill[];
  invoices: Record<string, PaidInvoiceView>;
  settings: SettleSettings;
}) {
  return (
    <section className="mx-auto grid w-full max-w-lg gap-3">
      <div className="flex flex-col items-center gap-1 rounded-xl border bg-card px-4 py-6 text-center">
        <CheckCircle2 className="size-12 text-emerald-600" aria-hidden />
        <p className="mt-1 text-lg font-semibold">This order is paid</p>
        <p className="text-sm text-muted-foreground">Print a bill again below, or find it in Sales.</p>
      </div>
      <ul className="divide-y overflow-hidden rounded-xl border bg-card">
        {bills.map((b) => {
          const invoice = b.invoiceId ? (invoices[b.invoiceId] ?? null) : null;
          return (
            <li key={b.billNo} className="flex items-center justify-between gap-3 px-4 py-3">
              <div className="min-w-0">
                <p className="font-medium">{bills.length > 1 ? `Bill ${b.billNo}` : "Bill"}</p>
                <p className="tabular truncate text-sm text-muted-foreground">
                  {invoice?.invoiceNumber ?? "Paid"} · {formatINR(invoice?.totalPaise ?? b.bill.totals.totalPaise)}
                </p>
              </div>
              {b.invoiceId ? (
                <Button type="button" variant="outline" className="h-11" onClick={() => printInvoice(b.invoiceId as string, settings)}>
                  <Printer aria-hidden /> Print
                </Button>
              ) : null}
            </li>
          );
        })}
      </ul>
      <Button asChild size="lg" className="h-12">
        <Link href="/app/orders">Back to orders</Link>
      </Button>
    </section>
  );
}

/** The guest tapped "I have paid by UPI" on their order page: staff still check before confirming. */
function ClaimedBanner({ at }: { at: string }) {
  const time = formatClock(at);
  return (
    <p role="status" className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-900">
      <BadgeCheck className="mt-0.5 size-4 shrink-0" aria-hidden />
      <span>
        <strong>Guest says they paid by UPI{time ? ` at ${time}` : ""}</strong> — check your UPI app before confirming.
      </span>
    </p>
  );
}

interface PaidState {
  result: SettleResult;
  changePaise: number;
  billNo: number;
  billCount: number;
}

/**
 * Taking payment for an order: the bill (or each split bill) as the guest will
 * pay it, discount and the optional service charge, split by dish, the guest's
 * details and receipt choices, and cash / UPI / card / split / tab.
 * Live: the orders layout refreshes the page when the order changes on
 * another device (a dish added on a captain's phone shows up here at once).
 */
export function SettleScreen({ order, items, links, invoices, foodTypes, guest, settings, perms, rewards, advance, billDiscounts, sellerState, waiterNames }: SettleScreenProps) {
  const router = useRouter();
  const online = useOnline();

  const [picked, setPicked] = useState<number | null>(null);
  const [splitting, setSplitting] = useState(false);
  const [paid, setPaid] = useState<PaidState | null>(null);
  const [round, setRound] = useState(0);
  // Wave 3: a coupon typed or scanned for one bill (priced into that bill only, checked again on Pay).
  const [coupon, setCoupon] = useState<{ billNo: number; terms: CouponTerms } | null>(null);

  const orderHref = `/app/orders/${order.id}`;
  const wrap = (children: React.ReactNode) => (
    <div className="mx-auto grid w-full max-w-6xl gap-4 px-4 pt-3 pb-6 sm:px-6">
      <Header order={order} backHref={orderHref} />
      {children}
    </div>
  );

  // A bill just paid stays on screen (with its change and print buttons) even
  // though the page underneath has already reloaded as paid.
  if (paid) {
    return wrap(
      <SettleSuccess
        orderId={order.id}
        billNo={paid.billNo}
        billCount={paid.billCount}
        result={paid.result}
        changePaise={paid.changePaise}
        settings={settings}
        onNextBill={(billNo) => {
          setPaid(null);
          setPicked(billNo);
          setRound((r) => r + 1);
        }}
      />,
    );
  }

  if (order.status === "cancelled") {
    return wrap(
      <EmptyState
        icon={CircleSlash}
        title="This order was cancelled"
        description="There is nothing to pay. Start a new order if the guest wants something."
        action={
          <Button asChild>
            <Link href="/app/orders">Back to orders</Link>
          </Button>
        }
      />,
    );
  }

  if (order.status === "pending") {
    return wrap(
      <EmptyState
        icon={Clock}
        title="Accept this order first"
        description="It came from the table QR and is still waiting for staff. Accept it, then take payment."
        action={
          <Button asChild>
            <Link href={orderHref}>Open the order</Link>
          </Button>
        }
      />,
    );
  }

  const options = {
    ...orderBillOptions(order, { gst_scheme: settings.gstScheme, round_off_enabled: settings.roundOff }, { restaurantServiceGstRate: settings.restaurantGstRate ?? null }),
    billDiscounts,
  };
  const split = splitBills(items, links, options);
  if (!split.ok) {
    return wrap(
      <EmptyState
        icon={ReceiptText}
        title="This bill could not be worked out"
        description={split.error}
        action={
          <Button type="button" onClick={() => router.refresh()}>
            Reload
          </Button>
        }
      />,
    );
  }

  const bills = split.bills;
  if (bills.length === 0) {
    return wrap(
      <EmptyState
        icon={ReceiptText}
        title="Nothing to bill yet"
        description="Add dishes to the order first, then come back to take payment."
        action={
          <Button asChild variant="brand">
            <Link href={orderHref}>Open the order</Link>
          </Button>
        }
      />,
    );
  }

  if (order.status === "settled" || unpaidBills(bills).length === 0) {
    return wrap(<PaidSummary bills={bills} invoices={invoices} settings={settings} />);
  }

  const shown = bills.find((b) => b.billNo === picked) ?? bills.find((b) => b.billNo === defaultBillNo(bills)) ?? bills[0];
  const couponTerms = coupon && coupon.billNo === shown.billNo && !shown.paid ? coupon.terms : null;
  const active = couponTerms ? { ...shown, bill: withCoupon(items, options, shown.billNo, couponTerms) ?? shown.bill } : shown;
  const locked = anyBillPaid(links);
  const canChangeTotals = perms.editOrder && !locked;
  const foodPaise = bills.reduce((sum, b) => sum + b.bill.subtotalPaise, 0);
  // Split bills: a discount on the bill on screen only (not while a fixed order discount is shared and part is paid).
  const billDiscount = billDiscounts?.[active.billNo] ?? null;
  const billDiscountAllowed = bills.length > 1 && perms.discount && !(locked && order.discount?.kind === "amount");
  const sc = order.service_charge_percent;
  const outletSc = settings.outletServiceChargePercent;
  // QSR pay-first: dishes not sent yet go to the kitchen with the payment (any bill of the order).
  const unsent = items.filter((i) => i.status === "new").length;

  // A booking's advance comes off the first bill paid (never more than that bill).
  const advanceUse = advance ? Math.min(advance.availablePaise, active.bill.totals.totalPaise) : 0;

  const defaults: PayFormDefaults = {
    name: order.customer_name ?? (guest && !isPlaceholderGuestName(guest.name) ? guest.name : ""),
    phone: (normaliseMobile(order.customer_phone ?? guest?.phone) ?? "").slice(3),
    email: guest?.email ?? "",
    whatsappOptIn: !!guest?.whatsapp_opt_in,
    marketingOptIn: !!guest?.marketing_opt_in,
  };

  return wrap(
    <>
      {order.payment_claimed_at ? <ClaimedBanner at={order.payment_claimed_at} /> : null}
      {bills.length > 1 && !splitting ? <BillTabs bills={bills} active={active.billNo} onPick={setPicked} /> : null}

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,27rem)] lg:items-start">
        <div className="grid min-w-0 gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-semibold">
              {splitting ? "Split the bill" : bills.length > 1 ? `Bill ${active.billNo} of ${bills.length}` : "Bill"}
            </h2>
            {perms.editOrder && !splitting ? (
              <Button type="button" variant="outline" className="h-11" onClick={() => setSplitting(true)}>
                <Scissors aria-hidden /> {bills.length > 1 ? "Change split" : "Split bill"}
              </Button>
            ) : null}
          </div>

          {splitting ? (
            <SplitEditor
              orderId={order.id}
              items={items}
              links={links}
              options={options}
              foodTypes={foodTypes}
              guestCount={order.guests}
              onDone={() => setSplitting(false)}
            />
          ) : (
            <>
              <BillPreview
                bill={active.bill}
                items={items}
                foodTypes={foodTypes}
                discount={billDiscount ?? order.discount}
                serviceChargePercent={sc}
                discountAction={
                  billDiscountAllowed ? (
                    <BillDiscountDialog
                      orderId={order.id}
                      billNo={active.billNo}
                      billDiscount={billDiscount}
                      orderDiscount={order.discount}
                      billFoodPaise={active.bill.subtotalPaise}
                      orderFoodPaise={foodPaise}
                      maxPercent={perms.maxDiscountPercent}
                      wholeOrderAllowed={!locked}
                      outletId={order.outlet_id}
                    />
                  ) : perms.discount && !locked ? (
                    <DiscountDialog orderId={order.id} outletId={order.outlet_id} discount={order.discount} foodPaise={foodPaise} maxPercent={perms.maxDiscountPercent} />
                  ) : undefined
                }
                serviceAction={
                  canChangeTotals && sc > 0 ? (
                    <ServiceChargeButton orderId={order.id} percent={0}>
                      Remove
                    </ServiceChargeButton>
                  ) : undefined
                }
                couponRow={
                  active.paid ? undefined : (
                    <CouponEntry
                      outletId={order.outlet_id}
                      where="cafe"
                      applied={couponTerms ? { code: couponTerms.code, paise: active.bill.couponPaise ?? 0, problem: active.bill.couponProblem ?? null } : null}
                      onApplied={(checked) => setCoupon({ billNo: active.billNo, terms: checked.terms })}
                      onRemove={() => setCoupon(null)}
                      customer={{ phone: defaults.phone ? `+91${defaults.phone}` : null }}
                      disabled={!online}
                      className="py-1"
                    />
                  )
                }
                serviceOffer={
                  canChangeTotals && sc === 0 && order.order_type === "dine_in" && outletSc > 0 ? (
                    <ServiceChargeButton orderId={order.id} percent={outletSc}>
                      Add {formatRate(outletSc)}
                    </ServiceChargeButton>
                  ) : undefined
                }
              />
              {unsent > 0 ? (
                <p className="flex items-start gap-2 rounded-lg border border-dashed px-3 py-2 text-sm text-muted-foreground" role="status">
                  <ChefHat className="mt-0.5 size-4 shrink-0" aria-hidden />
                  {perms.editOrder
                    ? `${unsent === 1 ? "1 dish has" : `${unsent} dishes have`} not gone to the kitchen yet. ${unsent === 1 ? "It goes" : "They go"} when the payment is saved.`
                    : `${unsent === 1 ? "1 dish has" : `${unsent} dishes have`} not gone to the kitchen yet. Ask a captain to send ${unsent === 1 ? "it" : "them"}.`}
                </p>
              ) : null}
              {locked && (perms.editOrder || perms.discount) ? (
                <p className="text-xs text-muted-foreground">
                  {billDiscountAllowed
                    ? "A bill of this order is paid, so the whole-order discount and service charge can no longer change. This bill can still get its own discount."
                    : "A bill of this order is paid, so the discount and service charge can no longer change."}
                </p>
              ) : null}
            </>
          )}
        </div>

        {splitting ? null : active.paid ? (
          <PaidBillCard bill={active} invoice={active.invoiceId ? (invoices[active.invoiceId] ?? null) : null} settings={settings} />
        ) : (
          <div className="grid min-w-0 gap-4">
            {rewards}
            {advanceUse > 0 && advance ? (
              <p role="status" className="tabular flex items-start justify-between gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-sm text-emerald-900">
                <span>
                  Advance paid on booking #{advance.bookingNo} ({advance.voucherNumber})
                </span>
                <span className="shrink-0 font-semibold">−{formatINR(advanceUse)}</span>
              </p>
            ) : null}
            {advance && advance.availablePaise > advanceUse && advanceUse > 0 ? (
              <p className="tabular rounded-xl border px-3 py-2.5 text-sm">
                {formatINR(advance.availablePaise - advanceUse)} of the advance is left after this bill.{" "}
                {advance.bookingId ? (
                  <Link href={`/app/preorders/${advance.bookingId}`} className="font-medium text-primary underline-offset-2 hover:underline">
                    Settle it on booking #{advance.bookingNo}
                  </Link>
                ) : (
                  `Settle it on booking #${advance.bookingNo}`
                )}
                : keep part as a cancellation charge (manager PIN) and give the rest back.
              </p>
            ) : null}
            <PayForm
              key={`${active.billNo}:${round}`}
              orderId={order.id}
              billNo={active.billNo}
              totalPaise={active.bill.totals.totalPaise - advanceUse}
              advancePaise={advanceUse}
              upiNote={`Order ${order.order_no}`}
              defaults={defaults}
              // The guest says they paid by UPI: start on UPI (staff can still pick another way).
              defaultMethod={order.payment_claimed_at ? "upi" : "cash"}
              settings={settings}
              perms={perms}
              online={online}
              blockedReason={perms.approvedDiscount ? null : discountBlockMessage(active.bill, perms.maxDiscountPercent)}
              companyBill={settings.gstScheme !== "unregistered"}
              sellerState={sellerState ?? null}
              tips
              tipWaiters={billWaiters(active.bill, waiterNames)}
              outletId={order.outlet_id}
              couponCode={active.bill.coupon?.code ?? null}
              onPaid={(result, changePaise) => {
                setPaid({ result, changePaise, billNo: active.billNo, billCount: bills.length });
                setSplitting(false);
                setCoupon(null);
              }}
            />
          </div>
        )}
      </div>
      {bills.length > 1 && !splitting ? (
        <p className="text-center text-xs text-muted-foreground">
          <StatusBadge label={`${unpaidBills(bills).length} of ${bills.length} bills to pay`} tone="amber" />
        </p>
      ) : null}
    </>,
  );
}

/** The bill priced with a coupon (the same computeOrderBill the settle action uses), or null when it cannot be. */
function withCoupon(items: SettleScreenProps["items"], options: OrderBillOptions, billNo: number, terms: CouponTerms): OrderBill | null {
  try {
    return computeOrderBill(items, { ...options, billNo, coupon: terms });
  } catch {
    return null;
  }
}

/** Café: what each waiter served on this bill, for the tip split preview (lines carry meta.served_by). */
function billWaiters(bill: OrderBill, names: Record<string, string> | undefined): Array<{ name: string; valuePaise: number }> {
  const values = servedValues(bill.lines.map((l, i) => ({ servedBy: l.meta?.served_by, valuePaise: bill.computed.lines[i]?.totalPaise ?? 0 })));
  return [...values.entries()].map(([id, valuePaise]) => ({ name: names?.[id] ?? "Waiter", valuePaise }));
}
