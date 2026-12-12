"use client";

import { useState } from "react";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { zodResolver } from "@hookform/resolvers/zod";
import { PackageCheck, Sparkles } from "lucide-react";
import { useForm } from "react-hook-form";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { addQuickItemPackAction } from "@/lib/quick-items/actions";
import { QUICK_ITEM_PACKS, findPack } from "@/lib/quick-items/packs";
import { useAction } from "@/lib/use-action";
import { quickProductSchema, type QuickProductInput } from "@/lib/validation/onboarding";
import { finishOnboardingAction, quickAddProductAction } from "../actions";
import type { WizardData } from "../wizard";
import { StepFooter, applyFieldErrors } from "./shared";

const OTHER = "other";

export function ProductsStep({ data }: { data: WizardData }) {
  const router = useRouter();
  const add = useAction();
  const finish = useAction();
  const [products, setProducts] = useState<Array<{ id: string; name: string }>>(data.products);
  const pack = useAction();
  const [trade, setTrade] = useState<string | null>(null);
  const [packRate, setPackRate] = useState("");
  const [addedPacks, setAddedPacks] = useState<Record<string, number>>({});
  const chosenPack = trade ? findPack(trade) : undefined;
  const [destination, setDestination] = useState("/app");
  const chargesGst = data.business!.gst_scheme === "regular";

  const defaults: QuickProductInput = {
    name: "",
    sale_price: "",
    price_includes_tax: true,
    gst_rate: chargesGst ? "18" : "0",
    unit_code: "PCS",
    hsn_code: "",
    opening_stock: "",
  };
  const form = useForm<QuickProductInput>({
    resolver: zodResolver(quickProductSchema),
    defaultValues: defaults,
  });
  const { errors } = form.formState;

  function done(to: string) {
    setDestination(to);
    finish.run(() => finishOnboardingAction(), {
      success: "Your shop is ready. Let's make your first bill!",
      onSuccess: () => {
        router.replace(to);
        router.refresh();
      },
    });
  }

  return (
    <div>
      <fieldset className="mb-6">
        <legend className="mb-2 text-sm font-medium">What do you sell? (optional)</legend>
        <div className="flex flex-wrap gap-2">
          {[
            ...QUICK_ITEM_PACKS.map((p) => ({ key: p.key, label: p.label })),
            { key: OTHER, label: "Something else" },
          ].map((t) => (
            <button
              key={t.key}
              type="button"
              aria-pressed={trade === t.key}
              onClick={() => {
                setTrade(trade === t.key ? null : t.key);
                const chosen = findPack(t.key);
                setPackRate(chosen ? String(chosen.gstRate) : "");
              }}
              className="bg-card hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary/10 aria-pressed:text-primary rounded-full border px-3.5 py-1.5 text-sm transition-colors aria-pressed:font-medium"
            >
              {t.label}
            </button>
          ))}
        </div>

        {chosenPack ? (
          <div className="border-primary/30 bg-primary/5 mt-3 rounded-xl border p-4">
            <p className="flex items-center gap-1.5 font-medium">
              <Sparkles className="text-primary size-4" aria-hidden /> Quick buttons for{" "}
              {chosenPack.label.toLowerCase()}
            </p>
            {addedPacks[chosenPack.key] ? (
              <p className="text-muted-foreground mt-1 text-sm">
                Done. {addedPacks[chosenPack.key]} buttons are on the billing screen: staff tap one
                and type the price. Change them any time under Settings → Quick items.
              </p>
            ) : (
              <>
                <p className="text-muted-foreground mt-1 text-sm">
                  {chosenPack.items
                    .slice(0, 8)
                    .map((i) => i.name)
                    .join(", ")}
                  {chosenPack.items.length > 8 ? ` and ${chosenPack.items.length - 8} more` : ""}.
                  Staff tap a button and type only the price.
                </p>
                <div className="mt-3 flex flex-wrap items-end gap-3">
                  {chargesGst ? (
                    <Field
                      label="GST rate for these buttons"
                      htmlFor="pack_rate"
                      className="min-w-48"
                    >
                      <NativeSelect
                        id="pack_rate"
                        value={packRate}
                        onChange={(e) => setPackRate(e.target.value)}
                      >
                        {data.gstRates.map((r) => (
                          <option key={r.id} value={String(r.rate)}>
                            {r.label}
                          </option>
                        ))}
                      </NativeSelect>
                    </Field>
                  ) : null}
                  <SubmitButton
                    type="button"
                    variant="outline"
                    pending={pack.pending}
                    onClick={() =>
                      pack.run(
                        () =>
                          addQuickItemPackAction({
                            pack: chosenPack.key,
                            gst_rate: chargesGst ? Number(packRate) : undefined,
                          }),
                        {
                          success: (r) =>
                            r.added ? `Added ${r.added} quick buttons` : "Already added",
                          onSuccess: (r) =>
                            setAddedPacks((m) => ({
                              ...m,
                              [chosenPack.key]: r.added || chosenPack.items.length,
                            })),
                        },
                      )
                    }
                  >
                    Add {chosenPack.items.length} buttons
                  </SubmitButton>
                </div>
                {chargesGst && chosenPack.rateNote ? (
                  <p className="text-muted-foreground mt-2 text-xs">{chosenPack.rateNote}</p>
                ) : null}
              </>
            )}
          </div>
        ) : null}
      </fieldset>

      <form
        noValidate
        className="grid items-start gap-4 sm:grid-cols-6"
        onSubmit={form.handleSubmit((values) =>
          add.run(() => quickAddProductAction(values), {
            success: (p) => `Added ${p.name}`,
            onSuccess: (p) => {
              setProducts((list) => [...list, p]);
              form.reset({
                ...defaults,
                gst_rate: values.gst_rate,
                unit_code: values.unit_code,
                price_includes_tax: values.price_includes_tax,
              });
              form.setFocus("name");
            },
            onError: (_e, fieldErrors) => applyFieldErrors(form.setError, fieldErrors),
          }),
        )}
      >
        <Field
          label="Product name"
          htmlFor="name"
          required
          error={errors.name?.message}
          className="sm:col-span-3"
        >
          <Input
            id="name"
            placeholder={`e.g. ${chosenPack?.exampleProduct ?? "Product name"}`}
            {...form.register("name")}
          />
        </Field>
        <Field
          label="Selling price"
          htmlFor="sale_price"
          required
          error={errors.sale_price?.message}
          className="sm:col-span-2"
        >
          <MoneyInput id="sale_price" {...form.register("sale_price")} />
        </Field>
        <Field label="Unit" htmlFor="unit_code" error={errors.unit_code?.message}>
          <NativeSelect id="unit_code" {...form.register("unit_code")}>
            {data.units.map((u) => (
              <option key={u.code} value={u.code}>
                {u.code}
              </option>
            ))}
          </NativeSelect>
        </Field>
        {chargesGst ? (
          <>
            <Field
              label="GST rate"
              htmlFor="gst_rate"
              error={errors.gst_rate?.message}
              className="sm:col-span-2"
            >
              <NativeSelect id="gst_rate" {...form.register("gst_rate")}>
                {data.gstRates.map((r) => (
                  <option key={r.id} value={String(r.rate)}>
                    {r.label}
                  </option>
                ))}
              </NativeSelect>
            </Field>
            <Field
              label="HSN code"
              htmlFor="hsn_code"
              error={errors.hsn_code?.message}
              className="sm:col-span-2"
              hint="4, 6 or 8 digits"
            >
              <Input
                id="hsn_code"
                inputMode="numeric"
                maxLength={8}
                className="tabular"
                {...form.register("hsn_code")}
              />
            </Field>
          </>
        ) : null}
        <Field
          label="Opening stock"
          htmlFor="opening_stock"
          error={errors.opening_stock?.message}
          className="sm:col-span-2"
          hint="Optional"
        >
          <Input
            id="opening_stock"
            inputMode="decimal"
            className="tabular"
            {...form.register("opening_stock")}
          />
        </Field>
        {chargesGst ? (
          <label className="flex items-center gap-2 text-sm sm:col-span-4">
            <input
              type="checkbox"
              className="accent-[var(--primary)]"
              {...form.register("price_includes_tax")}
            />
            Selling price already includes GST (MRP style)
          </label>
        ) : null}
        <div className="sm:col-span-2 sm:text-right">
          <SubmitButton pending={add.pending} variant="outline">
            Add product
          </SubmitButton>
        </div>
      </form>

      {products.length > 0 ? (
        <div className="bg-muted/30 mt-5 rounded-xl border p-3">
          <p className="flex items-center gap-2 text-sm font-medium">
            <PackageCheck className="size-4 text-emerald-600" aria-hidden /> {products.length}{" "}
            product
            {products.length === 1 ? "" : "s"} added
          </p>
          <p className="text-muted-foreground mt-1 text-xs">
            {products.map((p) => p.name).join(" · ")}
          </p>
        </div>
      ) : (
        <p className="text-muted-foreground mt-4 text-xs">
          Add a few products now, import your full list from a CSV file after setup, or skip and do
          it later.
        </p>
      )}

      <form
        onSubmit={(e) => {
          e.preventDefault();
          done("/app");
        }}
      >
        <StepFooter
          step={7}
          pending={finish.pending && destination === "/app"}
          submitLabel={products.length ? "Finish setup" : "Skip and finish"}
          secondary={
            <Button
              type="button"
              variant="outline"
              size="lg"
              disabled={finish.pending}
              onClick={() => done("/app/products/import")}
            >
              Finish and import CSV
            </Button>
          }
        />
      </form>
    </div>
  );
}
