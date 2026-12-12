"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { Controller, useForm, useWatch } from "react-hook-form";
import { SignatoryTitleField } from "@/components/settings/invoice-prefs-form";
import { Field, NativeSelect } from "@/components/shared/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { financialYear } from "@/lib/dates";
import {
  continueFromLastNumber,
  formatInvoiceNumber,
  formatSeriesNumber,
  validateSeriesPrefix,
} from "@/lib/gst";
import { cn } from "@/lib/utils";
import { useAction } from "@/lib/use-action";
import {
  invoiceSettingsSchema,
  type InvoiceSettingsInput,
  type InvoiceSettingsOutput,
} from "@/lib/validation/onboarding";
import { saveInvoiceSettingsAction } from "../actions";
import type { WizardData } from "../wizard";
import { StepFooter, applyFieldErrors, servesFood, useGoToStep } from "./shared";

/** "B/1312/01" with digit run `index` in bold, for the "which part goes up" choice. */
function highlight(text: string, groups: string[], index: number) {
  const parts: React.ReactNode[] = [];
  let cursor = 0;
  groups.forEach((g, i) => {
    const at = text.indexOf(g, cursor);
    if (at < 0) return;
    parts.push(text.slice(cursor, at));
    parts.push(
      <span
        key={i}
        className={cn(i === index && "bg-saffron/30 text-foreground rounded px-0.5 font-bold")}
      >
        {g}
      </span>,
    );
    cursor = at + g.length;
  });
  parts.push(text.slice(cursor));
  return parts;
}

