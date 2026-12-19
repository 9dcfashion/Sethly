import { z } from "zod";
import { paiseToRupees } from "@/lib/money";
import type { OfferRow } from "@/lib/retail/queries";
import type { OfferKind } from "@/lib/retail/types";
import { requiredText, rupeesOptional, uuid, uuidOptional } from "./common";

/**
 * The offer form (components/retail/offer-form.tsx) and saveOfferAction.
 * Money is typed in rupees and comes out in integer paise; the parsed result
 * has exactly the columns of `public.offers` (fields another kind of offer
 * uses are set to null, so a row never carries leftovers from a kind change).
 */

const KINDS = ["buy_get", "combo", "percent", "bill_item", "bill_discount"] as const satisfies readonly OfferKind[];

const isBlank = (v: unknown) => v === null || v === undefined || String(v).trim() === "";

/** A whole number from min to max. Blank means null. */
const wholeOptional = (label: string, min: number, max: number) =>
  z
    .union([z.string(), z.number()])
    .nullish()
    .transform((v, ctx) => {
      if (isBlank(v)) return null;
      const s = String(v).trim();
      if (!/^\d+$/.test(s) || Number(s) < min || Number(s) > max) {
        ctx.addIssue({ code: "custom", message: `${label} must be a whole number from ${min} to ${max}` });
        return z.NEVER;
      }
      return Number(s);
    });

/** More than 0 and at most 100, two decimals. Blank means null. */
const percentOptional = (label: string) =>
  z
    .union([z.string(), z.number()])
    .nullish()
    .transform((v, ctx) => {
      if (isBlank(v)) return null;
      const s = String(v).trim().replace(/%$/, "").trim();
      const n = Number(s);
      if (!/^\d+(\.\d+)?$/.test(s) || !Number.isFinite(n) || n <= 0 || n > 100) {
        ctx.addIssue({ code: "custom", message: `${label} must be more than 0 and at most 100` });
        return z.NEVER;
      }
      return Math.round(n * 100) / 100;
    });

/** "YYYY-MM-DD" (a real calendar date). Blank means null (no limit). */
const dateOptional = z
  .string()
  .nullish()
  .transform((v, ctx) => {
    const s = (v ?? "").trim();
    if (!s) return null;
    const ok = /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;
    if (!ok) {
      ctx.addIssue({ code: "custom", message: "Enter a valid date" });
      return z.NEVER;
    }
    return s;
  });

/** A list of ids without repeats. */
const idList = (max: number, label: string) =>
  z
    .array(uuid)
    .max(max, `Choose at most ${max} ${label}`)
    .nullish()
    .transform((ids) => [...new Set(ids ?? [])]);

const comboItemSchema = z.object({
  product_id: uuid,
  quantity: z.union([z.string(), z.number()]).transform((v, ctx) => {
    const s = String(v).trim();
    if (!/^\d+$/.test(s) || Number(s) < 1 || Number(s) > 999) {
      ctx.addIssue({ code: "custom", message: "Quantity must be a whole number from 1 to 999" });
      return z.NEVER;
    }
    return Number(s);
  }),
});

/** What the save action writes to `public.offers` (plus the id when editing). */
export interface OfferData {
  id: string | null;
  name: string;
  kind: OfferKind;
  buy_qty: number | null;
  get_qty: number | null;
  get_percent: number | null;
  free_item: "same" | "cheapest" | null;
  percent: number | null;
  combo_items: Array<{ product_id: string; quantity: number }> | null;
  combo_price_paise: number | null;
  min_bill_paise: number | null;
  reward_product_id: string | null;
  reward_price_paise: number | null;
  discount_paise: number | null;
  product_ids: string[];
  category_ids: string[];
  outlet_ids: string[];
  starts_on: string | null;
  ends_on: string | null;
  is_active: boolean;
  funded_by: "shop" | "supplier";
  vendor_id: string | null;
}

