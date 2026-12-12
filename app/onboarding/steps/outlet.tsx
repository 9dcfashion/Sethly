"use client";

import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { Armchair, ShoppingBag, Store, UtensilsCrossed, type LucideIcon } from "lucide-react";
import { Controller, useForm, useWatch, type UseFormRegisterReturn } from "react-hook-form";
import { toast } from "sonner";
import { Field } from "@/components/shared/field";
import { PhoneInput } from "@/components/shared/phone-input";
import { StateSelect } from "@/components/shared/state-select";
import { stateName } from "@/lib/gst";
import { formatPhoneForDisplay } from "@/lib/phone";
import { Input } from "@/components/ui/input";
import { useAction } from "@/lib/use-action";
import { MAX_STARTER_TABLES, firstOutletKind, firstOutletSchema, type FirstOutletInput } from "@/lib/validation/onboarding";
import { saveFirstOutletAction } from "../actions";
import type { WizardData } from "../wizard";
import { StepFooter, applyFieldErrors, useGoToStep } from "./shared";

interface Choice<T extends string> {
  value: T;
  label: string;
  hint: string;
  icon: LucideIcon;
}

const KINDS: Choice<"restaurant" | "shop">[] = [
  { value: "restaurant", label: "Yes, a café or restaurant counter", hint: "Orders, kitchen tickets, tables and a QR menu.", icon: UtensilsCrossed },
  { value: "shop", label: "No, a shop counter", hint: "Quick billing at the POS, with stock.", icon: Store },
];

const SERVICE: Choice<"counter" | "table" | "both">[] = [
  { value: "counter", label: "At the counter", hint: "Guests order and pay at the counter and collect with a token number.", icon: ShoppingBag },
  { value: "table", label: "At tables", hint: "Staff take orders at the table. Guests pay at the end.", icon: Armchair },
  { value: "both", label: "Both", hint: "Counter and takeaway, plus table service.", icon: UtensilsCrossed },
];

