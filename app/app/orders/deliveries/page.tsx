import { DeliveryBoard } from "@/components/delivery/delivery-board";
import { requirePage } from "@/lib/auth/context";
import { loadDeliveryBoard, loadRiders } from "@/lib/delivery/queries";

export const metadata = { title: "Deliveries" };

/** The delivery board of the active outlet (kept live by the orders layout). */
export default async function DeliveriesPage() {
  const ctx = await requirePage("orders.take");
  const outlet = ctx.outlet;
  if (!outlet || outlet.kind !== "restaurant") return null;
  const [cards, riders] = await Promise.all([loadDeliveryBoard(ctx, outlet.id), loadRiders(ctx, outlet.id)]);
  return (
    <DeliveryBoard
      cards={cards}
      riders={riders.map((r) => ({ id: r.id, name: r.name }))}
      can={{ settle: ctx.can("sales.create"), void: ctx.can("orders.void"), handover: ctx.can("day.close") }}
    />
  );
}
