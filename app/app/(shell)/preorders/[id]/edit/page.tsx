import { notFound, redirect } from "next/navigation";
import { AdvanceOrderForm } from "@/components/advances/order-form";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { KIND_LABELS } from "@/lib/advances/format";
import { loadFormReference } from "@/lib/advances/form-data";
import { loadOrderPacks } from "@/lib/advances/order-extras";
import { loadAdvanceOrder, loadShipToOptions } from "@/lib/advances/queries";
import { chargesTax } from "@/lib/gst";
import { uuid } from "@/lib/validation/common";

export const metadata = { title: "Change pre-order" };

/** Change an order (weight, design, time, tables…). The change is written to its history. */
export default async function EditPreorderPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage(["sales.create", "orders.take"]);
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const detail = await loadAdvanceOrder(ctx, id);
  if (!detail) notFound();
  const { order } = detail;
  if (order.status === "delivered" || order.status === "cancelled") redirect(`/app/preorders/${id}`);
  if (order.kind === "preorder" && !ctx.can("sales.create")) redirect("/app/no-access");
  const [{ gstRates, tables }, shipToOptions, packs] = await Promise.all([
    loadFormReference(ctx, order.outlet_id, order.kind === "booking"),
    loadShipToOptions(ctx, order.customer_id),
    loadOrderPacks(ctx, detail.items.map((i) => i.product_id)),
  ]);

  return (
    <>
      <PageHeader title={`Change ${KIND_LABELS[order.kind].one} #${order.order_no}`} description={order.customer_name} backHref={`/app/preorders/${id}`} />
      <AdvanceOrderForm
        businessId={ctx.business.id}
        outletId={order.outlet_id}
        defaults={{
          id: order.id,
          client_uuid: order.client_uuid,
          kind: order.kind,
          supply_kind: order.supply_kind,
          customer: { name: order.customer_name, phone: order.customer_phone, gstin: order.customer_gstin, address: order.customer_address },
          due_at: order.due_at,
          ends_at: order.ends_at,
          party_size: order.party_size,
          fulfilment: order.fulfilment,
          delivery_address: order.delivery_address,
          note: order.note,
          photo_path: order.photo_path,
          photo_url: detail.photoUrl,
          service_gst_rate: Number(order.service_gst_rate) || 5,
          items: detail.items.map((i) => ({
            product_id: i.product_id,
            description: i.description,
            hsn_code: i.hsn_code,
            quantity: String(Number(i.quantity)),
            unit_code: i.unit_code,
            unit_price_paise: Number(i.unit_price_paise),
            price_includes_tax: i.price_includes_tax,
            gst_rate: Number(i.gst_rate),
            note: i.note,
            ship_to_customer_id: i.ship_to_customer_id ?? null,
            ship_to_state: i.ship_to_state ?? null,
          })),
          table_ids: detail.tables.map((t) => t.id),
        }}
        tables={tables}
        gstRates={gstRates}
        canTakeMoney={ctx.can("sales.create")}
        chargeTax={chargesTax(ctx.business.gst_scheme)}
        roundOff={ctx.business.round_off_enabled}
        shipToOptions={shipToOptions}
        packs={packs}
      />
    </>
  );
}
