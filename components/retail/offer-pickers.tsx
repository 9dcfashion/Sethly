"use client";

import { useId, useMemo, useState } from "react";
import { FolderTree, Minus, Plus, Search, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { rupeesShort } from "@/lib/retail/offer-describe";
import { cn } from "@/lib/utils";

/** A product the offer form can pick (loaded on the server page). */
export interface OfferProductOption {
  id: string;
  name: string;
  sku: string | null;
  pricePaise: number;
  categoryId: string | null;
}

export interface OfferCategoryOption {
  id: string;
  name: string;
  /** "Clothing › T-shirts" for a sub-category. */
  label: string;
  parentId: string | null;
}

type Result = { type: "category"; category: OfferCategoryOption } | { type: "product"; product: OfferProductOption };

const MAX_RESULTS = 8;

/** Matches that start with the words typed come first. */
function rank(text: string, term: string): number {
  const t = text.toLowerCase();
  if (t.startsWith(term)) return 0;
  if (t.includes(` ${term}`)) return 1;
  return t.includes(term) ? 2 : -1;
}

/**
 * Search box over the business's items (by name or SKU) and, when given,
 * categories. Arrow keys + Enter pick; the box clears after each pick so
 * several items can be added one after another.
 */
export function ItemSearch({
  id,
  products,
  categories = [],
  excludeProductIds,
  excludeCategoryIds,
  onPickProduct,
  onPickCategory,
  placeholder = "Search items by name or SKU",
  invalid,
}: {
  id: string;
  products: OfferProductOption[];
  categories?: OfferCategoryOption[];
  excludeProductIds?: ReadonlySet<string>;
  excludeCategoryIds?: ReadonlySet<string>;
  onPickProduct: (product: OfferProductOption) => void;
  onPickCategory?: (category: OfferCategoryOption) => void;
  placeholder?: string;
  invalid?: boolean;
}) {
  const [q, setQ] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const listId = useId();
  const term = q.trim().toLowerCase();
  const withCategories = !!onPickCategory;

  const results = useMemo<Result[]>(() => {
    if (!term) return [];
    const cats = withCategories
      ? categories
          .map((c) => ({ c, r: rank(c.label, term) }))
          .filter((x) => x.r >= 0 && !excludeCategoryIds?.has(x.c.id))
          .sort((a, b) => a.r - b.r || a.c.label.localeCompare(b.c.label))
          .slice(0, 3)
          .map((x): Result => ({ type: "category", category: x.c }))
      : [];
    const found: Array<{ p: OfferProductOption; r: number }> = [];
    for (const p of products) {
      if (excludeProductIds?.has(p.id)) continue;
      const byName = rank(p.name, term);
      const bySku = p.sku && p.sku.toLowerCase().startsWith(term) ? 0 : -1;
      const r = byName >= 0 ? byName : bySku;
      if (r >= 0) found.push({ p, r });
      if (found.length >= 200) break;
    }
    found.sort((a, b) => a.r - b.r || a.p.name.localeCompare(b.p.name));
    return [...cats, ...found.slice(0, MAX_RESULTS - cats.length).map((x): Result => ({ type: "product", product: x.p }))];
  }, [term, products, categories, excludeProductIds, excludeCategoryIds, withCategories]);

  const showList = open && term !== "";
  const current = Math.min(active, Math.max(results.length - 1, 0));

  function pick(result: Result | undefined) {
    if (!result) return;
    if (result.type === "category") onPickCategory?.(result.category);
    else onPickProduct(result.product);
    setQ("");
    setActive(0);
  }

  function onKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") {
      // Never submit the offer form from the search box.
      e.preventDefault();
      if (showList) pick(results[current]);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setOpen(true);
      setActive(Math.min(current + 1, results.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive(Math.max(current - 1, 0));
    } else if (e.key === "Escape" && showList) {
      e.preventDefault();
      setOpen(false);
    }
  }

  return (
    <div className="relative">
      <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
      <Input
        id={id}
        value={q}
        onChange={(e) => {
          setQ(e.target.value);
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        placeholder={placeholder}
        role="combobox"
        aria-expanded={showList}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showList && results[current] ? `${listId}-${current}` : undefined}
        aria-invalid={invalid || undefined}
        autoComplete="off"
        className="h-11 pl-9 text-base"
      />
      {showList ? (
        <ul
          id={listId}
          role="listbox"
          className="absolute inset-x-0 top-full z-20 mt-1 max-h-72 overflow-y-auto rounded-xl border bg-popover p-1 shadow-lg"
        >
          {results.length === 0 ? (
            <li className="px-3 py-2.5 text-sm text-muted-foreground">Nothing matches &quot;{q.trim()}&quot;.</li>
          ) : (
            results.map((r, i) => (
              <li key={r.type === "category" ? `c-${r.category.id}` : r.product.id} id={`${listId}-${i}`} role="option" aria-selected={i === current}>
                <button
                  type="button"
                  tabIndex={-1}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(r)}
                  className={cn(
                    "flex min-h-11 w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left text-sm",
                    i === current ? "bg-muted" : "hover:bg-muted",
                  )}
                >
                  {r.type === "category" ? (
                    <>
                      <span className="flex min-w-0 items-center gap-2">
                        <FolderTree className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                        <span className="truncate font-medium">{r.category.label}</span>
                      </span>
                      <span className="shrink-0 text-xs text-muted-foreground">Whole category</span>
                    </>
                  ) : (
                    <>
                      <span className="min-w-0">
                        <span className="block truncate font-medium">{r.product.name}</span>
                        {r.product.sku ? <span className="tabular block truncate text-xs text-muted-foreground">{r.product.sku}</span> : null}
                      </span>
                      <span className="tabular shrink-0 text-muted-foreground">{rupeesShort(r.product.pricePaise)}</span>
                    </>
                  )}
                </button>
              </li>
            ))
          )}
        </ul>
      ) : null}
    </div>
  );
}

/** A chosen item or category with a remove button (44 px tap target on phones). */
export function Chip({ label, hint, onRemove, category }: { label: string; hint?: string; onRemove: () => void; category?: boolean }) {
  return (
    <li
      className={cn(
        "flex max-w-full items-center gap-1.5 rounded-full border py-1 pr-1 pl-3 text-sm",
        category ? "border-navy/30 bg-navy/5" : "bg-card",
      )}
    >
      {category ? <FolderTree className="size-3.5 shrink-0 text-muted-foreground" aria-hidden /> : null}
      <span className="min-w-0 truncate font-medium">{label}</span>
      {hint ? <span className="tabular shrink-0 text-xs text-muted-foreground">{hint}</span> : null}
      <button
        type="button"
        onClick={onRemove}
        aria-label={`Remove ${label}`}
        className="relative flex size-7 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none after:absolute after:-inset-2 hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
      >
        <X className="size-4" aria-hidden />
      </button>
    </li>
  );
}

/**
 * The items and categories a Buy-Get or % offer covers. Nothing chosen means
 * every item. A main category brings its sub-categories with it.
 */
export function ScopePicker({
  id,
  productIds,
  categoryIds,
  products,
  categories,
  onChange,
  invalid,
}: {
  id: string;
  productIds: string[];
  categoryIds: string[];
  products: OfferProductOption[];
  categories: OfferCategoryOption[];
  onChange: (next: { productIds: string[]; categoryIds: string[] }) => void;
  invalid?: boolean;
}) {
  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const categoryById = useMemo(() => new Map(categories.map((c) => [c.id, c])), [categories]);
  const chosenProducts = useMemo(() => new Set(productIds), [productIds]);
  const chosenCategories = useMemo(() => new Set(categoryIds), [categoryIds]);
  const childrenOf = (parentId: string) => categories.filter((c) => c.parentId === parentId).map((c) => c.id);

  function addCategory(c: OfferCategoryOption) {
    onChange({ productIds, categoryIds: [...new Set([...categoryIds, c.id, ...childrenOf(c.id)])] });
  }
  function removeCategory(cid: string) {
    const drop = new Set([cid, ...childrenOf(cid)]);
    onChange({ productIds, categoryIds: categoryIds.filter((x) => !drop.has(x)) });
  }

  // A sub-category whose main category is chosen is already covered: no chip of its own.
  const categoryChips = categoryIds.filter((cid) => {
    const parent = categoryById.get(cid)?.parentId;
    return !parent || !chosenCategories.has(parent);
  });
  const quick = categories.filter((c) => !c.parentId && !chosenCategories.has(c.id)).slice(0, 8);
  const nothing = productIds.length === 0 && categoryIds.length === 0;

  return (
    <div className="grid gap-2.5">
      <ItemSearch
        id={id}
        products={products}
        categories={categories}
        excludeProductIds={chosenProducts}
        excludeCategoryIds={chosenCategories}
        onPickProduct={(p) => onChange({ productIds: [...productIds, p.id], categoryIds })}
        onPickCategory={addCategory}
        placeholder={categories.length ? "Search items or categories" : "Search items by name or SKU"}
        invalid={invalid}
      />
      {quick.length > 0 ? (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-xs text-muted-foreground">Add a category:</span>
          {quick.map((c) => (
            <button
              key={c.id}
              type="button"
              onClick={() => addCategory(c)}
              className="inline-flex h-9 items-center gap-1 rounded-full border border-dashed bg-card px-3 text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <Plus className="size-3.5" aria-hidden /> {c.name}
            </button>
          ))}
        </div>
      ) : null}
      {nothing ? (
        <p className="rounded-lg bg-muted px-3 py-2 text-sm text-muted-foreground">
          Nothing chosen, so the offer is on <span className="font-medium text-foreground">every item</span>. Search above to limit it.
        </p>
      ) : (
        <ul aria-label="Chosen items and categories" className="flex flex-wrap gap-1.5">
          {categoryChips.map((cid) => {
            const c = categoryById.get(cid);
            const subs = childrenOf(cid).length;
            return (
              <Chip
                key={`c-${cid}`}
                category
                label={c ? c.label : "Removed category"}
                hint={subs > 0 ? `+${subs} inside` : undefined}
                onRemove={() => removeCategory(cid)}
              />
            );
          })}
          {productIds.map((pid) => {
            const p = productById.get(pid);
            return (
              <Chip
                key={pid}
                label={p ? p.name : "Removed item"}
                hint={p ? rupeesShort(p.pricePaise) : undefined}
                onRemove={() => onChange({ productIds: productIds.filter((x) => x !== pid), categoryIds })}
              />
            );
          })}
        </ul>
      )}
    </div>
  );
}

/** − 2 + : a whole number with big buttons for phones, typing still works. */
export function Stepper({
  id,
  value,
  onChange,
  min = 1,
  max = 100,
  label,
  invalid,
}: {
  id: string;
  value: string;
  onChange: (next: string) => void;
  min?: number;
  max?: number;
  label: string;
  invalid?: boolean;
}) {
  const n = Number(value);
  const step = (delta: number) => {
    const base = Number.isFinite(n) && value.trim() !== "" ? n : min;
    onChange(String(Math.min(max, Math.max(min, Math.round(base) + delta))));
  };
  return (
    <div className="flex items-center gap-1">
      <button
        type="button"
        onClick={() => step(-1)}
        disabled={Number.isFinite(n) && n <= min}
        aria-label={`Less (${label})`}
        className="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-card outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-40"
      >
        <Minus className="size-4" aria-hidden />
      </button>
      <Input
        id={id}
        value={value}
        onChange={(e) => onChange(e.target.value.replace(/[^\d]/g, "").slice(0, String(max).length))}
        inputMode="numeric"
        aria-label={label}
        aria-invalid={invalid || undefined}
        className="tabular w-14 text-center text-base font-semibold"
      />
      <button
        type="button"
        onClick={() => step(1)}
        disabled={Number.isFinite(n) && n >= max}
        aria-label={`More (${label})`}
        className="flex size-10 shrink-0 items-center justify-center rounded-lg border bg-card outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-40"
      >
        <Plus className="size-4" aria-hidden />
      </button>
    </div>
  );
}

/** Two or three side-by-side choices (one tap each). */
export function Choice<T extends string>({
  value,
  options,
  onChange,
  label,
}: {
  value: T;
  options: ReadonlyArray<{ value: T; label: string; hint?: string }>;
  onChange: (next: T) => void;
  label: string;
}) {
  return (
    <div role="group" aria-label={label} className={cn("grid gap-2", options.length === 3 ? "sm:grid-cols-3" : "grid-cols-2")}>
      {options.map((o) => {
        const selected = o.value === value;
        return (
          <button
            key={o.value}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(o.value)}
            className={cn(
              "flex min-h-11 flex-col items-start justify-center rounded-xl border px-3 py-2 text-left transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              selected ? "border-navy bg-navy/5 ring-1 ring-navy" : "bg-card hover:bg-muted",
            )}
          >
            <span className="text-sm font-semibold">{o.label}</span>
            {o.hint ? <span className="text-xs text-muted-foreground">{o.hint}</span> : null}
          </button>
        );
      })}
    </div>
  );
}
