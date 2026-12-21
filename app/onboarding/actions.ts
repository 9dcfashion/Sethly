"use server";

import { cookies } from "next/headers";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { ActionError, describeDbError, fail, ok, runAction, unwrap, type ActionResult } from "@/lib/actions";
import { BUSINESS_COOKIE, OUTLET_COOKIE, loadContext, type AppContext } from "@/lib/auth/context";
import { financialYear } from "@/lib/dates";
import { prefixForFormat } from "@/lib/gst";
import { findPack } from "@/lib/quick-items/packs";
import { ensureKitchenStation } from "@/lib/restaurant/kitchen-station";
import { creditNotePrefixFor } from "@/lib/settings/series";
import { createInvitation } from "@/lib/staff/invites";
import { resolveInviteRole } from "@/lib/staff/roles";
import { checkRoleChoice, roleChoiceFields } from "@/lib/validation/staff";
import { bulkTableNames, nameKey } from "@/lib/tables/names";
import type { BusinessType, Outlet } from "@/lib/types/db";
import { emailRequired, optionalText } from "@/lib/validation/common";
import {
  brandingSchema,
  businessDetailsSchema,
  firstOutletKind,
  firstOutletSchema,
  invoiceSettingsSchema,
  paymentDetailsSchema,
  packProductsSchema,
  quickProductSchema,
  SIGNUP_TYPE_COOKIE,
  TOTAL_STEPS,
} from "@/lib/validation/onboarding";

const ONBOARDING = { perm: "settings.manage", allowDuringOnboarding: true } as const;

type Db = AppContext["supabase"];

/** The saved wizard position after a step (never backwards), so the user can resume later. */
function stepAfter(ctx: AppContext, completedStep: number): number {
  return Math.min(TOTAL_STEPS, Math.max(ctx.business.onboarding_step, completedStep + 1));
}

/** Move the saved position forward, for steps that do not update the business row anyway. */
async function advance(ctx: AppContext, completedStep: number) {
  const next = stepAfter(ctx, completedStep);
  if (next !== ctx.business.onboarding_step) {
    unwrap(await ctx.supabase.from("businesses").update({ onboarding_step: next }).eq("id", ctx.business.id));
  }
  revalidatePath("/onboarding");
}

/** The name of a business this user already belongs to with this GSTIN, or null. */
async function businessWithGstin(ctx: Pick<AppContext, "memberships" | "supabase">, gstin: string): Promise<string | null> {
  const mine = ctx.memberships.map((m) => m.businessId);
  if (mine.length === 0) return null;
  const { data } = await ctx.supabase.from("businesses").select("legal_name, trade_name").eq("gstin", gstin).in("id", mine).limit(1);
  const row = ((data ?? []) as Array<{ legal_name: string; trade_name: string | null }>)[0];
  return row ? row.trade_name?.trim() || row.legal_name : null;
}

