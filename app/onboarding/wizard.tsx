"use client";

import Link from "next/link";
import { Check } from "lucide-react";
import type { Business, BusinessType, FoodType, GstRate, Outlet, Role, Unit } from "@/lib/types/db";
import { cn } from "@/lib/utils";
import { BrandingStep } from "./steps/branding";
import { BusinessStep } from "./steps/business";
import { InviteStep } from "./steps/invite";
import { InvoiceStep } from "./steps/invoice";
import { MenuStep } from "./steps/menu";
import { OutletStep } from "./steps/outlet";
import { PaymentStep } from "./steps/payment";
import { ProductsStep } from "./steps/products";
import { servesFood } from "./steps/shared";

export interface WizardData {
  createNew: boolean;
  step: number;
  /** The furthest step reached so far; earlier steps can be revisited. */
  savedStep: number;
  userEmail: string;
  /** What the sign-up link said the business runs (`/signup?type=restaurant`), before the business exists. */
  presetType: BusinessType | null;
  business: Business | null;
  logoUrl: string | null;
  outlet: Outlet | null;
  /** The first outlet's invoice series; `format` is null for the default PREFIX/FY/00001. */
  series: { prefix: string; nextNumber: number; format: string | null } | null;
  roles: Pick<Role, "id" | "name" | "system_key">[];
  gstRates: GstRate[];
  units: Unit[];
  invites: Array<{ id: string; email: string }>;
  /** The first products / dishes (main rows only). */
  products: Array<{ id: string; name: string; food_type: FoodType | null; is_menu_item: boolean }>;
  /** Tables of the first outlet (restaurant outlets only). */
  tableCount: number;
}

function stepsFor(data: WizardData): Array<{ title: string; blurb: string }> {
  const type = data.business?.business_type ?? data.presetType ?? "retail";
  const food = servesFood(data);
  return [
    {
      title: "Business",
      blurb:
        type === "restaurant"
          ? "Your café's legal, GST and food licence details"
          : type === "both"
            ? "Your business's legal, GST and food licence details"
            : "Your shop's legal and GST details",
    },
    { title: "Branding", blurb: "Logo and colour for your bills" },
    { title: "Payments", blurb: "Bank and UPI shown on invoices" },
    { title: "Outlet", blurb: type === "retail" ? "Where you bill from" : "Where you serve, and how" },
    { title: "Invoices", blurb: "Numbering and print format" },
    { title: "Staff", blurb: "Invite your team (optional)" },
    food ? { title: "Menu", blurb: "Add your dishes (optional)" } : { title: "Products", blurb: "Add what you sell (optional)" },
  ];
}

export function OnboardingWizard({ data }: { data: WizardData }) {
  const steps = stepsFor(data);
  const current = steps[data.step - 1];
  const food = servesFood(data);

  return (
    <div>
      <ol className="mb-6 flex items-center gap-1 overflow-x-auto pb-1 sm:gap-2" aria-label="Setup progress">
        {steps.map((s, i) => {
          const n = i + 1;
          const done = n < data.savedStep;
          const active = n === data.step;
          const reachable = n <= data.savedStep && !data.createNew;
          const dot = (
            <span
              className={cn(
                "flex items-center gap-1.5 rounded-full border px-2 py-1 text-xs whitespace-nowrap transition-colors sm:px-2.5",
                active && "border-primary bg-primary text-primary-foreground",
                !active && done && "border-primary/30 bg-primary/5 text-primary",
                !active && !done && "bg-background text-muted-foreground",
              )}
              aria-current={active ? "step" : undefined}
            >
              {done && !active ? (
                <Check className="size-3.5" aria-hidden />
              ) : (
                <span className="tabular font-semibold">{n}</span>
              )}
              <span className={cn(active ? "inline" : "hidden md:inline")}>{s.title}</span>
            </span>
          );
          return (
            <li key={s.title} className="shrink-0">
              {reachable && !active ? (
                <Link href={`/onboarding?step=${n}`} className="rounded-full outline-none focus-visible:ring-2 focus-visible:ring-ring">
                  {dot}
                </Link>
              ) : (
                dot
              )}
            </li>
          );
        })}
      </ol>

      <div className="rounded-2xl border bg-background p-5 shadow-xs sm:p-7">
        <div className="flex items-center gap-3">
          <p className="shrink-0 text-xs font-semibold text-muted-foreground">
            Step {data.step} of {steps.length}
          </p>
          <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted" aria-hidden>
            <div className="h-full rounded-full bg-saffron transition-[width]" style={{ width: `${(data.step / steps.length) * 100}%` }} />
          </div>
        </div>
        <h1 className="mt-3 text-2xl font-bold tracking-tight">{current.title}</h1>
        <p className="mb-6 text-sm text-muted-foreground">{current.blurb}</p>

        {data.step === 1 ? <BusinessStep data={data} /> : null}
        {data.step === 2 ? <BrandingStep data={data} /> : null}
        {data.step === 3 ? <PaymentStep data={data} /> : null}
        {data.step === 4 ? <OutletStep data={data} /> : null}
        {data.step === 5 ? <InvoiceStep data={data} /> : null}
        {data.step === 6 ? <InviteStep data={data} /> : null}
        {data.step === 7 && food ? <MenuStep data={data} /> : null}
        {data.step === 7 && !food ? <ProductsStep data={data} /> : null}
      </div>
    </div>
  );
}
