"use client";

import { useMemo, useState } from "react";
import Link from "next/link";
import { BadgeIndianRupee, Gift, Layers, Percent, ShoppingBasket, X, type LucideIcon } from "lucide-react";
import { toast } from "sonner";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { rupeesToPaise } from "@/lib/money";
import { saveOfferAction } from "@/lib/retail/offer-actions";
import {
  comboTotals,
  offerSentence,
  offerWhen,
  rupeesShort,
  suggestName,
  type OfferLookup,
} from "@/lib/retail/offer-describe";
import type { Offer, OfferKind } from "@/lib/retail/types";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import {
  billOffOf,
  offerFieldErrors,
  offerPayload,
  offerSchema,
  type BillOff,
  type OfferFormValues,
} from "@/lib/validation/offers";
import {
  Choice,
  ItemSearch,
  ScopePicker,
  Stepper,
  type OfferCategoryOption,
  type OfferProductOption,
} from "./offer-pickers";

export type { OfferCategoryOption, OfferProductOption };

export interface OfferFormProps {
  /** Null when creating. */
  offerId: string | null;
  defaults: OfferFormValues;
  products: OfferProductOption[];
  categories: OfferCategoryOption[];
  /** Outlets to choose from (the choice is shown only with two or more). */
  outlets: Array<{ id: string; name: string }>;
  vendors: Array<{ id: string; name: string }>;
  /** IST date, YYYY-MM-DD. */
  today: string;
  canManage: boolean;
}

const KIND_CARDS: ReadonlyArray<{ kind: OfferKind; title: string; example: string; icon: LucideIcon }> = [
  { kind: "buy_get", title: "Buy X, get Y", example: "Buy 2 Get 1 free", icon: Gift },
  { kind: "combo", title: "Combo at one price", example: "1 Coke + 2 bhujia for ₹249", icon: Layers },
  { kind: "percent", title: "% off", example: "% off items or a category", icon: Percent },
  { kind: "bill_item", title: "Spend and get an item", example: "Spend ₹1,000, get sugar for ₹1", icon: ShoppingBasket },
  { kind: "bill_discount", title: "Spend and save", example: "Spend ₹10,000, get ₹1,000 off", icon: BadgeIndianRupee },
];

/** Form field → the element to focus when it has an error. */
const FOCUS_ID: Record<string, string> = {
  category_ids: "offer-product_ids",
  percent: "offer-percent",
};

function Section({ title, description, children }: { title: string; description?: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border bg-card p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      {description ? <p className="mt-0.5 text-xs text-muted-foreground">{description}</p> : null}
      <div className="mt-4 grid gap-4">{children}</div>
    </section>
  );
}

/** A number box with a suffix ("%"). */
function SuffixInput({ suffix, className, ...props }: React.ComponentProps<"input"> & { suffix: string }) {
  return (
    <div className="relative">
      <Input inputMode="decimal" autoComplete="off" className={cn("tabular pr-8", className)} {...props} />
      <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-sm text-muted-foreground">{suffix}</span>
    </div>
  );
}

const paiseOf = (s: string): number | null => {
  const p = rupeesToPaise(s);
  return p === null || p < 0 ? null : p;
};
const numberOf = (s: string): number | null => {
  const n = Number(s);
  return s.trim() !== "" && Number.isFinite(n) ? n : null;
};

/** The offer as typed so far, in the engine's shape (for the preview and the suggested name). */
function draftOffer(v: OfferFormValues, billOff: BillOff): Offer {
  const billAmount = v.kind === "bill_discount" && billOff === "amount";
  return {
    id: "draft",
    name: v.name,
    kind: v.kind,
    buyQty: numberOf(v.buy_qty),
    getQty: numberOf(v.get_qty),
    getPercent: numberOf(v.get_percent) ?? 100,
    freeItem: v.free_item,
    percent: billAmount ? null : numberOf(v.percent),
    comboItems: v.combo_items.map((c) => ({ productId: c.product_id, quantity: Number(c.quantity) || 0 })),
    comboPricePaise: paiseOf(v.combo_price),
    minBillPaise: paiseOf(v.min_bill),
    rewardProductId: v.reward_product_id || null,
    rewardPricePaise: paiseOf(v.reward_price),
    discountPaise: billAmount ? paiseOf(v.discount) : null,
    productIds: v.product_ids,
    categoryIds: v.category_ids,
    outletIds: v.outlet_ids,
    startsOn: v.starts_on || null,
    endsOn: v.ends_on || null,
    fundedBy: v.funded_by,
    vendorId: v.vendor_id || null,
  };
}

