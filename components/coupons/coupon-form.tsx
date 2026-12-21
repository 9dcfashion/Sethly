"use client";

import { useState } from "react";
import Link from "next/link";
import { X } from "lucide-react";
import { toast } from "sonner";
import { Field, MoneyInput } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Choice } from "@/components/retail/offer-pickers";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { saveCouponAction } from "@/lib/coupons/actions";
import { describeCoupon, normaliseCouponCode } from "@/lib/coupons/engine";
import { WHERE_LABEL, limitsLabel, type CouponFormValues } from "@/lib/coupons/rules";
import { couponSchema, type CouponInput } from "@/lib/coupons/schema";
import { rupeesToPaise } from "@/lib/money";
import { offerWhen } from "@/lib/retail/offer-describe";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="rounded-xl border bg-card p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      <div className="mt-4 grid gap-4">{children}</div>
    </section>
  );
}

/**
 * New / edit coupon: the code, ₹ or % off, from what bill, dates, outlets, where it can be
 * used and how many times. One screen; a plain-words preview says what customers get.
 */
export function CouponForm({
  couponId,
  defaults,
  outlets,
  today,
  canManage,
}: {
  couponId: string | null;
  defaults: CouponFormValues;
  outlets: Array<{ id: string; name: string }>;
  today: string;
  canManage: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [values, setValues] = useState<CouponFormValues>(defaults);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const isNew = couponId === null;

  function set<K extends keyof CouponFormValues>(key: K, value: CouponFormValues[K]) {
    setValues((v) => ({ ...v, [key]: value }));
    setErrors((e) => {
      if (!e[key]) return e;
      const next = { ...e };
      delete next[key];
      return next;
    });
  }

  const payload: CouponInput = { ...values, id: couponId, name: values.name || null };

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const parsed = couponSchema.safeParse(payload);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) {
        const key = String(issue.path[0] ?? "_form");
        if (!next[key]) next[key] = issue.message;
      }
      setErrors(next);
      toast.error(Object.values(next)[0] ?? "Please check the coupon");
      return;
    }
    run(() => saveCouponAction(payload), {
      onSuccess: () => {
        toast.success(isNew ? `Coupon ${parsed.data.code} added. Staff can apply it at the till.` : "Coupon saved");
        router.push("/app/offers/coupons");
      },
      onError: (_message, fieldErrors) => {
        const next: Record<string, string> = {};
        for (const [key, messages] of Object.entries(fieldErrors ?? {})) {
          const field = key.split(".")[0];
          if (field !== "_form" && messages[0] && !next[field]) next[field] = messages[0];
        }
        if (Object.keys(next).length) setErrors(next);
      },
    });
  }

  const preview = describeCoupon({
    kind: values.kind,
    amountPaise: rupeesToPaise(values.amount) ?? 0,
    percent: Number(values.percent) || 0,
    maxDiscountPaise: rupeesToPaise(values.max_discount),
    minBillPaise: rupeesToPaise(values.min_bill) ?? 0,
  });
  const limits = limitsLabel({
    total_uses: /^\d+$/.test(values.total_uses.trim()) ? Number(values.total_uses) : null,
    uses_per_customer: /^\d+$/.test(values.uses_per_customer.trim()) ? Number(values.uses_per_customer) : null,
  });
  const outletNames = outlets.filter((o) => values.outlet_ids.includes(o.id)).map((o) => o.name);
  const code = normaliseCouponCode(values.code);

  return (
    <form noValidate onSubmit={submit}>
      <fieldset disabled={!canManage} className="grid gap-4">
        <Section title="Code and discount">
          <Field
            label="Coupon code"
            htmlFor="coupon-code"
            error={errors.code}
            hint="What the customer shows or says. Staff type it or scan it at the till."
            required
          >
            <Input
              id="coupon-code"
              value={values.code}
              maxLength={24}
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="LOYAL50"
              className="uppercase placeholder:normal-case sm:max-w-64"
              onChange={(e) => set("code", e.target.value.toUpperCase().replace(/\s+/g, ""))}
              aria-invalid={!!errors.code}
            />
          </Field>
          <Field label="Discount">
            <Choice
              label="Discount"
              value={values.kind}
              options={[
                { value: "amount", label: "₹ off the bill" },
                { value: "percent", label: "% off the bill" },
              ]}
              onChange={(v) => set("kind", v)}
            />
          </Field>
          {values.kind === "amount" ? (
            <Field label="Amount off" htmlFor="coupon-amount" error={errors.amount} className="sm:max-w-64" required>
              <MoneyInput id="coupon-amount" placeholder="50" value={values.amount} onChange={(e) => set("amount", e.target.value)} aria-invalid={!!errors.amount} />
            </Field>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <Field label="% off" htmlFor="coupon-percent" error={errors.percent} required>
                <Input
                  id="coupon-percent"
                  inputMode="decimal"
                  placeholder="10"
                  value={values.percent}
                  onChange={(e) => set("percent", e.target.value)}
                  aria-invalid={!!errors.percent}
                />
              </Field>
              <Field label="Most off one bill" htmlFor="coupon-max" error={errors.max_discount} hint="Blank: no limit">
                <MoneyInput id="coupon-max" placeholder="200" value={values.max_discount} onChange={(e) => set("max_discount", e.target.value)} />
              </Field>
            </div>
          )}
          <Field
            label="Smallest bill"
            htmlFor="coupon-min"
            error={errors.min_bill}
            hint="The bill after other offers must be at least this. Blank: any bill."
            className="sm:max-w-64"
          >
            <MoneyInput id="coupon-min" placeholder="500" value={values.min_bill} onChange={(e) => set("min_bill", e.target.value)} aria-invalid={!!errors.min_bill} />
          </Field>
          <p className="text-xs text-muted-foreground">
            The coupon is shared over every item on the bill by its value, so GST is charged on the price after the coupon. Cashiers may apply it whatever
            their discount limit.
          </p>
        </Section>

        <Section title="Where and when">
          <Field label="Used on">
            <Choice
              label="Used on"
              value={values.applies_to}
              options={[
                { value: "any", label: "Shop and café" },
                { value: "shop", label: "Shop counter", hint: "Billing screen" },
                { value: "cafe", label: "Café tables", hint: "Table and order bills" },
              ]}
              onChange={(v) => set("applies_to", v)}
            />
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="First day" htmlFor="coupon-starts" error={errors.starts_on} hint={values.starts_on ? undefined : "Blank: from today"}>
              <Input id="coupon-starts" type="date" value={values.starts_on} onChange={(e) => set("starts_on", e.target.value)} />
            </Field>
            <Field label="Last day" htmlFor="coupon-ends" error={errors.ends_on} hint={values.ends_on ? undefined : "Blank: no end date"}>
              <div className="flex gap-1">
                <Input
                  id="coupon-ends"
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
                <Pill selected={values.outlet_ids.length === 0} onClick={() => set("outlet_ids", [])}>
                  All outlets
                </Pill>
                {outlets.map((o) => {
                  const selected = values.outlet_ids.includes(o.id);
                  return (
                    <Pill
                      key={o.id}
                      selected={selected}
                      onClick={() => set("outlet_ids", selected ? values.outlet_ids.filter((x) => x !== o.id) : [...values.outlet_ids, o.id])}
                    >
                      {o.name}
                    </Pill>
                  );
                })}
              </div>
            </Field>
          ) : null}
        </Section>

        <Section title="How many times">
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Uses in all" htmlFor="coupon-total" error={errors.total_uses} hint="Blank: no limit. 1 = a single-use code.">
              <Input
                id="coupon-total"
                inputMode="numeric"
                placeholder="No limit"
                value={values.total_uses}
                onChange={(e) => set("total_uses", e.target.value.replace(/\D/g, ""))}
                aria-invalid={!!errors.total_uses}
              />
            </Field>
            <Field
              label="Uses per customer"
              htmlFor="coupon-per"
              error={errors.uses_per_customer}
              hint="Blank: no limit. With a limit, the bill needs the customer's mobile number."
            >
              <Input
                id="coupon-per"
                inputMode="numeric"
                placeholder="No limit"
                value={values.uses_per_customer}
                onChange={(e) => set("uses_per_customer", e.target.value.replace(/\D/g, ""))}
                aria-invalid={!!errors.uses_per_customer}
              />
            </Field>
          </div>
          <Field label="Note for staff" htmlFor="coupon-name" error={errors.name} hint="Optional, e.g. Loyalty card holders">
            <Input id="coupon-name" maxLength={80} value={values.name} onChange={(e) => set("name", e.target.value)} />
          </Field>
          <div className="flex items-start justify-between gap-3">
            <label htmlFor="coupon-active" className="text-sm">
              Coupon is on
              <span className="block text-xs text-muted-foreground">Off: the till refuses the code, even on its dates.</span>
            </label>
            <Switch id="coupon-active" checked={values.is_active} onCheckedChange={(on) => set("is_active", on)} className="mt-0.5" />
          </div>
        </Section>

        <section className="rounded-xl border border-navy/20 bg-navy/5 p-4" aria-live="polite" aria-labelledby="coupon-preview-heading">
          <h2 id="coupon-preview-heading" className="text-sm font-semibold">
            What customers get
          </h2>
          <p className="mt-1 text-[15px] leading-snug">
            {code ? <span className="font-semibold">{code}: </span> : null}
            {preview}
          </p>
          <ul className="mt-2 grid gap-0.5 text-sm text-muted-foreground">
            <li>
              {offerWhen({ startsOn: values.starts_on || null, endsOn: values.ends_on || null }, today)} · {WHERE_LABEL[values.applies_to]}
              {outlets.length > 1 ? ` · ${outletNames.length ? outletNames.join(", ") : "All outlets"}` : ""}
            </li>
            {limits ? <li>{limits}</li> : null}
            {!values.is_active ? <li className="font-medium text-foreground">Switched off: the till will refuse it.</li> : null}
          </ul>
        </section>
      </fieldset>

      {canManage ? (
        <div className="mt-5 flex flex-wrap items-center gap-2">
          <SubmitButton size="lg" pending={pending} pendingText="Saving…">
            {isNew ? "Add coupon" : "Save changes"}
          </SubmitButton>
          <Button type="button" variant="ghost" size="lg" asChild>
            <Link href="/app/offers/coupons">Cancel</Link>
          </Button>
        </div>
      ) : null}
    </form>
  );
}

function Pill({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: React.ReactNode }) {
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
