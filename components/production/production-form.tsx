"use client";

import { useRef, useState } from "react";
import { ChefHat, Loader2, Minus, Plus, Search } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatQty } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { postProductionAction, searchProductionItemsAction } from "@/lib/production/actions";
import { isMadeQuantity, totalIngredientUse } from "@/lib/production/format";
import type { ProductionItem } from "@/lib/production/queries";
import { unitShort } from "@/lib/recipes/units";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

/**
 * "Made 60 croissants, 40 puffs": the items the shop makes, each with a box for
 * how many. The ingredients their recipes use show underneath as you type.
 * One Save adds everything to stock and takes the ingredients out.
 */
export function ProductionForm({
  outletId,
  items: initialItems,
  focusId = null,
}: {
  outletId: string;
  items: ProductionItem[];
  /** Opened from "Needs attention" for an item below zero (D20): its box has the cursor. */
  focusId?: string | null;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [items, setItems] = useState(initialItems);
  const [made, setMade] = useState<Record<string, string>>({});
  // Burnt / wasted while making: ingredients are used for them too (D29).
  const [wasted, setWasted] = useState<Record<string, string>>({});
  const [note, setNote] = useState("");
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<{ id: string; name: string; unit_code: string }[]>([]);
  const [searching, setSearching] = useState(false);
  const requestId = useRef<string | null>(null);
  const searchSeq = useRef(0);

  const typed = items.filter((i) => (made[i.id] ?? "").trim() !== "");
  const invalid = typed.filter((i) => !isMadeQuantity(made[i.id]));
  const ready = typed.filter((i) => isMadeQuantity(made[i.id]));
  const madeIncludingWaste = (id: string) => String(Number(made[id] || 0) + (Number(wasted[id] || 0) || 0));
  const uses = totalIngredientUse(ready.map((i) => ({ recipe: i.recipe, made: madeIncludingWaste(i.id) })));

  function setQty(id: string, value: string) {
    setMade((m) => {
      const next = { ...m };
      if (value === "") delete next[id];
      else next[id] = value;
      return next;
    });
  }

  function step(id: string, delta: number) {
    const now = Number(made[id] || 0);
    const next = Math.max(0, (Number.isFinite(now) ? now : 0) + delta);
    setQty(id, next === 0 ? "" : String(next));
  }

  async function search(text: string) {
    setQuery(text);
    const seq = ++searchSeq.current;
    if (text.trim().length < 2) {
      setResults([]);
      return;
    }
    setSearching(true);
    const r = await searchProductionItemsAction({ q: text }).catch(() => null);
    if (seq !== searchSeq.current) return;
    setSearching(false);
    setResults(r && r.ok ? r.data.filter((p) => !items.some((i) => i.id === p.id)) : []);
  }

  function addItem(p: { id: string; name: string; unit_code: string }) {
    setItems((list) => [{ id: p.id, name: p.name, unitCode: p.unit_code, recipe: [], madeBefore: false }, ...list]);
    setQuery("");
    setResults([]);
    setTimeout(() => document.querySelector<HTMLInputElement>(`[data-made-input="${p.id}"]`)?.focus(), 0);
  }

  function save() {
    if (invalid.length > 0) {
      toast.error("Some quantities are not right. Fix the boxes marked in red.");
      return;
    }
    if (ready.length === 0) {
      toast.error("Type how many were made for at least one item.");
      return;
    }
    requestId.current ??= newClientUuid();
    run(
      () =>
        postProductionAction({
          client_uuid: requestId.current,
          outlet_id: outletId,
          note,
          items: ready.map((i) => ({
            product_id: i.id,
            quantity: made[i.id].trim(),
            ...(Number(wasted[i.id] || 0) > 0 ? { wasted: String(Number(wasted[i.id])) } : {}),
          })),
        }),
      {
        onSuccess: (r) => {
          requestId.current = null;
          setMade({});
          setWasted({});
          setNote("");
          toast.success(`Production #${r.entry_no} saved: added to stock`);
          if (r.short.length > 0) {
            toast.warning(`Stock is now below zero for ${r.short.map((s) => s.product).join(", ")}. Enter the purchase or count it.`, { duration: 8000 });
          }
          router.refresh();
        },
      },
    );
  }

  return (
    <div className="grid gap-4 pb-24 md:pb-0">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          value={query}
          onChange={(e) => void search(e.target.value)}
          placeholder="Add another item you made"
          aria-label="Add another item you made"
          autoComplete="off"
          className="h-11 pl-9 text-base md:text-sm"
        />
        {searching ? <Loader2 className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden /> : null}
        {results.length > 0 ? (
          <ul className="absolute inset-x-0 top-full z-10 mt-1 overflow-hidden rounded-xl border bg-popover shadow-md">
            {results.map((p) => (
              <li key={p.id}>
                <button type="button" onClick={() => addItem(p)} className="flex min-h-11 w-full items-center justify-between px-3 text-left text-sm hover:bg-muted">
                  <span>{p.name}</span>
                  <span className="text-xs text-muted-foreground">{unitShort(p.unit_code)}</span>
                </button>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      {items.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-8 text-center text-sm text-muted-foreground">
          Items with a recipe show here. Search above for anything else you made.
        </p>
      ) : (
        <ul className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
          {items.map((item) => {
            const value = made[item.id] ?? "";
            const bad = value.trim() !== "" && !isMadeQuantity(value);
            const unit = unitShort(item.unitCode);
            return (
              <li key={item.id} className={cn("rounded-xl border bg-card p-3", value && !bad && "border-primary/40 bg-primary/[0.03]")}>
                <div className="flex items-start justify-between gap-2">
                  <label htmlFor={`made-${item.id}`} className="min-w-0">
                    <span className="block truncate font-medium">{item.name}</span>
                    <span className="block text-xs text-muted-foreground">
                      {item.recipe.length > 0 ? `Recipe: ${item.recipe.map((r) => r.name).slice(0, 3).join(", ")}${item.recipe.length > 3 ? "…" : ""}` : "No recipe: only goes into stock"}
                    </span>
                  </label>
                </div>
                <div className="mt-2 flex items-center gap-2">
                  <Button type="button" variant="outline" className="size-11 shrink-0" aria-label={`One less ${item.name}`} onClick={() => step(item.id, -1)} disabled={!value}>
                    <Minus aria-hidden />
                  </Button>
                  <Input
                    id={`made-${item.id}`}
                    data-made-input={item.id}
                    autoFocus={item.id === focusId}
                    value={value}
                    onChange={(e) => setQty(item.id, e.target.value.replace(/[^\d.]/g, ""))}
                    onFocus={(e) => e.currentTarget.select()}
                    inputMode="decimal"
                    autoComplete="off"
                    placeholder="0"
                    aria-invalid={bad || undefined}
                    className="tabular h-11 min-w-0 flex-1 text-center text-lg font-semibold"
                  />
                  <Button type="button" variant="outline" className="size-11 shrink-0" aria-label={`One more ${item.name}`} onClick={() => step(item.id, 1)}>
                    <Plus aria-hidden />
                  </Button>
                  <span className="w-10 text-sm text-muted-foreground">{unit}</span>
                </div>
                {value && !bad ? (
                  <label className="mt-2 flex items-center gap-2 text-sm text-muted-foreground">
                    Burnt / wasted
                    <Input
                      value={wasted[item.id] ?? ""}
                      onChange={(e) => setWasted((w) => ({ ...w, [item.id]: e.target.value.replace(/[^\d.]/g, "") }))}
                      inputMode="decimal"
                      autoComplete="off"
                      placeholder="0"
                      aria-label={`${item.name}: burnt or wasted while making`}
                      className="tabular h-10 w-20 text-center"
                    />
                    <span>{unit}</span>
                  </label>
                ) : null}
                {value && !bad && Number(wasted[item.id] || 0) > 0 ? (
                  // The number above is the good ones (D29 "146 good, 4 burnt"): say what the ingredients are taken for.
                  <p className="mt-1 text-xs text-muted-foreground">
                    {value} good on the shelf + {wasted[item.id]} wasted: ingredients for {formatQty(Math.round(Number(madeIncludingWaste(item.id)) * 1000) / 1000)} {unit}
                  </p>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      {uses.length > 0 ? (
        <section className="rounded-xl border bg-card p-3" aria-labelledby="uses-heading">
          <h2 id="uses-heading" className="text-sm font-medium">
            This takes out of stock
          </h2>
          <ul className="mt-1 grid gap-x-6 gap-y-0.5 text-sm sm:grid-cols-2">
            {uses.map((u) => (
              <li key={u.ingredientId} className="tabular flex justify-between gap-2">
                <span className="truncate">{u.name}</span>
                <span>
                  {formatQty(u.quantity.toString())} {unitShort(u.stockUnit)}
                </span>
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      <div className="max-w-xl">
        <label htmlFor="production-note" className="text-sm font-medium">
          Note <span className="font-normal text-muted-foreground">(optional)</span>
        </label>
        <Input id="production-note" value={note} onChange={(e) => setNote(e.target.value)} maxLength={300} placeholder="For example: Morning bake" className="mt-1 h-11" />
      </div>

      <div className="no-print fixed inset-x-0 bottom-0 z-[45] border-t bg-background/95 px-4 pt-2.5 pb-[max(0.625rem,env(safe-area-inset-bottom))] shadow-[0_-4px_16px_rgb(0_0_0/0.06)] backdrop-blur md:sticky md:rounded-xl md:border md:px-3 md:pb-2.5">
        <div className="flex items-center gap-3">
          <p className="min-w-0 flex-1 truncate text-sm">
            {ready.length === 0 ? "Type how many you made" : `${ready.length} ${ready.length === 1 ? "item" : "items"} · ${uses.length} ingredients used`}
          </p>
          <Button type="button" className="h-12 min-w-36 text-base sm:h-11" disabled={pending || ready.length === 0} onClick={save}>
            {pending ? <Loader2 className="animate-spin" aria-hidden /> : <ChefHat aria-hidden />}
            Save production
          </Button>
        </div>
      </div>
    </div>
  );
}
