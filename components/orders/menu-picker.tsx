"use client";

import Link from "next/link";
import { useState } from "react";
import { ScanBarcode, Search, UtensilsCrossed, X } from "lucide-react";
import { VegMark } from "@/components/restaurant/veg-mark";
import { EmptyState } from "@/components/shared/empty-state";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { ALL_CATEGORIES, categoryChips, categoryKey, dishPriceLabel, filterMenu, menuDishCount, needsChoice } from "@/lib/orders/picker";
import type { MenuCategory, MenuDish } from "@/lib/restaurant/types";
import { productImageUrl } from "@/lib/storage";
import { cn } from "@/lib/utils";

/**
 * The left side of the order screen: search, veg-only, category chips and the
 * dish grid. A tap hands the dish to the screen, which adds it (plain dishes)
 * or opens the size / add-on dialog.
 */
export function MenuPicker({
  categories,
  quantities,
  blocked,
  canManageMenu,
  onPick,
  shelf,
}: {
  categories: MenuCategory[];
  /** Dish id → how many the order holds (shown as a badge). */
  quantities: ReadonlyMap<string, number>;
  /** Why dishes cannot be added right now (shown dimmed); null when they can. */
  blocked: string | null;
  canManageMenu: boolean;
  onPick: (dish: MenuDish) => void;
  /**
   * Shelf goods on a shop-and-café counter (components/both/use-shelf.tsx): the search also
   * finds packed goods, Enter adds a scanned barcode, and the scan button opens the camera.
   */
  shelf?: {
    count: (query: string) => number;
    results: (query: string) => React.ReactNode;
    /** True when the typed or scanned code added an item (the box is cleared). */
    onEnter: (query: string) => boolean;
    onScan: () => void;
  };
}) {
  const [query, setQuery] = useState("");
  const [vegOnly, setVegOnly] = useState(false);
  const [category, setCategory] = useState<string>(ALL_CATEGORIES);

  const total = menuDishCount(categories);
  const chips = categoryChips(categories, vegOnly);
  // A chip that vanished under the veg filter falls back to "All".
  const activeCategory = category === ALL_CATEGORIES || chips.some((c) => c.key === category) ? category : ALL_CATEGORIES;
  const searching = query.trim().length > 0;
  const shown = filterMenu(categories, { category: activeCategory, query, vegOnly });
  const showHeadings = searching || activeCategory === ALL_CATEGORIES;
  const shelfCount = shelf && searching ? shelf.count(query) : 0;

  if (total === 0 && !shelf) {
    return (
      <div className="p-3 sm:p-4">
        <EmptyState
          icon={UtensilsCrossed}
          title="No dishes on the menu yet"
          description={canManageMenu ? "Add your dishes and drinks in Menu, then take orders here." : "Ask the owner or a manager to add dishes in Menu."}
          action={
            canManageMenu ? (
              <Button asChild size="lg">
                <Link href="/app/menu">Open Menu</Link>
              </Button>
            ) : null
          }
          className="bg-card"
        />
      </div>
    );
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="shrink-0 space-y-2 border-b bg-background p-2 sm:p-3">
        <div className="flex items-center gap-2">
          <div className="relative min-w-0 flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={shelf ? "Search dishes or shelf items, or scan" : "Search dishes"}
              aria-label={shelf ? "Search dishes or shelf items" : "Search dishes"}
              autoComplete="off"
              enterKeyHint="search"
              onKeyDown={(e) => {
                // A barcode scanner types the code and presses Enter.
                if (e.key === "Enter" && shelf && query.trim() && shelf.onEnter(query)) {
                  e.preventDefault();
                  setQuery("");
                }
              }}
              className="h-11 rounded-xl pr-10 pl-9 text-base"
            />
            {query ? (
              <button
                type="button"
                aria-label="Clear search"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-1 flex size-9 -translate-y-1/2 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <X className="size-4" aria-hidden />
              </button>
            ) : null}
          </div>
          {shelf ? (
            <button
              type="button"
              onClick={shelf.onScan}
              aria-label="Scan a barcode with the camera"
              className="inline-flex size-11 shrink-0 items-center justify-center rounded-xl border bg-background outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
            >
              <ScanBarcode className="size-5" aria-hidden />
            </button>
          ) : null}
          <button
            type="button"
            aria-pressed={vegOnly}
            onClick={() => setVegOnly(!vegOnly)}
            className={cn(
              "inline-flex h-11 shrink-0 items-center gap-1.5 rounded-xl border px-3 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              vegOnly ? "border-emerald-600 bg-emerald-50 text-emerald-800" : "bg-background hover:bg-muted",
            )}
          >
            <VegMark type="veg" />
            Veg only
          </button>
        </div>
        {!searching && chips.length > 1 ? (
          <div className="-mx-2 flex gap-2 overflow-x-auto px-2 pb-0.5 [scrollbar-width:none] sm:-mx-3 sm:px-3" role="group" aria-label="Menu categories">
            <Chip active={activeCategory === ALL_CATEGORIES} onClick={() => setCategory(ALL_CATEGORIES)}>
              All
            </Chip>
            {chips.map((c) => (
              <Chip key={c.key} active={activeCategory === c.key} onClick={() => setCategory(c.key)}>
                {c.name}
                <span className={cn("tabular text-xs", activeCategory === c.key ? "text-white/70" : "text-muted-foreground")}>{c.count}</span>
              </Chip>
            ))}
          </div>
        ) : null}
      </div>

      <div className={cn("@container min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 sm:p-3", blocked && "opacity-60")}>
        {total === 0 && !searching ? (
          <EmptyState icon={UtensilsCrossed} title="No dishes on the menu yet" description="Search or scan shelf items above." className="bg-card" />
        ) : shown.length === 0 && shelfCount === 0 ? (
          <EmptyState
            icon={Search}
            title={searching ? `No ${shelf ? "dishes or shelf items" : "dishes"} match "${query.trim()}"` : "No veg dishes here"}
            description={vegOnly ? "Veg only is on. Turn it off to see every dish." : "Check the spelling, or try part of the name."}
            action={
              <Button variant="outline" size="lg" onClick={() => (searching ? setQuery("") : setVegOnly(false))}>
                {searching ? "Clear search" : "Show all dishes"}
              </Button>
            }
            className="bg-card"
          />
        ) : (
          <div className="grid gap-4">
            {shown.map((c) => (
              <section key={categoryKey(c)} aria-label={c.name}>
                {showHeadings ? <h3 className="mb-1.5 text-xs font-semibold tracking-wide text-muted-foreground uppercase">{c.name}</h3> : null}
                <div className="grid grid-cols-2 gap-2 @lg:grid-cols-3 @3xl:grid-cols-4 @5xl:grid-cols-5">
                  {c.dishes.map((d) => (
                    <DishCard key={d.id} dish={d} quantity={quantities.get(d.id) ?? 0} blocked={!!blocked} onPick={onPick} />
                  ))}
                </div>
              </section>
            ))}
            {shelf && shelfCount > 0 ? shelf.results(query) : null}
          </div>
        )}
      </div>
    </div>
  );
}

