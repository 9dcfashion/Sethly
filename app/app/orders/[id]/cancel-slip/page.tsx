import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { CancelSlip, type CancelSlipView } from "@/components/both/cancel-slip";
import { PrintToolbar, type PrintFormatLink } from "@/components/invoice/print-toolbar";
import { thermalCss } from "@/components/invoice/thermal-receipt";
import { kotCss } from "@/components/orders/kot-slip";
import { requirePage } from "@/lib/auth/context";
import { cancelReason } from "@/lib/both/cancels";
import { formatDate, istDateString } from "@/lib/dates";
import { kotHeading } from "@/lib/orders/kot";
import { loadPersonName } from "@/lib/orders/queries";
import { formatClock } from "@/lib/orders/time";
import { itemDisplayName } from "@/lib/restaurant/labels";
import { loadOrder } from "@/lib/restaurant/queries";

export const metadata: Metadata = {
  title: "Print cancel slip",
  robots: { index: false, follow: false },
};

type Paper = "thermal_80" | "thermal_58";
const PAPERS: readonly Paper[] = ["thermal_80", "thermal_58"];
const PAPER_LABELS: Record<Paper, string> = { thermal_80: "80mm", thermal_58: "58mm" };
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type SearchParams = Record<string, string | string[] | undefined>;
const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/**
 * The kitchen's cancel slip for a dish cancelled after its KOT, printed from the
 * device that cancelled it (when the outlet prints KOTs), so the cook stops.
 */
export default async function CancelSlipPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const ctx = await requirePage("orders.take");
  const { id } = await params;
  const sp = await searchParams;
  const itemId = first(sp.item) ?? "";
  if (!UUID_RE.test(itemId)) notFound();

  // RLS limits this to orders of outlets the user may use; loadOrder also checks the business.
  const detail = await loadOrder(ctx, id);
  const item = detail?.items.find((i) => i.id === itemId && i.status === "void");
  if (!detail || !item) notFound();
  const kot = detail.kots.find((k) => k.id === item.kot_id) ?? null;
  const staff = await loadPersonName(ctx, item.voided_by);
  const at = item.voided_at ?? item.updated_at;

  const view: CancelSlipView = {
    heading: kotHeading(detail.order, detail.table?.name ?? null),
    orderLine: [`Order #${detail.order.order_no}`, kot ? `KOT #${kot.kot_no}` : null].filter(Boolean).join(" · "),
    time: formatClock(at),
    date: formatDate(istDateString(at)),
    staff,
    lines: [
      {
        id: item.id,
        quantity: item.quantity,
        name: itemDisplayName(item),
        addons: item.modifiers.map((m) => m.name).filter(Boolean),
        note: item.note?.trim() || null,
      },
    ],
    reason: cancelReason(item.void_reason).reason,
  };

  const requested = first(sp.format);
  const paper: Paper = PAPERS.includes(requested as Paper)
    ? (requested as Paper)
    : ctx.business.default_print_format === "thermal_58"
      ? "thermal_58"
      : "thermal_80";
  const base = `/app/orders/${detail.order.id}/cancel-slip?item=${item.id}`;
  const formats: PrintFormatLink[] = PAPERS.map((p) => ({ label: PAPER_LABELS[p], href: `${base}&format=${p}`, active: p === paper }));
  const width = paper === "thermal_58" ? 58 : 80;

  return (
    <div className="min-h-screen flex-1 bg-zinc-100 print:min-h-0 print:bg-white">
      {/* Fixed CSS for the two roll widths only (no user input), injected as-is so quotes in font names survive. */}
      <style dangerouslySetInnerHTML={{ __html: thermalCss(width) + kotCss(width) }} />
      <PrintToolbar formats={formats} backHref={`/app/orders/${detail.order.id}`} autoPrint={first(sp.print) !== "0"} logoToggle={null} />
      <CancelSlip view={view} />
    </div>
  );
}
