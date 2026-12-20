"use client";

import { useState } from "react";
import Link from "next/link";
import { AlertTriangle, CopyPlus, Plus, Trash2, Undo2 } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatINR } from "@/lib/money";
import { saveRecipeAction } from "@/lib/recipes/actions";
import type { RecipeIngredient, RecipeLine, RecipeTarget } from "@/lib/recipes/types";
import {
  defaultRecipeUnit,
  foodCostPercent,
  formatRecipeQty,
  isRecipeQuantity,
  lineCost,
  netPricePaise,
  portionCost,
  recipeUnitsFor,
  unitShort,
} from "@/lib/recipes/units";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { FoodCostPercent } from "./food-cost-percent";
import { IngredientPicker } from "./ingredient-picker";

interface Props {
  dishName: string;
  hasSizes: boolean;
  /** The dish (or "same for every size") first, then its sizes. */
  targets: RecipeTarget[];
  recipes: Record<string, RecipeLine[]>;
  ingredients: RecipeIngredient[];
  /** Target to open first (a size id from ?size=). */
  initialTarget: string;
  showCost: boolean;
  canCreateIngredient: boolean;
  /** A shop stock item made or re-packed here (rice pouch, croissant): "Made today" uses it, a sale does not (D08). */
  madeItem?: boolean;
}

/** Same lines in any order, quantities compared as numbers ("200" = "200.0"). */
function sameLines(a: readonly RecipeLine[], b: readonly RecipeLine[]): boolean {
  if (a.length !== b.length) return false;
  const key = (l: RecipeLine) => `${l.ingredient_id}|${Number(l.quantity)}|${l.unit_code}`;
  const left = a.map(key).sort();
  const right = b.map(key).sort();
  return left.every((k, i) => k === right[i]);
}

/**
 * The recipe of a dish: what goes into one portion, per size or the same for
 * every size, with the cost per portion and the food cost % (for people who
 * may see cost prices). Each target is saved on its own.
 */
