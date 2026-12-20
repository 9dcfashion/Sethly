"use client";

import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { Check, Sparkles, UtensilsCrossed } from "lucide-react";
import { useForm } from "react-hook-form";
import { VegMark } from "@/components/restaurant/veg-mark";
import { Field, MoneyInput } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { addMenuPackAction, quickAddDishAction } from "@/lib/menu/pack-actions";
import { MENU_PACKS, packDishCount, type MenuPack } from "@/lib/menu/packs";
import { FOOD_TYPE } from "@/lib/restaurant/labels";
import { FOOD_TYPES } from "@/lib/restaurant/types";
import type { FoodType } from "@/lib/types/db";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { quickDishSchema, type QuickDishInput } from "@/lib/validation/onboarding";
import { finishOnboardingAction } from "../actions";
import type { WizardData } from "../wizard";
import { StepFooter, applyFieldErrors } from "./shared";

interface Dish {
  id: string;
  name: string;
  food_type: FoodType | null;
}

const ORDERS = "/app/orders";
const MENU = "/app/menu";
/** Dishes listed by name under the form; the rest are counted. */
const SHOWN_DISHES = 24;

/** A few dishes of a pack, to show what it holds. */
function previewDishes(pack: MenuPack, count: number) {
  return pack.categories.flatMap((c) => c.dishes).slice(0, count);
}

