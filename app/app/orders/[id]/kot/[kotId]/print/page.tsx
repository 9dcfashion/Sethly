import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { PrintToolbar, type PrintFormatLink } from "@/components/invoice/print-toolbar";
import { thermalCss } from "@/components/invoice/thermal-receipt";
import { KotSlip, kotCss } from "@/components/orders/kot-slip";
import { requirePage } from "@/lib/auth/context";
import { formatMobile } from "@/lib/gst";
import { buildKotView } from "@/lib/orders/kot";
import { loadFoodTypes, loadPersonName } from "@/lib/orders/queries";
import { loadOrder, loadStations } from "@/lib/restaurant/queries";
import { loadOrderChannelNames } from "@/lib/channels/queries";
import { MarkKotPrinted } from "./mark-printed";

export const metadata: Metadata = {
  title: "Print KOT",
  robots: { index: false, follow: false },
};

type Paper = "thermal_80" | "thermal_58";
const PAPERS: readonly Paper[] = ["thermal_80", "thermal_58"];
const PAPER_LABELS: Record<Paper, string> = { thermal_80: "80mm", thermal_58: "58mm" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SearchParams = Record<string, string | string[] | undefined>;
const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/** A kitchen order ticket on the thermal roll, printed from the device that sent it (or reprinted later). */
export default async function KotPrintPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string; kotId: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const ctx = await requirePage("orders.take");
  const { id, kotId } = await params;
  const sp = await searchParams;
  if (!UUID_RE.test(kotId)) notFound();

  // RLS limits this to orders of outlets the user may use; loadOrder also checks the business.
  const detail = await loadOrder(ctx, id);
  const kot = detail?.kots.find((k) => k.id === kotId);
  if (!detail || !kot) notFound();
  const items = detail.items.filter((i) => i.kot_id === kot.id);

  const [stations, foodTypes, staffName, channel] = await Promise.all([
    loadStations(ctx, { includeInactive: true }),
    loadFoodTypes(ctx, items.map((i) => i.product_id)),
    loadPersonName(ctx, kot.created_by),
    loadOrderChannelNames(ctx, detail.order),
  ]);

  const view = buildKotView({
    order: detail.order,
    tableName: detail.table?.name ?? null,
    kot,
    items,
    stations: new Map(stations.map((s) => [s.id, s.name])),
    foodTypes,
    staffName,
    formatPhone: formatMobile,
    channel,
  });

  const requested = first(sp.format);
  const paper: Paper = PAPERS.includes(requested as Paper)
    ? (requested as Paper)
    : ctx.business.default_print_format === "thermal_58"
      ? "thermal_58"
      : "thermal_80";
  const base = `/app/orders/${detail.order.id}/kot/${kot.id}/print`;
  const formats: PrintFormatLink[] = PAPERS.map((p) => ({ label: PAPER_LABELS[p], href: `${base}?format=${p}`, active: p === paper }));
  const width = paper === "thermal_58" ? 58 : 80;
  const autoPrint = first(sp.print) !== "0";

  return (
    <div className="min-h-screen flex-1 bg-zinc-100 print:min-h-0 print:bg-white">
      {/* Fixed CSS for the two roll widths only (no user input), injected as-is so quotes in font names survive. */}
      <style dangerouslySetInnerHTML={{ __html: thermalCss(width) + kotCss(width) }} />
      <PrintToolbar formats={formats} backHref={`/app/orders/${detail.order.id}`} autoPrint={autoPrint} logoToggle={null} />
      <KotSlip view={view} reprint={!!kot.printed_at} />
      {/* The first print of this ticket is recorded once; a reprint keeps that time. */}
      {autoPrint && !kot.printed_at ? <MarkKotPrinted kotId={kot.id} /> : null}
    </div>
  );
}