export function RecipeEditor({ dishName, hasSizes, targets, recipes, ingredients, initialTarget, showCost, canCreateIngredient, madeItem = false }: Props) {
  const router = useRouter();
  const { run, pending } = useAction();
  const main = targets[0];

  const [target, setTarget] = useState(targets.some((t) => t.id === initialTarget) ? initialTarget : main.id);
  const [saved, setSaved] = useState<Record<string, RecipeLine[]>>(recipes);
  const [drafts, setDrafts] = useState<Record<string, RecipeLine[]>>(recipes);
  // Sizes switched to "own recipe" before any line was added.
  const [ownMode, setOwnMode] = useState<Record<string, boolean>>({});
  const [added, setAdded] = useState<RecipeIngredient[]>([]);
  const [picking, setPicking] = useState(false);
  const [showErrors, setShowErrors] = useState(false);

  const byId = new Map<string, RecipeIngredient>([...ingredients, ...added].map((i) => [i.id, i]));
  const current = targets.find((t) => t.id === target) ?? main;
  const lines = drafts[current.id] ?? [];
  const savedLines = saved[current.id] ?? [];
  const isSize = hasSizes && !current.is_main;
  const usesMain = isSize && lines.length === 0 && savedLines.length === 0 && !ownMode[current.id];
  const dirty = (id: string) => !sameLines(drafts[id] ?? [], saved[id] ?? []);
  const anyDirty = targets.some((t) => dirty(t.id));

  const costLines = (list: readonly RecipeLine[]) =>
    list.map((l) => {
      const ing = byId.get(l.ingredient_id);
      return { quantity: l.quantity, unit_code: l.unit_code, stock_unit: ing?.unit_code ?? l.unit_code, price_paise: ing?.price_paise ?? null };
    });

  function setLines(next: RecipeLine[]) {
    setDrafts((d) => ({ ...d, [current.id]: next }));
  }

  function updateLine(ingredientId: string, patch: Partial<RecipeLine>) {
    setLines(lines.map((l) => (l.ingredient_id === ingredientId ? { ...l, ...patch } : l)));
  }

  function pick(ingredient: RecipeIngredient) {
    if (!byId.has(ingredient.id)) setAdded((a) => [...a, ingredient]);
    if (!lines.some((l) => l.ingredient_id === ingredient.id)) {
      setLines([...lines, { ingredient_id: ingredient.id, quantity: "", unit_code: defaultRecipeUnit(ingredient.unit_code) }]);
    }
    setPicking(false);
  }

  function save(next: RecipeLine[], message: string) {
    const invalid = next.some((l) => !isRecipeQuantity(l.quantity));
    if (invalid) {
      setShowErrors(true);
      toast.error("Enter a quantity for every ingredient (more than 0, up to 4 decimals)");
      return;
    }
    const id = current.id;
    run(() => saveRecipeAction({ product_id: id, items: next }), {
      success: message,
      onSuccess: () => {
        setSaved((s) => ({ ...s, [id]: next }));
        setDrafts((d) => ({ ...d, [id]: next }));
        if (next.length === 0) setOwnMode((m) => ({ ...m, [id]: false }));
        setShowErrors(false);
        router.refresh();
      },
    });
  }

  const cost = portionCost(costLines(lines));
  const mainCost = portionCost(costLines(drafts[main.id] ?? []));
  // A new item made here is in `added` and, after the refresh, in `ingredients` too: byId keeps one.
  const pickable = [...byId.values()].filter((i) => !lines.some((l) => l.ingredient_id === i.id));
  const missingPrice = showCost && lines.some((l) => (byId.get(l.ingredient_id)?.price_paise ?? 0) === 0);
  const untracked = lines.filter((l) => byId.get(l.ingredient_id)?.track_inventory === false);

  return (
    <div className="grid gap-4">
      {hasSizes ? (
        <div className="-mx-4 overflow-x-auto px-4 sm:mx-0 sm:px-0">
          <div role="tablist" aria-label="Recipe for" className="flex w-max gap-2">
            {targets.map((t) => {
              const own = (saved[t.id]?.length ?? 0) > 0;
              return (
                <button
                  key={t.id}
                  type="button"
                  role="tab"
                  aria-selected={t.id === current.id}
                  onClick={() => {
                    setTarget(t.id);
                    setShowErrors(false);
                  }}
                  className={cn(
                    "inline-flex h-11 items-center gap-2 rounded-full border px-4 text-sm font-medium whitespace-nowrap transition-colors",
                    t.id === current.id ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted",
                  )}
                >
                  {t.label}
                  {!t.is_main ? (
                    <span className={cn("text-xs font-normal", t.id === current.id ? "text-white/75" : "text-muted-foreground")}>
                      {own ? "own" : "same"}
                    </span>
                  ) : null}
                  {dirty(t.id) ? <span className="size-2 rounded-full bg-saffron" aria-label="Not saved" /> : null}
                </button>
              );
            })}
          </div>
        </div>
      ) : null}

      <section className="rounded-xl border bg-card p-4 sm:p-5">
        <div className="mb-4 flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
          <h2 className="text-sm font-semibold">
            {current.is_main
              ? hasSizes
                ? "For one portion of any size"
                : madeItem
                  ? `For one ${dishName}`
                  : `For one portion of ${dishName}`
              : `For one ${current.label} ${dishName}`}
          </h2>
          {current.price_paise !== null ? (
            <p className="tabular text-sm text-muted-foreground">Sells at {formatINR(current.price_paise)}</p>
          ) : null}
        </div>

        {usesMain ? (
          <div className="grid gap-3">
            <p className="rounded-lg bg-muted/60 px-3 py-2.5 text-sm">
              {current.label} uses the recipe for every size
              {(drafts[main.id] ?? []).length === 0 ? ", which is empty so far." : ":"}
            </p>
            {(drafts[main.id] ?? []).length > 0 ? (
              <ul className="grid gap-1 text-sm">
                {(drafts[main.id] ?? []).map((l) => (
                  <li key={l.ingredient_id} className="flex justify-between gap-3 border-b py-1.5 last:border-0">
                    <span className="min-w-0 truncate">{byId.get(l.ingredient_id)?.name ?? "Stock item"}</span>
                    <span className="tabular shrink-0 text-muted-foreground">{formatRecipeQty(l.quantity, l.unit_code)}</span>
                  </li>
                ))}
              </ul>
            ) : null}
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                variant="outline"
                className="h-11"
                onClick={() => {
                  setOwnMode((m) => ({ ...m, [current.id]: true }));
                  setLines((drafts[main.id] ?? []).map((l) => ({ ...l })));
                }}
              >
                <CopyPlus aria-hidden /> Give {current.label} its own recipe
              </Button>
            </div>
            {showCost && current.price_paise !== null && (drafts[main.id] ?? []).length > 0 ? (
              <CostSummary
                costPaise={mainCost.paise}
                missing={mainCost.missing}
                target={current}
                note="Using the recipe for every size."
              />
            ) : null}
          </div>
        ) : (
          <div className="grid gap-3">
            {lines.length === 0 ? (
              <p className="rounded-lg border border-dashed px-3 py-6 text-center text-sm text-muted-foreground">
                {madeItem
                  ? "No ingredients yet. Add what goes into one, like 1 kg loose rice for a 1 kg pouch."
                  : "No ingredients yet. Add what goes into one portion, like 200 ml milk and 18 g coffee."}
              </p>
            ) : (
              <ul className="grid gap-2" aria-label="Ingredients">
                {lines.map((l) => {
                  const ing = byId.get(l.ingredient_id);
                  const stockUnit = ing?.unit_code ?? l.unit_code;
                  const units = recipeUnitsFor(stockUnit);
                  const unitOptions = units.includes(l.unit_code) ? units : [l.unit_code, ...units];
                  const bad = showErrors && !isRecipeQuantity(l.quantity);
                  const lc = showCost ? lineCost(l.quantity, l.unit_code, stockUnit, ing?.price_paise ?? null) : null;
                  return (
                    <li
                      key={l.ingredient_id}
                      className={cn(
                        "grid grid-cols-[1fr_auto] items-center gap-x-2 gap-y-2 rounded-lg border p-3",
                        showCost ? "sm:grid-cols-[1fr_7rem_6.5rem_6rem_auto]" : "sm:grid-cols-[1fr_7rem_6.5rem_auto]",
                      )}
                    >
                      <div className="min-w-0">
                        <p className="truncate font-medium">{ing?.name ?? "Stock item"}</p>
                        <p className="truncate text-xs text-muted-foreground">
                          {ing?.track_inventory === false
                            ? "Stock tracking is off: not taken out of stock"
                            : showCost
                              ? ing?.price_paise
                                ? `${formatINR(ing.price_paise)} / ${unitShort(stockUnit)}`
                                : "No purchase price yet"
                              : `Counted in ${unitShort(stockUnit)}`}
                        </p>
                      </div>
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className={cn("size-11 sm:row-start-1", showCost ? "sm:col-start-5" : "sm:col-start-4")}
                        aria-label={`Remove ${ing?.name ?? "this ingredient"}`}
                        onClick={() => setLines(lines.filter((x) => x.ingredient_id !== l.ingredient_id))}
                      >
                        <Trash2 aria-hidden />
                      </Button>
                      <div className="col-span-2 grid grid-cols-[1fr_6.5rem] gap-2 sm:contents">
                        <Input
                          inputMode="decimal"
                          autoComplete="off"
                          value={l.quantity}
                          onChange={(e) => updateLine(l.ingredient_id, { quantity: e.target.value })}
                          aria-label={`Quantity of ${ing?.name ?? "ingredient"}`}
                          aria-invalid={bad}
                          placeholder="Qty"
                          className="tabular h-11 text-right"
                        />
                        <NativeSelect
                          value={l.unit_code}
                          onChange={(e) => updateLine(l.ingredient_id, { unit_code: e.target.value })}
                          aria-label={`Unit of ${ing?.name ?? "ingredient"}`}
                          className="h-11"
                          disabled={unitOptions.length === 1}
                        >
                          {unitOptions.map((u) => (
                            <option key={u} value={u}>
                              {unitShort(u)}
                            </option>
                          ))}
                        </NativeSelect>
                      </div>
                      {showCost ? (
                        <p className="tabular col-span-2 text-right text-sm text-muted-foreground sm:col-span-1">
                          {lc ? formatINR(lc.toDecimalPlaces(0).toNumber()) : "—"}
                        </p>
                      ) : null}
                      {bad ? <p className="col-span-full text-xs text-destructive">Enter a quantity more than 0.</p> : null}
                    </li>
                  );
                })}
              </ul>
            )}

            <div>
              <Button type="button" variant="outline" className="h-11" onClick={() => setPicking(true)} disabled={lines.length >= 50}>
                <Plus aria-hidden /> Add ingredient
              </Button>
            </div>

            {untracked.length > 0 ? (
              <p className="flex gap-2 text-sm text-amber-700">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                Stock tracking is off for {untracked.map((l) => byId.get(l.ingredient_id)?.name).join(", ")}. Turn it on in Products, or remove
                it from the recipe.
              </p>
            ) : null}

            {showCost && lines.length > 0 ? (
              current.price_paise !== null ? (
                <CostSummary costPaise={cost.paise} missing={missingPrice} target={current} />
              ) : (
                <MainCostSummary
                  costPaise={cost.paise}
                  missing={missingPrice}
                  sizes={targets.filter((t) => !t.is_main && (saved[t.id]?.length ?? 0) === 0 && !ownMode[t.id])}
                />
              )
            ) : null}
          </div>
        )}
      </section>

      <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
        {!usesMain ? (
          <SubmitButton
            type="button"
            variant="brand"
            size="lg"
            pending={pending}
            pendingText="Saving…"
            disabled={!dirty(current.id)}
            onClick={() => save(lines, isSize && lines.length === 0 ? `${current.label} uses the recipe for every size again` : "Recipe saved")}
          >
            {isSize && lines.length === 0 && savedLines.length > 0 ? "Use the recipe for every size" : "Save recipe"}
          </SubmitButton>
        ) : null}
        {!usesMain && dirty(current.id) ? (
          <Button
            type="button"
            variant="ghost"
            className="h-11"
            disabled={pending}
            onClick={() => {
              setLines(savedLines.map((l) => ({ ...l })));
              if (savedLines.length === 0) setOwnMode((m) => ({ ...m, [current.id]: false }));
              setShowErrors(false);
            }}
          >
            <Undo2 aria-hidden /> Undo changes
          </Button>
        ) : null}
        {isSize && savedLines.length > 0 && !dirty(current.id) ? (
          <ConfirmDialog
            trigger={
              <Button type="button" variant="outline" className="h-11" disabled={pending}>
                Use the recipe for every size
              </Button>
            }
            title={`Remove the ${current.label} recipe?`}
            description={`${current.label} will then use the recipe for every size.`}
            confirmLabel="Remove"
            destructive
            onConfirm={() => save([], `${current.label} uses the recipe for every size again`)}
          />
        ) : null}
        {anyDirty && !dirty(current.id) ? (
          <p className="text-sm text-amber-700">Another size has changes that are not saved yet.</p>
        ) : null}
      </div>

      <p className="text-sm text-muted-foreground">
        {madeItem
          ? "Made today takes these quantities out of stock at that outlet when you enter what you made. A sale takes out only the item itself."
          : "Every bill with this dish takes these quantities out of stock at that outlet. Free dishes and add-ons take nothing."}
        {showCost && !madeItem ? (
          <>
            {" "}
            See how all dishes do on{" "}
            <Link href="/app/menu/food-cost" className="font-medium text-foreground underline-offset-4 hover:underline">
              Food cost
            </Link>
            .
          </>
        ) : null}
      </p>

      <IngredientPicker
        open={picking}
        onOpenChange={setPicking}
        ingredients={pickable}
        onPick={pick}
        canCreate={canCreateIngredient}
        showCost={showCost}
        madeItem={madeItem}
      />
    </div>
  );
}

