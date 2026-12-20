"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { zodResolver } from "@hookform/resolvers/zod";
import { AlertTriangle, CheckCircle2, Loader2, QrCode, Sparkles } from "lucide-react";
import { Controller, useForm, useWatch } from "react-hook-form";
import { toast } from "sonner";
import { Field } from "@/components/shared/field";
import { StatusBadge } from "@/components/shared/status-badge";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { env } from "@/lib/env";
import { publicMenuUrl } from "@/lib/tables/links";
import { isValidSlug, slugDraft, slugify, suggestSlug } from "@/lib/tables/slug";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import {
  KDS_ALERT_MAX,
  KDS_ALERT_MIN,
  SERVICE_CHARGE_MAX,
  restaurantSettingsSchema,
  type RestaurantSettingsData,
  type RestaurantSettingsInput,
} from "@/lib/validation/restaurant-settings";
import {
  checkSlugAction,
  saveRestaurantSettingsAction,
  suggestSlugAction,
} from "@/app/app/(shell)/settings/restaurant/actions";
import { RestaurantMenuLink } from "./restaurant-menu-link";
import { RestaurantOutletKind } from "./restaurant-outlet-kind";
import { applyFieldErrors } from "./run-confirm";
import { CheckRow, FormFooter } from "./section";

export interface RestaurantOutletSettings {
  id: string;
  name: string;
  city: string | null;
  kind: "shop" | "restaurant";
  service_mode: "counter" | "table" | "both";
  fssai_number: string | null;
  service_charge_percent: number;
  kot_print_enabled: boolean;
  kds_alert_minutes: number;
  public_slug: string | null;
  menu_public: boolean;
  qr_ordering: "off" | "staff_accept" | "auto";
  online_ordering: boolean;
  google_review_url: string | null;
}

interface BusinessInfo {
  /** Trade name, else legal name. */
  name: string;
  fssai_number: string | null;
  /**
   * The business said it runs a restaurant (business_type restaurant / both), so the
   * Business profile shows its FSSAI field. A shop that turned one outlet into a café does not.
   */
  food: boolean;
  /** Runs a shop and a café: a café outlet also keeps billing and stock. */
  both: boolean;
}

const SERVICE_MODE_OPTIONS = [
  { value: "counter", title: "Counter", hint: "Guests order and pay at the counter and get a token number." },
  { value: "table", title: "Tables", hint: "Staff take orders at the table. Guests pay at the end." },
  { value: "both", title: "Both", hint: "Counter for takeaway and quick orders, tables for guests who sit." },
] as const;

const QR_ORDERING_OPTIONS = [
  { value: "off", title: "Off", hint: "The table QR shows the menu only. Staff take every order." },
  {
    value: "staff_accept",
    title: "Staff accept each order",
    hint: "A new table order waits on the orders board until staff accept it. Dishes guests add to a running table wait, not sent, until staff press Send to kitchen.",
  },
  {
    value: "auto",
    title: "Automatic",
    hint: "Guests' dishes go straight to the kitchen screen, without waiting for staff. No paper KOT is printed for them, so keep the kitchen screen open.",
  },
] as const;

const RADIO_CARD =
  "flex cursor-pointer items-start gap-2.5 rounded-xl border bg-background p-3 text-sm transition-colors hover:bg-muted has-[:checked]:border-navy has-[:checked]:bg-navy/5 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60";
const RADIO = "mt-0.5 size-4 shrink-0 accent-[var(--primary)]";

type SlugCheck = { slug: string; state: "checking" | "free" | "taken" | "unknown"; message?: string };

function SubHeading({ children }: { children: React.ReactNode }) {
  return <h4 className="text-sm font-semibold text-foreground">{children}</h4>;
}

