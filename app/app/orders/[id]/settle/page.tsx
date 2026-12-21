import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { RewardsPanel } from "@/components/loyalty/rewards-panel";
import { SettleScreen } from "@/components/settle/settle-screen";
import type { PaidInvoiceView, SettleOrder } from "@/components/settle/types";
import { loadOrderAdvance } from "@/lib/advances/queries";
import { findOrderDiscountApproval } from "@/lib/approvals/server";
import { requirePage } from "@/lib/auth/context";
import { outletRestaurantRate } from "@/lib/gst/outlet";
import { loadOrder } from "@/lib/restaurant/queries";
import { loadFoodTypes, loadGuest, loadPaidInvoices } from "@/lib/settle/load";
import { loadTableBillExtras, withSplitColumns } from "@/lib/table-bills/load";
import { outletSellerState } from "@/lib/table-bills/settle-extras";
import { uuid } from "@/lib/validation/common";

export const metadata: Metadata = {
  title: "Take payment",
  robots: { index: false, follow: false },
};

/** Take payment for an order: bill preview, split, discount, service charge, guest and payment. */
export default async function SettlePage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("sales.create");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();

  // RLS shows only orders of outlets this user may use.
  const detail = await loadOrder(ctx, id);
  if (!detail || detail.order.business_id !== ctx.business.id) notFound();
  const { order, items, table, bills } = detail;
  const outlet = ctx.outlets.find((o) => o.id === order.outlet_id) ?? null;
  if (!outlet) notFound();

  const billable = items.filter((i) => i.status !== "void");
  const waiterIds = [...new Set(billable.map((i) => i.served_by).filter((v): v is string => !!v))];
  const [foodTypes, paidInvoices, guest, advance, [extras, discountApproval], waiterNames] = await Promise.all([
    loadFoodTypes(ctx, billable.map((i) => i.product_id)),
    loadPaidInvoices(ctx, bills.map((b) => b.invoice_id)),
    loadGuest(ctx, order.customer_id),
    loadOrderAdvance(ctx, order.id),
    // A manager's approval must cover the order discount and every split bill's own discount.
    loadTableBillExtras(ctx, order.id).then(
      async (x) => [x, await findOrderDiscountApproval(ctx, order, Object.values(x.billDiscounts))] as const,
    ),
    // Café: who served the lines (the tip is shared by what each served).
    waiterIds.length > 1
      ? ctx.supabase
          .from("profiles")
          .select("id, full_name, email")
          .in("id", waiterIds)
          .then((r) =>
            Object.fromEntries(((r.data ?? []) as Array<{ id: string; full_name: string | null; email: string | null }>).map((p) => [p.id, p.full_name || p.email || "Waiter"])),
          )
      : Promise.resolve({} as Record<string, string>),
  ]);

  const settleOrder: SettleOrder = {
    id: order.id,
    outlet_id: order.outlet_id,
    order_no: order.order_no,
    order_type: order.order_type,
    channel: order.channel,
    status: order.status,
    guests: order.guests,
    customer_id: order.customer_id,
    customer_name: order.customer_name,
    customer_phone: order.customer_phone,
    discount: order.discount,
    service_charge_percent: order.service_charge_percent,
    payment_claimed_at: order.payment_claimed_at,
    created_at: order.created_at,
    table_name: table?.name ?? null,
    area_name: table?.area_name ?? null,
  };

  const invoices: Record<string, PaidInvoiceView> = {};
  for (const b of bills) {
    if (!b.invoice_id) continue;
    const inv = paidInvoices[b.invoice_id];
    invoices[b.invoice_id] = { id: b.invoice_id, invoiceNumber: inv?.invoice_number ?? null, totalPaise: inv?.total_paise ?? null };
  }

  const business = ctx.business;
  return (
    <SettleScreen
      order={settleOrder}
      items={withSplitColumns(billable, extras)}
      billDiscounts={extras.billDiscounts}
      sellerState={outletSellerState(ctx, order.outlet_id)}
      waiterNames={waiterNames}
      links={bills.map((b) => ({ bill_no: b.bill_no, invoice_id: b.invoice_id }))}
      invoices={invoices}
      foodTypes={foodTypes}
      guest={guest}
      advance={advance ? { voucherNumber: advance.voucherNumber, availablePaise: advance.availablePaise, bookingNo: advance.bookingNo, bookingId: advance.bookingId } : null}
      settings={{
        businessName: business.trade_name || business.legal_name,
        upiId: business.upi_id,
        defaultPrintFormat: business.default_print_format,
        gstScheme: business.gst_scheme,
        roundOff: business.round_off_enabled,
        whatsappEnabled: business.notify_whatsapp_enabled,
        emailEnabled: business.notify_email_enabled,
        outletServiceChargePercent: Number(outlet.service_charge_percent) || 0,
        restaurantGstRate: outletRestaurantRate(outlet),
        kotPrintEnabled: outlet.kot_print_enabled,
        roomsOutletId: outlet.has_rooms ? outlet.id : null,
      }}
      perms={{
        editOrder: ctx.can("orders.take"),
        // Above the limit (or without sales.discount) the dialog asks a manager for their PIN.
        discount: ctx.can("orders.take") && (ctx.can("sales.discount") || ctx.can("sales.create")),
        maxDiscountPercent: ctx.can("sales.discount") ? Number(ctx.role.max_discount_percent) || 0 : 0,
        approvedDiscount: !!discountApproval,
        manageGuests: ctx.can("customers.manage"),
      }}
      // Reward points above the guest and payment section; the panel shows nothing when points are off.
      rewards={
        order.status === "open" || order.status === "billed" ? (
          <RewardsPanel orderId={order.id} customerId={order.customer_id} paidBills={bills.filter((b) => !!b.invoice_id).length} />
        ) : null
      }
    />
  );
}
