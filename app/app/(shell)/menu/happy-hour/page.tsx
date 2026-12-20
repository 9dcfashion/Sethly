import { HappyHourManager } from "@/components/cafe/happy-hour-manager";
import { TablePriceCard } from "@/components/cafe/table-price-card";
import { PageHeader } from "@/components/shared/page-header";
import { InfoBox, SettingsSection } from "@/components/settings/section";
import { requirePage } from "@/lib/auth/context";
import { loadHappyHours, loadRuleTargets, loadShelfPrices, loadShelfServedDefaults } from "@/lib/cafe/queries";

export const metadata = { title: "Happy hour and table prices" };

/** Café pricing rules: happy hours (priced by KOT time) and shelf goods served at the table. */
export default async function HappyHourPage() {
  const ctx = await requirePage("menu.manage");
  const outlets = ctx.outlets.filter((o) => o.kind === "restaurant").map((o) => ({ id: o.id, name: o.name }));
  const [rules, targets, shelf, defaults] = await Promise.all([
    loadHappyHours(ctx),
    loadRuleTargets(ctx),
    loadShelfPrices(ctx),
    loadShelfServedDefaults(ctx, outlets.map((o) => o.id)),
  ]);
  // Server time for the "On now" badges.
  // eslint-disable-next-line react-hooks/purity -- a server component renders once per request
  const now = Date.now();

  return (
    <div className="max-w-3xl space-y-8">
      <PageHeader
        title="Happy hour and table prices"
        backHref="/app/menu"
        description="Lower prices at set times, locked when the KOT goes to the kitchen. And shelf items served at a table."
      />
      <SettingsSection title="Happy hours" description="A dish sent to the kitchen inside the window gets the happy-hour price and keeps it on the bill, even if the bill is printed later.">
        <HappyHourManager rules={rules} dishes={targets.dishes} categories={targets.categories} outlets={outlets} now={now} />
      </SettingsSection>
      {ctx.business.business_type !== "restaurant" || shelf.length > 0 ? (
        <SettingsSection
          title="Shelf items served at a table"
          description="A cold drink from the shelf drunk at a table is restaurant service (5 %); taken away it is goods at its own GST. Same item, same stock."
        >
          <InfoBox className="mb-3">Example: Coke can, shelf ₹40 (GST 40 %), at a table ₹60 (restaurant service 5 %).</InfoBox>
          <TablePriceCard outlets={outlets} defaults={defaults} items={shelf} />
        </SettingsSection>
      ) : null}
    </div>
  );
}
