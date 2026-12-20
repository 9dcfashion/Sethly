"use client";

import { useState } from "react";
import { PackagePlus, Plus, Search } from "lucide-react";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { createIngredientAction } from "@/lib/recipes/actions";
import type { RecipeIngredient } from "@/lib/recipes/types";
import { INGREDIENT_UNIT_LABELS, INGREDIENT_UNITS, unitShort, type IngredientUnit } from "@/lib/recipes/units";
import { formatINR } from "@/lib/money";
import { useAction } from "@/lib/use-action";

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Stock items not yet in this recipe. */
  ingredients: RecipeIngredient[];
  onPick: (ingredient: RecipeIngredient) => void;
  /** May add a new stock item (products.manage). */
  canCreate: boolean;
  /** May see and set purchase prices (products.view_cost). */
  showCost: boolean;
  /** Recipe of a made shop item: its ingredients go down at "Made today", not at each sale. */
  madeItem?: boolean;
}

/** Pick a stock item for a recipe, or add a new one in a few taps. */
export function IngredientPicker({ open, onOpenChange, ingredients, onPick, canCreate, showCost, madeItem = false }: Props) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85dvh] flex-col gap-3 sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Add an ingredient</DialogTitle>
          <DialogDescription>{madeItem ? "Pick a stock item. Its stock goes down when you enter what you made." : "Pick a stock item. Its stock goes down every time this dish is sold."}</DialogDescription>
        </DialogHeader>
        {open ? <PickerBody ingredients={ingredients} onPick={onPick} canCreate={canCreate} showCost={showCost} /> : null}
      </DialogContent>
    </Dialog>
  );
}

function PickerBody({ ingredients, onPick, canCreate, showCost }: Omit<Props, "open" | "onOpenChange">) {
  const [query, setQuery] = useState("");
  const [creating, setCreating] = useState(false);

  const term = query.trim().toLowerCase();
  const matches = ingredients
    .filter((i) => i.is_active && i.track_inventory && (term === "" || i.name.toLowerCase().includes(term)))
    .slice(0, 60);

  if (creating) {
    return <NewIngredientForm initialName={query.trim()} showCost={showCost} onCancel={() => setCreating(false)} onCreated={onPick} />;
  }

  return (
    <>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          autoFocus
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="Search milk, coffee, paneer…"
          aria-label="Search stock items"
          className="h-11 pl-9"
        />
      </div>

      <ul className="-mx-1 min-h-0 flex-1 overflow-y-auto px-1" aria-label="Stock items">
        {matches.map((i) => (
          <li key={i.id}>
            <button
              type="button"
              onClick={() => onPick(i)}
              className="flex min-h-12 w-full items-center justify-between gap-3 rounded-lg px-3 py-2 text-left hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
            >
              <span className="min-w-0 truncate font-medium">{i.name}</span>
              <span className="tabular shrink-0 text-xs text-muted-foreground">
                {showCost && i.price_paise !== null ? `${formatINR(i.price_paise)} / ${unitShort(i.unit_code)}` : `per ${unitShort(i.unit_code)}`}
              </span>
            </button>
          </li>
        ))}
        {matches.length === 0 ? (
          <li className="px-3 py-6 text-center text-sm text-muted-foreground">
            {ingredients.length === 0
              ? "No stock items yet. Ingredients are products with stock tracking on."
              : term
                ? `Nothing called "${query.trim()}".`
                : "Every stock item is already in this recipe."}
          </li>
        ) : null}
      </ul>

      {canCreate ? (
        <Button type="button" variant="outline" className="h-11" onClick={() => setCreating(true)}>
          <PackagePlus aria-hidden /> {term ? `Add "${query.trim()}" as a new stock item` : "Add a new stock item"}
        </Button>
      ) : (
        <p className="text-xs text-muted-foreground">Not in the list? Ask the owner to add it as a product with stock tracking on.</p>
      )}
    </>
  );
}

function NewIngredientForm({
  initialName,
  showCost,
  onCancel,
  onCreated,
}: {
  initialName: string;
  showCost: boolean;
  onCancel: () => void;
  onCreated: (ingredient: RecipeIngredient) => void;
}) {
  const { run, pending } = useAction();
  const [name, setName] = useState(initialName);
  const [unit, setUnit] = useState<IngredientUnit>("KGS");
  const [price, setPrice] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        e.stopPropagation();
        setErrors({});
        run(() => createIngredientAction({ name, unit_code: unit, purchase_price: showCost ? price : "" }), {
          success: (data) => data.warning ?? `${data.name} added`,
          onSuccess: (data) => onCreated(data),
          onError: (_error, fieldErrors) =>
            setErrors(Object.fromEntries(Object.entries(fieldErrors ?? {}).map(([k, v]) => [k, v[0] ?? ""]))),
        });
      }}
    >
      <p className="text-sm text-muted-foreground">
        It is added to your products with stock tracking on. Record purchases against it so stock and costs stay right.
      </p>
      <Field label="Name" htmlFor="ing-name" required error={errors.name}>
        <Input id="ing-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} maxLength={120} className="h-11" />
      </Field>
      <Field label="Counted in" htmlFor="ing-unit" required error={errors.unit_code} hint="How you buy and count it.">
        <NativeSelect id="ing-unit" value={unit} onChange={(e) => setUnit(e.target.value as IngredientUnit)} className="h-11">
          {INGREDIENT_UNITS.map((u) => (
            <option key={u} value={u}>
              {INGREDIENT_UNIT_LABELS[u]}
            </option>
          ))}
        </NativeSelect>
      </Field>
      {showCost ? (
        <Field
          label={`Purchase price per ${unitShort(unit)}`}
          htmlFor="ing-price"
          error={errors.purchase_price}
          hint="Optional. Used to work out food cost."
        >
          <MoneyInput id="ing-price" value={price} onChange={(e) => setPrice(e.target.value)} className="h-11" />
        </Field>
      ) : null}
      <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
        <Button type="button" variant="outline" className="h-11" onClick={onCancel} disabled={pending}>
          Back to the list
        </Button>
        <SubmitButton className="h-11" pending={pending} pendingText="Adding…">
          <Plus aria-hidden /> Add and use it
        </SubmitButton>
      </div>
    </form>
  );
}
