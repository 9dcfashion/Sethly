"use client";

import { useState } from "react";
import { Boxes, PackageCheck, Sparkles, Zap } from "lucide-react";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { addQuickItemPackAction } from "@/lib/quick-items/actions";
import type { QuickItemPack } from "@/lib/quick-items/packs";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";
import { packProductsSchema, type PackProductsInput } from "@/lib/validation/onboarding";
import { addPackProductsAction } from "../actions";
import type { WizardData } from "../wizard";

export type PackUse = "products" | "buttons";
export interface PackResult {
  use: PackUse;
  names: string[];
  skipped: number;
}

interface Row {
  name: string;
  on: boolean;
  price: string;
  stock: string;
}

const USES: Array<{ value: PackUse; label: string; hint: string; icon: typeof Boxes }> = [
  {
    value: "products",
    label: "Products with stock",
    hint: "Shown in Products and Stock. Give each a price; add how many you have to count stock.",
    icon: Boxes,
  },
  {
    value: "buttons",
    label: "Billing buttons only",
    hint: "Not counted in stock. Tap the button while billing and type the price. Best when every piece is priced differently.",
    icon: Zap,
  },
];

/**
 * Step 7 "What do you sell?": a ready-made set of common items, kept either as
 * products (price each, optional opening stock) or as billing buttons. Says
 * plainly where the items went once they are added.
 */
