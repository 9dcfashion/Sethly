import { RidersScreen } from "@/components/delivery/riders-screen";
import { requirePage } from "@/lib/auth/context";
import { loadDeliveryBoard, loadDeliveryCharge, loadFloatsOut, loadRecentHandovers, loadRiders } from "@/lib/delivery/queries";

export const metadata = { title: "Riders" };

/** Riders of the active outlet and their end-of-shift hand-over (day.close: whoever counts the cash). */
export default async function RidersPage() {
  const ctx = await requirePage("day.close");
  const outlet = ctx.outlet;
  if (!outlet || outlet.kind !== "restaurant") return null;
  const [riders, cards, handovers, deliveryCharge] = await Promise.all([
    loadRiders(ctx, outlet.id, { includeInactive: true }),
    loadDeliveryBoard(ctx, outlet.id),
    loadRecentHandovers(ctx, outlet.id),
    loadDeliveryCharge(ctx, outlet.id),
  ]);
  const floatsOut = await loadFloatsOut(ctx, outlet.id, handovers);

  return (
    <RidersScreen
      outletId={outlet.id}
      riders={riders}
      cards={cards}
      handovers={handovers}
      floatsOut={floatsOut}
      deliveryChargePaise={deliveryCharge}
      can={{ manageCharge: ctx.can("menu.manage"), settle: ctx.can("sales.create") }}
    />
  );
}
