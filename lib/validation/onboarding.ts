import { z } from "zod";
import { financialYear } from "@/lib/dates";
import {
  GST_SCHEMES,
  continueFromLastNumber,
  validateGstin,
  validateSeriesPrefix,
} from "@/lib/gst";
import { FOOD_TYPES } from "@/lib/restaurant/types";
import type { BusinessType, OutletKind } from "@/lib/types/db";
import {
  addressFields,
  emailOptional,
  hexColor,
  hsnOptional,
  ifscOptional,
  optionalText,
  panOptional,
  percentRequired,
  quantityOptional,
  requiredText,
  rupeesRequired,
  stateCodeRequired,
  upiOptional,
} from "./common";
import { businessPhoneOptional } from "./phone";

export const TOTAL_STEPS = 7;

// ── What the business runs ──────────────────────────────────────────────────

/** `businesses.business_type`: drives onboarding and the kind of the first outlet only. */
export const BUSINESS_TYPES = ["retail", "restaurant", "both"] as const satisfies readonly BusinessType[];

/** Remembers `/signup?type=…` until the business is created (the email link drops the query string). */
export const SIGNUP_TYPE_COOKIE = "sethly_signup_type";

/** A business type from a link or cookie (`?type=restaurant`). Anything unknown gives null. */
export function businessTypeFromParam(value: string | null | undefined): BusinessType | null {
  switch ((value ?? "").trim().toLowerCase()) {
    case "restaurant":
    case "cafe":
    case "qsr":
      return "restaurant";
    case "both":
      return "both";
    case "retail":
    case "shop":
      return "retail";
    default:
      return null;
  }
}

/** A café or restaurant, alone or next to a shop. */
export function runsRestaurant(type: BusinessType | null | undefined): boolean {
  return type === "restaurant" || type === "both";
}

/** The kind of the first outlet: a restaurant business always serves, a shop always bills; "both" asks. */
export function firstOutletKind(type: BusinessType, chosen: OutletKind | null | undefined): OutletKind {
  if (type === "restaurant") return "restaurant";
  if (type === "both") return chosen ?? "restaurant";
  return "shop";
}

/** 14 digits; spaces and hyphens copied from the licence are dropped. Blank → null. */
export const fssaiNumberOptional = z
  .string()
  .nullish()
  .transform((v) => (v ? v.replace(/[\s-]/g, "") : "") || null)
  .refine((v) => v === null || /^[0-9]{14}$/.test(v), "An FSSAI licence number has 14 digits");

/**
 * Step 1 and Settings → Business profile. `business_type` and `fssai_number` are
 * optional: a caller that leaves them out keeps the saved values (they are left
 * out of the output, so an update does not touch those columns).
 */
export const businessDetailsSchema = z
  .object({
    business_type: z.enum(BUSINESS_TYPES, { message: "Choose what you run" }).optional(),
    legal_name: requiredText("Legal name", 150),
    trade_name: optionalText(150),
    gst_scheme: z.enum(GST_SCHEMES),
    gstin: z.string().nullish(),
    pan: panOptional,
    state_code: stateCodeRequired,
    ...addressFields,
    phone: businessPhoneOptional,
    email: emailOptional,
    fssai_number: fssaiNumberOptional.optional(),
  })
  .transform((input, ctx) => {
    const { business_type, fssai_number, ...v } = input;
    const extra = {
      ...(business_type ? { business_type } : {}),
      ...(fssai_number !== undefined ? { fssai_number } : {}),
    };
    if (v.gst_scheme === "unregistered") return { ...v, ...extra, gstin: null };
    const parsed = validateGstin(v.gstin);
    if (!parsed.valid) {
      ctx.addIssue({ code: "custom", path: ["gstin"], message: parsed.message ?? "Enter a valid GSTIN" });
      return z.NEVER;
    }
    if (parsed.stateCode !== v.state_code) {
      ctx.addIssue({ code: "custom", path: ["state_code"], message: "The state must match the first two digits of the GSTIN" });
      return z.NEVER;
    }
    if (v.pan && v.pan !== parsed.pan) {
      ctx.addIssue({ code: "custom", path: ["pan"], message: "PAN does not match the GSTIN" });
      return z.NEVER;
    }
    return { ...v, ...extra, gstin: parsed.gstin, pan: v.pan ?? parsed.pan ?? null };
  });