export function PackPanel({
  pack,
  chargesGst,
  gstRates,
  result,
  onDone,
}: {
  pack: QuickItemPack;
  chargesGst: boolean;
  gstRates: WizardData["gstRates"];
  result: PackResult | undefined;
  onDone: (result: PackResult, products: Array<{ id: string; name: string }>) => void;
}) {
  const [use, setUse] = useState<PackUse>(pack.defaultUse);
  const [rate, setRate] = useState(String(pack.gstRate));
  const [rows, setRows] = useState<Row[]>(() =>
    pack.items.map((i) => ({ name: i.name, on: true, price: "", stock: "" })),
  );
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({});
  const save = useAction();
  const ticked = rows.filter((r) => r.on);
  const includesTax = pack.items[0]?.priceIncludesTax ?? true;
  const label = pack.label.toLowerCase();

  const update = (name: string, patch: Partial<Row>) =>
    setRows((list) => list.map((r) => (r.name === name ? { ...r, ...patch } : r)));
  const tickAll = (on: boolean) => {
    setRows((list) => list.map((r) => ({ ...r, on })));
    setRowErrors({});
  };

  if (result) {
    const products = result.use === "products";
    return (
      <div className="mt-3 rounded-xl border border-emerald-600/30 bg-emerald-600/5 p-4" role="status">
        <p className="flex items-center gap-1.5 font-medium">
          <PackageCheck className="size-4 text-emerald-600" aria-hidden />
          {products
            ? `${result.names.length} ${result.names.length === 1 ? "product" : "products"} added to Products and Stock`
            : `${result.names.length} billing buttons added`}
        </p>
        {/* Products are listed under the form below; buttons are listed only here. */}
        {!products && result.names.length ? (
          <p className="text-muted-foreground mt-1 text-sm">{result.names.join(" · ")}</p>
        ) : null}
        <p className="text-muted-foreground mt-2 text-xs">
          {products
            ? "Change a price or the stock any time under Products."
            : "Find them on the New bill screen and under Settings → Quick items. They are not counted in Stock."}
          {result.skipped ? ` ${result.skipped} ${result.skipped === 1 ? "was" : "were"} already there.` : ""}
        </p>
      </div>
    );
  }

  function addProducts() {
    const errors: Record<string, string> = {};
    for (const r of ticked) if (!r.price.trim()) errors[r.name] = "Add a price, or untick it";
    const payload: PackProductsInput = {
      pack: pack.key,
      gst_rate: chargesGst ? Number(rate) : undefined,
      items: ticked.map((r) => ({ name: r.name, sale_price: r.price, opening_stock: r.stock })),
    };
    const parsed = packProductsSchema.safeParse(payload);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        const [, index, field] = issue.path;
        const name = typeof index === "number" ? ticked[index]?.name : undefined;
        if (name && !errors[name]) {
          errors[name] = field === "opening_stock" ? "Stock must be a number" : issue.message;
        }
      }
    }
    setRowErrors(errors);
    if (Object.keys(errors).length || !parsed.success) return;
    save.run(() => addPackProductsAction(payload), {
      success: (r) =>
        r.added.length ? `Added ${r.added.length} products` : "These are already in your products",
      onSuccess: (r) =>
        onDone({ use: "products", names: r.added.map((p) => p.name), skipped: r.skipped }, r.added),
    });
  }

  function addButtons() {
    save.run(
      () => addQuickItemPackAction({ pack: pack.key, gst_rate: chargesGst ? Number(rate) : undefined }),
      {
        success: (r) => (r.added ? `Added ${r.added} billing buttons` : "Already added"),
        onSuccess: (r) =>
          onDone(
            {
              use: "buttons",
              names: pack.items.map((i) => i.name),
              skipped: pack.items.length - r.added,
            },
            [],
          ),
      },
    );
  }

  return (
    <div className="border-primary/30 bg-primary/5 mt-3 rounded-xl border p-4">
      <p className="flex items-center gap-1.5 font-medium">
        <Sparkles className="text-primary size-4" aria-hidden /> Start with common {label} items
      </p>

      <fieldset className="mt-3">
        <legend className="mb-1.5 text-sm">How should Sethly keep them?</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {USES.map((u) => (
            <label
              key={u.value}
              className="bg-card has-checked:border-primary has-checked:bg-primary/5 flex cursor-pointer gap-2.5 rounded-xl border p-3 text-sm transition-colors"
            >
              <input
                type="radio"
                name={`pack-use-${pack.key}`}
                value={u.value}
                checked={use === u.value}
                onChange={() => setUse(u.value)}
                className="accent-primary mt-0.5"
              />
              <span>
                <span className="flex items-center gap-1.5 font-medium">
                  <u.icon className="text-primary size-4" aria-hidden /> {u.label}
                </span>
                <span className="text-muted-foreground mt-0.5 block text-xs">{u.hint}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>

      {chargesGst ? (
        <div className="mt-3">
          <Field label="GST rate for these items" htmlFor="pack_rate" className="max-w-56">
            <NativeSelect id="pack_rate" value={rate} onChange={(e) => setRate(e.target.value)}>
              {gstRates.map((r) => (
                <option key={r.id} value={String(r.rate)}>
                  {r.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          {pack.rateNote ? <p className="text-muted-foreground mt-1 text-xs">{pack.rateNote}</p> : null}
        </div>
      ) : null}

      {use === "products" ? (
        <div className="mt-3">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="text-muted-foreground">
              {ticked.length} of {rows.length} ticked
            </span>
            <span className="flex gap-1">
              <Button type="button" variant="ghost" size="sm" onClick={() => tickAll(true)}>
                Tick all
              </Button>
              <Button type="button" variant="ghost" size="sm" onClick={() => tickAll(false)}>
                Untick all
              </Button>
            </span>
          </div>
          <div className="bg-card mt-1 max-h-[22rem] overflow-y-auto rounded-lg border">
            <div className="text-muted-foreground bg-card sticky top-0 z-10 grid grid-cols-[1fr_7rem_5.5rem] gap-2 border-b px-3 py-2 text-xs font-medium">
              <span>Item</span>
              <span>Price{chargesGst ? (includesTax ? " (incl. GST)" : " (before GST)") : ""}</span>
              <span>In stock now</span>
            </div>
            <ul>
              {rows.map((r) => (
                <li key={r.name} className={cn("border-b px-3 py-2 last:border-0", !r.on && "opacity-60")}>
                  <div className="grid grid-cols-[1fr_7rem_5.5rem] items-center gap-2">
                    <label className="flex min-w-0 items-center gap-2 text-sm">
                      <input
                        type="checkbox"
                        checked={r.on}
                        onChange={(e) => {
                          update(r.name, { on: e.target.checked });
                          setRowErrors((errs) => {
                            const next = { ...errs };
                            delete next[r.name];
                            return next;
                          });
                        }}
                        className="accent-primary size-4 shrink-0"
                      />
                      <span className="truncate">{r.name}</span>
                    </label>
                    <MoneyInput
                      aria-label={`${r.name} price`}
                      value={r.price}
                      disabled={!r.on}
                      aria-invalid={!!rowErrors[r.name]}
                      onChange={(e) => update(r.name, { price: e.target.value })}
                      className="h-9"
                    />
                    <Input
                      aria-label={`${r.name} stock`}
                      inputMode="decimal"
                      placeholder="0"
                      value={r.stock}
                      disabled={!r.on}
                      onChange={(e) => update(r.name, { stock: e.target.value })}
                      className="tabular h-9"
                    />
                  </div>
                  {rowErrors[r.name] ? (
                    <p className="text-destructive mt-1 text-xs">{rowErrors[r.name]}</p>
                  ) : null}
                </li>
              ))}
            </ul>
          </div>
          <div className="mt-3 flex flex-wrap items-center gap-3">
            <SubmitButton
              type="button"
              variant="outline"
              pending={save.pending}
              disabled={!ticked.length}
              onClick={addProducts}
            >
              Add {ticked.length} {ticked.length === 1 ? "product" : "products"}
            </SubmitButton>
            <span className="text-muted-foreground text-xs">
              Leave stock empty if you do not count it. Everything can be edited later.
            </span>
          </div>
        </div>
      ) : (
        <div className="mt-3">
          <p className="text-muted-foreground text-sm">
            {pack.items
              .slice(0, 8)
              .map((i) => i.name)
              .join(", ")}
            {pack.items.length > 8 ? ` and ${pack.items.length - 8} more` : ""}.
          </p>
          <SubmitButton
            type="button"
            variant="outline"
            className="mt-3"
            pending={save.pending}
            onClick={addButtons}
          >
            Add {pack.items.length} billing buttons
          </SubmitButton>
        </div>
      )}
    </div>
  );
}