/** Step 1. Creates the business on first save, updates it afterwards. */
export async function saveBusinessDetailsAction(
  input: unknown,
  createNew: boolean,
): Promise<ActionResult<{ warning: string | null }>> {
  const ctx = await loadContext();
  if (!ctx) return fail("Your session has expired. Please sign in again.");
  const parsed = businessDetailsSchema.safeParse(input);
  if (!parsed.success) {
    const fieldErrors: Record<string, string[]> = {};
    for (const issue of parsed.error.issues) (fieldErrors[issue.path.join(".") || "_form"] ??= []).push(issue.message);
    return fail(parsed.error.issues[0]?.message ?? "Please check the form", fieldErrors);
  }
  const data = parsed.data;

  const editingExisting = !createNew && ctx.business && !ctx.business.onboarding_completed_at;
  if (editingExisting) {
    if (!ctx.can("settings.manage")) return fail("You don't have permission to do this");
    const business = ctx.business!;
    const { error } = await ctx.supabase
      .from("businesses")
      .update({ ...data, onboarding_step: Math.max(business.onboarding_step, 2) })
      .eq("id", business.id);
    if (error) return fail(describeDbError(error));
    if (data.business_type && data.business_type !== business.business_type && ctx.outlets[0]) {
      const aligned = await alignFirstOutlet(ctx.supabase, business.id, ctx.user.id, ctx.outlets[0], data.business_type, ctx.can("menu.manage"));
      if (!aligned) {
        revalidatePath("/onboarding");
        return ok({ warning: "Saved, but your outlet could not be changed to match. Check it in the Outlet step." });
      }
    }
  } else {
    // create_business reads only the details it knows; the FSSAI number is saved right after.
    const { fssai_number, ...details } = data;
    // One GSTIN is one business: a second business with a GSTIN you already have would bill
    // from two separate series under one registration. A second place goes in as an outlet.
    const sameGstin = details.gstin ? await businessWithGstin(ctx, details.gstin) : null;
    if (sameGstin) {
      const message = `You already have ${sameGstin} with GSTIN ${details.gstin}. Open it from the business switcher and add this place as another outlet (Settings → Outlets).`;
      return fail(message, { gstin: [message] });
    }
    const { data: businessId, error } = await ctx.supabase.rpc("create_business", { p: details });
    if (error) return fail(describeDbError(error));
    const cookieStore = await cookies();
    cookieStore.set(BUSINESS_COOKIE, businessId as string, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      path: "/",
      maxAge: 60 * 60 * 24 * 365,
    });
    cookieStore.delete(OUTLET_COOKIE);
    cookieStore.delete(SIGNUP_TYPE_COOKIE);
    if (fssai_number) {
      const { error: fssaiError } = await ctx.supabase.from("businesses").update({ fssai_number }).eq("id", businessId as string);
      if (fssaiError) {
        // The business exists now, so failing the step would make a second one on retry. Say what is missing.
        revalidatePath("/onboarding");
        return ok({ warning: "Your business is saved, but the FSSAI number was not. Add it later under Settings → Business profile." });
      }
    }
  }
  revalidatePath("/onboarding");
  return ok({ warning: null });
}

/**
 * Changing what the business runs before setup is finished also changes the first
 * outlet (a shop bills, a café takes orders). Nothing has been sold yet, so this is
 * safe. "Both" makes it a counter that does both. False when the outlet could not be changed.
 */
async function alignFirstOutlet(
  supabase: Db,
  businessId: string,
  userId: string,
  outlet: Outlet,
  type: BusinessType,
  canManageMenu: boolean,
): Promise<boolean> {
  const kind = firstOutletKind(type, null);
  if (kind === outlet.kind) return true;
  const { error } = await supabase.from("outlets").update({ kind }).eq("id", outlet.id).eq("business_id", businessId);
  if (error) return false;
  if (kind === "restaurant" && canManageMenu) await ensureKitchenStation(supabase, businessId, userId);
  return true;
}

/**
 * Tables T1 … Tn for table service. Names that already exist are kept; nothing is removed.
 * A save running at the same time can add a table first (unique name): read again once and retry.
 */
async function ensureStarterTables(ctx: AppContext, outletId: string, count: number, retry = true): Promise<boolean> {
  const { data, error } = await ctx.supabase
    .from("dining_tables")
    .select("name")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .limit(2000);
  if (error) return false;
  const taken = new Set(((data ?? []) as Array<{ name: string }>).map((t) => nameKey(t.name)));
  const rows = bulkTableNames("T", 1, count)
    .map((name, i) => ({ name, sort_order: (i + 1) * 10 }))
    .filter((t) => !taken.has(nameKey(t.name)))
    .map((t) => ({ ...t, business_id: ctx.business.id, outlet_id: outletId, seats: 4, created_by: ctx.user.id }));
  if (rows.length === 0) return true;
  const { error: insertError } = await ctx.supabase.from("dining_tables").insert(rows);
  if (insertError?.code === "23505" && retry) return ensureStarterTables(ctx, outletId, count, false);
  return !insertError;
}

/** Step 2. */
export async function saveBrandingAction(input: unknown) {
  return runAction(brandingSchema, input, ONBOARDING, async (data, ctx) => {
    if (data.logo_path && !data.logo_path.startsWith(`${ctx.business.id}/`)) {
      throw new ActionError("That logo does not belong to this business");
    }
    // One write: the details and the wizard position together.
    unwrap(
      await ctx.supabase
        .from("businesses")
        .update({ ...data, onboarding_step: stepAfter(ctx, 2) })
        .eq("id", ctx.business.id),
    );
    revalidatePath("/onboarding");
  });
}

