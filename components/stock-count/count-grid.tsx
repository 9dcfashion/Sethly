"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, Loader2, ScanBarcode, Search, X } from "lucide-react";
import { toast } from "sonner";
import { BarcodeScannerDialog, useBarcodeScanSupport, type ScanOutcome } from "@/components/purchases/barcode-scanner";
import { NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Decimal, formatINR, formatQty } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { unitShort } from "@/lib/recipes/units";
import { postStockCountAction } from "@/lib/stock-count/actions";
import {
  COUNT_REASONS,
  COUNT_REASON_LABELS,
  COUNT_REASON_SHORT,
  QUICK_REASONS,
  countPayloadItems,
  countVariance,
  effectiveReason,
  filterCountRows,
  formatVariance,
  isInvalidCount,
  isMeasuredUnit,
  summariseCount,
  varianceValuePaise,
  type CountReason,
  type CountRowState,
} from "@/lib/stock-count/count";
import type { CountProduct } from "@/lib/stock-count/queries";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

type View = "all" | "made" | "typed" | "differ";

interface Draft {
  counted: Record<string, string>;
  /** When each row was typed (ISO), so sales during the count are not taken as missing. */
  countedAt?: Record<string, string>;
  /** The stock shown when each row was typed: the difference is against it, not today's later stock. */
  countedStock?: Record<string, string>;
  reasons: Record<string, CountReason>;
  defaultReason: CountReason;
  savedAt: number;
}

const PAGE = 120;
const draftKey = (outletId: string) => `sethly:stock-count:${outletId}`;

function parseDraft(raw: string | null): Draft | null {
  if (!raw) return null;
  try {
    const draft = JSON.parse(raw) as Draft;
    // A count left overnight is stale: the shelf has changed since.
    if (!draft || typeof draft !== "object" || !draft.counted || Date.now() - draft.savedAt > 18 * 60 * 60 * 1000) return null;
    return draft;
  } catch {
    return null;
  }
}

const noSubscribe = () => () => {};

function storedDraft(outletId: string): string | null {
  try {
    return window.localStorage.getItem(draftKey(outletId));
  } catch {
    return null;
  }
}

function forgetDraft(outletId: string) {
  try {
    window.localStorage.removeItem(draftKey(outletId));
  } catch {
    // ignored
  }
}

/**
 * The whole count on one screen: every stock item with its stock right now.
 * Type what is on the shelf for the rows you count; the difference and its
 * value show as you type. A shortfall takes the reason picked above the grid
 * (count difference, wasted, staff meal) unless a row says otherwise. "Save
 * count" sends only the rows you typed, as one document. What you type is
 * kept on this device until it is saved, so a phone call does not lose it.
 */
