import Link from "next/link";
import { Store } from "lucide-react";
import { OutletGstSettings, type OutletGstRow } from "@/components/gst/outlet-gst-settings";
import { OutletRoomsSettings } from "@/components/folio/turn-on-rooms";
import { BillKotSettings, type BillKotOutlet } from "@/components/cafe/bill-kot-settings";
import { RestaurantSettingsCard, type RestaurantOutletSettings } from "@/components/settings/restaurant-settings-form";
import { InfoBox, SettingsSection } from "@/components/settings/section";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";

export const metadata = { title: "Restaurant settings" };

const COLUMNS =
  "id, name, city, kind, service_mode, fssai_number, service_charge_percent, kot_print_enabled, kds_alert_minutes, " +
  "public_slug, menu_public, qr_ordering, online_ordering, google_review_url, restaurant_gst_rate, has_rooms, bill_kot";

type Row = Omit<RestaurantOutletSettings, "service_charge_percent" | "kds_alert_minutes" | "kind"> & {
  kind: string;
  restaurant_gst_rate?: number | string | null;
  has_rooms?: boolean;
  bill_kot?: boolean | null;
  service_charge_percent: number | string;
  kds_alert_minutes: number | string;
};

export default async function RestaurantSettingsPage() {
  const ctx = await requirePage("settings.manage");
  const b = ctx.business;

  const { data, error } = await ctx.supabase
    .from("outlets")
    .select(COLUMNS)
    .eq("business_id", b.id)
    .eq("is_active", true)
    .order("created_at", { ascending: true });
  if (error) throw new Error("Could not load your outlets. Please try again.");

  const rows = (data ?? []) as unknown as Row[];
  // GST on food served (D19): restaurant outlets only; a shop outlet sells goods at their own rates.
  const gstRows: OutletGstRow[] = rows
    .filter((o) => o.kind === "restaurant")
    .map((o) => ({ id: o.id, name: o.name, rate: Number(o.restaurant_gst_rate) === 18 ? 18 : Number(o.restaurant_gst_rate) === 5 ? 5 : null }));
  // Counter café (D20): dishes on billing-screen bills go to the kitchen screen, per outlet.
  const billKotRows: BillKotOutlet[] = rows.filter((o) => o.kind === "restaurant").map((o) => ({ id: o.id, name: o.name, on: o.bill_kot === true }));
  const outlets: RestaurantOutletSettings[] = rows.map((o) => ({
    ...o,
    kind: o.kind === "restaurant" ? "restaurant" : "shop",
    service_charge_percent: Number(o.service_charge_percent),
    kds_alert_minutes: Number(o.kds_alert_minutes),
  }));
  const business = {
    name: b.trade_name || b.legal_name,
    fssai_number: b.fssai_number ?? null,
    food: b.business_type === "restaurant" || b.business_type === "both",
    both: b.business_type === "both",
  };

  return (
    <SettingsSection
      title="Restaurant and café"
      description="Turn on restaurant mode for an outlet, then choose how it serves guests, what prints on the bill and what guests see online."
    >
      {outlets.length === 0 ? (
        <EmptyState
          icon={Store}
          title="No active outlets you can see"
          description="Add an outlet, or switch one on, to set it up as a restaurant or café."
          action={
            <Button asChild>
              <Link href="/app/settings/outlets">Go to outlets</Link>
            </Button>
          }
        />
      ) : (
        <div className="grid gap-5">
          {outlets.map((o) => (
            <RestaurantSettingsCard
              key={`${o.id}-${o.kind}`}
              outlet={o}
              business={business}
              canManageTables={ctx.can("tables.manage")}
              isActiveOutlet={ctx.outlet?.id === o.id}
            />
          ))}
          {gstRows.length > 0 ? <OutletGstSettings outlets={gstRows} /> : null}
          <OutletRoomsSettings outlets={rows.map((o) => ({ id: o.id, name: o.name, hasRooms: !!o.has_rooms }))} />
          {billKotRows.length > 0 ? <BillKotSettings outlets={billKotRows} /> : null}
        </div>
      )}
      <InfoBox className="mt-5" title="Good to know">
        <ul>
          <li>Restaurant mode changes how orders are taken, not how bills are made: GST, bill numbers and reports stay the same.</li>
          <li>
            New dishes start at 5% GST with prices including tax (restaurant service, SAC 996331). A restaurant in your own hotel whose rooms
            were above ₹7,500 a night charges 18% with input credit: set it once under &quot;GST on food served here&quot;, and confirm with your CA.
          </li>
          <li>The FSSAI licence number prints on every bill of a restaurant outlet.</li>
          <li>Each outlet has its own settings. Switch outlets at the top of the screen to work in another one.</li>
        </ul>
      </InfoBox>
    </SettingsSection>
  );
}