/** Step 3. */
export async function savePaymentDetailsAction(input: unknown) {
  return runAction(paymentDetailsSchema, input, ONBOARDING, async (data, ctx) => {
    unwrap(
      await ctx.supabase
        .from("businesses")
        .update({ ...data, onboarding_step: stepAfter(ctx, 3) })
        .eq("id", ctx.business.id),
    );
    revalidatePath("/onboarding");
  });
}

/**
 * Step 4. Creates the first outlet, or updates it when the user comes back to this step.
 * A café outlet also gets how it serves, a "Kitchen" station and, for table
 * service, tables T1 … Tn. Those extras never block the step: a warning says what
 * to finish later.
 */
export async function saveFirstOutletAction(input: unknown) {
  return runAction(firstOutletSchema, input, ONBOARDING, async (data, ctx) => {
    const { kind: chosenKind, service_mode, table_count, ...details } = data;
    if (ctx.business.gst_scheme === "unregistered" && details.gstin) {
      throw new ActionError("An unregistered business cannot have an outlet GSTIN");
    }
    const kind = firstOutletKind(ctx.business.business_type, chosenKind);
    const row = { ...details, kind, ...(kind === "restaurant" ? { service_mode } : {}) };

    const existing = ctx.outlets[0];
    let outletId: string;
    if (existing) {
      unwrap(await ctx.supabase.from("outlets").update(row).eq("id", existing.id));
      outletId = existing.id;
    } else {
      const created = unwrap(
        await ctx.supabase
          .from("outlets")
          .insert({ ...row, business_id: ctx.business.id, created_by: ctx.user.id })
          .select("id")
          .single(),
      ) as { id: string };
      outletId = created.id;
    }

    const notes: string[] = [];
    if (kind === "restaurant") {
      if (!(await ensureKitchenStation(ctx.supabase, ctx.business.id, ctx.user.id))) {
        notes.push("The kitchen station could not be added: add it after setup under Menu → Kitchen stations.");
      }
      if (table_count && !(await ensureStarterTables(ctx, outletId, table_count))) {
        notes.push("Your tables could not be added: add them after setup under Tables & QR.");
      }
    }
    await advance(ctx, 4);
    return { warning: notes.length ? `Your outlet is saved. ${notes.join(" ")}` : null };
  });
}