function Chip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "inline-flex h-10 shrink-0 items-center gap-1.5 rounded-full border px-3.5 text-sm font-medium whitespace-nowrap outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
        active ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}

function DishCard({ dish, quantity, blocked, onPick }: { dish: MenuDish; quantity: number; blocked: boolean; onPick: (dish: MenuDish) => void }) {
  const photo = productImageUrl(dish.image_path);
  const choice = needsChoice(dish);
  const outOfStock = dish.stock !== null && dish.stock <= 0;
  const hint = dish.has_variants ? "Sizes" : choice ? "Add-ons" : null;

  return (
    <button
      type="button"
      disabled={dish.sold_out}
      aria-disabled={blocked || undefined}
      onClick={() => onPick(dish)}
      aria-label={`${dish.name}, ${dishPriceLabel(dish)}${dish.sold_out ? ", sold out" : ""}${quantity > 0 ? `, ${quantity} in this order` : ""}`}
      className={cn(
        "relative flex min-h-[88px] min-w-0 flex-col gap-1.5 rounded-xl border bg-background p-2.5 text-left outline-none transition-[background-color,transform] focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.98] active:bg-muted motion-reduce:transition-none motion-reduce:active:scale-100",
        quantity > 0 && "border-navy/50 ring-1 ring-navy/30",
        dish.sold_out && "cursor-not-allowed bg-muted/60 active:scale-100",
      )}
    >
      <span className="flex min-w-0 items-start gap-2">
        {photo ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={photo}
            alt=""
            loading="lazy"
            decoding="async"
            className={cn("size-11 shrink-0 rounded-lg bg-muted object-cover", dish.sold_out && "opacity-50 grayscale")}
          />
        ) : null}
        <span className="min-w-0 flex-1">
          <span className={cn("line-clamp-2 text-sm leading-snug font-semibold [overflow-wrap:anywhere]", dish.sold_out && "text-muted-foreground")}>
            <VegMark type={dish.food_type} className="mr-1 -mt-0.5" />
            {dish.name}
          </span>
        </span>
      </span>
      <span className="mt-auto flex items-end justify-between gap-1">
        <span className="tabular text-sm font-medium">{dishPriceLabel(dish)}</span>
        {dish.sold_out ? (
          <span className="rounded-md bg-red-100 px-1.5 py-0.5 text-[11px] font-semibold text-red-700">Sold out</span>
        ) : outOfStock ? (
          <span className="rounded-md bg-amber-100 px-1.5 py-0.5 text-[11px] font-semibold text-amber-800">No stock</span>
        ) : hint ? (
          <span className="text-[11px] text-muted-foreground">{hint}</span>
        ) : null}
      </span>
      {quantity > 0 ? (
        <span className="tabular absolute -top-2 -right-1.5 flex h-6 min-w-6 items-center justify-center rounded-full bg-navy px-1.5 text-xs font-bold text-white shadow-sm">
          {Number.isInteger(quantity) ? quantity : quantity.toFixed(1)}
        </span>
      ) : null}
    </button>
  );
}
