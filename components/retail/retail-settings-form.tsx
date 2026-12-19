"use client";

import { useState } from "react";
import { CheckCircle2, AlertTriangle } from "lucide-react";
import { FormFooter, InfoBox } from "@/components/settings/section";
import { Field, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { formatINR } from "@/lib/money";
import { buildScaleBarcode, ean13CheckDigit, parseScaleBarcode, type ScaleLabel } from "@/lib/retail/scale";
import { saveRetailSettingsAction } from "@/lib/retail/settings-actions";
import type { ScaleSettings } from "@/lib/retail/types";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { SCALE_CODE_DIGITS, SCALE_PREFIXES, SCALE_WEIGHT_DECIMALS } from "@/lib/validation/retail-settings";

const RADIO_CARD =
  "flex cursor-pointer items-start gap-2.5 rounded-xl border bg-background p-3 text-sm transition-colors hover:bg-muted has-[:checked]:border-navy has-[:checked]:bg-navy/5";
const RADIO = "mt-0.5 size-4 shrink-0 accent-[var(--primary)]";

const DECIMAL_LABELS: Record<number, string> = {
  3: "Grams, 3 decimals (0.750 kg)",
  2: "10 grams, 2 decimals (0.75 kg)",
  1: "100 grams, 1 decimal (0.5 kg)",
  0: "Whole kg, no decimals (2 kg)",
};

/** What the example label carries for each weight layout (0.750 kg where it fits). */
const EXAMPLE_WEIGHT: Record<number, number> = { 3: 750, 2: 75, 1: 5, 0: 2 };
const EXAMPLE_PRICE_PAISE = 7500;
const EXAMPLE_ITEM = 123;

function labelText(label: ScaleLabel): string {
  return label.weightKg !== null ? `item ${label.itemCode}, ${label.weightKg} kg` : `item ${label.itemCode}, ${formatINR(label.pricePaise)}`;
}

/** What Sethly reads from a label typed or scanned by the owner, with these settings. */
function checkLabel(raw: string, s: ScaleSettings): { ok: boolean; text: string } | null {
  const code = raw.replace(/\s/g, "");
  if (!code) return null;
  if (!/^\d{13}$/.test(code)) return { ok: false, text: "Type all 13 digits printed under the barcode." };
  const start = code.slice(0, 2);
  if (!(SCALE_PREFIXES as readonly string[]).includes(start)) {
    return { ok: false, text: `It starts with ${start}: that is an ordinary product barcode, not a scale label.` };
  }
  if (!s.prefixes.includes(start)) return { ok: false, text: `Labels starting with ${start} are switched off above.` };
  if (ean13CheckDigit(code.slice(0, 12)) !== Number(code[12])) return { ok: false, text: "The last digit does not match. Check the number." };
  const label = parseScaleBarcode(code, { ...s, enabled: true });
  if (!label) return { ok: false, text: "The item code or the value is 0. Check the item code digits above." };
  return { ok: true, text: labelText(label) };
}

/** Settings → Shop extras: how the counter scale's labels are read. */
export function RetailSettingsForm({ initial }: { initial: ScaleSettings }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [s, setS] = useState<ScaleSettings>(initial);
  const [test, setTest] = useState("");
  const set = (patch: Partial<ScaleSettings>) => setS((prev) => ({ ...prev, ...patch }));
  const weight = s.value === "weight";

  const togglePrefix = (p: string) => {
    if (s.prefixes.includes(p)) {
      // At least one must stay on.
      if (s.prefixes.length > 1) set({ prefixes: s.prefixes.filter((x) => x !== p) });
    } else {
      set({ prefixes: [...s.prefixes, p].sort() });
    }
  };

  // A live example in this layout, read back with the same code the billing screen uses.
  const prefix = s.prefixes.includes("21") ? "21" : (s.prefixes[0] ?? "21");
  const sample = buildScaleBarcode(prefix, EXAMPLE_ITEM, weight ? (EXAMPLE_WEIGHT[s.weightDecimals] ?? 750) : EXAMPLE_PRICE_PAISE, s.codeDigits);
  const sampleLabel = parseScaleBarcode(sample, { ...s, enabled: true });
  const tested = checkLabel(test, s);

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    run(
      () =>
        saveRetailSettingsAction({
          scale_enabled: s.enabled,
          scale_prefixes: s.prefixes,
          scale_code_digits: s.codeDigits,
          scale_value: s.value,
          scale_weight_decimals: s.weightDecimals,
          scale_label_is_net: s.labelIsNet,
        }),
      { success: "Shop extras saved", onSuccess: () => router.refresh() },
    );
  };

  return (
    <form noValidate onSubmit={save}>
      <section aria-labelledby="scale-title" className="rounded-xl border bg-card p-4 sm:p-5">
        <div className="flex items-start justify-between gap-3">
          <label htmlFor="scale_enabled" className="min-w-0">
            <span id="scale-title" className="block text-sm font-semibold">
              Weighing scale labels
            </span>
            <span className="mt-0.5 block text-xs text-muted-foreground">
              Scan the sticker your counter scale prints: Sethly finds the item by its code and bills the weight or price on it.
            </span>
          </label>
          <Switch id="scale_enabled" checked={s.enabled} onCheckedChange={(on) => set({ enabled: on })} className="mt-0.5" />
        </div>

        {s.enabled ? (
          <div className="mt-6 grid gap-6">
            <fieldset>
              <legend className="mb-1 text-sm font-medium">The label starts with</legend>
              <p className="mb-2 text-xs text-muted-foreground">
                Most scales print 21 or 22. Keep them all on if you are not sure. At least one stays on.
              </p>
              <div className="flex flex-wrap gap-2">
                {SCALE_PREFIXES.map((p) => {
                  const on = s.prefixes.includes(p);
                  return (
                    <button
                      key={p}
                      type="button"
                      aria-pressed={on}
                      onClick={() => togglePrefix(p)}
                      className={cn(
                        "inline-flex h-10 min-w-12 items-center justify-center rounded-full border px-3 text-sm font-medium tabular outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50",
                        on ? "border-navy bg-navy text-white" : "bg-card text-muted-foreground hover:bg-muted",
                      )}
                    >
                      {p}
                    </button>
                  );
                })}
              </div>
            </fieldset>

            <fieldset>
              <legend className="mb-1 text-sm font-medium">Item code digits</legend>
              <p className="mb-2 text-xs text-muted-foreground">How many digits come after the first two for the item code (see the example below).</p>
              <div className="grid grid-cols-3 gap-2 sm:max-w-sm">
                {SCALE_CODE_DIGITS.map((d) => (
                  <label key={d} className={RADIO_CARD}>
                    <input
                      type="radio"
                      name="scale_code_digits"
                      className={RADIO}
                      checked={s.codeDigits === d}
                      onChange={() => set({ codeDigits: d })}
                    />
                    <span className="font-medium">{d}</span>
                  </label>
                ))}
              </div>
            </fieldset>

            <fieldset>
              <legend className="mb-2 text-sm font-medium">The label holds</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <label className={RADIO_CARD}>
                  <input type="radio" name="scale_value" className={RADIO} checked={weight} onChange={() => set({ value: "weight" })} />
                  <span>
                    <span className="block font-medium">Weight</span>
                    <span className="block text-xs text-muted-foreground">The bill uses the item&apos;s price per kg from Products.</span>
                  </span>
                </label>
                <label className={RADIO_CARD}>
                  <input type="radio" name="scale_value" className={RADIO} checked={!weight} onChange={() => set({ value: "price" })} />
                  <span>
                    <span className="block font-medium">Price</span>
                    <span className="block text-xs text-muted-foreground">The amount to charge. Sethly works out the weight from the item&apos;s price.</span>
                  </span>
                </label>
              </div>
            </fieldset>

            {weight ? (
              <>
                <Field label="Weight on the label is in" htmlFor="scale_weight_decimals" className="sm:max-w-sm">
                  <NativeSelect
                    id="scale_weight_decimals"
                    value={String(s.weightDecimals)}
                    onChange={(e) => set({ weightDecimals: Number(e.target.value) })}
                  >
                    {SCALE_WEIGHT_DECIMALS.map((d) => (
                      <option key={d} value={String(d)}>
                        {DECIMAL_LABELS[d]}
                      </option>
                    ))}
                  </NativeSelect>
                </Field>
                <div className="flex items-start justify-between gap-3">
                  <label htmlFor="scale_label_is_net" className="text-sm">
                    The scale already takes off the box
                    <span className="block text-xs text-muted-foreground">
                      {s.labelIsNet
                        ? "On: the weight on the label is the item only."
                        : "Off: Sethly takes off the container weight set on the item in Products."}
                    </span>
                  </label>
                  <Switch
                    id="scale_label_is_net"
                    checked={s.labelIsNet}
                    onCheckedChange={(on) => set({ labelIsNet: on })}
                    className="mt-0.5"
                  />
                </div>
              </>
            ) : null}

            <div className="rounded-lg border bg-muted/30 p-3" aria-live="polite">
              <p className="text-xs font-medium text-muted-foreground">Example label</p>
              <p className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1">
                <span className="font-mono text-base tracking-wide break-all">
                  <span className="text-sky-700">{sample.slice(0, 2)}</span>
                  <span className="text-emerald-700">{sample.slice(2, 2 + s.codeDigits)}</span>
                  <span className="text-amber-700">{sample.slice(2 + s.codeDigits, 12)}</span>
                  <span className="text-muted-foreground">{sample.slice(12)}</span>
                </span>
                <span className="text-sm">→ {sampleLabel ? labelText(sampleLabel) : "not readable"}</span>
              </p>
              <p className="mt-1.5 flex flex-wrap gap-x-3 gap-y-0.5 text-xs text-muted-foreground">
                <span>
                  <span className="text-sky-700">■</span> starts with
                </span>
                <span>
                  <span className="text-emerald-700">■</span> item code
                </span>
                <span>
                  <span className="text-amber-700">■</span> {weight ? "weight" : "price in paise"}
                </span>
                <span>■ check digit</span>
              </p>
            </div>

            <Field
              label="Check one of your labels"
              htmlFor="scale_test"
              hint="Type the 13 digits under a barcode your scale printed, or scan it here."
              className="sm:max-w-sm"
            >
              <Input
                id="scale_test"
                inputMode="numeric"
                autoComplete="off"
                maxLength={20}
                className="tabular"
                placeholder={sample}
                value={test}
                onChange={(e) => setTest(e.target.value)}
                onKeyDown={(e) => {
                  // Scanners press Enter after the code: check it, do not save.
                  if (e.key === "Enter") e.preventDefault();
                }}
              />
              {tested ? (
                <p
                  role="status"
                  className={cn("flex items-start gap-1.5 text-sm", tested.ok ? "text-success" : "text-destructive")}
                >
                  {tested.ok ? (
                    <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />
                  ) : (
                    <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
                  )}
                  <span>
                    {tested.ok ? `Reads as ${tested.text}.` : tested.text}
                    {tested.ok && weight && !s.labelIsNet ? " The item's container weight is then taken off." : ""}
                  </span>
                </p>
              ) : null}
            </Field>
          </div>
        ) : null}
      </section>

      <InfoBox className="mt-5" title="How it works">
        <ol>
          <li>On the scale, give each loose item an item code (PLU), e.g. 123 for kaju katli.</li>
          <li>
            In Sethly, open the item in Products (sold in kg or grams) and type the same number in Scale item code. Add the container weight
            there too.
          </li>
          <li>At billing, scan the scale&apos;s sticker: the item and its weight go on the bill.</li>
        </ol>
        <p className="mt-2">
          Also set on each product: the clothing or footwear ₹2,500 rule (under Tax) and box or pack sizes (below the product details).
        </p>
      </InfoBox>

      <FormFooter>
        <SubmitButton pending={pending} size="lg" className="w-full sm:w-auto">
          Save
        </SubmitButton>
      </FormFooter>
    </form>
  );
}
