import { AppsPanel } from "@/components/channels/apps-panel";
import { BrandsPanel } from "@/components/channels/brands-panel";
import { PayoutsPanel } from "@/components/channels/payouts-panel";
import { PriceListPanel } from "@/components/channels/price-list-panel";
import { SalesByChannel } from "@/components/channels/sales-by-channel";
import { PartyTabs } from "@/components/parties/party-tabs";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { loadBrands, loadChannelBrandSales, loadChannelPrices, loadChannels, loadMenuDishes, loadOpenClaims, loadPayouts } from "@/lib/channels/queries";
import { resolveDateRange, type DateRangePreset } from "@/lib/dates";
import { param, type SearchParams } from "@/lib/list";

export const metadata = { title: "Online orders" };

const TABS = [
  { key: "apps", label: "Apps", perm: "menu.manage", menu: false },
  { key: "prices", label: "App prices", perm: "menu.manage", menu: true },
  { key: "brands", label: "Brands", perm: "menu.manage", menu: true },
  { key: "payouts", label: "Payouts", perm: "reports.view", menu: false },
  { key: "report", label: "Sales by app and brand", perm: "reports.view", menu: false },
] as const;

/**
 * Online orders: the apps (Swiggy, Zomato…) with their GSTIN and prices, the
 * brands of a cloud kitchen, the apps' payouts checked against our orders,
 * and sales by app and brand.
 */
export default async function ChannelsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage(["menu.manage", "reports.view"]);
  const sp = await searchParams;
  // A shop has no menu: app prices and brands are for food apps. Its marketplaces are under Apps.
  const shop = ctx.business.business_type === "retail";
  const tabs = TABS.filter((t) => ctx.can(t.perm) && !(shop && t.menu));
  const tab = tabs.find((t) => t.key === param(sp, "tab")) ?? tabs[0];
  const links = tabs.map((t) => ({ key: t.key, label: t.label, href: `/app/channels?tab=${t.key}` }));
  const channels = await loadChannels(ctx, { includeInactive: true });

  let body: React.ReactNode = null;
  if (tab.key === "apps") {
    body = <AppsPanel channels={channels} businessType={ctx.business.business_type} />;
  } else if (tab.key === "prices") {
    const channel = channels.find((c) => c.id === param(sp, "channel")) ?? channels.find((c) => c.is_active) ?? channels[0] ?? null;
    const [menu, prices] = await Promise.all([loadMenuDishes(ctx), channel ? loadChannelPrices(ctx, channel.id) : Promise.resolve(new Map<string, number>())]);
    body = (
      <PriceListPanel
        channels={channels.map((c) => ({ id: c.id, name: c.name }))}
        channel={channel}
        dishes={menu.dishes}
        prices={Object.fromEntries(prices)}
      />
    );
  } else if (tab.key === "brands") {
    const [brands, menu] = await Promise.all([loadBrands(ctx, { includeInactive: true }), loadMenuDishes(ctx)]);
    body = <BrandsPanel brands={brands} categories={menu.categories} dishes={menu.dishes} />;
  } else if (tab.key === "payouts") {
    const [payouts, claims] = await Promise.all([loadPayouts(ctx), loadOpenClaims(ctx)]);
    body = (
      <PayoutsPanel
        channels={channels.map((c) => ({
          id: c.id,
          name: c.name,
          kind: c.kind,
          commission_percent: c.commission_percent,
          tcs_percent: c.tcs_percent,
          tds_percent: c.tds_percent,
          fees_itc: c.fees_itc,
        }))}
        outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))}
        payouts={payouts}
        claims={claims}
        can={{
          bookFees: ctx.can("purchases.create") && ctx.can("purchases.post"),
          cancelBills: ctx.can("sales.cancel"),
          refund: ctx.can("sales.credit_note"),
        }}
      />
    );
  } else {
    const rangeParam = param(sp, "range");
    const preset: DateRangePreset = rangeParam === "today" || rangeParam === "30d" ? rangeParam : "7d";
    const { from, to } = resolveDateRange(preset);
    const outletId = ctx.outlets.some((o) => o.id === param(sp, "outlet")) ? param(sp, "outlet") : null;
    const sales = await loadChannelBrandSales(ctx, { outletId, from, to });
    body = (
      <SalesByChannel
        preset={preset}
        from={from}
        to={to}
        channels={sales.channels}
        brands={shop ? [] : sales.brands}
        showCost={ctx.can("products.view_cost")}
        showBrands={!shop}
      />
    );
  }

  return (
    <>
      <PageHeader
        title="Online orders"
        description={
          shop
            ? "Amazon, Flipkart, ONDC: their orders billed with the right GST, their payouts checked, fees, TCS and TDS booked."
            : "Swiggy, Zomato and other apps: their prices, the GST they pay on your food, your brands and their payouts."
        }
      />
      <PartyTabs tabs={links} active={tab.key} />
      {body}
    </>
  );
}
