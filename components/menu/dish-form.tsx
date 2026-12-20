"use client";

import { useState } from "react";
import Link from "next/link";
import { zodResolver } from "@hookform/resolvers/zod";
import { Controller, useFieldArray, useForm, useWatch, type Control, type FieldPath } from "react-hook-form";
import { AlertTriangle, ArrowDown, ArrowUp, Plus, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { ProductPhotoField } from "@/components/products/product-photo-field";
import { VegMark } from "@/components/restaurant/veg-mark";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { StatusBadge } from "@/components/shared/status-badge";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import { computeInvoice } from "@/lib/gst/engine";
import { createMenuCategoryAction, deleteDishAction, saveDishAction } from "@/lib/menu/actions";
import { addOnPrice, selectionRule } from "@/lib/menu/format";
import type { DishFormGroup } from "@/lib/menu/queries";
import { MAX_SIZES, SIZE_PRESETS } from "@/lib/menu/sizes";
import { formatINR, rupeesToPaise } from "@/lib/money";
import { FOOD_TYPE } from "@/lib/restaurant/labels";
import { FOOD_TYPES, type FoodType } from "@/lib/restaurant/types";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { dishSchema, type DishFormInput } from "@/lib/validation/menu";

export interface DishFormCategory {
  id: string;
  /** "Parent › Child" for sub-categories. */
  label: string;
  parent_id: string | null;
}

export interface DishFormProps {
  /** Null when adding a dish. */
  dishId: string | null;
  businessId: string;
  defaults: DishFormInput;
  /** The photo saved on the dish (null when adding): never removed from the form. */
  savedImage: string | null;
  categories: DishFormCategory[];
  /** Active GST rates. */
  gstRates: Array<{ rate: number; label: string }>;
  /** The dish carries a GST rate that is no longer in use. */
  retiredRate: string | null;
  stations: Array<{ id: string; name: string; is_active: boolean }>;
  groups: DishFormGroup[];
  /** products.manage: may save the dish. */
  canManage: boolean;
  /** menu.manage: may change which add-on groups the dish has. */
  canManageAddOns: boolean;
  /** False for composition / unregistered businesses: bills carry no tax. */
  chargeTax: boolean;
  /** Editing a product that is not on the menu yet: saving adds it. */
  joiningMenu?: boolean;
}

const FOOD_HINT: Record<FoodType, string> = {
  veg: "No meat, fish or egg",
  non_veg: "Meat, chicken or fish",
  egg: "Veg with egg",
};

function Section({ title, description, children }: { title: string; description?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border bg-card p-4 sm:p-5">
      <h2 className="text-sm font-semibold">{title}</h2>
      {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
      <div className="mt-4 grid gap-4 sm:grid-cols-2">{children}</div>
    </section>
  );
}

function ToggleRow({
  id,
  label,
  hint,
  checked,
  onChange,
  disabled,
}: {
  id: string;
  label: string;
  hint?: string;
  checked: boolean;
  onChange: (next: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <div className="flex min-h-11 items-start justify-between gap-3 sm:col-span-2">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
        {hint ? <span className="block text-xs font-normal text-muted-foreground">{hint}</span> : null}
      </label>
      <Switch id={id} checked={checked} onCheckedChange={onChange} disabled={disabled} className="mt-0.5" />
    </div>
  );
}

/** "Guest pays ₹120, of which GST ₹5.71", from the same engine as the bill. */
function PriceHint({ control, chargeTax }: { control: Control<DishFormInput>; chargeTax: boolean }) {
  const [price, includesTax, gstRate] = useWatch({ control, name: ["price", "price_includes_tax", "gst_rate"] });
  const paise = rupeesToPaise(typeof price === "number" ? price : (price ?? ""));
  if (paise === null || paise <= 0) return null;
  let text: string;
  try {
    const totals = computeInvoice({
      lines: [
        {
          quantity: 1,
          unitPricePaise: paise,
          priceIncludesTax: !!includesTax,
          gstRate: String(gstRate ?? "").trim() === "" ? 0 : gstRate,
          cessRate: 0,
        },
      ],
      chargeTax,
      isInterState: false,
      roundOff: false,
    });
    const gst = totals.cgstPaise + totals.sgstPaise + totals.igstPaise;
    text = chargeTax
      ? `Guest pays ${formatINR(totals.totalPaise)}, of which GST ${formatINR(gst)}.`
      : `Guest pays ${formatINR(totals.totalPaise)}. No tax is added on bills.`;
  } catch {
    return null;
  }
  return (
    <p className="rounded-lg bg-muted px-3 py-2 text-sm sm:col-span-2" aria-live="polite">
      {text}
    </p>
  );
}

function DescriptionCount({ control }: { control: Control<DishFormInput> }) {
  const value = useWatch({ control, name: "description" });
  return <span className="tabular">{(value ?? "").length}/300</span>;
}

export function DishForm({
  dishId,
  businessId,
  defaults,
  savedImage,
  categories: initialCategories,
  gstRates,
  retiredRate,
  stations,
  groups,
  canManage,
  canManageAddOns,
  chargeTax,
  joiningMenu = false,
}: DishFormProps) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [categories, setCategories] = useState(initialCategories);
  const [categoryDialog, setCategoryDialog] = useState(false);
  const [photoBusy, setPhotoBusy] = useState(false);
  const isNew = dishId === null;

  const form = useForm<DishFormInput>({
    // raw: the Server Action parses the same rupee strings again, so submit them unparsed.
    resolver: zodResolver(dishSchema, undefined, { raw: true }),
    defaultValues: defaults,
  });
  const { errors } = form.formState;
  const sizes = useFieldArray({ control: form.control, name: "sizes" });
  const hasSizes = useWatch({ control: form.control, name: "has_sizes" });
  const currentStation = useWatch({ control: form.control, name: "station_id" });
  const sizesError = errors.sizes?.root?.message ?? errors.sizes?.message;
  const [priceWarning, setPriceWarning] = useState<{ price: string; text: string } | null>(null);

  /** "₹280 → ₹2,80,300" when an existing dish's price changes 3× or more either way. */
  function priceJump(values: DishFormInput): string | null {
    if (isNew || values.has_sizes || defaults.has_sizes) return null;
    const before = rupeesToPaise(typeof defaults.price === "number" ? defaults.price : (defaults.price ?? ""));
    const after = rupeesToPaise(typeof values.price === "number" ? values.price : (values.price ?? ""));
    if (!before || !after || before <= 0 || after <= 0) return null;
    const ratio = after / before;
    return ratio >= 3 || ratio <= 1 / 3 ? `${formatINR(before)} → ${formatINR(after)}` : null;
  }

  function submit(values: DishFormInput) {
    if (photoBusy) {
      toast.info("Wait for the photo to finish uploading");
      return;
    }
    // A price that jumps 3× or more (₹280 typed as ₹2,80,300) is asked about once before it is saved.
    const jump = priceJump(values);
    if (jump && priceWarning?.price !== String(values.price)) {
      setPriceWarning({ price: String(values.price), text: jump });
      return;
    }
    setPriceWarning(null);
    run(() => saveDishAction({ ...values, id: dishId }), {
      onSuccess: (result) => {
        for (const warning of result.warnings) toast.warning(warning);
        toast.success(isNew ? "Dish added" : "Dish saved");
        if (isNew) router.push("/app/menu");
        else router.refresh();
      },
      onError: (_error, fieldErrors) => {
        for (const [name, messages] of Object.entries(fieldErrors ?? {})) {
          if (name === "_form" || name === "sizes" || !messages[0]) continue;
          form.setError(name as FieldPath<DishFormInput>, { message: messages[0] });
        }
      },
    });
  }

  function setHasSizes(next: boolean) {
    form.setValue("has_sizes", next, { shouldDirty: true });
    if (next && sizes.fields.length === 0) {
      // Carry the single price over to the first size, so nothing typed is lost.
      const price = form.getValues("price");
      sizes.replace([
        { id: null, label: "Regular", price: price ?? "" },
        { id: null, label: "Large", price: "" },
      ]);
    }
    if (!next && sizes.fields.length > 0 && !String(form.getValues("price") ?? "").trim()) {
      form.setValue("price", form.getValues("sizes.0.price") ?? "");
    }
    form.clearErrors(["sizes", "price"]);
  }

  function applyPreset(labels: string[]) {
    const current = form.getValues("sizes");
    sizes.replace(labels.map((label, i) => ({ id: current[i]?.id ?? null, label, price: current[i]?.price ?? "" })));
  }

  function remove() {
    if (!dishId) return false;
    return new Promise<boolean>((resolve) => {
      run(() => deleteDishAction({ id: dishId }), {
        success: "Dish deleted",
        onSuccess: () => {
          resolve(true);
          router.push("/app/menu");
        },
        onError: () => resolve(false),
      });
    });
  }

  const stationChoices = stations.filter((s) => s.is_active || s.id === currentStation);

  return (
    <>
      <form noValidate onSubmit={form.handleSubmit(submit)}>
        <fieldset disabled={!canManage} className="grid min-w-0 gap-4">
          {joiningMenu ? (
            <p className="rounded-xl border border-saffron/40 bg-saffron/10 px-4 py-3 text-sm">
              This product is not on the menu yet. Saving puts it on the menu, the order screen and the QR menu.
            </p>
          ) : null}

          <Section title="Dish">
            <Field
              label="Photo"
              error={errors.image_path?.message}
              hint="Optional. A good photo sells: it shows on the QR menu and the order screen."
              className="sm:col-span-2"
            >
              <Controller
                control={form.control}
                name="image_path"
                render={({ field }) => (
                  <ProductPhotoField
                    businessId={businessId}
                    value={field.value || null}
                    savedPath={savedImage}
                    onChange={(path) => field.onChange(path)}
                    onBusyChange={setPhotoBusy}
                    disabled={!canManage}
                  />
                )}
              />
            </Field>

            <Field label="Dish name" htmlFor="dish-name" required error={errors.name?.message} className="sm:col-span-2">
              <Input
                id="dish-name"
                autoFocus={isNew}
                maxLength={120}
                placeholder="e.g. Cold coffee"
                aria-invalid={!!errors.name}
                {...form.register("name")}
              />
            </Field>

            <Field label="Veg or non-veg" required error={errors.food_type?.message} className="sm:col-span-2">
              <Controller
                control={form.control}
                name="food_type"
                render={({ field }) => (
                  <div role="radiogroup" aria-label="Veg or non-veg" className="grid grid-cols-3 gap-2">
                    {FOOD_TYPES.map((type) => {
                      const selected = field.value === type;
                      return (
                        <button
                          key={type}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          disabled={!canManage}
                          onClick={() => field.onChange(type)}
                          className={cn(
                            "flex min-h-12 flex-col items-center justify-center gap-0.5 rounded-lg border px-2 py-2 text-sm outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60",
                            selected ? "border-navy bg-navy/5 font-semibold ring-1 ring-navy" : "bg-background hover:bg-muted",
                          )}
                        >
                          <span className="flex items-center gap-1.5">
                            <VegMark type={type} size="md" /> {FOOD_TYPE[type].label}
                          </span>
                          <span className="hidden text-[11px] font-normal text-muted-foreground sm:block">{FOOD_HINT[type]}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              />
            </Field>

            <Field label="Section" htmlFor="dish-category" error={errors.category_id?.message} hint="Where the dish sits on the menu, like Hot drinks or Burgers.">
              <div className="flex gap-2">
                <NativeSelect id="dish-category" {...form.register("category_id")}>
                  <option value="">No section</option>
                  {categories.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.label}
                    </option>
                  ))}
                </NativeSelect>
                {canManage ? (
                  <Button type="button" variant="outline" onClick={() => setCategoryDialog(true)}>
                    <Plus aria-hidden /> New
                  </Button>
                ) : null}
              </div>
            </Field>

            <Field
              label="Description"
              htmlFor="dish-description"
              error={errors.description?.message}
              hint={<DescriptionCount control={form.control} />}
              className="sm:col-span-2"
            >
              <Textarea
                id="dish-description"
                maxLength={300}
                rows={2}
                placeholder="Optional. One line guests see on the QR menu, e.g. Slow-brewed, served over ice."
                aria-invalid={!!errors.description}
                {...form.register("description")}
              />
            </Field>
          </Section>

          <Section title="Price">
            <ToggleRow
              id="dish-has-sizes"
              label="Comes in sizes"
              hint="Like Regular and Large, or Half and Full. Each size has its own price."
              checked={!!hasSizes}
              onChange={setHasSizes}
              disabled={!canManage}
            />

            {hasSizes ? (
              <div className="grid gap-3 sm:col-span-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-xs text-muted-foreground">Quick fill:</span>
                  {SIZE_PRESETS.map((preset) => (
                    <Button
                      key={preset.label}
                      type="button"
                      variant="outline"
                      size="xs"
                      className="h-9 sm:h-7"
                      onClick={() => applyPreset(preset.sizes)}
                    >
                      {preset.label}
                    </Button>
                  ))}
                </div>
                <ul className="grid gap-2" aria-label="Sizes">
                  {sizes.fields.map((field, i) => {
                    const labelError = errors.sizes?.[i]?.label?.message;
                    const priceError = errors.sizes?.[i]?.price?.message;
                    const last = sizes.fields.length - 1;
                    return (
                      <li key={field.id} className="flex flex-wrap items-start gap-2">
                        <Field error={labelError} className="min-w-0 flex-1 basis-40">
                          <Input
                            aria-label={`Size ${i + 1} name`}
                            maxLength={40}
                            placeholder="Size, e.g. Large"
                            aria-invalid={!!labelError}
                            {...form.register(`sizes.${i}.label`)}
                          />
                        </Field>
                        <Field error={priceError} className="w-32 shrink-0">
                          <MoneyInput aria-label={`Size ${i + 1} price`} placeholder="Price" aria-invalid={!!priceError} {...form.register(`sizes.${i}.price`)} />
                        </Field>
                        <div className="flex shrink-0 items-center">
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-10"
                            disabled={i === 0}
                            aria-label={`Move size ${i + 1} up`}
                            onClick={() => sizes.move(i, i - 1)}
                          >
                            <ArrowUp />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-10"
                            disabled={i === last}
                            aria-label={`Move size ${i + 1} down`}
                            onClick={() => sizes.move(i, i + 1)}
                          >
                            <ArrowDown />
                          </Button>
                          <Button
                            type="button"
                            variant="ghost"
                            size="icon"
                            className="size-10"
                            aria-label={`Remove size ${i + 1}`}
                            onClick={() => sizes.remove(i)}
                          >
                            <X />
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {sizesError ? (
                  <p className="text-xs text-destructive" role="alert">
                    {sizesError}
                  </p>
                ) : null}
                <div>
                  <Button
                    type="button"
                    variant="outline"
                    disabled={sizes.fields.length >= MAX_SIZES}
                    onClick={() => sizes.append({ id: null, label: "", price: "" })}
                  >
                    <Plus aria-hidden /> Add size
                  </Button>
                </div>
                {!isNew ? (
                  <p className="text-xs text-muted-foreground">
                    Removing a size that is on old orders or bills switches it off instead of deleting it, so your reports stay right.
                  </p>
                ) : null}
              </div>
            ) : (
              <Field label="Price" htmlFor="dish-price" required error={errors.price?.message}>
                <MoneyInput id="dish-price" placeholder="0" aria-invalid={!!errors.price} {...form.register("price")} />
              </Field>
            )}

            <Controller
              control={form.control}
              name="price_includes_tax"
              render={({ field }) => (
                <ToggleRow
                  id="dish-price-includes-tax"
                  label="Price includes GST"
                  hint="On: the menu price already has GST in it, as most restaurants print. Off: GST is added on the bill."
                  checked={!!field.value}
                  onChange={field.onChange}
                  disabled={!canManage}
                />
              )}
            />
            {!hasSizes ? <PriceHint control={form.control} chargeTax={chargeTax} /> : null}
          </Section>

          <Section title="Kitchen and add-ons">
            <Field
              label="Kitchen station"
              htmlFor="dish-station"
              error={errors.station_id?.message}
              hint={
                stations.length === 0 ? (
                  <>
                    No stations yet.{" "}
                    <Link href="/app/menu/stations" className="underline underline-offset-2">
                      Add stations
                    </Link>{" "}
                    like Coffee bar or Grill so each sees only its own items.
                  </>
                ) : (
                  "The kitchen screen of this station shows the dish. With no station, it shows on every screen."
                )
              }
            >
              <NativeSelect id="dish-station" {...form.register("station_id")}>
                <option value="">No station</option>
                {stationChoices.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                    {s.is_active ? "" : " (switched off)"}
                  </option>
                ))}
              </NativeSelect>
            </Field>

            <div className="grid gap-2 sm:col-span-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <p className="text-sm font-medium">Add-ons</p>
                <Link href="/app/menu/modifiers" className="text-sm text-primary underline-offset-4 hover:underline">
                  Manage add-ons
                </Link>
              </div>
              {groups.length === 0 ? (
                <p className="text-xs text-muted-foreground">
                  No add-on groups yet. Make groups like Milk (Oat, Almond) or Extras (Extra shot) on the add-ons page, then pick them here.
                </p>
              ) : (
                <Controller
                  control={form.control}
                  name="modifier_group_ids"
                  render={({ field }) => {
                    const chosen = new Set(field.value ?? []);
                    const toggle = (id: string, on: boolean) => {
                      const next = new Set(chosen);
                      if (on) next.add(id);
                      else next.delete(id);
                      // Keep the add-on page's order.
                      field.onChange(groups.filter((g) => next.has(g.id)).map((g) => g.id));
                    };
                    return (
                      <ul className="grid gap-2" aria-label="Add-on groups">
                        {groups
                          .filter((g) => g.is_active || chosen.has(g.id))
                          .map((g) => (
                            <li key={g.id}>
                              <label
                                className={cn(
                                  "flex min-h-11 cursor-pointer items-start gap-3 rounded-lg border px-3 py-2.5 text-sm",
                                  chosen.has(g.id) ? "border-navy/40 bg-navy/5" : "bg-background",
                                  (!canManageAddOns || !canManage) && "cursor-not-allowed opacity-70",
                                )}
                              >
                                <input
                                  type="checkbox"
                                  className="mt-0.5 size-4 accent-[var(--primary)]"
                                  checked={chosen.has(g.id)}
                                  disabled={!canManageAddOns || !canManage}
                                  onChange={(e) => toggle(g.id, e.target.checked)}
                                />
                                <span className="min-w-0 flex-1">
                                  <span className="flex flex-wrap items-center gap-1.5 font-medium">
                                    {g.name}
                                    {g.is_active ? null : <StatusBadge tone="gray" label="Switched off" />}
                                  </span>
                                  <span className="block text-xs text-muted-foreground">
                                    {selectionRule(g.min_select, g.max_select)}
                                    {g.modifiers.length > 0
                                      ? ` · ${g.modifiers
                                          .slice(0, 4)
                                          .map((m) => `${m.name} ${addOnPrice(m.price_paise)}`)
                                          .join(", ")}${g.modifiers.length > 4 ? "…" : ""}`
                                      : " · No add-ons switched on"}
                                  </span>
                                </span>
                              </label>
                            </li>
                          ))}
                      </ul>
                    );
                  }}
                />
              )}
              {groups.length > 0 && !canManageAddOns ? (
                <p className="text-xs text-muted-foreground">Changing add-ons needs permission to manage the menu.</p>
              ) : null}
              {errors.modifier_group_ids?.message ? (
                <p className="text-xs text-destructive" role="alert">
                  {errors.modifier_group_ids.message}
                </p>
              ) : null}
              {hasSizes && groups.length > 0 ? (
                <p className="text-xs text-muted-foreground">Add-ons apply to every size of the dish.</p>
              ) : null}
            </div>
          </Section>

          <Section
            title="Tax"
            description={
              chargeTax
                ? "Restaurant service is usually 5% GST with SAC 996331. Hotels with expensive rooms differ: check with your CA."
                : "Your business does not charge GST on bills right now. The rate and SAC are kept ready in case you register later."
            }
          >
            {retiredRate ? (
              <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900 sm:col-span-2" role="alert">
                <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                <span>
                  This dish is on {retiredRate}, a GST rate that is no longer in use. Pick the current rate below before you save.
                </span>
              </p>
            ) : null}
            <Field label="GST rate" htmlFor="dish-gst" required error={errors.gst_rate ? (errors.gst_rate.message ?? "Pick a GST rate") : null}>
              <NativeSelect id="dish-gst" aria-invalid={!!errors.gst_rate} {...form.register("gst_rate")}>
                <option value="">Pick a GST rate</option>
                {gstRates.map((r) => (
                  <option key={r.rate} value={String(r.rate)}>
                    {r.label}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field label="HSN / SAC code" htmlFor="dish-hsn" error={errors.hsn_code?.message} hint="996331 is restaurant service. 4, 6 or 8 digits.">
              <Input id="dish-hsn" inputMode="numeric" maxLength={8} className="tabular" aria-invalid={!!errors.hsn_code} {...form.register("hsn_code")} />
            </Field>
          </Section>

          <Section title="Status">
            <Controller
              control={form.control}
              name="is_active"
              render={({ field }) => (
                <ToggleRow
                  id="dish-active"
                  label="On the menu"
                  hint="Off: hidden from the order screen, the QR menu and billing. Old orders and bills keep it."
                  checked={!!field.value}
                  onChange={field.onChange}
                  disabled={!canManage}
                />
              )}
            />
            <Controller
              control={form.control}
              name="track_inventory"
              render={({ field }) => (
                <ToggleRow
                  id="dish-track-stock"
                  label="Track stock"
                  hint={
                    hasSizes
                      ? "Only for things you count, like bottled drinks. Each size is counted on its own."
                      : "Only for things you count, like bottled drinks or packed snacks. Made-to-order dishes don't need it."
                  }
                  checked={!!field.value}
                  onChange={field.onChange}
                  disabled={!canManage}
                />
              )}
            />
          </Section>
        </fieldset>

        {canManage && priceWarning ? (
          <p className="mt-5 flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-900" role="alert">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>
              Check the price: <strong className="tabular">{priceWarning.text}</strong>. New orders and bills use it straight away. Tap Save again to keep it.
            </span>
          </p>
        ) : null}
        {canManage ? (
          <div className="mt-5 flex flex-wrap items-center gap-2">
            <SubmitButton variant="brand" size="lg" pending={pending} pendingText="Saving…" disabled={photoBusy}>
              {isNew ? "Add dish" : priceWarning ? "Save this price" : "Save changes"}
            </SubmitButton>
            <Button type="button" variant="ghost" size="lg" asChild>
              <Link href="/app/menu">Cancel</Link>
            </Button>
            {!isNew ? (
              <ConfirmDialog
                trigger={
                  <Button type="button" variant="destructive" size="lg" className="ml-auto" disabled={pending}>
                    <Trash2 aria-hidden /> Delete
                  </Button>
                }
                title="Delete this dish?"
                description='The dish and its sizes are removed for good. A dish that is on old orders or bills cannot be deleted: switch off "On the menu" instead.'
                confirmLabel="Delete dish"
                destructive
                onConfirm={remove}
              />
            ) : null}
          </div>
        ) : null}
      </form>

      {canManage ? (
        <NewCategoryDialog
          open={categoryDialog}
          onOpenChange={setCategoryDialog}
          parents={categories.filter((c) => c.parent_id === null)}
          onCreated={(category) => {
            setCategories((list) => [...list, category]);
            form.setValue("category_id", category.id, { shouldDirty: true });
          }}
        />
      ) : null}
    </>
  );
}

function NewCategoryDialog({
  open,
  onOpenChange,
  parents,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  parents: DishFormCategory[];
  onCreated: (category: DishFormCategory) => void;
}) {
  const { run, pending } = useAction();
  const [name, setName] = useState("");
  const [parentId, setParentId] = useState("");
  const [error, setError] = useState<string | null>(null);

  // Not a <form>: this dialog renders inside the dish form's React tree, and a
  // nested submit event would bubble up and submit the dish as well.
  function create() {
    if (!name.trim()) {
      setError("Section name is required");
      return;
    }
    run(() => createMenuCategoryAction({ name, parent_id: parentId || null }), {
      silentError: true,
      onSuccess: (row) => {
        const parent = parents.find((p) => p.id === row.parent_id);
        onCreated({ id: row.id, label: parent ? `${parent.label} › ${row.name}` : row.name, parent_id: row.parent_id });
        toast.success("Section added");
        setName("");
        setParentId("");
        setError(null);
        onOpenChange(false);
      },
      onError: (message) => setError(message),
    });
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>New menu section</DialogTitle>
          <DialogDescription>Sections group the menu, like Hot drinks, Burgers or Desserts. It goes at the end of the menu.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4">
          <Field label="Section name" htmlFor="new-section-name" required error={error}>
            <Input
              id="new-section-name"
              value={name}
              maxLength={100}
              autoFocus
              placeholder="e.g. Hot drinks"
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  e.stopPropagation();
                  create();
                }
              }}
            />
          </Field>
          {parents.length > 0 ? (
            <Field label="Inside" htmlFor="new-section-parent" hint="Optional. Pick a section to make this a sub-section.">
              <NativeSelect id="new-section-parent" value={parentId} onChange={(e) => setParentId(e.target.value)}>
                <option value="">Top level</option>
                {parents.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </NativeSelect>
            </Field>
          ) : null}
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={pending} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <SubmitButton type="button" pending={pending} onClick={create}>
            Add section
          </SubmitButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
