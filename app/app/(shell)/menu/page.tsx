import Link from "next/link";
import { ArrowUpDown, Check, ChefHat, Clock, Layers, PieChart, Plus, Trash2, TrendingUp, UtensilsCrossed } from "lucide-react";
import { MenuSections } from "@/components/menu/menu-sections";
import { StarterMenu } from "@/components/menu/starter-menu";
import { EmptyState } from "@/components/shared/empty-state";
import { FilterSelect, SearchInput } from "@/components/shared/list-controls";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { param, type SearchParams } from "@/lib/list";
import { dishCount } from "@/lib/menu/format";
import { loadMenuManager, type ManagerDish } from "@/lib/menu/queries";
import { buildSections, categorySiblings } from "@/lib/menu/sections";
import { moveLimits } from "@/lib/menu/sort";

export const metadata = { title: "Menu" };

const FOOD_OPTIONS = [
  { value: "", label: "Veg and non-veg" },
  { value: "veg", label: "Veg only" },
  { value: "non_veg", label: "Non-veg only" },
  { value: "egg", label: "Egg dishes" },
];

const SHOW_OPTIONS = [
  { value: "", label: "All dishes" },
  { value: "sold_out", label: "Sold out today" },
  { value: "off", label: "Off the menu" },
];

export default async function MenuPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage(["products.view", "menu.manage"]);
  const sp = await searchParams;
  const q = param(sp, "q").toLowerCase();
  const food = param(sp, "food");
  const categoryParam = param(sp, "category");
  const show = param(sp, "show");

  const canAddDish = ctx.can("products.manage");
  // Reordering writes the menu order of dishes and categories, which are products rows.
  const canSort = ctx.can("menu.manage") && canAddDish;
  const canSoldOut = ctx.can(["menu.manage", "kitchen.use"]);
  const canSeeDishes = ctx.can("products.view");

  const data = await loadMenuManager(ctx);
  const all = buildSections(data.categories, data.dishes);
  const known = new Set(data.categories.map((c) => c.id));
  const stationNames = Object.fromEntries(data.stations.map((s) => [s.id, s.name]));

  const filtered = q !== "" || food !== "" || categoryParam !== "" || show !== "";
  const reorder = canSort && !filtered && param(sp, "order") === "1" && data.dishes.length > 1;

  // A parent category also shows the dishes of its sub-categories.
  const categoryIds =
    categoryParam && categoryParam !== "none"
      ? new Set([categoryParam, ...data.categories.filter((c) => c.parent_id === categoryParam).map((c) => c.id)])
      : null;
  const matches = (d: ManagerDish) =>
    (q === "" ||
      d.name.toLowerCase().includes(q) ||
      (d.description ?? "").toLowerCase().includes(q) ||
      d.sizes.some((s) => s.label.toLowerCase().includes(q))) &&
    (food === "" || d.food_type === food) &&
    (categoryParam === "" ||
      (categoryParam === "none" ? !d.category_id || !known.has(d.category_id) : !!d.category_id && !!categoryIds?.has(d.category_id))) &&
    (show === "sold_out" ? d.is_active && (d.sold_out || d.sold_out_partly) : show === "off" ? !d.is_active : true);
  const sections = filtered ? buildSections(data.categories, data.dishes.filter(matches)) : all;

  // Arrow limits for reorder mode: categories among their neighbours on the menu, dishes within their section.
  const categoryLimits: Record<string, { up: boolean; down: boolean }> = {};
  const dishLimits: Record<string, { up: boolean; down: boolean }> = {};
  if (reorder) {
    const used = new Set(data.dishes.flatMap((d) => (d.category_id && known.has(d.category_id) ? [d.category_id] : [])));
    for (const s of all) {
      if (s.id) categoryLimits[s.id] = moveLimits(categorySiblings(data.categories, used, s.id), s.id);
      const rows = s.dishes.map((d) => ({ id: d.id, name: d.name, sort: d.menu_sort }));
      for (const d of s.dishes) dishLimits[d.id] = moveLimits(rows, d.id);
    }
  }

  const total = data.dishes.length;
  const soldOut = data.dishes.filter((d) => d.is_active && d.sold_out).length;
  const off = data.dishes.filter((d) => !d.is_active).length;
  const categoryOptions = [
    { value: "", label: "All sections" },
    ...all.map((s) => ({ value: s.id ?? "none", label: s.parent ? `${s.parent.name} › ${s.name}` : s.name })),
  ];

  const addDish = canAddDish ? (
    <Button variant="brand" asChild>
      <Link href="/app/menu/new">
        <Plus aria-hidden /> Add dish
      </Link>
    </Button>
  ) : null;

  const actions = (
    <>
      <Button variant="outline" asChild>
        <Link href="/app/menu/modifiers">
          <Layers aria-hidden /> Add-ons
        </Link>
      </Button>
      <Button variant="outline" asChild>
        <Link href="/app/menu/stations">
          <ChefHat aria-hidden /> Stations
        </Link>
      </Button>
      {ctx.can("menu.manage") ? (
        <Button variant="outline" asChild>
          <Link href="/app/menu/happy-hour">
            <Clock aria-hidden /> Happy hour
          </Link>
        </Button>
      ) : null}
      {ctx.can("reports.view") ? (
        <Button variant="outline" asChild>
          <Link href="/app/menu/insights">
            <TrendingUp aria-hidden /> What&apos;s selling
          </Link>
        </Button>
      ) : null}
      {ctx.can("reports.view") && ctx.can("products.view_cost") ? (
        <Button variant="outline" asChild>
          <Link href="/app/menu/food-cost">
            <PieChart aria-hidden /> Food cost
          </Link>
        </Button>
      ) : null}
      {ctx.can("inventory.view") ? (
        <Button variant="outline" asChild>
          <Link href="/app/wastage">
            <Trash2 aria-hidden /> Wastage
          </Link>
        </Button>
      ) : null}
      {canSort && total > 1 ? (
        <Button variant="outline" asChild>
          <Link href={reorder ? "/app/menu" : "/app/menu?order=1"}>
            {reorder ? <Check aria-hidden /> : <ArrowUpDown aria-hidden />} {reorder ? "Done" : "Change order"}
          </Link>
        </Button>
      ) : null}
      {addDish}
    </>
  );

  return (
    <>
      <PageHeader
        title="Menu"
        description={
          ctx.outlets.length > 1
            ? "One menu for all your outlets. Changes show on the order screen and the QR menu straight away."
            : "What you serve, by section. Changes show on the order screen and the QR menu straight away."
        }
        actions={actions}
      />

      {total > 0 ? (
        <p className="mb-3 text-sm text-muted-foreground">
          {dishCount(total)}
          {soldOut > 0 ? ` · ${soldOut} sold out today` : ""}
          {off > 0 ? ` · ${off} off the menu` : ""}
        </p>
      ) : null}

      {reorder ? (
        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-saffron/40 bg-saffron/10 px-4 py-3 text-sm">
          <p>Use the arrows to change the order guests see on the menu: sections first, then dishes within each section.</p>
          <Button size="sm" className="h-11 sm:h-9" asChild>
            <Link href="/app/menu">
              <Check aria-hidden /> Done
            </Link>
          </Button>
        </div>
      ) : total > 0 ? (
        <div className="mb-4 flex flex-wrap items-center gap-2">
          <SearchInput placeholder="Search dishes" />
          <FilterSelect param="food" label="Filter by veg or non-veg" options={FOOD_OPTIONS} />
          {all.length > 1 ? <FilterSelect param="category" label="Filter by section" options={categoryOptions} /> : null}
          <FilterSelect param="show" label="Show" options={SHOW_OPTIONS} />
        </div>
      ) : null}

      {total === 0 ? (
        <>
          <EmptyState
            icon={UtensilsCrossed}
            title={canSeeDishes ? "Your menu is empty" : "You cannot see the dishes"}
            description={
              !canSeeDishes
                ? "Seeing dishes needs permission to view products. You can still manage add-ons and kitchen stations."
                : canAddDish
                  ? "Add your dishes one by one, or start from a ready-made menu below and change the prices."
                  : "Dishes added by the owner or manager will show up here."
            }
            action={addDish ?? undefined}
          />
          {canAddDish ? <StarterMenu /> : null}
        </>
      ) : sections.length === 0 ? (
        <EmptyState
          icon={UtensilsCrossed}
          title="No dishes match"
          description="Try a different search or clear the filters."
          action={
            <Button variant="outline" asChild>
              <Link href="/app/menu">Clear filters</Link>
            </Button>
          }
        />
      ) : (
        <MenuSections
          sections={sections}
          stationNames={stationNames}
          reorder={reorder}
          categoryLimits={categoryLimits}
          dishLimits={dishLimits}
          canSoldOut={canSoldOut}
          canAddDish={canAddDish && !filtered}
        />
      )}
    </>
  );
}