export const offerSchema = z
  .object({
    /** Present when editing. */
    id: uuidOptional,
    name: requiredText("Offer name", 80),
    kind: z.enum(KINDS, "Pick the kind of offer"),
    buy_qty: wholeOptional("Buy", 1, 100),
    get_qty: wholeOptional("Get", 1, 100),
    /** 100 = free. Blank means free. */
    get_percent: percentOptional("The discount on the extra item"),
    free_item: z
      .enum(["same", "cheapest"])
      .nullish()
      .transform((v) => v ?? null),
    /** percent: % off the items; bill_discount: % off the bill. */
    percent: percentOptional("The % off"),
    combo_items: z
      .array(comboItemSchema)
      .max(20, "A combo can have at most 20 different items")
      .nullish()
      .transform((v) => v ?? []),
    combo_price: rupeesOptional("Combo price"),
    min_bill: rupeesOptional("Bill amount"),
    reward_product_id: uuidOptional,
    reward_price: rupeesOptional("Offer price"),
    /** bill_discount: rupees off the bill. */
    discount: rupeesOptional("Amount off"),
    product_ids: idList(500, "items"),
    category_ids: idList(500, "categories"),
    outlet_ids: idList(200, "outlets"),
    starts_on: dateOptional,
    ends_on: dateOptional,
    is_active: z.boolean(),
    funded_by: z.enum(["shop", "supplier"], "Choose who pays for the offer"),
    vendor_id: uuidOptional,
  })
  .superRefine((v, ctx) => {
    const need = (path: string, message: string) => ctx.addIssue({ code: "custom", path: [path], message });

    if (v.kind === "buy_get") {
      if (v.buy_qty === null) need("buy_qty", "How many must the customer buy?");
      if (v.get_qty === null) need("get_qty", "How many do they get?");
    }

    if (v.kind === "combo") {
      if (v.combo_items.length === 0) need("combo_items", "Add the items that make up the combo");
      const seen = new Set<string>();
      for (const item of v.combo_items) {
        if (seen.has(item.product_id)) {
          need("combo_items", "Each item can be in the combo once. Raise its quantity instead.");
          break;
        }
        seen.add(item.product_id);
      }
      if (v.combo_price === null || v.combo_price <= 0) need("combo_price", "Enter the price of the combo");
    }

    if (v.kind === "percent" && v.percent === null) need("percent", "Enter the % off");

    if (v.kind === "bill_item") {
      if (v.min_bill === null) need("min_bill", "Enter the bill amount the customer must reach");
      if (!v.reward_product_id) need("reward_product_id", "Pick the item the customer gets");
      if (v.reward_price === null) need("reward_price", "Enter the price of that item (0 for free)");
    }

    if (v.kind === "bill_discount") {
      if (v.min_bill === null) need("min_bill", "Enter the bill amount the customer must reach");
      if (v.discount !== null && v.percent !== null) {
        need("discount", "Fill in the amount off or the % off, not both");
      } else if (v.discount === null && v.percent === null) {
        need("discount", "Enter the amount off or the % off");
      } else if (v.discount !== null) {
        if (v.discount <= 0) need("discount", "Enter the amount off");
        else if (v.min_bill !== null && v.discount >= v.min_bill) {
          need("discount", "The amount off must be less than the bill amount");
        }
      }
    }

    if (v.starts_on && v.ends_on && v.ends_on < v.starts_on) {
      need("ends_on", "The last day cannot be before the first day");
    }
  })
  .transform((v): OfferData => {
    const k = v.kind;
    const scoped = k === "buy_get" || k === "percent";
    const billPercent = k === "bill_discount" && v.discount === null;
    return {
      id: v.id,
      name: v.name,
      kind: k,
      buy_qty: k === "buy_get" ? v.buy_qty : null,
      get_qty: k === "buy_get" ? v.get_qty : null,
      get_percent: k === "buy_get" ? (v.get_percent ?? 100) : null,
      free_item: k === "buy_get" ? (v.free_item ?? "cheapest") : null,
      percent: k === "percent" || billPercent ? v.percent : null,
      combo_items: k === "combo" ? v.combo_items : null,
      combo_price_paise: k === "combo" ? v.combo_price : null,
      min_bill_paise: k === "bill_item" || k === "bill_discount" ? v.min_bill : null,
      reward_product_id: k === "bill_item" ? v.reward_product_id : null,
      reward_price_paise: k === "bill_item" ? v.reward_price : null,
      discount_paise: k === "bill_discount" ? v.discount : null,
      product_ids: scoped ? v.product_ids : [],
      category_ids: scoped ? v.category_ids : [],
      outlet_ids: v.outlet_ids,
      starts_on: v.starts_on,
      ends_on: v.ends_on,
      is_active: v.is_active,
      funded_by: v.funded_by,
      vendor_id: v.funded_by === "supplier" ? v.vendor_id : null,
    };
  });

export type OfferInput = z.input<typeof offerSchema>;

export const offerIdSchema = z.object({ id: uuid });

export const setOfferActiveSchema = z.object({ id: uuid, is_active: z.boolean() });

// ── Form values ─────────────────────────────────────────────────────────────

/** Everything as the form holds it: plain strings, money in rupees. */
export interface OfferFormValues {
  name: string;
  kind: OfferKind;
  buy_qty: string;
  get_qty: string;
  /** 100 = free. */
  get_percent: string;
  free_item: "same" | "cheapest";
  percent: string;
  combo_items: Array<{ product_id: string; quantity: string }>;
  combo_price: string;
  min_bill: string;
  reward_product_id: string;
  reward_price: string;
  discount: string;
  product_ids: string[];
  category_ids: string[];
  outlet_ids: string[];
  starts_on: string;
  ends_on: string;
  is_active: boolean;
  funded_by: "shop" | "supplier";
  vendor_id: string;
}