/** Step 5. Number series for the first outlet + print and round-off preferences. */
export async function saveInvoiceSettingsAction(input: unknown) {
  return runAction(invoiceSettingsSchema, input, ONBOARDING, async (data, ctx) => {
    const outlet = ctx.outlets[0];
    if (!outlet) throw new ActionError("Add your outlet first");
    const fy = financialYear();

    const { data: seriesRows } = await ctx.supabase
      .from("invoice_series")
      .select("id, outlet_id, pos_device_id, document_type, prefix, next_number")
      .eq("business_id", ctx.business.id)
      .eq("financial_year", fy);
    const rows = (seriesRows ?? []) as Array<{
      id: string;
      outlet_id: string;
      pos_device_id: string | null;
      document_type: string;
      prefix: string;
    }>;
    const ours = rows.filter((s) => s.outlet_id === outlet.id && !s.pos_device_id);
    const invoiceSeries = ours.find((s) => s.document_type === "invoice");
    const creditSeries = ours.find((s) => s.document_type === "credit_note");

    // A continued numbering ("B/1312/{N:2}") still needs a short unique prefix to name the series.
    const usedElsewhere = rows
      .filter((s) => s.id !== invoiceSeries?.id && s.id !== creditSeries?.id)
      .map((s) => s.prefix);
    const prefix = data.prefix ?? prefixForFormat(data.number_format!, usedElsewhere);
    const creditPrefix = creditNotePrefixFor(prefix, usedElsewhere);
    if (!creditPrefix)
      throw new ActionError("Could not find a free credit note prefix. Try another bill prefix.", {
        prefix: ["Try another prefix"],
      });

    const clash = (error: { message?: string; hint?: string | null } | null) => {
      if (!error) return;
      if (/already issued numbers|moved backwards/.test(error.message ?? "")) {
        throw new ActionError(
          "This series has already issued bills. Change series from Settings → Invoice series.",
        );
      }
      const field = data.number_format ? "last_number" : "prefix";
      if (
        error.hint === "series_overlap" ||
        /could clash|duplicate key/.test(error.message ?? "")
      ) {
        throw new ActionError(
          "These numbers could clash with another series. Try a different prefix or format.",
          {
            [field]: ["Could clash with another series"],
          },
        );
      }
      throw new ActionError(describeDbError(error));
    };

    const invoiceRow = {
      prefix,
      number_format: data.number_format,
      next_number: data.start_number,
    };
    if (!invoiceSeries) {
      const { error } = await ctx.supabase.from("invoice_series").insert({
        ...invoiceRow,
        business_id: ctx.business.id,
        outlet_id: outlet.id,
        document_type: "invoice",
        financial_year: fy,
        created_by: ctx.user.id,
      });
      clash(error);
    } else {
      // The database refuses changes once the series has issued a bill.
      clash(
        (await ctx.supabase.from("invoice_series").update(invoiceRow).eq("id", invoiceSeries.id))
          .error,
      );
    }

    if (!creditSeries) {
      const { error } = await ctx.supabase.from("invoice_series").insert({
        business_id: ctx.business.id,
        outlet_id: outlet.id,
        document_type: "credit_note",
        prefix: creditPrefix,
        financial_year: fy,
        created_by: ctx.user.id,
      });
      clash(error);
    } else if (creditSeries.prefix !== creditPrefix) {
      const { error } = await ctx.supabase
        .from("invoice_series")
        .update({ prefix: creditPrefix })
        .eq("id", creditSeries.id);
      // A credit-note series that was used keeps its prefix; that is fine.
      if (error && !/already issued numbers/.test(error.message ?? "")) clash(error);
    }

    unwrap(
      await ctx.supabase
        .from("businesses")
        .update({
          default_print_format: data.default_print_format,
          round_off_enabled: data.round_off_enabled,
          invoice_terms: data.invoice_terms,
          invoice_footer: data.invoice_footer,
          signatory_label: data.signatory_label,
          onboarding_step: stepAfter(ctx, 5),
        })
        .eq("id", ctx.business.id),
    );
    revalidatePath("/onboarding");
  });
}

const inviteSchema = z
  .object({
    email: emailRequired,
    full_name: optionalText(100),
    ...roleChoiceFields,
  })
  .superRefine(checkRoleChoice);

/** Step 6 (optional). */
export async function inviteStaffDuringOnboardingAction(input: unknown) {
  return runAction(
    inviteSchema,
    input,
    { perm: "staff.manage", allowDuringOnboarding: true },
    async (data, ctx) => {
      if (data.email === ctx.user.email.toLowerCase())
        throw new ActionError("That is your own email address");
      const role_id = await resolveInviteRole(ctx, data);
      const result = await createInvitation(ctx, {
        ...data,
        role_id,
        all_outlets: true,
        outlet_ids: [],
      });
      revalidatePath("/onboarding");
      return {
        acceptUrl: result.acceptUrl,
        emailed: result.emailed,
        email: data.email,
        roleId: role_id,
      };
    },
  );
}

export async function skipStepAction(step: number) {
  return runAction(z.number().int().min(1).max(TOTAL_STEPS), step, ONBOARDING, async (completed, ctx) => {
    await advance(ctx, completed);
  });
}

/** Step 7 (optional). A quick way to get the first few products in. */
export async function quickAddProductAction(input: unknown) {
  return runAction(
    quickProductSchema,
    input,
    { perm: "products.manage", allowDuringOnboarding: true },
    async (data, ctx) => {
      const product = unwrap(
        await ctx.supabase
          .from("products")
          .insert({
            business_id: ctx.business.id,
            name: data.name,
            sale_price_paise: data.sale_price,
            price_includes_tax: data.price_includes_tax,
            gst_rate: ctx.business.gst_scheme === "regular" ? data.gst_rate : 0,
            unit_code: data.unit_code,
            hsn_code: data.hsn_code,
            created_by: ctx.user.id,
          })
          .select("id, name")
          .single(),
      ) as { id: string; name: string };

      if (data.opening_stock && Number(data.opening_stock) > 0 && ctx.outlets[0]) {
        unwrap(
          await ctx.supabase.rpc("set_opening_stock", {
            p_product_id: product.id,
            p_outlet_id: ctx.outlets[0].id,
            p_quantity: data.opening_stock,
          }),
        );
      }
      revalidatePath("/onboarding");
      return product;
    },
  );
}