function CostSummary({ costPaise, missing, target, note }: { costPaise: number; missing: boolean; target: RecipeTarget; note?: string }) {
  const net = target.price_paise !== null ? netPricePaise(target.price_paise, target.price_includes_tax, target.gst_rate) : 0;
  const percent = foodCostPercent(costPaise, net);
  return (
    <div className="rounded-lg bg-muted/60 px-3 py-3 text-sm">
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div>
          <dt className="text-xs text-muted-foreground">Cost per portion</dt>
          <dd className="tabular text-base font-semibold">{formatINR(costPaise)}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Food cost</dt>
          <dd className="text-base">
            <FoodCostPercent percent={percent} />
          </dd>
        </div>
        <div className="col-span-2 sm:col-span-1">
          <dt className="text-xs text-muted-foreground">Price before GST</dt>
          <dd className="tabular font-medium">{formatINR(net)}</dd>
        </div>
      </dl>
      {note ? <p className="mt-2 text-xs text-muted-foreground">{note}</p> : null}
      {missing ? <MissingPriceNote /> : null}
    </div>
  );
}

function MainCostSummary({ costPaise, missing, sizes }: { costPaise: number; missing: boolean; sizes: RecipeTarget[] }) {
  return (
    <div className="rounded-lg bg-muted/60 px-3 py-3 text-sm">
      <p className="flex justify-between gap-3">
        <span className="text-muted-foreground">Cost per portion</span>
        <span className="tabular text-base font-semibold">{formatINR(costPaise)}</span>
      </p>
      {sizes.length > 0 ? (
        <ul className="mt-2 grid gap-1 border-t pt-2">
          {sizes.map((s) => {
            const net = netPricePaise(s.price_paise ?? 0, s.price_includes_tax, s.gst_rate);
            return (
              <li key={s.id} className="flex items-center justify-between gap-3">
                <span className="min-w-0 truncate">
                  {s.label} <span className="tabular text-muted-foreground">at {formatINR(s.price_paise ?? 0)}</span>
                </span>
                <FoodCostPercent percent={foodCostPercent(costPaise, net)} />
              </li>
            );
          })}
        </ul>
      ) : (
        <p className="mt-2 text-xs text-muted-foreground">Every size has its own recipe, so this one is not used.</p>
      )}
      {missing ? <MissingPriceNote /> : null}
    </div>
  );
}

function MissingPriceNote() {
  return (
    <p className="mt-2 flex gap-2 text-xs text-amber-700">
      <AlertTriangle className="size-3.5 shrink-0" aria-hidden />
      Some items have no purchase price, so they count as ₹0. Record a purchase or set the price in Products.
    </p>
  );
}