/** bill_discount: the amount box or the % box is in use. */
export type BillOff = "amount" | "percent";

/** A new offer: Buy 2 Get 1 free (the cheapest), from today with no end date, paid by the shop. */
export function newOfferValues(today: string): OfferFormValues {
  return {
    name: "",
    kind: "buy_get",
    buy_qty: "2",
    get_qty: "1",
    get_percent: "100",
    free_item: "cheapest",
    percent: "",
    combo_items: [],
    combo_price: "",
    min_bill: "",
    reward_product_id: "",
    reward_price: "",
    discount: "",
    product_ids: [],
    category_ids: [],
    outlet_ids: [],
    starts_on: today,
    ends_on: "",
    is_active: true,
    funded_by: "shop",
    vendor_id: "",
  };
}

/** Paise → "249" or "1.50" for an input box (no trailing ".00"). */
export function rupeeInput(paise: number | string | null | undefined): string {
  if (paise === null || paise === undefined || paise === "") return "";
  const n = Number(paise);
  if (!Number.isFinite(n)) return "";
  return paiseToRupees(n).replace(/\.00$/, "");
}

const numInput = (v: number | string | null | undefined) => (v === null || v === undefined || v === "" ? "" : String(Number(v)));

/** A saved offer, ready for the form. */
export function offerRowToValues(row: OfferRow): OfferFormValues {
  return {
    name: row.name,
    kind: row.kind,
    buy_qty: numInput(row.buy_qty) || "2",
    get_qty: numInput(row.get_qty) || "1",
    get_percent: numInput(row.get_percent) || "100",
    free_item: row.free_item ?? "cheapest",
    percent: numInput(row.percent),
    combo_items: (row.combo_items ?? []).map((c) => ({ product_id: c.product_id, quantity: String(Number(c.quantity)) })),
    combo_price: rupeeInput(row.combo_price_paise),
    min_bill: rupeeInput(row.min_bill_paise),
    reward_product_id: row.reward_product_id ?? "",
    reward_price: rupeeInput(row.reward_price_paise),
    discount: rupeeInput(row.discount_paise),
    product_ids: row.product_ids ?? [],
    category_ids: row.category_ids ?? [],
    outlet_ids: row.outlet_ids ?? [],
    starts_on: row.starts_on ?? "",
    ends_on: row.ends_on ?? "",
    is_active: row.is_active,
    funded_by: row.funded_by,
    vendor_id: row.vendor_id ?? "",
  };
}

/** Which box a saved bill_discount offer uses. */
export function billOffOf(values: Pick<OfferFormValues, "discount" | "percent">): BillOff {
  return values.discount.trim() === "" && values.percent.trim() !== "" ? "percent" : "amount";
}

/**
 * What the form sends: only the fields this kind uses, so a value typed for
 * another kind (before the owner changed the kind) cannot block saving.
 */
export function offerPayload(values: OfferFormValues, billOff: BillOff, id: string | null): OfferInput {
  const k = values.kind;
  const scoped = k === "buy_get" || k === "percent";
  return {
    id,
    name: values.name,
    kind: k,
    buy_qty: k === "buy_get" ? values.buy_qty : null,
    get_qty: k === "buy_get" ? values.get_qty : null,
    get_percent: k === "buy_get" ? values.get_percent : null,
    free_item: k === "buy_get" ? values.free_item : null,
    percent: k === "percent" || (k === "bill_discount" && billOff === "percent") ? values.percent : null,
    combo_items: k === "combo" ? values.combo_items : [],
    combo_price: k === "combo" ? values.combo_price : null,
    min_bill: k === "bill_item" || k === "bill_discount" ? values.min_bill : null,
    reward_product_id: k === "bill_item" ? values.reward_product_id : null,
    reward_price: k === "bill_item" ? values.reward_price : null,
    discount: k === "bill_discount" && billOff === "amount" ? values.discount : null,
    product_ids: scoped ? values.product_ids : [],
    category_ids: scoped ? values.category_ids : [],
    outlet_ids: values.outlet_ids,
    starts_on: values.starts_on,
    ends_on: values.ends_on,
    is_active: values.is_active,
    funded_by: values.funded_by,
    vendor_id: values.funded_by === "supplier" ? values.vendor_id : null,
  };
}

/** First message per field, keyed by the field name ("combo_items.0.quantity" → "combo_items"). */
export function offerFieldErrors(issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const issue of issues) {
    const key = String(issue.path[0] ?? "_form");
    if (!out[key]) out[key] = issue.message;
  }
  return out;
}