/**
 * Step 7: ticked items of a ready-made set (e.g. Clothing) become real products,
 * each with its own price and, when given, opening stock at the first outlet, so
 * they show in Products and Stock. Items already in the catalogue are skipped, so
 * a second tap never doubles them.
 */
export async function addPackProductsAction(input: unknown) {
  return runAction(
    packProductsSchema,
    input,
    { perm: "products.manage", allowDuringOnboarding: true },
    async (data, ctx) => {
      const pack = findPack(data.pack);
      if (!pack) throw new ActionError("Unknown set of items");
      const regular = ctx.business.gst_scheme === "regular";
      const gstRate = regular ? (data.gst_rate ?? pack.gstRate) : 0;
      if (regular && gstRate !== pack.gstRate) {
        const { data: rates } = await ctx.supabase.from("gst_rates").select("rate").eq("is_active", true);
        if (!((rates ?? []) as Array<{ rate: number }>).some((r) => Number(r.rate) === gstRate)) {
          throw new ActionError("Pick a GST rate from the list", { gst_rate: ["Pick a GST rate from the list"] });
        }
      }

      const templates = new Map(pack.items.map((t) => [t.name.toLowerCase(), t]));
      const { data: existing } = await ctx.supabase
        .from("products")
        .select("name")
        .eq("business_id", ctx.business.id);
      const taken = new Set(((existing ?? []) as Array<{ name: string }>).map((r) => r.name.trim().toLowerCase()));
      const picked = data.items.filter((item) => {
        const key = item.name.trim().toLowerCase();
        if (!templates.has(key) || taken.has(key)) return false;
        taken.add(key);
        return true;
      });
      if (picked.length === 0) {
        return { added: [] as Array<{ id: string; name: string }>, skipped: data.items.length };
      }

      const created = unwrap(
        await ctx.supabase
          .from("products")
          .insert(
            picked.map((item) => {
              const t = templates.get(item.name.trim().toLowerCase())!;
              return {
                business_id: ctx.business.id,
                name: t.name,
                sale_price_paise: item.sale_price,
                price_includes_tax: t.priceIncludesTax,
                gst_rate: gstRate,
                unit_code: t.unitCode,
                hsn_code: t.hsnCode,
                created_by: ctx.user.id,
              };
            }),
          )
          .select("id, name"),
      ) as Array<{ id: string; name: string }>;

      const outlet = ctx.outlets[0];
      if (outlet) {
        const stock = new Map(picked.map((item) => [item.name.trim().toLowerCase(), item.opening_stock]));
        for (const product of created) {
          const quantity = stock.get(product.name.toLowerCase());
          if (quantity && Number(quantity) > 0) {
            unwrap(
              await ctx.supabase.rpc("set_opening_stock", {
                p_product_id: product.id,
                p_outlet_id: outlet.id,
                p_quantity: quantity,
              }),
            );
          }
        }
      }
      revalidatePath("/onboarding");
      return { added: created, skipped: data.items.length - picked.length };
    },
  );
}

/** Marks onboarding complete. Refuses until the pieces billing needs are in place. */
export async function finishOnboardingAction() {
  return runAction(z.undefined(), undefined, ONBOARDING, async (_input, ctx) => {
    const outlet = ctx.outlets[0];
    if (!outlet) throw new ActionError("Add your outlet before finishing");
    const { count } = await ctx.supabase
      .from("invoice_series")
      .select("id", { count: "exact", head: true })
      .eq("outlet_id", outlet.id)
      .eq("document_type", "invoice");
    if (!count) throw new ActionError("Set your invoice number series before finishing");

    unwrap(
      await ctx.supabase
        .from("businesses")
        .update({ onboarding_completed_at: new Date().toISOString(), onboarding_step: TOTAL_STEPS })
        .eq("id", ctx.business.id),
    );
    revalidatePath("/", "layout");
  });
}
