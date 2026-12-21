import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { AdvanceBillForm } from "@/components/advances/bill-form";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { KIND_LABELS, refundReference } from "@/lib/advances/format";
import { loadOrderCreditCap, loadOrderPacks } from "@/lib/advances/order-extras";
import { loadAdvanceOrder, loadOrderProgress, loadShipToOptions, sameGstinOutlets } from "@/lib/advances/queries";
import { uuid } from "@/lib/validation/common";
import { RESTAURANT_SAC } from "@/lib/validation/menu";

export const metadata = { title: "Bill pre-order" };

/** Pickup / delivery: bill the order in full with the advance taken off. */
export default async function BillPreorderPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("sales.create");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const detail = await loadAdvanceOrder(ctx, id);
  if (!detail) notFound();
  const { order } = detail;
  if (order.status === "delivered" || order.status === "cancelled") redirect(`/app/preorders/${id}`);
  const outlet = ctx.outlets.find((o) => o.id === order.outlet_id);
  if (!outlet) notFound();
  if (detail.restaurantOrder && ["pending", "open", "billed"].includes(detail.restaurantOrder.status)) {
    redirect(`/app/orders/${detail.restaurantOrder.id}/settle`);
  }

  const title = `Bill ${KIND_LABELS[order.kind].one} #${order.order_no} · ${order.customer_name}`;

  // A booking cut to à la carte (or cancelled) with an advance can still be settled here: lines typed now + a cancellation charge.
  if (detail.items.length === 0 && detail.money.availablePaise <= 0) {
    return (
      <>
        <PageHeader title={title} backHref={`/app/preorders/${id}`} />
        <p className="mb-3 text-sm text-muted-foreground">This order has no items yet. Add what was made, then bill it.</p>
        <Button asChild variant="brand">
          <Link href={`/app/preorders/${id}/edit`}>Add items</Link>
        </Button>
      </>
    );
  }

  const [progress, shipTo, packs, creditCap, onKhata] = await Promise.all([
    loadOrderProgress(ctx, order.id),
    loadShipToOptions(ctx, order.customer_id),
    loadOrderPacks(ctx, detail.items.map((i) => i.product_id)),
    order.customer_id ? loadOrderCreditCap(ctx, order.id) : Promise.resolve(null),
    // A business customer with a khata limit (a contractor) usually buys on credit: the bill starts on "Credit".
    order.customer_id && order.customer_gstin
      ? ctx.supabase
          .from("customer_khata")
          .select("credit_limit_paise")
          .eq("customer_id", order.customer_id)
          .maybeSingle<{ credit_limit_paise: number | string | null }>()
          .then((r) => r.data?.credit_limit_paise != null && Number(r.data.credit_limit_paise) > 0)
      : Promise.resolve(false),
  ]);
  const outlets = sameGstinOutlets(ctx, order.outlet_id);
  const shipToCustomers = Object.fromEntries(shipTo.map((c) => [c.id, { name: c.name, gstin: c.gstin }]));
  const partly = (progress?.lines ?? []).some((l) => l.delivered > 0);

  return (
    <>
      <PageHeader
        title={title}
        description={
          partly
            ? "Part of this order went already. Bill what goes now; the rest stays on the order."
            : detail.items.length === 0
              ? "Type what was served, keep part of the advance as a cancellation charge if the terms say so, and give the rest back."
              : "Change the weight or price if it came out different, then take the balance."
        }
        backHref={`/app/preorders/${id}`}
      />
      <AdvanceBillForm
        order={{
          id: order.id,
          order_no: order.order_no,
          kind: order.kind,
          customer_phone: order.customer_phone,
          customer_gstin: order.customer_gstin,
          customer_id: order.customer_id,
          supply_kind: order.supply_kind,
          service_gst_rate: Number(order.service_gst_rate),
          fulfilment: order.fulfilment,
          outlet_id: order.outlet_id,
        }}
        items={detail.items}
        billCtx={{
          business: { gst_scheme: ctx.business.gst_scheme, gstin: ctx.business.gstin, round_off_enabled: ctx.business.round_off_enabled },
          outlet: { gstin: outlet.gstin, state_code: outlet.state_code },
        }}
        availablePaise={detail.money.availablePaise}
        voucherNumber={detail.firstReceipt?.voucher_number ?? null}
        canCredit={!!order.customer_id}
        canRefund={ctx.can("sales.credit_note")}
        canApprove={ctx.can("approvals.grant")}
        left={progress?.lines ?? []}
        outlets={outlets}
        shipToCustomers={shipToCustomers}
        allowExchange={order.supply_kind === "goods"}
        packs={packs}
        creditCap={creditCap}
        // Also with an advance (D07: ₹1,00,000 taken, ₹82,700 left): the rest of a business customer's bill goes on the khata,
        // so a tap on the big button never records UPI money that did not come.
        defaultCredit={onKhata}
        refundTo={{ card: refundReference(detail.vouchers, "card"), upi: refundReference(detail.vouchers, "upi") }}
        refundDefault={detail.vouchers.some((v) => v.kind === "receipt" && v.mode === "card") ? "card" : detail.vouchers.some((v) => v.kind === "receipt" && v.mode === "upi") ? "upi" : "cash"}
        defaultGstRate={Number(detail.items[0]?.gst_rate ?? (order.supply_kind === "service" ? order.service_gst_rate : 5))}
        defaultHsn={detail.items.find((i) => i.hsn_code)?.hsn_code ?? (order.kind === "booking" ? RESTAURANT_SAC : null)}
        businessName={ctx.business.trade_name || ctx.business.legal_name}
      />
    </>
  );
}