/**
 * One screen for every kind of offer: pick the kind (one tap), fill only what
 * that kind needs (sensible defaults are already in), read the sentence at the
 * bottom, save.
 */
export function OfferForm({ offerId, defaults, products, categories, outlets, vendors, today, canManage }: OfferFormProps) {
  const router = useRouter();
  const { run, pending } = useAction();
  const isNew = offerId === null;
  const [values, setValues] = useState<OfferFormValues>(defaults);
  const [kindChosen, setKindChosen] = useState(!isNew);
  const [pickerOpen, setPickerOpen] = useState(isNew);
  const [billOff, setBillOff] = useState<BillOff>(() => billOffOf(defaults));
  // Buy-get: the extra items are free, or at a % off (the % box stays while it is being retyped).
  const [getMode, setGetMode] = useState<"free" | "percent">(() =>
    defaults.get_percent.trim() !== "" && Number(defaults.get_percent) < 100 ? "percent" : "free",
  );
  // A new offer gets a name made from what it does until the owner types one.
  const [nameTouched, setNameTouched] = useState(!isNew);
  const [errors, setErrors] = useState<Record<string, string>>({});

  const productById = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);
  const lookup = useMemo<OfferLookup>(
    () => ({
      products: new Map(products.map((p) => [p.id, { name: p.name, pricePaise: p.pricePaise }])),
      categories: new Map(categories.map((c) => [c.id, { name: c.name, parentId: c.parentId }])),
    }),
    [products, categories],
  );

  const draft = draftOffer(getMode === "free" ? { ...values, get_percent: "100" } : values, billOff);
  const autoName = suggestName(draft, lookup);
  const shownName = nameTouched ? values.name : autoName;
  const k = values.kind;

  function set<K extends keyof OfferFormValues>(key: K, value: OfferFormValues[K]) {
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => {
      if (!e[key] && !(key === "category_ids" && e.product_ids)) return e;
      const next = { ...e };
      delete next[key];
      if (key === "category_ids" || key === "product_ids") {
        delete next.product_ids;
        delete next.category_ids;
      }
      return next;
    });
  }

  function chooseKind(kind: OfferKind) {
    setValues((v) => ({ ...v, kind }));
    setKindChosen(true);
    setPickerOpen(false);
    setErrors({});
  }

  function showErrors(next: Record<string, string>) {
    setErrors(next);
    const first = Object.keys(next)[0];
    if (!first) return;
    const el = document.getElementById(FOCUS_ID[first] ?? `offer-${first}`);
    if (el) {
      el.focus({ preventScroll: true });
      el.scrollIntoView({ block: "center", behavior: "smooth" });
    }
  }

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!kindChosen) {
      showErrors({ kind: "Pick the kind of offer first" });
      return;
    }
    const name = (nameTouched ? values.name.trim() : "") || autoName;
    // A blank % box in "% off" mode must not quietly turn into "free": "0" is refused with a message.
    const getPercent = getMode === "free" ? "100" : values.get_percent.trim() || "0";
    const payload = offerPayload({ ...values, name, get_percent: getPercent }, billOff, offerId);
    const parsed = offerSchema.safeParse(payload);
    if (!parsed.success) {
      const fieldErrors = offerFieldErrors(parsed.error.issues);
      toast.error(Object.values(fieldErrors)[0] ?? "Please check the offer");
      showErrors(fieldErrors);
      return;
    }
    run(() => saveOfferAction(payload), {
      onSuccess: () => {
        toast.success(isNew ? "Offer added. The till gives it by itself." : "Offer saved");
        router.push("/app/offers");
      },
      onError: (_message, fieldErrors) => {
        const next: Record<string, string> = {};
        for (const [key, messages] of Object.entries(fieldErrors ?? {})) {
          const field = key.split(".")[0];
          if (field !== "_form" && messages[0] && !next[field]) next[field] = messages[0];
        }
        if (Object.keys(next).length) showErrors(next);
      },
    });
  }

  const card = KIND_CARDS.find((c) => c.kind === k) ?? KIND_CARDS[0];
  const comboIds = useMemo(() => new Set(values.combo_items.map((c) => c.product_id)), [values.combo_items]);
  const totals = k === "combo" ? comboTotals(draft, lookup) : null;
  const reward = values.reward_product_id ? productById.get(values.reward_product_id) : undefined;
  const vendorName = vendors.find((v) => v.id === values.vendor_id)?.name;
  const outletNames = outlets.filter((o) => values.outlet_ids.includes(o.id)).map((o) => o.name);

  return (
    <form noValidate onSubmit={submit}>
      <fieldset disabled={!canManage || pending} className="grid min-w-0 gap-4">
        {/* 1. Kind */}
        <section className="rounded-xl border bg-card p-4" aria-labelledby="offer-kind-heading">
          <div className="flex items-center justify-between gap-2">
            <h2 id="offer-kind-heading" className="text-sm font-semibold">
              {pickerOpen ? "What kind of offer?" : "Kind of offer"}
            </h2>
            {!pickerOpen && canManage ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => setPickerOpen(true)}>
                Change
              </Button>
            ) : null}
          </div>
          {pickerOpen ? (
            <div role="group" aria-label="Kind of offer" className="mt-3 grid gap-2 sm:grid-cols-2">
              {KIND_CARDS.map((c) => {
                const selected = kindChosen && c.kind === k;
                const Icon = c.icon;
                return (
                  <button
                    key={c.kind}
                    id={c.kind === "buy_get" ? "offer-kind" : undefined}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => chooseKind(c.kind)}
                    className={cn(
                      "flex min-h-16 items-center gap-3 rounded-xl border p-3 text-left transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                      selected ? "border-navy bg-navy/5 ring-1 ring-navy" : "bg-card hover:bg-muted",
                    )}
                  >
                    <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-saffron/15 text-[#b85f00]">
                      <Icon className="size-5" aria-hidden />
                    </span>
                    <span className="min-w-0">
                      <span className="block text-[15px] font-semibold">{c.title}</span>
                      <span className="block text-sm text-muted-foreground">{c.example}</span>
                    </span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="mt-2 flex items-center gap-3">
              <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-saffron/15 text-[#b85f00]">
                <card.icon className="size-5" aria-hidden />
              </span>
              <span className="min-w-0">
                <span className="block text-[15px] font-semibold">{card.title}</span>
                <span className="block text-sm text-muted-foreground">{card.example}</span>
              </span>
            </div>
          )}
          {errors.kind ? (
            <p className="mt-2 text-xs text-destructive" role="alert">
              {errors.kind}
            </p>
          ) : null}
        </section>

        {kindChosen ? (
          <>
            {/* 2. What the customer gets */}
            <Section title="The offer">
              {k === "buy_get" ? (
                <>
                  <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
                    <Field label="Customer buys" htmlFor="offer-buy_qty" error={errors.buy_qty}>
                      <Stepper
                        id="offer-buy_qty"
                        label="Customer buys"
                        value={values.buy_qty}
                        onChange={(v) => set("buy_qty", v)}
                        invalid={!!errors.buy_qty}
                      />
                    </Field>
                    <Field label="Gets" htmlFor="offer-get_qty" error={errors.get_qty}>
                      <Stepper
                        id="offer-get_qty"
                        label="Gets"
                        value={values.get_qty}
                        onChange={(v) => set("get_qty", v)}
                        invalid={!!errors.get_qty}
                      />
                    </Field>
                  </div>
                  <Field label="The extra items are" error={errors.get_percent}>
                    <Choice
                      label="The extra items are"
                      value={getMode}
                      options={[
                        { value: "free", label: "Free" },
                        { value: "percent", label: "At a % off" },
                      ]}
                      onChange={(v) => {
                        setGetMode(v);
                        if (v === "percent" && !(Number(values.get_percent) > 0 && Number(values.get_percent) < 100)) set("get_percent", "50");
                      }}
                    />
                  </Field>
                  {getMode === "percent" ? (
                    <Field label="% off the extra items" htmlFor="offer-get_percent" error={errors.get_percent} className="max-w-48">
                      <SuffixInput
                        id="offer-get_percent"
                        suffix="%"
                        value={values.get_percent}
                        onChange={(e) => set("get_percent", e.target.value)}
                        aria-invalid={!!errors.get_percent}
                      />
                    </Field>
                  ) : null}
                  <Field label="Which ones?">
                    <Choice
                      label="Which items are free"
                      value={values.free_item}
                      options={[
                        { value: "cheapest", label: "The cheapest", hint: "Mix any items below" },
                        { value: "same", label: "More of the same", hint: "Same item only" },
                      ]}
                      onChange={(v) => set("free_item", v)}
                    />
                  </Field>
                  <Field label="On which items?" htmlFor="offer-product_ids" error={errors.product_ids ?? errors.category_ids}>
                    <ScopePicker
                      id="offer-product_ids"
                      productIds={values.product_ids}
                      categoryIds={values.category_ids}
                      products={products}
                      categories={categories}
                      onChange={(next) => {
                        set("product_ids", next.productIds);
                        set("category_ids", next.categoryIds);
                      }}
                      invalid={!!(errors.product_ids ?? errors.category_ids)}
                    />
                  </Field>
                </>
              ) : null}

              {k === "combo" ? (
                <>
                  <Field
                    label="Items in one combo"
                    htmlFor="offer-combo_items"
                    error={errors.combo_items}
                    hint="Search and tap each item. Change the quantity if the combo has more than one."
                  >
                    <ItemSearch
                      id="offer-combo_items"
                      products={products}
                      excludeProductIds={comboIds}
                      onPickProduct={(p) => set("combo_items", [...values.combo_items, { product_id: p.id, quantity: "1" }])}
                      invalid={!!errors.combo_items}
                    />
                  </Field>
                  {values.combo_items.length > 0 ? (
                    <ul className="divide-y rounded-lg border" aria-label="Items in the combo">
                      {values.combo_items.map((item, i) => {
                        const p = productById.get(item.product_id);
                        return (
                          <li key={item.product_id} className="flex flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2">
                            <span className="min-w-0 flex-1">
                              <span className="block truncate text-sm font-medium">{p?.name ?? "Removed item"}</span>
                              <span className="tabular block text-xs text-muted-foreground">
                                {p ? `${rupeesShort(p.pricePaise)} each` : "Take it out and save again"}
                              </span>
                            </span>
                            <Stepper
                              id={`offer-combo-qty-${i}`}
                              label={`Quantity of ${p?.name ?? "item"}`}
                              value={item.quantity}
                              max={999}
                              onChange={(q) =>
                                set(
                                  "combo_items",
                                  values.combo_items.map((c, n) => (n === i ? { ...c, quantity: q } : c)),
                                )
                              }
                            />
                            <button
                              type="button"
                              onClick={() => set("combo_items", values.combo_items.filter((_, n) => n !== i))}
                              aria-label={`Remove ${p?.name ?? "item"}`}
                              className="flex size-10 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
                            >
                              <X className="size-4" aria-hidden />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  ) : null}
                  <Field label="Combo price" htmlFor="offer-combo_price" error={errors.combo_price} className="sm:max-w-64">
                    <MoneyInput
                      id="offer-combo_price"
                      value={values.combo_price}
                      onChange={(e) => set("combo_price", e.target.value)}
                      aria-invalid={!!errors.combo_price}
                    />
                  </Field>
                  {totals && totals.separatePaise > 0 ? (
                    <dl className="grid grid-cols-3 gap-2 rounded-lg bg-muted px-3 py-2 text-sm" aria-live="polite">
                      <div>
                        <dt className="text-xs text-muted-foreground">On their own</dt>
                        <dd className="tabular font-medium">{rupeesShort(totals.separatePaise)}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-muted-foreground">Combo price</dt>
                        <dd className="tabular font-medium">{totals.comboPaise > 0 ? rupeesShort(totals.comboPaise) : "-"}</dd>
                      </div>
                      <div>
                        <dt className="text-xs text-muted-foreground">Customer saves</dt>
                        <dd
                          className={cn(
                            "tabular font-semibold",
                            totals.comboPaise > 0 && totals.savingPaise <= 0 ? "text-destructive" : "text-emerald-700",
                          )}
                        >
                          {totals.comboPaise > 0 ? rupeesShort(Math.max(totals.savingPaise, 0)) : "-"}
                        </dd>
                      </div>
                      {totals.comboPaise > 0 && totals.savingPaise <= 0 ? (
                        <p className="col-span-3 text-xs text-destructive">
                          Set the combo price below {rupeesShort(totals.separatePaise)}, or the customer saves nothing.
                        </p>
                      ) : null}
                    </dl>
                  ) : null}
                </>
              ) : null}

              {k === "percent" ? (
                <>
                  <Field label="% off" htmlFor="offer-percent" error={errors.percent} className="max-w-48">
                    <SuffixInput
                      id="offer-percent"
                      suffix="%"
                      placeholder="10"
                      value={values.percent}
                      onChange={(e) => set("percent", e.target.value)}
                      aria-invalid={!!errors.percent}
                    />
                  </Field>
                  <Field label="On which items?" htmlFor="offer-product_ids" error={errors.product_ids ?? errors.category_ids}>
                    <ScopePicker
                      id="offer-product_ids"
                      productIds={values.product_ids}
                      categoryIds={values.category_ids}
                      products={products}
                      categories={categories}
                      onChange={(next) => {
                        set("product_ids", next.productIds);
                        set("category_ids", next.categoryIds);
                      }}
                      invalid={!!(errors.product_ids ?? errors.category_ids)}
                    />
                  </Field>
                </>
              ) : null}

              {k === "bill_item" ? (
                <>
                  <Field
                    label="When the bill reaches"
                    htmlFor="offer-min_bill"
                    error={errors.min_bill}
                    hint="Counted without the offer item itself."
                    className="sm:max-w-64"
                  >
                    <MoneyInput
                      id="offer-min_bill"
                      placeholder="1000"
                      value={values.min_bill}
                      onChange={(e) => set("min_bill", e.target.value)}
                      aria-invalid={!!errors.min_bill}
                    />
                  </Field>
                  <Field label="The customer gets" htmlFor="offer-reward_product_id" error={errors.reward_product_id}>
                    {values.reward_product_id ? (
                      <div className="flex items-center gap-3 rounded-lg border px-3 py-2">
                        <span className="min-w-0 flex-1">
                          <span className="block truncate text-sm font-medium">{reward?.name ?? "Removed item"}</span>
                          {reward ? (
                            <span className="tabular block text-xs text-muted-foreground">Its own price {rupeesShort(reward.pricePaise)}</span>
                          ) : null}
                        </span>
                        <Button type="button" variant="outline" size="sm" onClick={() => set("reward_product_id", "")}>
                          Change
                        </Button>
                      </div>
                    ) : (
                      <ItemSearch
                        id="offer-reward_product_id"
                        products={products}
                        onPickProduct={(p) => set("reward_product_id", p.id)}
                        placeholder="Search the item (e.g. sugar)"
                        invalid={!!errors.reward_product_id}
                      />
                    )}
                  </Field>
                  <Field
                    label="For only"
                    htmlFor="offer-reward_price"
                    error={errors.reward_price}
                    hint="0 means free."
                    className="sm:max-w-64"
                  >
                    <MoneyInput
                      id="offer-reward_price"
                      placeholder="1"
                      value={values.reward_price}
                      onChange={(e) => set("reward_price", e.target.value)}
                      aria-invalid={!!errors.reward_price}
                    />
                  </Field>
                </>
              ) : null}

              {k === "bill_discount" ? (
                <>
                  <Field label="When the bill reaches" htmlFor="offer-min_bill" error={errors.min_bill} className="sm:max-w-64">
                    <MoneyInput
                      id="offer-min_bill"
                      placeholder="10000"
                      value={values.min_bill}
                      onChange={(e) => set("min_bill", e.target.value)}
                      aria-invalid={!!errors.min_bill}
                    />
                  </Field>
                  <Field label="The customer gets">
                    <Choice
                      label="Discount type"
                      value={billOff}
                      options={[
                        { value: "amount", label: "₹ off" },
                        { value: "percent", label: "% off" },
                      ]}
                      onChange={(v) => {
                        setBillOff(v);
                        setErrors((e) => {
                          const next = { ...e };
                          delete next.discount;
                          delete next.percent;
                          return next;
                        });
                      }}
                    />
                  </Field>
                  {billOff === "amount" ? (
                    <Field label="Amount off" htmlFor="offer-discount" error={errors.discount} className="sm:max-w-64">
                      <MoneyInput
                        id="offer-discount"
                        placeholder="1000"
                        value={values.discount}
                        onChange={(e) => set("discount", e.target.value)}
                        aria-invalid={!!errors.discount}
                      />
                    </Field>
                  ) : (
                    <Field label="% off the bill" htmlFor="offer-percent" error={errors.percent ?? errors.discount} className="max-w-48">
                      <SuffixInput
                        id="offer-percent"
                        suffix="%"
                        placeholder="10"
                        value={values.percent}
                        onChange={(e) => set("percent", e.target.value)}
                        aria-invalid={!!(errors.percent ?? errors.discount)}
                      />
                    </Field>
                  )}
                  <p className="text-xs text-muted-foreground">When a bill qualifies for more than one of these, it gets the biggest.</p>
                </>
              ) : null}
            </Section>

            {/* 3. Name, dates, outlets */}
            <Section title="Name and dates">
              <Field
                label="Offer name"
                htmlFor="offer-name"
                error={errors.name}
                hint={nameTouched ? "Shows on the bill line and in the offer report." : "Filled in from the offer. Type to change it."}
              >
                <Input
                  id="offer-name"
                  value={shownName}
                  maxLength={80}
                  onChange={(e) => {
                    setNameTouched(true);
                    set("name", e.target.value);
                  }}
                  aria-invalid={!!errors.name}
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <Field label="First day" htmlFor="offer-starts_on" error={errors.starts_on}>
                  <Input
                    id="offer-starts_on"
                    type="date"
                    value={values.starts_on}
                    onChange={(e) => set("starts_on", e.target.value)}
                    aria-invalid={!!errors.starts_on}
                  />
                </Field>
                <Field label="Last day" htmlFor="offer-ends_on" error={errors.ends_on} hint={values.ends_on ? undefined : "Blank: no end date"}>
                  <div className="flex gap-1">
                    <Input
                      id="offer-ends_on"
                      type="date"
                      value={values.ends_on}
                      min={values.starts_on || undefined}
                      onChange={(e) => set("ends_on", e.target.value)}
                      aria-invalid={!!errors.ends_on}
                    />
                    {values.ends_on ? (
                      <Button type="button" variant="ghost" size="icon" onClick={() => set("ends_on", "")} aria-label="No end date">
                        <X aria-hidden />
                      </Button>
                    ) : null}
                  </div>
                </Field>
              </div>
              {outlets.length > 1 ? (
                <Field label="Outlets" error={errors.outlet_ids}>
                  <div role="group" aria-label="Outlets" className="flex flex-wrap gap-1.5">
                    <OutletPill selected={values.outlet_ids.length === 0} onClick={() => set("outlet_ids", [])}>
                      All outlets
                    </OutletPill>
                    {outlets.map((o) => {
                      const selected = values.outlet_ids.includes(o.id);
                      return (
                        <OutletPill
                          key={o.id}
                          selected={selected}
                          onClick={() =>
                            set("outlet_ids", selected ? values.outlet_ids.filter((x) => x !== o.id) : [...values.outlet_ids, o.id])
                          }
                        >
                          {o.name}
                        </OutletPill>
                      );
                    })}
                  </div>
                </Field>
              ) : null}
              <div className="flex items-start justify-between gap-3">
                <label htmlFor="offer-is_active" className="text-sm">
                  Offer is on
                  <span className="block text-xs text-muted-foreground">Off: the till does not give it, even on its dates.</span>
                </label>
                <Switch
                  id="offer-is_active"
                  checked={values.is_active}
                  onCheckedChange={(on) => set("is_active", on)}
                  className="mt-0.5"
                />
              </div>
            </Section>

            {/* 4. Who pays */}
            <Section title="Who pays for the discount?">
              <Choice
                label="Who pays for the discount"
                value={values.funded_by}
                options={[
                  { value: "shop", label: "My shop" },
                  { value: "supplier", label: "The supplier", hint: "You claim it back" },
                ]}
                onChange={(v) => set("funded_by", v)}
              />
              {values.funded_by === "supplier" ? (
                vendors.length > 0 ? (
                  <Field
                    label="Supplier"
                    htmlFor="offer-vendor_id"
                    error={errors.vendor_id}
                    hint="The offer report adds up what to claim from them."
                  >
                    <NativeSelect id="offer-vendor_id" value={values.vendor_id} onChange={(e) => set("vendor_id", e.target.value)}>
                      <option value="">Pick the supplier</option>
                      {vendors.map((v) => (
                        <option key={v.id} value={v.id}>
                          {v.name}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                ) : (
                  <p className="text-sm text-muted-foreground">
                    Add the supplier under{" "}
                    <Link href="/app/vendors/new" className="font-medium text-primary underline-offset-4 hover:underline">
                      Vendors
                    </Link>{" "}
                    to see the claim under their name in the offer report.
                  </p>
                )
              ) : null}
            </Section>

            {/* 5. Plain-words preview */}
            <section className="rounded-xl border border-navy/20 bg-navy/5 p-4" aria-live="polite" aria-labelledby="offer-preview-heading">
              <h2 id="offer-preview-heading" className="text-sm font-semibold">
                What customers get
              </h2>
              <p className="mt-1 text-[15px] leading-snug">{offerSentence(draft, lookup)}</p>
              <ul className="mt-2 grid gap-0.5 text-sm text-muted-foreground">
                <li>
                  {offerWhen(draft, today)}
                  {outlets.length > 1 ? ` · ${outletNames.length ? outletNames.join(", ") : "All outlets"}` : ""}
                </li>
                {values.funded_by === "supplier" ? (
                  <li>{vendorName ? `${vendorName} pays for it` : "The supplier pays for it"}: it shows under To claim in the offer report.</li>
                ) : null}
                {!values.is_active ? <li className="font-medium text-foreground">Switched off: the till will not give it.</li> : null}
                {values.ends_on && values.ends_on < today ? (
                  <li className="font-medium text-foreground">The last day has passed: change it to run the offer again.</li>
                ) : null}
              </ul>
            </section>
          </>
        ) : null}
      </fieldset>

      {canManage ? (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <SubmitButton size="lg" pending={pending} pendingText="Saving…" disabled={!kindChosen}>
            {isNew ? "Add offer" : "Save changes"}
          </SubmitButton>
          <Button type="button" variant="ghost" size="lg" asChild>
            <Link href="/app/offers">Cancel</Link>
          </Button>
        </div>
      ) : null}
    </form>
  );
}

function OutletPill({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={selected}
      onClick={onClick}
      className={cn(
        "inline-flex h-10 items-center rounded-full border px-3.5 text-sm font-medium outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50",
        selected ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}