/** Radio cards that work with register(). */
function ChoiceCards<T extends string>({
  legend,
  choices,
  field,
  columns,
}: {
  legend: string;
  choices: Choice<T>[];
  field: UseFormRegisterReturn;
  columns: 2 | 3;
}) {
  return (
    <fieldset className="sm:col-span-2">
      <legend className="mb-1.5 text-sm font-medium">{legend}</legend>
      <div className={columns === 3 ? "grid gap-2 sm:grid-cols-3" : "grid gap-2 sm:grid-cols-2"}>
        {choices.map((c) => {
          const Icon = c.icon;
          return (
            <label
              key={c.value}
              className="flex min-h-14 cursor-pointer items-start gap-2.5 rounded-xl border bg-card p-3 text-sm transition-colors has-checked:border-primary has-checked:bg-primary/5"
            >
              <input type="radio" value={c.value} className="mt-0.5 accent-[var(--primary)]" {...field} />
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-mint/15 text-[#0b7f76]" aria-hidden>
                <Icon className="size-4" />
              </span>
              <span className="min-w-0">
                <span className="block font-medium">{c.label}</span>
                <span className="block text-xs text-muted-foreground">{c.hint}</span>
              </span>
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function OutletStep({ data }: { data: WizardData }) {
  const b = data.business!;
  const o = data.outlet;
  const goTo = useGoToStep();
  const { run, pending } = useAction();
  const [ownGstin, setOwnGstin] = useState(!!o?.gstin);
  const type = b.business_type;
  // Most businesses have one place: reuse the business address and phone instead of asking again.
  const businessContact = {
    address_line1: b.address_line1 ?? "",
    address_line2: b.address_line2 ?? "",
    city: b.city ?? "",
    pincode: b.pincode ?? "",
    state_code: b.state_code,
    phone: b.phone ?? "",
  };
  const [sameAsBusiness, setSameAsBusiness] = useState(
    !o ||
      (Object.keys(businessContact) as Array<keyof typeof businessContact>).every(
        (k) => (o[k] ?? "") === (businessContact[k] ?? ""),
      ),
  );
  const businessAddress = [b.address_line1, b.address_line2, b.city, b.pincode]
    .filter(Boolean)
    .join(", ");
  // Prefilled from the business address the first time.
  const form = useForm<FirstOutletInput>({
    resolver: zodResolver(firstOutletSchema),
    defaultValues: {
      name: o?.name ?? (type === "restaurant" ? "Main Café" : "Main Shop"),
      address_line1: o?.address_line1 ?? b.address_line1 ?? "",
      address_line2: o?.address_line2 ?? b.address_line2 ?? "",
      city: o?.city ?? b.city ?? "",
      pincode: o?.pincode ?? b.pincode ?? "",
      state_code: o?.state_code ?? b.state_code,
      phone: o?.phone ?? b.phone ?? "",
      gstin: o?.gstin ?? "",
      kind: firstOutletKind(type, o?.kind),
      service_mode: o?.service_mode ?? "counter",
      table_count: String(data.tableCount > 0 ? data.tableCount : 6),
    },
  });
  const { errors } = form.formState;
  const kind = useWatch({ control: form.control, name: "kind" });
  const serviceMode = useWatch({ control: form.control, name: "service_mode" });
  const restaurant = firstOutletKind(type, kind) === "restaurant";
  const tables = restaurant && serviceMode !== "counter";
  const count = Number(useWatch({ control: form.control, name: "table_count" }));
  const lastTable = Number.isInteger(count) && count >= 1 && count <= MAX_STARTER_TABLES ? count : null;

  return (
    <form
      noValidate
      onSubmit={form.handleSubmit((values) =>
        run(
          () =>
            saveFirstOutletAction({
              ...values,
              ...(sameAsBusiness ? businessContact : {}),
              gstin: ownGstin ? values.gstin : "",
            }),
          {
            onSuccess: (result) => {
              if (result.warning) toast.warning(result.warning);
              goTo(5);
            },
            onError: (_e, fieldErrors) => applyFieldErrors(form.setError, fieldErrors),
          },
        ),
      )}
    >
      <div className="grid gap-5 sm:grid-cols-2">
        <Field
          label="Outlet name"
          htmlFor="name"
          required
          error={errors.name?.message}
          hint={type === "retail" ? "e.g. Main Shop, Andheri Branch" : "e.g. Main Café, Koramangala"}
        >
          <Input id="name" autoFocus {...form.register("name")} />
        </Field>
        <div className="sm:col-span-2">
          <label className="bg-card has-checked:border-primary has-checked:bg-primary/5 flex cursor-pointer items-start gap-2.5 rounded-xl border p-3 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 accent-[var(--primary)]"
              checked={sameAsBusiness}
              onChange={(e) => setSameAsBusiness(e.target.checked)}
            />
            <span className="min-w-0">
              <span className="block font-medium">Same address and phone as the business</span>
              <span className="text-muted-foreground block text-xs break-words">
                {[
                  businessAddress || "No address yet",
                  stateName(b.state_code),
                  b.phone ? formatPhoneForDisplay(b.phone) : null,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </span>
            </span>
          </label>
        </div>

        {!sameAsBusiness ? (
          <>
            <Field
              label="Phone"
              htmlFor="phone"
              error={errors.phone?.message}
              hint="Printed on this outlet's bills."
            >
              <Controller
                control={form.control}
                name="phone"
                render={({ field }) => (
                  <PhoneInput
                    id="phone"
                    name={field.name}
                    value={field.value}
                    onChange={field.onChange}
                    onBlur={field.onBlur}
                    invalid={!!errors.phone}
                  />
                )}
              />
            </Field>
            <Field label="State" htmlFor="state_code" required error={errors.state_code?.message}>
              <StateSelect id="state_code" {...form.register("state_code")} />
            </Field>
            <Field
              label="Address line 1"
              htmlFor="address_line1"
              error={errors.address_line1?.message}
              className="sm:col-span-2"
            >
              <Input id="address_line1" {...form.register("address_line1")} />
            </Field>
            <Field
              label="Address line 2"
              htmlFor="address_line2"
              error={errors.address_line2?.message}
              className="sm:col-span-2"
            >
              <Input id="address_line2" {...form.register("address_line2")} />
            </Field>
            <Field label="City" htmlFor="city" error={errors.city?.message}>
              <Input id="city" {...form.register("city")} />
            </Field>
            <Field label="PIN code" htmlFor="pincode" error={errors.pincode?.message}>
              <Input id="pincode" inputMode="numeric" maxLength={6} {...form.register("pincode")} />
            </Field>
          </>
        ) : null}

        {type === "both" ? (
          <ChoiceCards legend="Is this outlet a café or restaurant counter?" choices={KINDS} field={form.register("kind")} columns={2} />
        ) : null}

        {restaurant ? (
          <ChoiceCards legend="How do you serve?" choices={SERVICE} field={form.register("service_mode")} columns={3} />
        ) : null}

        {tables ? (
          <Field
            label="How many tables?"
            htmlFor="table_count"
            required
            error={errors.table_count?.message}
            hint={
              data.tableCount > 0
                ? `You have ${data.tableCount} ${data.tableCount === 1 ? "table" : "tables"}. A higher number adds more. Rename or remove tables after setup under Tables & QR.`
                : lastTable
                  ? `We will add ${lastTable === 1 ? "table T1" : `tables T1 to T${lastTable}`}. Rename them, group them by area and print their QR codes later under Tables & QR.`
                  : `From 1 to ${MAX_STARTER_TABLES}. You can add more later under Tables & QR.`
            }
          >
            <Input
              id="table_count"
              type="number"
              min={1}
              max={MAX_STARTER_TABLES}
              inputMode="numeric"
              className="max-w-28 tabular"
              aria-invalid={!!errors.table_count}
              {...form.register("table_count")}
            />
          </Field>
        ) : null}

        {b.gst_scheme !== "unregistered" ? (
          <div className="sm:col-span-2">
            <label className="flex items-start gap-2 text-sm">
              <input
                type="checkbox"
                className="mt-0.5 accent-[var(--primary)]"
                checked={ownGstin}
                onChange={(e) => setOwnGstin(e.target.checked)}
              />
              <span>
                This outlet has its own GSTIN
                <span className="block text-xs text-muted-foreground">
                  Only needed when the outlet is in a different state from the business. Otherwise bills use{" "}
                  <span className="tabular">{b.gstin}</span>.
                </span>
              </span>
            </label>
            {ownGstin ? (
              <Field label="Outlet GSTIN" htmlFor="gstin" error={errors.gstin?.message} className="mt-3 max-w-xs">
                <Input id="gstin" maxLength={15} className="uppercase tabular" {...form.register("gstin")} />
              </Field>
            ) : null}
          </div>
        ) : null}
      </div>
      <StepFooter step={4} pending={pending} />
    </form>
  );
}
