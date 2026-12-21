import { BedDouble } from "lucide-react";
import { RoomsBoard } from "@/components/folio/rooms-board";
import { TurnOnRoomsButton } from "@/components/folio/turn-on-rooms";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { loadFolioList } from "@/lib/folio/queries";
import { formatINR } from "@/lib/money";

export const metadata = { title: "Rooms" };

/** Hotel rooms (D19): guests in, room service on the room bill, check-out, stays still owed. */
export default async function RoomsPage() {
  const ctx = await requirePage(["sales.create", "sales.view_all", "reports.view"]);
  const outlet = ctx.outlet;
  const header = <PageHeader title="Rooms" description="Guests staying, what is on each room, and check-out with one bill." />;

  if (!outlet?.has_rooms) {
    return (
      <>
        {header}
        <EmptyState
          icon={BedDouble}
          title={outlet ? `${outlet.name} has no rooms` : "No outlet"}
          description={
            ctx.can("settings.manage")
              ? "If this outlet is your own hotel or homestay, turn rooms on. You can then check guests in and charge room service to the room."
              : "Ask the owner to turn rooms on for this outlet (Settings → Restaurant)."
          }
          action={outlet && ctx.can("settings.manage") ? <TurnOnRoomsButton outletId={outlet.id} outletName={outlet.name} /> : undefined}
        />
      </>
    );
  }

  const rows = await loadFolioList(ctx, outlet.id);
  if (!rows) {
    return (
      <>
        {header}
        <EmptyState icon={BedDouble} title="The rooms could not be loaded" description="Please refresh the page to try again." />
      </>
    );
  }
  const inHouse = rows.filter((r) => r.status === "open");
  const owed = rows.filter((r) => r.status === "checked_out" && r.owed_paise > 0).reduce((s, r) => s + r.owed_paise, 0);

  return (
    <>
      <PageHeader
        title="Rooms"
        description={`${inHouse.length} ${inHouse.length === 1 ? "room" : "rooms"} in use at ${outlet.name}${owed > 0 ? ` · ${formatINR(owed)} owed by guests who left` : ""}`}
      />
      <RoomsBoard rows={rows} outletId={outlet.id} canCheckIn={ctx.can("sales.create")} />
    </>
  );
}