function SettingsFields({
  outlet,
  business,
  canManageTables,
  isActiveOutlet,
}: {
  outlet: RestaurantOutletSettings;
  business: BusinessInfo;
  canManageTables: boolean;
  isActiveOutlet: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [checking, startCheck] = useTransition();
  const [slugCheck, setSlugCheck] = useState<SlugCheck | null>(null);
  const id = (field: string) => `${field}-${outlet.id}`;

  const form = useForm<RestaurantSettingsInput, unknown, RestaurantSettingsData>({
    resolver: zodResolver(restaurantSettingsSchema),
    defaultValues: {
      outlet_id: outlet.id,
      service_mode: outlet.service_mode,
      fssai_number: outlet.fssai_number ?? "",
      service_charge_percent: String(outlet.service_charge_percent),
      kot_print_enabled: outlet.kot_print_enabled,
      kds_alert_minutes: String(outlet.kds_alert_minutes),
      menu_public: outlet.menu_public,
      public_slug: outlet.public_slug ?? "",
      qr_ordering: outlet.qr_ordering,
      online_ordering: outlet.online_ordering,
      google_review_url: outlet.google_review_url ?? "",
    },
  });
  const { errors } = form.formState;
  const menuPublic = useWatch({ control: form.control, name: "menu_public" });
  const slugValue = (useWatch({ control: form.control, name: "public_slug" }) ?? "").trim();
  const serviceCharge = useWatch({ control: form.control, name: "service_charge_percent" });

  const savedSlug = outlet.public_slug;
  const slugChanged = !!savedSlug && slugValue !== savedSlug;
  const previewSlug = isValidSlug(slugValue) ? slugValue : null;
  const menuHost = `${env.appUrl.replace(/^https?:\/\//, "")}/m/`;
  const placeholder = suggestSlug(business.name, outlet.name);
  const shownCheck = slugCheck && slugCheck.slug === slugValue ? slugCheck : null;
  const chargeOn = Number(String(serviceCharge ?? "").replace(/%$/, "")) > 0;

  function checkSlug(slug: string) {
    if (!isValidSlug(slug) || slug === savedSlug) {
      setSlugCheck(null);
      return;
    }
    setSlugCheck({ slug, state: "checking" });
    startCheck(async () => {
      try {
        const result = await checkSlugAction({ outlet_id: outlet.id, slug });
        if (!result.ok) setSlugCheck({ slug, state: "unknown", message: result.error });
        else if (result.data.available === null) setSlugCheck({ slug, state: "unknown" });
        else setSlugCheck({ slug, state: result.data.available ? "free" : "taken" });
      } catch {
        setSlugCheck({ slug, state: "unknown" });
      }
    });
  }

  function suggest() {
    startCheck(async () => {
      try {
        const result = await suggestSlugAction({ outlet_id: outlet.id });
        if (!result.ok) {
          setSlugCheck(null);
          toast.error(result.error);
          return;
        }
        form.setValue("public_slug", result.data.slug, { shouldDirty: true, shouldValidate: true });
        setSlugCheck({ slug: result.data.slug, state: result.data.checked ? "free" : "unknown" });
      } catch {
        // Offline: leave the field as it is.
      }
    });
  }

  const onSubmit = form.handleSubmit((values) =>
    run(() => saveRestaurantSettingsAction(values), {
      success: `${outlet.name}: restaurant settings saved`,
      onSuccess: () => {
        form.reset(form.getValues(), { keepFieldsRef: true });
        router.refresh();
      },
      onError: (_e, fieldErrors) => applyFieldErrors(form.setError, fieldErrors),
    }),
  );

  return (
    <form noValidate onSubmit={onSubmit} className="mt-6 grid gap-7">
      {/* ── How the outlet serves ─────────────────────────────────────── */}
      <div className="grid gap-4">
        <SubHeading>Service</SubHeading>
        <fieldset>
          <legend className="mb-2 text-sm font-medium">How do guests order?</legend>
          <div className="grid gap-2 sm:grid-cols-3">
            {SERVICE_MODE_OPTIONS.map((option) => (
              <label key={option.value} className={RADIO_CARD}>
                <input type="radio" value={option.value} className={RADIO} {...form.register("service_mode")} />
                <span>
                  <span className="block font-medium">{option.title}</span>
                  <span className="block text-xs text-muted-foreground">{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
          {errors.service_mode?.message ? <p className="mt-1 text-xs text-destructive">{errors.service_mode.message}</p> : null}
        </fieldset>

        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="Kitchen alert after"
            htmlFor={id("kds_alert_minutes")}
            error={errors.kds_alert_minutes?.message}
            hint="A ticket turns orange on the kitchen screen when it has waited this long."
          >
            <div className="flex items-center gap-2">
              <Input
                id={id("kds_alert_minutes")}
                type="number"
                inputMode="numeric"
                min={KDS_ALERT_MIN}
                max={KDS_ALERT_MAX}
                className="h-11 max-w-24 tabular sm:h-10"
                aria-invalid={!!errors.kds_alert_minutes}
                {...form.register("kds_alert_minutes")}
              />
              <span className="text-sm text-muted-foreground">minutes</span>
            </div>
          </Field>
          <div className="sm:pt-7">
            <CheckRow
              title="Print a KOT when an order is sent to the kitchen"
              hint="Prints from the phone or tablet that sends it. Kitchen screens work without printing."
              {...form.register("kot_print_enabled")}
            />
          </div>
        </div>
      </div>

      {/* ── What prints on the bill ──────────────────────────────────── */}
      <div className="grid gap-4">
        <SubHeading>On the bill</SubHeading>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field
            label="FSSAI licence number"
            htmlFor={id("fssai_number")}
            error={errors.fssai_number?.message}
            hint={
              business.fssai_number ? (
                <>
                  14 digits, printed on every bill. Leave blank to print the business licence{" "}
                  <span className="tabular">{business.fssai_number}</span>.
                </>
              ) : business.food ? (
                <>
                  14 digits, printed on every bill. Leave blank to use the business licence number from the{" "}
                  <Link href="/app/settings" className="underline underline-offset-2">
                    Business profile
                  </Link>
                  .
                </>
              ) : (
                "14 digits, from this outlet's FSSAI licence or registration. It prints on every bill of this outlet."
              )
            }
          >
            <Input
              id={id("fssai_number")}
              inputMode="numeric"
              autoComplete="off"
              maxLength={20}
              placeholder={business.fssai_number ?? "e.g. 12345678901234"}
              className="h-11 tabular sm:h-10"
              aria-invalid={!!errors.fssai_number}
              {...form.register("fssai_number")}
            />
          </Field>
          <Field
            label="Service charge"
            htmlFor={id("service_charge_percent")}
            error={errors.service_charge_percent?.message}
            hint={
              chargeOn
                ? "Added to dine-in orders opened after you save, on its own line. Optional for guests by law: they can ask you to remove it, and staff can take it off that bill."
                : "0 = no service charge. If you add one, it is optional for guests by law: they can ask you to remove it."
            }
          >
            <div className="flex items-center gap-2">
              <Input
                id={id("service_charge_percent")}
                inputMode="decimal"
                autoComplete="off"
                className="h-11 max-w-24 tabular sm:h-10"
                aria-invalid={!!errors.service_charge_percent}
                aria-describedby={id("service_charge_max")}
                {...form.register("service_charge_percent")}
              />
              <span id={id("service_charge_max")} className="text-sm text-muted-foreground">
                % (up to {SERVICE_CHARGE_MAX})
              </span>
            </div>
          </Field>
        </div>
      </div>

      {/* ── Online menu, QR codes and guest ordering ─────────────────── */}
      <div className="grid gap-4">
        <SubHeading>Online menu and QR codes</SubHeading>
        <Controller
          control={form.control}
          name="menu_public"
          render={({ field }) => (
            <CheckRow
              title="Show my menu online"
              hint="Guests open it by scanning a QR code with their phone camera. Nothing to install. Sold-out dishes hide themselves."
              name={field.name}
              checked={!!field.value}
              onBlur={field.onBlur}
              onChange={(e) => {
                field.onChange(e.target.checked);
                if (e.target.checked && !form.getValues("public_slug")?.trim()) suggest();
              }}
            />
          )}
        />

        <Field
          label="Web address of your menu"
          htmlFor={id("public_slug")}
          required={!!menuPublic}
          error={errors.public_slug?.message}
          hint="Lowercase letters, numbers and hyphens. Keep it short: it is printed under your QR codes."
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
            <div className="flex h-11 min-w-0 flex-1 items-center overflow-hidden rounded-lg border border-input bg-background shadow-xs focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 sm:h-10">
              <span className="hidden shrink-0 border-r bg-muted px-2.5 py-2 text-sm text-muted-foreground sm:block">{menuHost}</span>
              <span className="shrink-0 pl-3 text-sm text-muted-foreground sm:hidden">/m/</span>
              <Controller
                control={form.control}
                name="public_slug"
                render={({ field }) => (
                  <input
                    id={id("public_slug")}
                    name={field.name}
                    ref={field.ref}
                    value={field.value ?? ""}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    maxLength={60}
                    placeholder={placeholder}
                    aria-invalid={!!errors.public_slug}
                    className="h-full min-w-0 flex-1 bg-transparent px-2 text-base outline-none md:text-sm"
                    onChange={(e) => {
                      field.onChange(slugDraft(e.target.value));
                      setSlugCheck(null);
                    }}
                    onBlur={() => {
                      const clean = slugify(field.value ?? "");
                      if (clean !== field.value) form.setValue("public_slug", clean, { shouldDirty: true });
                      field.onBlur();
                      checkSlug(clean);
                    }}
                  />
                )}
              />
            </div>
            <Button type="button" variant="outline" className="h-11 sm:h-10" disabled={checking} onClick={suggest}>
              {checking && !shownCheck ? <Loader2 className="animate-spin" aria-hidden /> : <Sparkles aria-hidden />} Suggest
            </Button>
          </div>
          {shownCheck ? (
            <p
              role="status"
              className={cn(
                "flex items-center gap-1.5 text-xs",
                shownCheck.state === "free" && "text-success",
                shownCheck.state === "taken" && "text-destructive",
                (shownCheck.state === "checking" || shownCheck.state === "unknown") && "text-muted-foreground",
              )}
            >
              {shownCheck.state === "checking" ? <Loader2 className="size-3.5 animate-spin" aria-hidden /> : null}
              {shownCheck.state === "free" ? <CheckCircle2 className="size-3.5" aria-hidden /> : null}
              {shownCheck.state === "taken" ? <AlertTriangle className="size-3.5" aria-hidden /> : null}
              {shownCheck.state === "checking"
                ? "Checking…"
                : shownCheck.state === "free"
                  ? "This address is free."
                  : shownCheck.state === "taken"
                    ? "This web address is taken. Try another one, or tap Suggest."
                    : (shownCheck.message ?? "Could not check right now. Saving will tell you if it is taken.")}
            </p>
          ) : null}
        </Field>

        {slugChanged ? (
          <p className="flex items-start gap-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900">
            <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
            <span>
              QR codes and links you already shared use <span className="font-medium">/m/{savedSlug}</span>. They stop working when you
              change the address. Print new table QR codes after saving.
            </span>
          </p>
        ) : null}

        {previewSlug ? (
          <RestaurantMenuLink
            url={publicMenuUrl(previewSlug)}
            fileName={`menu-qr-${previewSlug}`}
            saved={previewSlug === savedSlug}
            live={previewSlug === savedSlug && outlet.menu_public}
          />
        ) : null}

        <fieldset disabled={!menuPublic}>
          <legend className="mb-1 text-sm font-medium">Ordering from the table QR</legend>
          <p className="mb-2 text-xs text-muted-foreground">
            {menuPublic ? "Guests pay at the table by UPI or at the counter. Staff confirm the payment." : "Switch on “Show my menu online” first: guests order from it."}
          </p>
          <div className="grid gap-2 sm:grid-cols-3">
            {QR_ORDERING_OPTIONS.map((option) => (
              <label key={option.value} className={RADIO_CARD}>
                <input type="radio" value={option.value} className={RADIO} {...form.register("qr_ordering")} />
                <span>
                  <span className="block font-medium">{option.title}</span>
                  <span className="block text-xs text-muted-foreground">{option.hint}</span>
                </span>
              </label>
            ))}
          </div>
          <CheckRow
            className="mt-3"
            title="Take takeaway orders from the menu page"
            hint="Guests order without a table, from the menu link or a QR at the counter, and collect when the token is called. These orders always wait for staff to accept them, and need the guest's mobile number."
            {...form.register("online_ordering")}
          />
        </fieldset>

        {canManageTables ? (
          <p className="text-sm text-muted-foreground">
            <QrCode className="mr-1 inline size-4 align-text-bottom" aria-hidden />
            {isActiveOutlet ? (
              <>
                Each table gets its own QR code.{" "}
                <Link href="/app/tables" className="font-medium text-foreground underline underline-offset-2">
                  Set up tables
                </Link>{" "}
                or{" "}
                <Link href={`/app/tables/qr?outlet=${outlet.id}`} className="font-medium text-foreground underline underline-offset-2">
                  print the QR codes
                </Link>
                .
              </>
            ) : (
              <>
                Each table gets its own QR code.{" "}
                <Link href={`/app/tables/qr?outlet=${outlet.id}`} className="font-medium text-foreground underline underline-offset-2">
                  Print the QR codes
                </Link>
                . To change its tables, switch to {outlet.name} at the top of the screen and open Tables &amp; QR.
              </>
            )}
          </p>
        ) : null}
      </div>

      {/* ── After the meal ───────────────────────────────────────────── */}
      <div className="grid gap-4">
        <SubHeading>Google reviews</SubHeading>
        <Field
          label="Google review link"
          htmlFor={id("google_review_url")}
          error={errors.google_review_url?.message}
          hint="Happy guests get this link to review you on Google. Copy it from your Google Business Profile: “Ask for reviews”."
          className="max-w-xl"
        >
          <Input
            id={id("google_review_url")}
            type="url"
            inputMode="url"
            autoComplete="off"
            placeholder="https://g.page/r/…/review"
            className="h-11 sm:h-10"
            aria-invalid={!!errors.google_review_url}
            {...form.register("google_review_url")}
          />
        </Field>
      </div>

      <FormFooter>
        <SubmitButton pending={pending} size="lg" className="w-full sm:w-auto">
          Save {outlet.name}
        </SubmitButton>
      </FormFooter>
    </form>
  );
}

/** One outlet's card on Settings → Restaurant: its type, then (for a restaurant) all its settings. */
export function RestaurantSettingsCard({
  outlet,
  business,
  canManageTables,
  isActiveOutlet,
}: {
  outlet: RestaurantOutletSettings;
  business: BusinessInfo;
  canManageTables: boolean;
  isActiveOutlet: boolean;
}) {
  const restaurant = outlet.kind === "restaurant";
  return (
    <section id={`outlet-${outlet.id}`} aria-labelledby={`outlet-title-${outlet.id}`} className="scroll-mt-20 rounded-xl border bg-card p-4 sm:p-5">
      <div className="mb-4 flex flex-wrap items-center gap-2">
        <h3 id={`outlet-title-${outlet.id}`} className="text-base font-semibold">
          {outlet.name}
        </h3>
        {outlet.city ? <span className="text-sm text-muted-foreground">{outlet.city}</span> : null}
        <StatusBadge
          tone={restaurant ? "indigo" : "gray"}
          label={restaurant ? (business.both ? "Shop and café" : "Restaurant / café") : business.both ? "Shop only" : "Shop"}
        />
        {restaurant && outlet.menu_public && outlet.public_slug ? <StatusBadge tone="green" label="Menu online" /> : null}
      </div>
      <RestaurantOutletKind
        outletId={outlet.id}
        outletName={outlet.name}
        kind={outlet.kind}
        isActiveOutlet={isActiveOutlet}
        both={business.both}
      />
      {restaurant ? (
        <SettingsFields outlet={outlet} business={business} canManageTables={canManageTables} isActiveOutlet={isActiveOutlet} />
      ) : (
        <p className="mt-3 text-sm text-muted-foreground">
          {business.both
            ? "Serves food here too? Choose “Shop and café” to take table and counter orders and send tickets to the kitchen, while billing packed goods as before."
            : "Runs a café, kitchen or food counter here? Choose “Restaurant or café” to take table and counter orders, send tickets to the kitchen and put your menu online."}
        </p>
      )}
    </section>
  );
}
