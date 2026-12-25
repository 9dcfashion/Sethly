"use client";

import { useEffect, useId, useRef, useState, useSyncExternalStore } from "react";
import { Loader2, Minus, Plus, Printer, ScanBarcode, Search, Tag, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { searchLabelProductsAction, type LabelSearchResult } from "@/app/app/(shell)/products/actions";
import { BarcodeLabel } from "@/components/products/barcode-label";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { encodeBarcode } from "@/lib/barcode";
import {
  DEFAULT_LABEL_OPTIONS,
  DEFAULT_LABEL_SIZE,
  LABEL_SIZES,
  MAX_LABEL_PRODUCTS,
  MAX_LABEL_QTY,
  MAX_LABELS,
  clampLabelQty,
  isLabelSizeId,
  labelMoney,
  labelPrintHref,
  labelSize,
  labelsPerPage,
  type LabelOptions,
  type LabelProduct,
  type LabelSizeId,
} from "@/lib/products/labels";
import { cn } from "@/lib/utils";

export interface LabelLine {
  product: LabelProduct;
  qty: number;
}

// The printer sits next to this device, so its label size is remembered here (not per business).
const SETTINGS_KEY = "sethly:label-settings";
/**
 * Bumped when the default size changes: settings saved under an older version keep their
 * "on the label" choices but move to the new default size once (2: the 100 × 12 mm jewellery tag).
 */
const SETTINGS_VERSION = 2;

interface LabelSettings {
  size: LabelSizeId;
  options: LabelOptions;
}

const DEFAULT_SETTINGS: LabelSettings = { size: DEFAULT_LABEL_SIZE, options: DEFAULT_LABEL_OPTIONS };
const settingsListeners = new Set<() => void>();
/** Last value read from storage, so the snapshot stays the same object until it changes. */
let settingsCache: { raw: string | null; value: LabelSettings } | null = null;
/** Used when the browser refuses storage (private window): settings last until the page closes. */
let settingsMemory: LabelSettings | null = null;

function parseSettings(raw: string | null): LabelSettings {
  try {
    const parsed = JSON.parse(raw ?? "null") as { v?: unknown; size?: unknown; options?: Record<string, unknown> } | null;
    if (!parsed) return DEFAULT_SETTINGS;
    const o = parsed.options ?? {};
    const flag = (key: keyof LabelOptions) => (typeof o[key] === "boolean" ? (o[key] as boolean) : DEFAULT_LABEL_OPTIONS[key]);
    return {
      size: parsed.v === SETTINGS_VERSION && isLabelSizeId(parsed.size) ? parsed.size : DEFAULT_LABEL_SIZE,
      options: { shop: flag("shop"), price: flag("price"), mrp: flag("mrp") },
    };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function readSettings(): LabelSettings {
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(SETTINGS_KEY);
  } catch {
    return settingsMemory ?? DEFAULT_SETTINGS;
  }
  if (settingsCache && settingsCache.raw === raw) return settingsCache.value;
  settingsCache = { raw, value: parseSettings(raw) };
  return settingsCache.value;
}

function serverSettings(): LabelSettings {
  return DEFAULT_SETTINGS;
}

function writeSettings(next: LabelSettings) {
  try {
    window.localStorage.setItem(SETTINGS_KEY, JSON.stringify({ v: SETTINGS_VERSION, ...next }));
  } catch {
    settingsMemory = next;
  }
  for (const listener of settingsListeners) listener();
}

function subscribeSettings(listener: () => void) {
  settingsListeners.add(listener);
  // Another tab changed the size: follow it.
  const onStorage = (e: StorageEvent) => {
    if (e.key === SETTINGS_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    settingsListeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

const SAMPLE: LabelProduct = {
  id: "sample",
  name: "Your product name",
  sku: null,
  barcode: "2000000000015",
  sale_price_paise: 9900,
  price_includes_tax: true,
  mrp_paise: 12000,
  unit_code: "PCS",
};

const PX_PER_MM = 96 / 25.4;

async function search(q: string) {
  try {
    return await searchLabelProductsAction({ q });
  } catch {
    return { ok: false as const, error: "Could not reach the server. Check your connection and try again." };
  }
}

/**
 * Pick products and how many labels of each, choose the label size and what to print,
 * then open the print page. A keyboard barcode scanner can add products too.
 */
export function LabelBuilder({
  initial,
  shopName,
  chargesGst,
  source,
}: {
  initial: LabelLine[];
  shopName: string;
  chargesGst: boolean;
  /** Where the list came from, e.g. a purchase bill. */
  source: string | null;
}) {
  const listId = useId();
  const [lines, setLines] = useState<LabelLine[]>(initial);
  const saved = useSyncExternalStore(subscribeSettings, readSettings, serverSettings);
  const { size, options } = saved;
  const setSize = (next: LabelSizeId) => writeSettings({ ...saved, size: next });
  const setOptions = (update: (current: LabelOptions) => LabelOptions) => writeSettings({ ...saved, options: update(saved.options) });
  // What is typed in the number boxes, so a box can be empty while someone types a new number.
  const [qtyDrafts, setQtyDrafts] = useState<Record<string, string>>({});
  const [startText, setStartText] = useState("1");
  const [q, setQ] = useState("");
  const [found, setFound] = useState<{ q: string; data: LabelSearchResult } | null>(null);
  const [loading, setLoading] = useState(false);
  const [active, setActive] = useState(-1);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(0);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  const sizeInfo = labelSize(size);
  const perSheet = labelsPerPage(sizeInfo);
  const start = Math.max(1, Math.min(perSheet, Math.floor(Number(startText)) || 1));
  const printable = lines.filter((l) => encodeBarcode(l.product.barcode) !== null);
  const total = printable.reduce((sum, l) => sum + l.qty, 0);
  const tooMany = total > MAX_LABELS;
  const sheets = sizeInfo.sheet ? Math.ceil((total + start - 1) / perSheet) : 0;
  const results = found && found.q === q.trim() ? found.data.results : [];
  const open = q.trim().length > 0 && (results.length > 0 || (found?.q === q.trim() && !loading));
  const href = labelPrintHref({
    items: printable.map((l) => ({ id: l.product.id, qty: l.qty })),
    size,
    options,
    skip: sizeInfo.sheet ? start - 1 : 0,
  });
  const preview = printable[0]?.product ?? lines[0]?.product ?? SAMPLE;
  // A long jewellery tag is previewed up to a few mm into its blank tail, so the printed part stays readable.
  const strip = sizeInfo.strip;
  const previewWidth = strip ? Math.min(sizeInfo.width, strip.margin + strip.textWidth + strip.gap + strip.barcodeWidth + 6) : sizeInfo.width;
  const previewScale = Math.min(2.4, 300 / (previewWidth * PX_PER_MM));

  function add(product: LabelProduct) {
    setLines((current) => {
      const at = current.findIndex((l) => l.product.id === product.id);
      if (at >= 0) return current.map((l, i) => (i === at ? { ...l, qty: clampLabelQty(l.qty + 1) } : l));
      if (current.length >= MAX_LABEL_PRODUCTS) {
        toast.error(`Up to ${MAX_LABEL_PRODUCTS} products at a time.`);
        return current;
      }
      return [...current, { product, qty: 1 }];
    });
    if (!encodeBarcode(product.barcode)) toast.warning(`${product.name} has no barcode yet. Add one on the product page.`);
    setQ("");
    setFound(null);
    setActive(-1);
    inputRef.current?.focus();
  }

  function runSearch(text: string, addExact: boolean) {
    const term = text.trim();
    if (!term) {
      setFound(null);
      setLoading(false);
      return;
    }
    const ticket = ++latest.current;
    setLoading(true);
    search(term).then((result) => {
      if (ticket !== latest.current) return;
      setLoading(false);
      if (!result.ok) {
        toast.error(result.error);
        return;
      }
      if (addExact) {
        const exact = result.data.exactId ? result.data.results.find((r) => r.id === result.data.exactId) : undefined;
        const only = result.data.results.length === 1 ? result.data.results[0] : undefined;
        if (exact ?? only) {
          add((exact ?? only)!);
          return;
        }
        if (result.data.results.length === 0) toast.error(`No product matches "${term}".`);
      }
      setFound({ q: term, data: result.data });
      setActive(result.data.results.length > 0 ? 0 : -1);
    });
  }

  function onType(value: string) {
    setQ(value);
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => runSearch(value, false), 250);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown" && results.length > 0) {
      e.preventDefault();
      setActive((a) => (a + 1) % results.length);
    } else if (e.key === "ArrowUp" && results.length > 0) {
      e.preventDefault();
      setActive((a) => (a <= 0 ? results.length - 1 : a - 1));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (timer.current) clearTimeout(timer.current);
      // A scanner types the code and presses Enter: add the exact match straight away.
      if (found && found.q === q.trim() && active >= 0 && results[active]) add(results[active]);
      else runSearch(q, true);
    } else if (e.key === "Escape") {
      setQ("");
      setFound(null);
    }
  }

  function setQty(id: string, qty: number) {
    setLines((current) => current.map((l) => (l.product.id === id ? { ...l, qty: clampLabelQty(qty) } : l)));
  }

  function clearDraft(id: string) {
    setQtyDrafts((d) => {
      const next = { ...d };
      delete next[id];
      return next;
    });
  }

  function typeQty(id: string, text: string) {
    setQtyDrafts((d) => ({ ...d, [id]: text }));
    const n = Number(text);
    if (text.trim() !== "" && Number.isFinite(n) && n >= 1) setQty(id, n);
  }

  function stepQty(id: string, qty: number) {
    clearDraft(id);
    setQty(id, qty);
  }

  return (
    <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_380px] lg:items-start">
      <section aria-labelledby="label-products" className="min-w-0">
        <h2 id="label-products" className="mb-2 text-sm font-semibold">
          Products
        </h2>
        {source ? <p className="mb-3 text-sm text-muted-foreground">{source}</p> : null}

        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            ref={inputRef}
            value={q}
            onChange={(e) => onType(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="Search name, SKU or scan a barcode"
            aria-label="Search products"
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-activedescendant={active >= 0 && results[active] ? `${listId}-${active}` : undefined}
            autoComplete="off"
            className="h-12 pl-9 text-base"
          />
          {loading ? <Loader2 className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden /> : null}
          {open ? (
            <ul id={listId} role="listbox" className="absolute inset-x-0 top-full z-20 mt-1 max-h-80 overflow-y-auto rounded-xl border bg-popover p-1 shadow-lg">
              {results.length === 0 ? (
                <li className="px-3 py-2.5 text-sm text-muted-foreground">No active product matches.</li>
              ) : (
                results.map((p, i) => (
                  <li key={p.id} id={`${listId}-${i}`} role="option" aria-selected={i === active}>
                    <button
                      type="button"
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => add(p)}
                      className={cn("flex w-full items-center justify-between gap-3 rounded-lg px-3 py-2.5 text-left text-sm", i === active ? "bg-muted" : "hover:bg-muted")}
                    >
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{p.name}</span>
                        <span className="tabular block truncate text-xs text-muted-foreground">{p.barcode ?? "No barcode"}</span>
                      </span>
                      <span className="tabular shrink-0 text-muted-foreground">{labelMoney(p.sale_price_paise)}</span>
                    </button>
                  </li>
                ))
              )}
            </ul>
          ) : null}
        </div>

        {lines.length === 0 ? (
          <div className="mt-4 flex flex-col items-center rounded-xl border border-dashed px-4 py-10 text-center">
            <ScanBarcode className="size-8 text-muted-foreground" aria-hidden />
            <p className="mt-2 font-medium">Add the products you want labels for</p>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">
              Search above or scan a product&apos;s barcode with your scanner. Every product gets a barcode automatically when it is saved.
            </p>
          </div>
        ) : (
          <ul className="mt-4 divide-y rounded-xl border bg-card" aria-label="Products to print">
            {lines.map((line) => {
              const ok = encodeBarcode(line.product.barcode) !== null;
              return (
                <li key={line.product.id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-3 sm:flex-nowrap">
                  <div className="min-w-0 flex-1 basis-48">
                    <p className="truncate font-medium">{line.product.name}</p>
                    <p className={cn("tabular truncate text-xs", ok ? "text-muted-foreground" : "font-medium text-destructive")}>
                      {ok ? line.product.barcode : "No barcode: add one on the product page"}
                      {ok ? ` · ${labelMoney(line.product.sale_price_paise)}` : ""}
                    </p>
                  </div>
                  <div className="flex items-center gap-1" role="group" aria-label={`Labels for ${line.product.name}`}>
                    <Button type="button" variant="outline" size="icon-sm" aria-label="One label less" disabled={line.qty <= 1} onClick={() => stepQty(line.product.id, line.qty - 1)}>
                      <Minus aria-hidden />
                    </Button>
                    <Input
                      type="number"
                      inputMode="numeric"
                      min={1}
                      max={MAX_LABEL_QTY}
                      value={qtyDrafts[line.product.id] ?? String(line.qty)}
                      onChange={(e) => typeQty(line.product.id, e.target.value)}
                      onBlur={() => clearDraft(line.product.id)}
                      aria-label={`Number of labels for ${line.product.name}`}
                      className="tabular h-9 w-16 text-center"
                    />
                    <Button type="button" variant="outline" size="icon-sm" aria-label="One label more" disabled={line.qty >= MAX_LABEL_QTY} onClick={() => stepQty(line.product.id, line.qty + 1)}>
                      <Plus aria-hidden />
                    </Button>
                  </div>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`Remove ${line.product.name}`}
                    onClick={() => setLines((current) => current.filter((l) => l.product.id !== line.product.id))}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                </li>
              );
            })}
          </ul>
        )}
        {lines.length > 1 ? (
          <div className="mt-2 flex justify-end">
            <Button type="button" variant="ghost" size="sm" onClick={() => setLines([])}>
              Clear list
            </Button>
          </div>
        ) : null}
      </section>

      <aside className="grid gap-5 lg:sticky lg:top-4" aria-label="Label settings">
        <fieldset>
          <legend className="mb-2 text-sm font-semibold">Label size</legend>
          <div className="grid grid-cols-2 gap-2">
            {LABEL_SIZES.map((s) => (
              <label
                key={s.id}
                className={cn(
                  "flex cursor-pointer flex-col rounded-xl border bg-card px-3 py-2.5 text-sm outline-none has-[:focus-visible]:ring-3 has-[:focus-visible]:ring-ring/50",
                  s.id === size ? "border-primary ring-1 ring-primary" : "hover:border-foreground/30",
                )}
              >
                <input type="radio" name="label-size" value={s.id} checked={s.id === size} onChange={() => setSize(s.id)} className="sr-only" />
                <span className="font-semibold">{s.name}</span>
                <span className="text-xs text-muted-foreground">{s.hint}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <fieldset>
          <legend className="mb-2 text-sm font-semibold">On the label</legend>
          <div className="grid gap-2.5">
            {(
              [
                ["shop", "Shop name"],
                ["price", "Selling price"],
                ["mrp", "MRP (when the product has one)"],
              ] as const
            ).map(([key, text]) => (
              <label key={key} className="flex items-center gap-2.5 text-sm">
                <Checkbox checked={options[key]} onCheckedChange={(v) => setOptions((o) => ({ ...o, [key]: v === true }))} />
                {text}
              </label>
            ))}
            <p className="text-xs text-muted-foreground">Product name and barcode are always printed.</p>
          </div>
        </fieldset>

        {sizeInfo.sheet ? (
          <div>
            <label htmlFor="label-start" className="mb-1.5 block text-sm font-semibold">
              Start at sticker
            </label>
            <div className="flex items-center gap-2">
              <Input
                id="label-start"
                type="number"
                inputMode="numeric"
                min={1}
                max={perSheet}
                value={startText}
                onChange={(e) => setStartText(e.target.value)}
                onBlur={() => setStartText(String(start))}
                className="tabular h-9 w-20"
              />
              <span className="text-xs text-muted-foreground">
                of {perSheet}. Skip stickers already used on a part-used sheet (counted across, then down).
              </span>
            </div>
          </div>
        ) : null}

        <div>
          <p className="mb-2 text-sm font-semibold">Preview</p>
          <div className="flex justify-center overflow-hidden rounded-xl border bg-muted/60 p-4">
            <div
              className={previewWidth < sizeInfo.width ? "overflow-hidden" : undefined}
              style={{ width: previewWidth * PX_PER_MM * previewScale, height: sizeInfo.height * PX_PER_MM * previewScale }}
            >
              <div className="rounded-sm shadow-sm ring-1 ring-black/10" style={{ transform: `scale(${previewScale})`, transformOrigin: "0 0", width: "max-content" }}>
                <BarcodeLabel product={preview} size={sizeInfo} options={options} shopName={shopName} chargesGst={chargesGst} />
              </div>
            </div>
          </div>
          {strip && previewWidth < sizeInfo.width ? (
            <p className="mt-1.5 text-xs text-muted-foreground">
              Cut short on the right: the rest of the {sizeInfo.width} mm tag is the blank tail that wraps round the piece.
            </p>
          ) : null}
        </div>

        <div className="grid gap-2">
          {tooMany ? (
            <p className="text-sm text-destructive">Up to {MAX_LABELS.toLocaleString("en-IN")} labels at a time. Lower some quantities.</p>
          ) : null}
          {total === 0 || tooMany ? (
            <Button type="button" size="lg" className="h-12 text-base" disabled>
              <Printer aria-hidden /> Print labels
            </Button>
          ) : (
            <Button asChild size="lg" className="h-12 text-base">
              <a href={href} target="_blank" rel="noopener">
                <Printer aria-hidden /> Print {total.toLocaleString("en-IN")} {total === 1 ? "label" : "labels"}
              </a>
            </Button>
          )}
          <p className="flex items-start gap-1.5 text-xs text-muted-foreground">
            <Tag className="mt-0.5 size-3.5 shrink-0" aria-hidden />
            {sizeInfo.sheet
              ? `${sheets} A4 ${sheets === 1 ? "sheet" : "sheets"}. In the print window choose A4, scale 100% and no margins.`
              : `In the print window choose your label printer and the ${sizeInfo.name} paper size.`}
          </p>
        </div>
      </aside>
    </div>
  );
}