/** The line under the shop name on the bill, e.g. "Wholesale Dealer in: Fancy Jewellery". */
export const invoiceTagline = optionalText(120);

/** Common titles for the person who signs bills. Anything else can be typed in. */
export const SIGNATORY_TITLES = ["Proprietor", "Partner", "Director", "Authorised Signatory", "Manager"] as const;

/** The title printed under "For {shop}" on the bill. */
export const signatoryLabel = requiredText("Signature title", 40);

export const brandingSchema = z.object({
  logo_path: z.string().max(300).nullish().transform((v) => v || null),
  brand_color: hexColor,
  invoice_tagline: invoiceTagline,
});

export const paymentDetailsSchema = z.object({
  bank_name: optionalText(100),
  bank_account_name: optionalText(100),
  bank_account_number: z
    .string()
    .nullish()
    .transform((v) => (v && v.trim() ? v.replace(/\s/g, "") : null))
    .refine((v) => v === null || /^[0-9]{9,18}$/.test(v), "Account number should be 9 to 18 digits"),
  ifsc: ifscOptional,
  upi_id: upiOptional,
});

const outletFields = {
  name: requiredText("Outlet name", 100),
  ...addressFields,
  state_code: stateCodeRequired,
  phone: businessPhoneOptional,
  /** Only for an outlet registered under a different GSTIN (another state). */
  gstin: z.string().nullish(),
};

/** A blank outlet GSTIN means "use the business GSTIN"; a filled one must be valid and match the state. */
function checkOutletGstin<T extends { gstin?: string | null; state_code: string }>(
  v: T,
  ctx: z.RefinementCtx,
): Omit<T, "gstin"> & { gstin: string | null } {
  if (!v.gstin || !v.gstin.trim()) return { ...v, gstin: null };
  const parsed = validateGstin(v.gstin);
  if (!parsed.valid) {
    ctx.addIssue({ code: "custom", path: ["gstin"], message: parsed.message ?? "Enter a valid GSTIN" });
    return z.NEVER;
  }
  if (parsed.stateCode !== v.state_code) {
    ctx.addIssue({ code: "custom", path: ["state_code"], message: "The state must match the outlet's GSTIN" });
    return z.NEVER;
  }
  return { ...v, gstin: parsed.gstin as string };
}

/** An outlet's details. Also used by Settings → Outlets. */
export const outletSchema = z.object(outletFields).transform(checkOutletGstin);

/** How a restaurant outlet serves: at the counter, at tables, or both (`outlets.service_mode`). */
export const SERVICE_STYLES = ["counter", "table", "both"] as const;

/** Tables onboarding can create in one go (T1 … T50). More are added under Tables & QR. */
export const MAX_STARTER_TABLES = 50;

/**
 * Step 4: the first outlet. On top of the outlet's details, a restaurant outlet
 * says how it serves and, with table service, how many tables to start with.
 * `kind` is only asked of a business that runs both a shop and a café.
 */
export const firstOutletSchema = z
  .object({
    ...outletFields,
    kind: z.enum(["shop", "restaurant"]).nullish(),
    service_mode: z.enum(SERVICE_STYLES, { message: "Choose how you serve" }).default("counter"),
    table_count: z.union([z.string(), z.number()]).nullish(),
  })
  .transform((input, ctx) => {
    const { table_count, kind, ...outlet } = input;
    let tables: number | null = null;
    let tablesValid = true;
    // A shop counter has no tables: a hidden, half-typed count must not block the step.
    if (kind !== "shop" && outlet.service_mode !== "counter") {
      const raw = String(table_count ?? "").trim();
      const n = Number(raw);
      if (/^\d+$/.test(raw) && n >= 1 && n <= MAX_STARTER_TABLES) tables = n;
      else {
        tablesValid = false;
        ctx.addIssue({ code: "custom", path: ["table_count"], message: `Enter a number of tables from 1 to ${MAX_STARTER_TABLES}` });
      }
    }
    // Both checks run so the form shows every mistake at once.
    const checked = checkOutletGstin(outlet, ctx);
    if (!tablesValid) return z.NEVER;
    return { ...checked, kind: kind ?? null, table_count: tables };
  });