/** Step 7 for a café: a starter menu in one tap, and a quick way to add dishes one by one. */
export function MenuStep({ data }: { data: WizardData }) {
  const router = useRouter();
  const finish = useAction();
  const pack = useAction();
  const add = useAction();
  const [dishes, setDishes] = useState<Dish[]>(() =>
    data.products.filter((p) => p.is_menu_item).map((p) => ({ id: p.id, name: p.name, food_type: p.food_type })),
  );
  const [addedPacks, setAddedPacks] = useState<string[]>([]);
  const [addingPack, setAddingPack] = useState<string | null>(null);
  const [destination, setDestination] = useState(ORDERS);
  const business = data.business!;
  const chargesGst = business.gst_scheme === "regular";
  // A bakery or sweet shop that also serves sees the bakery menu first.
  const packs = business.business_type === "both" ? [...MENU_PACKS].sort((a, b) => Number(b.key === "bakery") - Number(a.key === "bakery")) : MENU_PACKS;

  const defaults: QuickDishInput = { name: "", price: "", food_type: "veg" };
  // raw: the Server Action parses the same rupee string again (as the product form does), so the price is not turned into paise twice.
  const form = useForm<QuickDishInput>({ resolver: zodResolver(quickDishSchema, undefined, { raw: true }), defaultValues: defaults });
  const { errors } = form.formState;

  function addPack(key: string) {
    setAddingPack(key);
    pack.run(() => addMenuPackAction({ pack: key }), {
      success: (r) =>
        r.added > 0
          ? `Added ${r.added} ${r.added === 1 ? "dish" : "dishes"}. Check the prices before you take orders.`
          : "These dishes are already on your menu",
      onSuccess: (r) => {
        setAddingPack(null);
        setAddedPacks((keys) => [...keys, key]);
        setDishes((list) => [...list, ...r.dishes]);
      },
      onError: () => setAddingPack(null),
    });
  }

  function done(to: string) {
    setDestination(to);
    finish.run(() => finishOnboardingAction(), {
      success: to === ORDERS ? "Your café is ready. Let's take the first order!" : "Your café is ready. Check your menu, then take the first order!",
      onSuccess: () => {
        router.replace(to);
        router.refresh();
      },
    });
  }

  return (
    <div>
      <section aria-labelledby="starter-menus">
        <h2 id="starter-menus" className="flex items-center gap-1.5 font-semibold">
          <Sparkles className="size-4 text-saffron" aria-hidden /> Start with a ready menu
        </h2>
        <p className="mt-0.5 text-sm text-muted-foreground">
          Common dishes at typical prices, with sizes where they make sense. Change names and prices later to match your menu card.
        </p>
        <ul className="mt-3 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {packs.map((p) => {
            const count = packDishCount(p);
            const added = addedPacks.includes(p.key);
            return (
              <li key={p.key} className="flex flex-col rounded-xl border bg-card p-4">
                <p className="font-semibold">{p.label}</p>
                <p className="mt-0.5 text-sm text-muted-foreground">{p.description}</p>
                <ul className="mt-2 grid flex-1 gap-1 text-sm" aria-label={`Some dishes in ${p.label}`}>
                  {previewDishes(p, 4).map((d) => (
                    <li key={d.name} className="flex items-center gap-2">
                      <VegMark type={d.food_type} />
                      <span className="truncate">{d.name}</span>
                    </li>
                  ))}
                  {count > 4 ? <li className="text-xs text-muted-foreground">and {count - 4} more</li> : null}
                </ul>
                {added ? (
                  <p className="mt-3 flex h-11 items-center justify-center gap-1.5 rounded-lg bg-success/10 text-sm font-medium text-success">
                    <Check className="size-4" aria-hidden /> Added
                  </p>
                ) : (
                  <SubmitButton
                    type="button"
                    variant="outline"
                    className="mt-3 h-11 w-full"
                    pending={pack.pending && addingPack === p.key}
                    disabled={pack.pending}
                    onClick={() => addPack(p.key)}
                  >
                    Add {count} dishes
                  </SubmitButton>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      <section aria-labelledby="add-dish" className="mt-7 border-t pt-6">
        <h2 id="add-dish" className="font-semibold">
          Add a dish
        </h2>
        <form
          noValidate
          className="mt-3 grid items-start gap-4 sm:grid-cols-6"
          onSubmit={form.handleSubmit((values) =>
            add.run(() => quickAddDishAction(values), {
              success: (d) => `Added ${d.name}`,
              onSuccess: (d) => {
                setDishes((list) => [...list, d]);
                form.reset({ ...defaults, food_type: values.food_type }, { keepFieldsRef: true });
                form.setFocus("name");
              },
              onError: (_e, fieldErrors) => applyFieldErrors(form.setError, fieldErrors),
            }),
          )}
        >
          <Field label="Dish name" htmlFor="dish_name" required error={errors.name?.message} className="sm:col-span-4">
            <Input id="dish_name" placeholder="e.g. Masala Dosa" autoComplete="off" aria-invalid={!!errors.name} {...form.register("name")} />
          </Field>
          <Field
            label="Price"
            htmlFor="dish_price"
            required
            error={errors.price?.message}
            hint={chargesGst ? "Including GST" : undefined}
            className="sm:col-span-2"
          >
            <MoneyInput id="dish_price" aria-invalid={!!errors.price} {...form.register("price")} />
          </Field>
          <fieldset className="sm:col-span-4">
            <legend className="mb-1.5 text-sm font-medium">Veg or non-veg</legend>
            <div className="flex flex-wrap gap-2">
              {FOOD_TYPES.map((t) => (
                <label
                  key={t}
                  className="inline-flex h-11 cursor-pointer items-center gap-2 rounded-full border bg-card px-4 text-sm transition-colors has-checked:border-primary has-checked:bg-primary/5"
                >
                  <input type="radio" value={t} className="accent-[var(--primary)]" {...form.register("food_type")} />
                  <VegMark type={t} />
                  {FOOD_TYPE[t].label}
                </label>
              ))}
            </div>
            {errors.food_type?.message ? (
              <p className="mt-1.5 text-xs text-destructive" role="alert">
                {errors.food_type.message}
              </p>
            ) : null}
          </fieldset>
          <div className="sm:col-span-2 sm:self-end sm:text-right">
            <SubmitButton pending={add.pending} variant="outline" className="h-11 w-full sm:w-auto">
              Add dish
            </SubmitButton>
          </div>
        </form>
        <p className="mt-3 text-xs text-muted-foreground">
          {chargesGst
            ? "New dishes are at 5% GST with the price including tax (SAC 996331). Add sizes, add-ons, photos and kitchen stations later under Menu."
            : "Add sizes, add-ons, photos and kitchen stations later under Menu."}
        </p>
      </section>

      {dishes.length > 0 ? (
        <div className="mt-5 rounded-xl border bg-muted/30 p-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <UtensilsCrossed className="size-4 text-success" aria-hidden /> {dishes.length} {dishes.length === 1 ? "dish" : "dishes"} on
            your menu
          </p>
          <ul className="mt-2 flex flex-wrap gap-1.5">
            {dishes.slice(0, SHOWN_DISHES).map((d) => (
              <li key={d.id} className="inline-flex items-center gap-1.5 rounded-full border bg-background px-2.5 py-1 text-xs">
                <VegMark type={d.food_type} />
                {d.name}
              </li>
            ))}
            {dishes.length > SHOWN_DISHES ? (
              <li className="px-1 py-1 text-xs text-muted-foreground">and {dishes.length - SHOWN_DISHES} more</li>
            ) : null}
          </ul>
        </div>
      ) : (
        <p className="mt-4 text-xs text-muted-foreground">Add a starter menu or a few dishes now, or skip and build your menu after setup.</p>
      )}
      {business.business_type === "both" ? (
        <p className="mt-3 text-xs text-muted-foreground">
          Selling packed goods too? Add them under Products after setup, or import them from a CSV file.
        </p>
      ) : null}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          done(ORDERS);
        }}
      >
        <StepFooter
          step={7}
          pending={finish.pending && destination === ORDERS}
          submitLabel={dishes.length ? "Finish setup" : "Skip and finish"}
          secondary={
            <Button type="button" variant="outline" size="lg" disabled={finish.pending} onClick={() => done(MENU)}>
              Finish and open the menu
            </Button>
          }
        />
      </form>
    </div>
  );
}
