import { formatRate } from "@/lib/gst";
import type { OrderBill } from "@/lib/restaurant/bill";

/**
 * What the settle screen says under a shelf item on a café bill: how it is
 * charged and at what GST rate, both taken from the bill as computed (display bug
 * 2a: a Coke served at the table read "From the shelf · GST 40%" while the bill
 * charged restaurant service at 5 %). Pure, unit tested.
 *
 *   served at the table → "Served at the table · GST 5%" (the outlet's restaurant rate)
 *   handed over         → "From the shelf · GST 40%"    (its own HSN rate)
 */
export function shelfLineLabels(
  bill: Pick<OrderBill, "lines" | "sources">,
  items: ReadonlyArray<{ id: string; is_shelf?: boolean | null }>,
): Map<string, string> {
  const shelf = new Set(items.filter((i) => i.is_shelf).map((i) => i.id));
  const labels = new Map<string, string>();
  bill.sources.forEach((source, i) => {
    const line = bill.lines[i];
    if (!line || !source.itemId || !shelf.has(source.itemId) || labels.has(source.itemId)) return;
    if (source.kind !== "dish" && source.kind !== "comp") return;
    const served = line.meta?.restaurant_service === true;
    labels.set(source.itemId, `${served ? "Served at the table" : "From the shelf"} · GST ${formatRate(line.gst_rate)}`);
  });
  return labels;
}