export const seriesPrefix = z
  .string()
  .trim()
  .toUpperCase()
  .superRefine((v, ctx) => {
    const error = validateSeriesPrefix(v);
    if (error) ctx.addIssue({ code: "custom", message: error });
  });

/**
 * Step 5. Bill numbers either start fresh ("A" → A/2627/00001) or continue the
 * shop's current numbering from its last bill number ("B/1312/01" → B/1312/02,
 * "A657583" → A657584). The output carries the series format (null = default)
 * and the next running number.
 */
export const invoiceSettingsSchema = z
  .object({
    numbering: z.enum(["new", "continue"]).default("new"),
    prefix: z.string().trim().toUpperCase().default(""),
    last_number: z.string().trim().max(40).default(""),
    /** Which digit run of the last number goes up (default: the last one). */
    counter: z.coerce.number().int().min(0).max(15).nullish(),
    default_print_format: z.enum(["a4", "thermal_80", "thermal_58"]),
    round_off_enabled: z.boolean(),
    invoice_terms: optionalText(1000),
    invoice_footer: optionalText(300),
    signatory_label: signatoryLabel,
  })
  .transform((v, ctx) => {
    const { numbering, prefix, last_number, counter, ...prefs } = v;
    if (numbering === "new") {
      const error = validateSeriesPrefix(prefix);
      if (error) {
        ctx.addIssue({ code: "custom", path: ["prefix"], message: error });
        return z.NEVER;
      }
      return { ...prefs, prefix, number_format: null as string | null, start_number: 1 };
    }
    const continued = continueFromLastNumber(last_number, financialYear(), counter ?? undefined);
    if (!continued.ok) {
      ctx.addIssue({ code: "custom", path: ["last_number"], message: continued.error });
      return z.NEVER;
    }
    return {
      ...prefs,
      prefix: null as string | null,
      number_format: continued.value.format,
      start_number: continued.value.nextNumber,
    };
  });

export const quickProductSchema = z.object({
  name: requiredText("Product name", 150),
  sale_price: rupeesRequired("Selling price"),
  price_includes_tax: z.boolean(),
  gst_rate: percentRequired,
  unit_code: requiredText("Unit", 4),
  hsn_code: hsnOptional,
  opening_stock: quantityOptional,
});

/** Step 7: items of a ready-made set (e.g. Clothing) added as products, each with its own price. */
export const packProductsSchema = z.object({
  pack: z.string().min(1).max(40),
  gst_rate: z.coerce.number().min(0).max(100).optional(),
  items: z
    .array(
      z.object({
        name: requiredText("Item", 150),
        sale_price: rupeesRequired("Price").refine((paise) => paise > 0, "Enter a price above ₹0"),
        opening_stock: quantityOptional,
      }),
    )
    .min(1, "Tick at least one item")
    .max(100),
});
export type PackProductsInput = z.input<typeof packProductsSchema>;

/** Step 7 for a café: a dish with the restaurant defaults (5% GST, price includes tax). */
export const quickDishSchema = z.object({
  name: requiredText("Dish name", 120).transform((v) => v.replace(/\s+/g, " ")),
  price: rupeesRequired("Price").refine((paise) => paise > 0, "Enter a price above ₹0"),
  food_type: z.enum(FOOD_TYPES, { message: "Choose veg, non-veg or egg" }),
});

export type BusinessDetailsInput = z.input<typeof businessDetailsSchema>;
export type BrandingInput = z.input<typeof brandingSchema>;
export type PaymentDetailsInput = z.input<typeof paymentDetailsSchema>;
export type OutletInput = z.input<typeof outletSchema>;
export type FirstOutletInput = z.input<typeof firstOutletSchema>;
export type InvoiceSettingsInput = z.input<typeof invoiceSettingsSchema>;
export type InvoiceSettingsOutput = z.output<typeof invoiceSettingsSchema>;
export type QuickProductInput = z.input<typeof quickProductSchema>;
export type QuickDishInput = z.input<typeof quickDishSchema>;
