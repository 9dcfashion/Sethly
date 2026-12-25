import type { Metadata } from "next";
import { PrintToolbar, type PrintFormatLink } from "@/components/invoice/print-toolbar";
import { LabelPages, labelPrintCss } from "@/components/products/barcode-label";
import { requirePage } from "@/lib/auth/context";
import { encodeBarcode, type BarcodeSymbol } from "@/lib/barcode";
import {
  LABEL_SIZES,
  MAX_LABELS,
  labelSize,
  paginateLabels,
  parseLabelItems,
  parseLabelOptions,
  serializeLabelItems,
  serializeLabelOptions,
  type LabelProduct,
} from "@/lib/products/labels";
import { loadLabelProducts } from "@/lib/products/queries";

export const metadata: Metadata = {
  title: "Print labels",
  robots: { index: false, follow: false },
};

const SHORT_NAMES: Record<string, string> = { "100x12": "100×12", "50x25": "50×25", "38x25": "38×25", "a4-65": "A4 · 65", "a4-24": "A4 · 24" };

type SearchParams = Record<string, string | string[] | undefined>;
const first = (value: string | string[] | undefined) => (Array.isArray(value) ? value[0] : value);

/**
 * Barcode labels ready for the printer: one label per page on a label-printer roll,
 * or a grid of stickers per A4 sheet. Opened from the label screen in a new tab.
 */
export default async function PrintLabelsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("products.view");
  const sp = await searchParams;

  const size = labelSize(first(sp.size));
  const options = parseLabelOptions(first(sp.show));
  const skip = size.sheet ? Math.max(0, Math.floor(Number(first(sp.skip) ?? 0) || 0)) : 0;
  const items = parseLabelItems(first(sp.items));
  const autoPrint = first(sp.print) !== "0";

  const products = await loadLabelProducts(ctx, items.map((i) => i.id));
  const byId = new Map(products.map((p) => [p.id, p]));

  const labels: Array<{ product: LabelProduct; symbol: BarcodeSymbol }> = [];
  const noBarcode: string[] = [];
  let capped = false;
  for (const item of items) {
    const product = byId.get(item.id);
    if (!product) continue;
    const symbol = encodeBarcode(product.barcode);
    if (!symbol) {
      noBarcode.push(product.name);
      continue;
    }
    for (let k = 0; k < item.qty; k++) {
      if (labels.length >= MAX_LABELS) {
        capped = true;
        break;
      }
      labels.push({ product, symbol });
    }
  }

  const pages = paginateLabels(labels, size, skip);
  const shopName = ctx.business.trade_name || ctx.business.legal_name;
  const chargesGst = ctx.business.gst_scheme === "regular";
  const itemsParam = serializeLabelItems(items);
  const show = serializeLabelOptions(options);

  // Switching size shows the new layout first; the Print button prints it.
  const formats: PrintFormatLink[] = LABEL_SIZES.map((s) => {
    const params = new URLSearchParams({ size: s.id, show, items: itemsParam, print: "0" });
    if (s.sheet && skip) params.set("skip", String(skip));
    return { label: SHORT_NAMES[s.id] ?? s.name, href: `/app/products/labels/print?${params.toString()}`, active: s.id === size.id };
  });
  const backHref = `/app/products/labels?${new URLSearchParams({ items: itemsParam }).toString()}`;

  return (
    <div className="min-h-screen flex-1 bg-zinc-100 print:min-h-0 print:bg-white">
      {/* Page size and print rules from the fixed label sizes only (no user input). */}
      <style dangerouslySetInnerHTML={{ __html: labelPrintCss(size) }} />
      <PrintToolbar formats={formats} backHref={backHref} autoPrint={autoPrint && labels.length > 0} logoToggle={null} />
      <div className="no-print mx-auto max-w-2xl px-4 pt-3 text-center text-sm text-muted-foreground">
        <p>
          {labels.length.toLocaleString("en-IN")} {labels.length === 1 ? "label" : "labels"} on {pages.length.toLocaleString("en-IN")}{" "}
          {size.sheet ? (pages.length === 1 ? "A4 sheet" : "A4 sheets") : pages.length === 1 ? "page" : "pages"}.{" "}
          {size.sheet
            ? "In the print window choose A4, scale 100% (not “Fit”) and margins None."
            : `In the print window choose your label printer and paper size ${size.name}.`}
        </p>
        {noBarcode.length > 0 ? (
          <p className="mt-1 text-amber-700">
            Skipped (no barcode): {noBarcode.slice(0, 5).join(", ")}
            {noBarcode.length > 5 ? ` and ${noBarcode.length - 5} more` : ""}.
          </p>
        ) : null}
        {capped ? <p className="mt-1 text-amber-700">Only the first {MAX_LABELS.toLocaleString("en-IN")} labels are shown. Print the rest in another batch.</p> : null}
      </div>

      {labels.length === 0 ? (
        <p className="no-print mx-auto mt-10 max-w-md px-4 text-center text-muted-foreground">
          Nothing to print. Go back and add products that have a barcode.
        </p>
      ) : (
        <LabelPages pages={pages} size={size} options={options} shopName={shopName} chargesGst={chargesGst} />
      )}
    </div>
  );
}
