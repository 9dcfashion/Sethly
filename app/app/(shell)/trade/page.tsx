import Link from "next/link";
import { Banknote, Gift, PackagePlus, Repeat2, TriangleAlert } from "lucide-react";
import { PageHeader } from "@/components/shared/page-header";
import { SerialLookup } from "@/components/trade/serial-lookup";
import { MetalRatesCard, ToolsSettings } from "@/components/trade/tools-settings";
import { requirePage } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { loadMetalRates, loadTradeOverview } from "@/lib/trade/queries";
import { hasTool, tradeToolsOf } from "@/lib/trade/tools";

export const metadata = { title: "Serials & vouchers" };

function Tile({ href, icon: Icon, title, line }: { href: string; icon: typeof Gift; title: string; line: string }) {
  return (
    <Link
      href={href}
      className="flex items-center gap-3 rounded-xl border bg-card p-3 outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
    >
      <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-mint/15 text-[#0b7f76]">
        <Icon className="size-5" aria-hidden />
      </span>
      <span className="min-w-0">
        <span className="block text-sm font-semibold">{title}</span>
        <span className="block truncate text-xs text-muted-foreground">{line}</span>
      </span>
    </Link>
  );
}

/** Specialist trades: find a piece by serial, old items, finance and bank dues, gift vouchers, gold rates, the tools switch. */
export default async function TradePage() {
  const ctx = await requirePage(["sales.create", "products.manage"]);
  const tools = tradeToolsOf(ctx.business);
  const today = istDateString();
  const [overview, rates] = await Promise.all([
    loadTradeOverview(ctx, ctx.outlet?.id ?? null),
    hasTool(tools, "jewellery") ? loadMetalRates(ctx) : Promise.resolve([]),
  ]);
  const canManage = ctx.can("settings.manage");

  return (
    <>
      <PageHeader title="Serials & vouchers" description="Find who bought a piece, swap a faulty one, old items in exchange, finance dues, gift vouchers." />
      {tools.length === 0 ? (
        <p className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
          {canManage ? "Turn on the tools your shop needs below." : "No tools are turned on yet. Ask the owner to turn them on here."}
        </p>
      ) : null}

      <div className="grid gap-4">
        {hasTool(tools, "serials") || hasTool(tools, "vouchers") ? <SerialLookup today={today} /> : null}

        <div className="grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
          {hasTool(tools, "serials") && ctx.can(["products.manage", "purchases.create", "inventory.adjust"]) ? (
            <Tile href="/app/trade/receive" icon={PackagePlus} title="Receive pieces" line="Scan the serials of new stock in one go" />
          ) : null}
          {hasTool(tools, "exchange") || hasTool(tools, "used_goods") ? (
            <Tile
              href="/app/trade/used"
              icon={Repeat2}
              title="Old items in stock"
              line={overview.usedCount ? `${overview.usedCount} pieces · bought for ${formatINR(overview.usedValuePaise)}` : "Taken in exchange, resold on the margin"}
            />
          ) : null}
          {hasTool(tools, "finance") && ctx.can("sales.view_all") ? (
            <Tile
              href="/app/trade/dues"
              icon={Banknote}
              title="Finance and bank dues"
              line={overview.duesCount ? `${formatINR(overview.duesPaise)} still to come (${overview.duesCount})` : "Nothing owed right now"}
            />
          ) : null}
          {hasTool(tools, "vouchers") ? <Tile href="/app/trade/vouchers" icon={Gift} title="Gift vouchers" line="Sell vouchers, see what is still unused" /> : null}
          {hasTool(tools, "serials") && overview.faultyCount > 0 ? (
            <Tile href="/app/trade/faulty" icon={TriangleAlert} title="Faulty pieces" line={`${overview.faultyCount} kept apart, to go back to the brand`} />
          ) : null}
        </div>

        {hasTool(tools, "jewellery") ? <MetalRatesCard rates={rates} today={today} canEdit={ctx.can(["products.manage", "settings.manage"])} /> : null}
        {canManage ? <ToolsSettings initial={tools} /> : null}
      </div>
    </>
  );
}
