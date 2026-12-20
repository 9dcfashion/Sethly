"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Check, Loader2, MoreHorizontal, ScanBarcode, Search, X } from "lucide-react";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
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
  countFromPacks,
  countFromWeight,
  countPayloadItems,
  countVariance,
  needsRecount,
  residualVariance,
  rowLossPaise,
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
  /** Wave 2 (D25): damaged / expired set aside, how each row was counted, the first count of a recount. */
  extras?: Record<string, RowExtras>;
}

interface RowExtras {
  damaged?: string;
  expired?: string;
  firstCounted?: string;
  /** Cartons + pieces, or sealed sacks + scale − tare, as typed. */
  packs?: string;
  packUnit?: string;
  pieces?: string;
  full?: string;
  gross?: string;
  tare?: string;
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
  recountPercent = 5,
  approvalPaise = 100_00,
  isOwner = false,
  startWithMadeToday = false,
}: {
  outletId: string;
  outletName: string;
  products: CountProduct[];
  categories: { id: string; name: string }[];
  /** Products made at this outlet today (production entries). */
  madeToday: string[];
  showCost: boolean;
  truncated: boolean;
  /** A row more than this % off asks to be counted again. */
  recountPercent?: number;
  /** A row writing off more than this (at cost) needs the owner or a manager's PIN. Null = never. */
  approvalPaise?: number | null;
  isOwner?: boolean;
  /** Open on "Made today" (the night count from Made today); a full count opens on every item (D25). */
  startWithMadeToday?: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const canScan = useBarcodeScanSupport();
  const [counted, setCounted] = useState<Record<string, string>>({});
  const [countedAt, setCountedAt] = useState<Record<string, string>>({});
  const [countedStock, setCountedStock] = useState<Record<string, string>>({});
  const [reasons, setReasons] = useState<Record<string, CountReason>>({});
  const [extras, setExtras] = useState<Record<string, RowExtras>>({});
  const [openRow, setOpenRow] = useState<string | null>(null);
  // "Count again" was shown once for these rows: the next Save keeps them as they are.
  const [recountWarned, setRecountWarned] = useState(false);
  const approval = useApproval();
  // Every shortfall starts as a count difference, made-today items too: a missing croissant is shrinkage, not
  // wastage (D29). One tap on "Wasted (thrown away)" above books all of them as thrown away.
  const [defaultReason, setDefaultReason] = useState<CountReason>("recount");
  // A reason chip tapped above applies to every row; until then each row is a count difference (D25, D29).
  const [defaultPicked, setDefaultPicked] = useState(false);
  const [query, setQuery] = useState("");
  const [categoryId, setCategoryId] = useState<string | null>(null);
  const [view, setView] = useState<View>(startWithMadeToday && madeToday.length > 0 ? "made" : "all");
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
    setExtras(draft.extras ?? {});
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
      else window.localStorage.setItem(draftKey(outletId), JSON.stringify({ counted, countedAt, countedStock, reasons, defaultReason, extras, savedAt: Date.now() } satisfies Draft));
    } catch {
      // Private mode or a full disk: the count still works, it is just not kept.
    }
  }, [counted, countedAt, countedStock, reasons, defaultReason, extras, outletId, dirty]);

  // Counting while the shop sells (D25): "Stock now" is fetched again every 30 s, so a row typed later is
  // counted against the stock of that moment, not of when the page opened (rows already typed keep theirs).
  const refresh = router.refresh;
  useEffect(() => {
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") refresh();
    }, 30_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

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
    damaged: extras[p.id]?.damaged,
    expired: extras[p.id]?.expired,
    firstCounted: extras[p.id]?.firstCounted,
    detail: detailOf(p),
  });

  /** How the row was counted, for the count sheet ("5 BOX of 12 + 3", "150 + 26.150 − 0.150 kg"). */
  function detailOf(p: CountProduct): Record<string, string | number> | undefined {
    const x = extras[p.id];
    if (!x) return undefined;
    const pack = p.packs?.find((u) => u.unitCode === x.packUnit) ?? p.packs?.[0];
    if (pack && (x.packs || x.pieces)) return { packs: x.packs || "0", pack_unit: pack.unitCode, factor: pack.factor, pieces: x.pieces || "0" };
    if (x.gross || x.full) return { full: x.full || "0", gross: x.gross || "0", tare: x.tare || "0" };
    return undefined;
  }

  function setExtra(p: CountProduct, patch: RowExtras) {
    setDirty(true);
    const next = { ...(extras[p.id] ?? {}), ...patch };
    setExtras((current) => ({ ...current, [p.id]: next }));
    // Cartons + pieces or the scale fill the count itself.
    const pack = p.packs?.find((u) => u.unitCode === next.packUnit) ?? p.packs?.[0];
    if (("packs" in patch || "pieces" in patch || "packUnit" in patch) && pack) {
      const total = countFromPacks(next.packs ?? "", pack.factor, next.pieces ?? "");
      if (total !== null) setCount(p.id, total);
    }
    if ("full" in patch || "gross" in patch || "tare" in patch) {
      const total = countFromWeight(next.full ?? "", next.gross ?? "", next.tare ?? "");
      if (total !== null) setCount(p.id, total);
    }
  }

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
    setExtras({});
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
    // Big differences: ask once to count them again (the torn noodles were found that way, D25).
    const flagged = typedRows.filter((r) => needsRecount(r, recountPercent) && !r.firstCounted);
    if (flagged.length > 0 && !recountWarned) {
      setRecountWarned(true);
      setView("differ");
      toast.warning(
        `${flagged.length === 1 ? "1 item is" : `${flagged.length} items are`} more than ${recountPercent}% off. Count ${flagged.length === 1 ? "it" : "them"} again, or tap Save count again to keep it as it is.`,
      );
      return;
    }
    requestId.current ??= newClientUuid();
    // Write-offs above the limit: the owner posts them, anyone else asks a manager for a PIN first.
    const over = approvalPaise === null || isOwner ? [] : typedRows.filter((r) => (rowLossPaise(r) ?? 0) > approvalPaise);
    if (over.length > 0) void saveWithApproval(items, over);
    else send(items, null);
  }

  async function saveWithApproval(items: ReturnType<typeof countPayloadItems>, over: CountRowState[], message?: string) {
    const names = over.map((r) => byId.get(r.productId)?.name ?? "").filter(Boolean);
    const total = over.reduce((a, r) => a + (rowLossPaise(r) ?? 0), 0);
    const ok = await approval.request("other", {
      outletId,
      amountPaise: total > 0 ? total : null,
      reason: "Stock count write-off",
      documentLabel: `Stock count: ${names.join(", ")}`.slice(0, 200),
      summary: message ?? `Write off ${total > 0 ? formatINR(total) : "stock"} on ${names.join(", ") || "these items"} in this count.`,
    });
    if (ok) send(items, ok.id);
  }

  function send(items: ReturnType<typeof countPayloadItems>, approvalId: string | null) {
    run(() => postStockCountAction({ client_uuid: requestId.current, outlet_id: outletId, note, items, approval_id: approvalId }), {
      onError: (error, fieldErrors) => {
        // The server knows costs the screen may not show: it asks for the PIN itself.
        if (fieldErrors?.approval && !approvalId) void saveWithApproval(items, [], error);
      },
      silentError: false,
      onSuccess: (r) => {
        requestId.current = null;
        setDirty(false);
        setDraftDismissed(true);
        forgetDraft(outletId);
        setCounted({});
        setCountedAt({});
        setCountedStock({});
        setReasons({});
        setExtras({});
        setRecountWarned(false);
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
              const x = extras[p.id] ?? {};
              const state = rowState(p);
              const residual = residualVariance(state);
              const recount = value !== "" && !x.firstCounted && needsRecount(state, recountPercent);
              const binsSet = !!(x.damaged || x.expired);
              const open = openRow === p.id;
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
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className={cn("size-11 shrink-0 md:size-9", (open || binsSet) && "text-primary")}
                      aria-label={`${p.name}: cartons, scale, damaged or expired`}
                      aria-expanded={open}
                      onClick={() => setOpenRow(open ? null : p.id)}
                    >
                      <MoreHorizontal className="size-4" aria-hidden />
                    </Button>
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
                  {binsSet || recount ? (
                    <p className="col-span-2 text-xs md:col-span-6">
                      {binsSet ? (
                        <span className="text-[#b85f00]">
                          {[x.damaged ? `${formatQty(x.damaged)} to Damaged` : null, x.expired ? `${formatQty(x.expired)} to Expired` : null].filter(Boolean).join(", ")}
                          {residual !== null ? ` · ${residual.isZero() ? "nothing missing" : `still ${formatVariance(residual)} ${unit}`}` : ""}
                        </span>
                      ) : null}
                      {recount ? (
                        <span className="ml-2 inline-flex items-center gap-2 font-medium text-[#b85f00]">
                          More than {recountPercent}% off: count again.
                          <button
                            type="button"
                            className="rounded-md border border-amber-300 bg-amber-50 px-2 py-1"
                            onClick={() => setExtra(p, { firstCounted: value })}
                          >
                            Counted again
                          </button>
                        </span>
                      ) : null}
                    </p>
                  ) : null}
                  {open ? (
                    <div className="col-span-2 grid gap-3 rounded-lg bg-muted/40 p-3 sm:grid-cols-2 md:col-span-6 lg:grid-cols-4">
                      {p.packs?.length ? (
                        <div className="grid gap-1 sm:col-span-2">
                          <span className="text-xs font-medium">Cartons + pieces</span>
                          <div className="flex flex-wrap items-center gap-2">
                            <Input
                              inputMode="numeric"
                              className="tabular h-11 w-20 text-right"
                              aria-label={`${p.name}: full cartons`}
                              value={x.packs ?? ""}
                              onChange={(e) => setExtra(p, { packs: e.target.value.replace(/[^\d]/g, "") })}
                            />
                            {p.packs.length > 1 ? (
                              <NativeSelect
                                className="h-11 w-auto"
                                aria-label="Carton size"
                                value={x.packUnit ?? p.packs[0].unitCode}
                                onChange={(e) => setExtra(p, { packUnit: e.target.value })}
                              >
                                {p.packs.map((u) => (
                                  <option key={u.unitCode} value={u.unitCode}>
                                    {u.unitCode} of {formatQty(u.factor)}
                                  </option>
                                ))}
                              </NativeSelect>
                            ) : (
                              <span className="text-sm text-muted-foreground">
                                {p.packs[0].unitCode} of {formatQty(p.packs[0].factor)} +
                              </span>
                            )}
                            <Input
                              inputMode="decimal"
                              className="tabular h-11 w-20 text-right"
                              aria-label={`${p.name}: loose pieces`}
                              value={x.pieces ?? ""}
                              onChange={(e) => setExtra(p, { pieces: e.target.value.replace(/[^\d.]/g, "") })}
                            />
                            <span className="text-sm text-muted-foreground">{unit}</span>
                          </div>
                        </div>
                      ) : isMeasuredUnit(p.unitCode) ? (
                        <div className="grid gap-1 sm:col-span-2">
                          <span className="text-xs font-medium">Sealed + on the scale − sack / tin</span>
                          <div className="flex flex-wrap items-center gap-2 text-sm">
                            <Input inputMode="decimal" className="tabular h-11 w-20 text-right" aria-label={`${p.name}: sealed`} placeholder="0" value={x.full ?? ""} onChange={(e) => setExtra(p, { full: e.target.value.replace(/[^\d.]/g, "") })} />
                            +
                            <Input inputMode="decimal" className="tabular h-11 w-20 text-right" aria-label={`${p.name}: on the scale`} placeholder="scale" value={x.gross ?? ""} onChange={(e) => setExtra(p, { gross: e.target.value.replace(/[^\d.]/g, "") })} />
                            −
                            <Input inputMode="decimal" className="tabular h-11 w-20 text-right" aria-label={`${p.name}: sack or tin weight`} placeholder="sack" value={x.tare ?? ""} onChange={(e) => setExtra(p, { tare: e.target.value.replace(/[^\d.]/g, "") })} />
                            <span className="text-muted-foreground">{unit}</span>
                          </div>
                        </div>
                      ) : null}
                      <label className="grid gap-1 text-xs font-medium">
                        Damaged (kept apart)
                        <Input inputMode="decimal" className="tabular h-11 text-right" value={x.damaged ?? ""} onChange={(e) => setExtra(p, { damaged: e.target.value.replace(/[^\d.]/g, "") })} />
                      </label>
                      <label className="grid gap-1 text-xs font-medium">
                        Expired (kept apart)
                        <Input inputMode="decimal" className="tabular h-11 text-right" value={x.expired ?? ""} onChange={(e) => setExtra(p, { expired: e.target.value.replace(/[^\d.]/g, "") })} />
                      </label>
                    </div>
                  ) : null}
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
      {approval.dialog}
    </div>
  );
}