export function InvoiceStep({ data }: { data: WizardData }) {
  const b = data.business!;
  const goTo = useGoToStep();
  const { run, pending } = useAction();
  const food = servesFood(data);
  const fy = financialYear();
  const saved = data.series;
  // Coming back to this step: show what was chosen, as the last number before the next one.
  let savedLast = "";
  if (saved?.format && saved.nextNumber > 1) {
    try {
      savedLast = formatSeriesNumber(saved.format, saved.prefix, fy, saved.nextNumber - 1);
    } catch {
      savedLast = "";
    }
  }
  const form = useForm<InvoiceSettingsInput, unknown, InvoiceSettingsOutput>({
    resolver: zodResolver(invoiceSettingsSchema),
    defaultValues: {
      numbering: saved?.format ? "continue" : "new",
      prefix: saved && !saved.format ? saved.prefix : "A",
      last_number: savedLast,
      counter: null,
      default_print_format: b.default_print_format,
      round_off_enabled: b.round_off_enabled,
      invoice_terms: b.invoice_terms ?? "",
      invoice_footer:
        b.invoice_footer ??
        (food ? "Thank you for dining with us!" : "Thank you for shopping with us!"),
      signatory_label: b.signatory_label || "Authorised Signatory",
    },
  });
  const { errors } = form.formState;
  const [numbering, prefixRaw, lastNumber, counterRaw] = useWatch({
    control: form.control,
    name: ["numbering", "prefix", "last_number", "counter"],
  });
  const prefix = (prefixRaw ?? "").toUpperCase();
  const counter =
    counterRaw === null || counterRaw === undefined || counterRaw === ""
      ? undefined
      : Number(counterRaw);
  const continued =
    numbering === "continue" && lastNumber ? continueFromLastNumber(lastNumber, fy, counter) : null;

  let sample = "";
  let then = "";
  try {
    if (numbering === "continue" && continued?.ok) {
      sample = formatSeriesNumber(continued.value.format, "", fy, continued.value.nextNumber);
      then = formatSeriesNumber(continued.value.format, "", fy, continued.value.nextNumber + 1);
    } else if (numbering !== "continue" && !validateSeriesPrefix(prefix)) {
      sample = formatInvoiceNumber(prefix, fy, 1);
      then = formatInvoiceNumber(prefix, fy, 2);
    }
  } catch {
    sample = "";
  }

  return (
    <form
      noValidate
      // Send what was typed (the server parses it again); the parsed form is shaped for saving.
      onSubmit={form.handleSubmit(() =>
        run(() => saveInvoiceSettingsAction(form.getValues()), {
          onSuccess: () => goTo(6),
          onError: (_e, fieldErrors) => applyFieldErrors(form.setError, fieldErrors),
        }),
      )}
    >
      <div className="grid gap-5 sm:grid-cols-2">
        <fieldset className="sm:col-span-2">
          <legend className="mb-1.5 text-sm font-medium">Bill numbers</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {(
              [
                {
                  value: "new",
                  label: "Start fresh",
                  hint: "A/2627/00001, A/2627/00002 … restarting every April.",
                },
                {
                  value: "continue",
                  label: "Continue my current numbering",
                  hint: "From your bill book or old software, e.g. B/1312/01 or A657583.",
                },
              ] as const
            ).map((o) => (
              <label
                key={o.value}
                className="bg-card has-checked:border-primary has-checked:bg-primary/5 flex cursor-pointer gap-2.5 rounded-xl border p-3 text-sm transition-colors"
              >
                <input
                  type="radio"
                  value={o.value}
                  className="mt-0.5 accent-[var(--primary)]"
                  {...form.register("numbering")}
                />
                <span>
                  <span className="block font-medium">{o.label}</span>
                  <span className="text-muted-foreground block text-xs">{o.hint}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>

        {numbering === "continue" ? (
          <div className="grid gap-3 sm:col-span-2">
            <Field
              label="Last bill number you issued"
              htmlFor="last_number"
              required
              error={
                errors.last_number?.message ??
                (continued && !continued.ok ? continued.error : undefined)
              }
              hint="Type it exactly as it is printed. Letters, digits, / and - only (GST rule), up to 16 characters."
            >
              <Input
                id="last_number"
                autoComplete="off"
                spellCheck={false}
                placeholder="e.g. B/1312/01 or A657583"
                className="tabular max-w-72 uppercase"
                {...form.register("last_number", {
                  onChange: () => form.setValue("counter", null),
                })}
              />
            </Field>
            {continued?.ok && continued.value.groups.length > 1 ? (
              <div>
                <p className="mb-1.5 text-sm font-medium">Which part goes up with each bill?</p>
                <div className="flex flex-wrap gap-2">
                  {continued.value.groups.map((g, i) =>
                    i === continued.value.yearGroup ? null : (
                      <button
                        key={`${i}-${g}`}
                        type="button"
                        aria-pressed={continued.value.counter === i}
                        onClick={() => form.setValue("counter", i)}
                        className="bg-card tabular hover:bg-muted aria-pressed:border-primary aria-pressed:bg-primary/10 rounded-lg border px-3 py-1.5 text-sm transition-colors aria-pressed:font-semibold"
                      >
                        {highlight(continued.value.last, continued.value.groups, i)}
                      </button>
                    ),
                  )}
                </div>
              </div>
            ) : null}
          </div>
        ) : (
          <Field
            label="Bill number prefix"
            htmlFor="prefix"
            required
            error={errors.prefix?.message}
            hint="Up to 4 letters or digits. Each outlet and billing counter gets its own."
            className="sm:col-span-2"
          >
            <Input
              id="prefix"
              maxLength={4}
              className="tabular max-w-28 uppercase"
              {...form.register("prefix")}
            />
          </Field>
        )}

        <div className="bg-muted/30 rounded-xl border p-3 text-sm sm:col-span-2">
          Your {numbering === "continue" ? "next" : "first"} bill will be numbered{" "}
          <span className="tabular font-semibold">{sample || "—"}</span>
          {sample && then ? <span className="text-muted-foreground">, then {then}</span> : null}
          <span className="text-muted-foreground block text-xs">
            {numbering === "continue"
              ? continued?.ok && continued.value.yearGroup !== null
                ? `${fy} is the financial year: it becomes the next year's on 1 April and the number starts again from 1.`
                : "The number keeps counting up, also after 1 April. Numbers are never reused."
              : "Format: prefix / financial year / running number. Numbers restart every 1 April and are never reused."}
          </span>
        </div>

        <Field
          label="Default print format"
          htmlFor="default_print_format"
          error={errors.default_print_format?.message}
        >
          <NativeSelect id="default_print_format" {...form.register("default_print_format")}>
            <option value="thermal_80">Thermal receipt, 80 mm (3 inch)</option>
            <option value="thermal_58">Thermal receipt, 58 mm (2 inch)</option>
            <option value="a4">A4 invoice</option>
          </NativeSelect>
        </Field>
        <div className="flex items-end">
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 accent-[var(--primary)]"
              {...form.register("round_off_enabled")}
            />
            <span>
              Round off the bill total to the nearest rupee
              <span className="text-muted-foreground block text-xs">
                The difference is shown as “Round off” on the bill.
              </span>
            </span>
          </label>
        </div>

        <Field
          label="Terms and conditions"
          htmlFor="invoice_terms"
          error={errors.invoice_terms?.message}
          className="sm:col-span-2"
          hint="Printed on A4 invoices. One per line."
        >
          <Textarea
            id="invoice_terms"
            rows={3}
            placeholder={
              food
                ? "All prices include GST.\nSubject to local jurisdiction."
                : "Goods once sold will not be taken back.\nSubject to local jurisdiction."
            }
            {...form.register("invoice_terms")}
          />
        </Field>
        <Field
          label="Footer note"
          htmlFor="invoice_footer"
          error={errors.invoice_footer?.message}
          className="sm:col-span-2"
        >
          <Input id="invoice_footer" {...form.register("invoice_footer")} />
        </Field>
        <Controller
          control={form.control}
          name="signatory_label"
          render={({ field, fieldState }) => (
            <SignatoryTitleField
              value={field.value ?? ""}
              onChange={field.onChange}
              onBlur={field.onBlur}
              error={fieldState.error?.message}
            />
          )}
        />
      </div>
      <StepFooter step={5} pending={pending} />
    </form>
  );
}