export function CountGrid({
  outletId,
  outletName,
  products,
  categories,
  madeToday,
  showCost,
  truncated,
}: {
  outletId: string;
  outletName: string;
  products: CountProduct[];
  categories: { id: string; name: string }[];
  /** Products made at this outlet today (production entries). */
  madeToday: string[];
  showCost: boolean;
  truncated: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const canScan = useBarcodeScanSupport();
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [countedAt, setCountedAt] = useState<Record<string, string>>({});
  const [countedStock, setCountedStock] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, CountReason>>({});
  const [defaultReason, setDefaultReason] = useState<CountReason>(madeToday.length > 0 ? "wasted" : "recount");
  // Until a reason chip is tapped, "Wasted" is the default only for items made today; a shop that re-packed rice
  // this morning must not book its missing oil as wasted (D25).
  const [defaultPicked, setDefaultPicked] = useState(false);
  const [query, setQuery] = useState("");
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [view, setView] = useState<View>(madeToday.length > 0 ? "made" : "all");
  const [limit, setLimit] = useState(PAGE);
  const [note, setNote] = useState("");
  const [scanOpen, setScanOpen] = useState(false);
  // Set by the first thing typed (or a restored draft): only then is the count kept on this device.
  const [dirty, setDirty] = useState(false);
  const [draftDismissed, setDraftDismissed] = useState(false);
  const requestId = useRef<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const byId = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const made = useMemo(() => new Set(madeToday), [madeToday]);

  // What was typed on this device before and not saved (a reload, a call, a closed tab).
  const rawDraft = useSyncExternalStore(noSubscribe, () => storedDraft(outletId), () => null);
  const draft = dirty || draftDismissed ? null : parseDraft(rawDraft);
  const draftRows = draft ? Object.keys(draft.counted).filter((id) => byId.has(id)).length : 0;

  function restoreDraft() {
    if (!draft) return;
    setCounted(Object.fromEntries(Object.entries(draft.counted).filter(([id]) => byId.has(id))));
    setCountedAt(draft.countedAt ?? {});
    setCountedStock(draft.countedStock ?? {});
    setReasons(draft.reasons ?? {});
    setDefaultReason(draft.defaultReason ?? "recount");
    setDefaultPicked(true);
    setDirty(true);
  }

  function discardDraft() {
    forgetDraft(outletId);
    setDraftDismissed(true);
  }

  useEffect(() => {
    if (!dirty) return;
    try {
      if (Object.keys(counted).length === 0) window.localStorage.removeItem(draftKey(outletId));
      else window.localStorage.setItem(draftKey(outletId), JSON.stringify({ counted, countedAt, countedStock, reasons, defaultReason, savedAt: Date.now() } satisfies Draft));
    } catch {
      // Private mode or a full disk: the count still works, it is just not kept.
    }
  }, [counted, countedAt, countedStock, reasons, defaultReason, outletId, dirty]);

  const rowDefault = (productId: string): CountReason => (defaultPicked || made.has(productId) ? defaultReason : "recount");

  // A row typed earlier keeps the stock it was counted against, even after sales reload the page.
  const stockAt = (p: CountProduct): string => countedStock[p.id] ?? p.stock;

  const rowState = (p: CountProduct): CountRowState => ({
    productId: p.id,
    stock: stockAt(p),
    costPaise: p.costPaise,
    counted: counted[p.id] ?? "",
    reason: reasons[p.id] ?? rowDefault(p.id),
    countedAt: countedAt[p.id],
  });

  const typedRows = products.filter((p) => (counted[p.id] ?? "").trim() !== "").map(rowState);
  const summary = summariseCount(typedRows);

  const filtered = useMemo(() => {
    let list = filterCountRows(products, { query, categoryId });
    // Searching from "Made today" looks through every item: a shop that re-packed rice this morning
    // still counts its oil from here (D25), and an empty list would look like "no such item".
    if (view === "made" && !query.trim()) list = list.filter((p) => made.has(p.id));
    if (view === "typed") list = list.filter((p) => (counted[p.id] ?? "").trim() !== "");
    if (view === "differ") {
      list = list.filter((p) => {
        const v = countVariance(counted[p.id], countedStock[p.id] ?? p.stock);
        return v !== null && !v.isZero();
      });
    }
    return list;
  }, [products, query, categoryId, view, made, counted, countedStock]);
  const visible = filtered.slice(0, limit);

  function setCount(productId: string, value: string) {
    setDirty(true);
    setCounted((current) => {
      const next = { ...current };
      if (value === "") delete next[productId];
      else next[productId] = value;
      return next;
    });
    // The moment this shelf was counted: sales and deliveries after it are not part of the difference.
    const at = new Date().toISOString();
    setCountedAt((current) => {
      const next = { ...current };
      if (value === "") delete next[productId];
      else next[productId] = at;
      return next;
    });
    const shown = byId.get(productId)?.stock;
    setCountedStock((current) => {
      const next = { ...current };
      if (value === "" || shown === undefined) delete next[productId];
      else next[productId] = shown;
      return next;
    });
  }

  function setReason(productId: string, reason: CountReason) {
    setDirty(true);
    setReasons((current) => ({ ...current, [productId]: reason }));
  }

  function addOne(product: CountProduct): string {
    const now = new Decimal((counted[product.id] ?? "").trim() || "0");
    const next = now.plus(1).toString();
    setCount(product.id, next);
    return `${product.name}: ${next} counted`;
  }

  function focusRow(index: number) {
    const inputs = document.querySelectorAll<HTMLInputElement>("[data-count-input]");
    const target = inputs[index];
    if (target) {
      target.focus();
      target.select();
    } else {
      searchRef.current?.focus();
    }
  }

  function onSearchKey(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key !== "Enter") return;
    e.preventDefault();
    const code = query.trim().toLowerCase();
    if (!code) return;
    const exact = products.filter((p) => p.barcode?.toLowerCase() === code || p.sku?.toLowerCase() === code);
    if (exact.length === 1) {
      // A scanner types the code and Enter: count one more of it and wait for the next scan.
      toast.success(addOne(exact[0]));
      setQuery("");
      return;
    }
    if (filtered.length > 0) focusRow(0);
  }

  async function onCameraCode(code: string): Promise<ScanOutcome> {
    const match = products.find((p) => p.barcode === code || p.sku === code);
    if (!match) return { ok: false, message: `No stock item has the barcode ${code}` };
    return { ok: true, message: addOne(match) };
  }

  function clearAll() {
    setCounted({});
    setCountedAt({});
    setCountedStock({});
    setReasons({});
    requestId.current = null;
  }

  function save() {
    const items = countPayloadItems(typedRows);
    if (summary.invalid > 0) {
      toast.error("Some counts are not numbers. Fix the rows marked in red.");
      setView("typed");
      return;
    }
    if (items.length === 0) {
      toast.error("Type the counted quantity for at least one item.");
      return;
    }
    requestId.current ??= newClientUuid();
    run(() => postStockCountAction({ client_uuid: requestId.current, outlet_id: outletId, note, items }), {
      onSuccess: (r) => {
        requestId.current = null;
        setDirty(false);
        setDraftDismissed(true);
        forgetDraft(outletId);
        setCounted({});
        setCountedAt({});
        setCountedStock({});
        setReasons({});
        toast.success(r.changed === 0 ? `Count #${r.count_no} saved: everything matched` : `Count #${r.count_no} saved: ${r.changed} items corrected`);
        router.push(`/app/inventory/count/${r.id}`);
      },
    });
  }

  const views: { value: View; label: string; count: number; hidden?: boolean }[] = [
    { value: "made", label: "Made today", count: madeToday.length, hidden: madeToday.length === 0 },
    { value: "all", label: "All items", count: products.length },
    { value: "typed", label: "Counted", count: typedRows.length },
    { value: "differ", label: "Different", count: summary.differing },
  ];

  const lossParts = (Object.entries(summary.lossByReason) as [CountReason, number][])
    .filter(([, v]) => v > 0)
    .map(([reason, v]) => `${COUNT_REASON_SHORT[reason]} ${formatINR(v)}`);

  return (
    <div className="pb-24 md:pb-0">
      {draftRows > 0 ? (
        <div className="mb-3 flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900">
          <span className="min-w-0 flex-1">
            You have an unsaved count of {draftRows} {draftRows === 1 ? "item" : "items"} on this device.
          </span>
          <Button type="button" size="sm" onClick={restoreDraft}>
            Continue it
          </Button>
          <Button type="button" size="sm" variant="ghost" onClick={discardDraft}>
            Start fresh
          </Button>
        </div>
      ) : null}
      {/* Reason for shortfalls: one tap for the whole count. */}
      <div className="mb-3 rounded-xl border bg-card p-3">
        <p className="text-sm font-medium">When the shelf has less than the stock, it was</p>
        <div className="mt-2 flex flex-wrap gap-1.5" role="radiogroup" aria-label="Reason for less stock">
          {QUICK_REASONS.map((r) => (
            <button
              key={r}
              type="button"
              role="radio"
              aria-checked={defaultReason === r}
              onClick={() => {
                setDefaultReason(r);
                setDefaultPicked(true);
              }}
              className={cn(
                "min-h-11 rounded-lg border px-3 text-sm transition-colors",
                defaultReason === r ? "border-primary bg-primary/10 font-medium text-primary" : "bg-background text-muted-foreground hover:bg-muted",
              )}
            >
              {COUNT_REASON_LABELS[r]}
            </button>
          ))}
        </div>
        <p className="mt-2 text-xs text-muted-foreground">Change a single row with its own reason. More stock than expected is always a count difference.</p>
      </div>

      <div className="mb-3 flex flex-wrap items-center gap-2">
        <div className="relative min-w-0 flex-1 basis-56">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            ref={searchRef}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setLimit(PAGE);
            }}
            onKeyDown={onSearchKey}
            placeholder="Search or scan a barcode"
            aria-label="Search or scan a barcode"
            autoComplete="off"
            enterKeyHint="search"
            className="h-11 pl-9 text-base md:h-10 md:text-sm"
          />
          {query ? (
            <button type="button" onClick={() => setQuery("")} className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-1 text-muted-foreground hover:bg-muted" aria-label="Clear search">
              <X className="size-4" aria-hidden />
            </button>
          ) : null}
        </div>
        {canScan ? (
          <Button type="button" variant="outline" className="h-11 md:h-10" onClick={() => setScanOpen(true)}>
            <ScanBarcode aria-hidden /> Scan to count
          </Button>
        ) : null}
        {categories.length > 0 ? (
          <NativeSelect
            aria-label="Category"
            value={categoryId ?? ""}
            onChange={(e) => {
              setCategoryId(e.target.value || null);
              setLimit(PAGE);
            }}
            className="h-11 w-auto md:h-10"
          >
            <option value="">All categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </NativeSelect>
        ) : null}
      </div>

      <nav aria-label="Which items" className="mb-3 flex flex-wrap gap-1.5">
        {views
          .filter((v) => !v.hidden)
          .map((v) => (
            <button
              key={v.value}
              type="button"
              aria-pressed={view === v.value}
              onClick={() => {
                setView(v.value);
                setLimit(PAGE);
              }}
              className={cn(
                "min-h-10 rounded-lg border bg-card px-3 text-sm transition-colors hover:bg-muted",
                view === v.value ? "border-primary bg-primary/5 font-medium text-primary" : "text-muted-foreground",
              )}
            >
              {v.label} <span className="tabular text-xs">({v.count})</span>
            </button>
          ))}
      </nav>

      {truncated ? (
        <p className="mb-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800">
          Only the first 5,000 items are listed. Pick a category to count the rest.
        </p>
      ) : null}

      {visible.length === 0 ? (
        <p className="rounded-xl border bg-card px-4 py-10 text-center text-sm text-muted-foreground">
          {view === "typed" ? "Nothing counted yet." : view === "differ" ? "No differences so far." : "No items match."}
        </p>
      ) : (
        <div className="overflow-hidden rounded-xl border bg-card">
          <div className="hidden grid-cols-[minmax(0,1fr)_6rem_8rem_6rem_10rem_6rem] gap-3 border-b bg-muted/50 px-3 py-2 text-xs font-medium text-muted-foreground md:grid">
            <span>Item</span>
            <span className="text-right">Stock now</span>
            <span className="text-right">Counted</span>
            <span className="text-right">Difference</span>
            <span>Reason</span>
            <span className="text-right">{showCost ? "Value" : ""}</span>
          </div>
          <ul className="divide-y">
            {visible.map((p, index) => {
              const value = counted[p.id] ?? "";
              const invalid = isInvalidCount(value);
              const variance = invalid ? null : countVariance(value, stockAt(p));
              const then = countedStock[p.id];
              const moved = then !== undefined && new Decimal(then).comparedTo(new Decimal(p.stock)) !== 0;
              const picked = reasons[p.id] ?? rowDefault(p.id);
              const reason = effectiveReason(variance, picked);
              const short = variance !== null && variance.isNegative();
              const valuePaise = varianceValuePaise(variance, p.costPaise);
              const unit = unitShort(p.unitCode);
              const inputId = `count-${p.id}`;
              return (
                <li
                  key={p.id}
                  className={cn(
                    "grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-2 px-3 py-2.5 md:grid-cols-[minmax(0,1fr)_6rem_8rem_6rem_10rem_6rem]",
                    value !== "" && !invalid && "bg-primary/[0.03]",
                  )}
                >
                  <label htmlFor={inputId} className="min-w-0">
                    <span className="block truncate font-medium">{p.name}</span>
                    <span className="block text-xs text-muted-foreground md:hidden">
                      Stock now <span className="tabular">{formatQty(p.stock)}</span> {unit}
                      {p.sku ? <span className="tabular"> · {p.sku}</span> : null}
                    </span>
                    {p.sku ? <span className="tabular hidden text-xs text-muted-foreground md:block">{p.sku}</span> : null}
                  </label>
                  <span className={cn("tabular hidden text-right md:block", Number(p.stock) < 0 && "text-red-700")}>
                    {formatQty(p.stock)} <span className="text-xs text-muted-foreground">{unit}</span>
                    {moved ? <span className="block text-xs text-muted-foreground">{formatQty(then)} when counted</span> : null}
                  </span>
                  <div className="flex items-center justify-end gap-1.5 md:col-auto">
                    <Input
                      id={inputId}
                      data-count-input
                      value={value}
                      onChange={(e) => setCount(p.id, e.target.value.replace(/[^\d.,]/g, ""))}
                      onFocus={(e) => e.currentTarget.select()}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || (e.key === "ArrowDown" && !e.altKey)) {
                          e.preventDefault();
                          focusRow(index + 1);
                        } else if (e.key === "ArrowUp") {
                          e.preventDefault();
                          focusRow(index - 1);
                        }
                      }}
                      inputMode={isMeasuredUnit(p.unitCode) ? "decimal" : "numeric"}
                      enterKeyHint="next"
                      autoComplete="off"
                      placeholder="–"
                      aria-invalid={invalid || undefined}
                      aria-label={`Counted ${p.name} in ${unit}`}
                      className="tabular h-11 w-24 text-right text-base font-semibold md:h-9 md:w-full md:text-sm"
                    />
                    {value === "" ? (
                      <Button
                        type="button"
                        variant="outline"
                        className="h-11 px-2.5 text-xs md:hidden"
                        aria-label={`${p.name}: same as stock`}
                        onClick={() => setCount(p.id, new Decimal(p.stock).isNegative() ? "0" : new Decimal(p.stock).toString())}
                      >
                        <Check className="size-4" aria-hidden /> Same
                      </Button>
                    ) : null}
                  </div>
                  <span
                    className={cn(
                      "tabular col-span-2 text-sm md:col-span-1 md:text-right",
                      variance === null ? "hidden md:block" : variance.isNegative() ? "text-red-700" : variance.isZero() ? "text-muted-foreground" : "text-emerald-700",
                    )}
                  >
                    {invalid ? <span className="text-destructive">Not a number</span> : variance === null ? "" : (
                      <>
                        <span className="md:hidden">Difference </span>
                        {formatVariance(variance)} {unit}
                        {showCost && valuePaise !== null && valuePaise !== 0 ? <span className="text-muted-foreground md:hidden"> · {formatINR(valuePaise)}</span> : null}
                      </>
                    )}
                  </span>
                  <div className={cn("col-span-2 md:col-span-1", !short && "hidden md:block")}>
                    {short ? (
                      <NativeSelect
                        aria-label={`Why ${p.name} is less`}
                        value={picked}
                        onChange={(e) => setReason(p.id, e.target.value as CountReason)}
                        className="h-10 md:h-9"
                      >
                        {COUNT_REASONS.map((r) => (
                          <option key={r} value={r}>
                            {COUNT_REASON_LABELS[r]}
                          </option>
                        ))}
                      </NativeSelect>
                    ) : variance !== null ? (
                      <span className="text-xs text-muted-foreground">{variance.isZero() ? "Matches" : COUNT_REASON_SHORT[reason]}</span>
                    ) : null}
                  </div>
                  <span className={cn("tabular hidden text-right text-sm md:block", valuePaise !== null && valuePaise < 0 && "text-red-700")}>
                    {showCost && valuePaise !== null && valuePaise !== 0 ? formatINR(valuePaise) : ""}
                  </span>
                </li>
              );
            })}
          </ul>
          {filtered.length > visible.length ? (
            <div className="border-t p-2 text-center">
              <Button type="button" variant="ghost" onClick={() => setLimit((l) => l + PAGE)}>
                Show {Math.min(PAGE, filtered.length - visible.length)} more of {filtered.length - visible.length}
              </Button>
            </div>
          ) : null}
        </div>
      )}

      <div className="mt-4 max-w-xl">
        <label htmlFor="count-note" className="text-sm font-medium">
          Note <span className="font-normal text-muted-foreground">(optional)</span>
        </label>
        <Textarea id="count-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} rows={2} placeholder="For example: Night count, Ramesh" className="mt-1" />
      </div>

      {/* Sticky footer: the count so far and one button. */}
      <div className="no-print fixed inset-x-0 bottom-0 z-[45] border-t bg-background/95 px-4 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgb(0_0_0/0.06)] backdrop-blur md:sticky md:mt-4 md:rounded-xl md:border md:px-3 md:pb-2.5">
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1 text-sm">
            <p className="font-medium">
              {summary.counted === 0 ? "Nothing counted yet" : `${summary.counted} counted · ${summary.differing} different`}
              {summary.invalid > 0 ? <span className="text-destructive"> · {summary.invalid} not a number</span> : null}
            </p>
            <p className="truncate text-xs text-muted-foreground">
              {showCost && summary.differing > 0
                ? [`Value ${formatINR(summary.valuePaise)}`, ...lossParts, summary.gainPaise > 0 ? `found ${formatINR(summary.gainPaise)}` : ""].filter(Boolean).join(" · ")
                : `At ${outletName}. Only the rows you type are saved.`}
            </p>
          </div>
          {summary.counted > 0 && !pending ? (
            <Button type="button" variant="ghost" className="hidden h-11 sm:inline-flex" onClick={clearAll}>
              Clear
            </Button>
          ) : null}
          <Button type="button" className="h-12 min-w-36 text-base sm:h-11" disabled={pending || summary.counted === 0} onClick={save}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
            Save count
          </Button>
        </div>
      </div>

      <BarcodeScannerDialog open={scanOpen} onClose={() => setScanOpen(false)} onCode={onCameraCode} />
    </div>
  );
}
