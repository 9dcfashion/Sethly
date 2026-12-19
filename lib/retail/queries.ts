import "server-only";
import type { AppContext } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { DEFAULT_SCALE_SETTINGS, type ComboItem, type Offer, type OfferKind, type PackUnit, type ScaleSettings } from "./types";

type Ctx = Pick<AppContext, "supabase" | "business">;
type Db = Pick<AppContext, "supabase">["supabase"];

// ── Offers ──────────────────────────────────────────────────────────────────

export const OFFER_COLUMNS =
  "id, name, kind, buy_qty, get_qty, get_percent, free_item, percent, combo_items, combo_price_paise, min_bill_paise, reward_product_id, reward_price_paise, discount_paise, product_ids, category_ids, outlet_ids, starts_on, ends_on, is_active, funded_by, vendor_id";

/** A row of `public.offers` as PostgREST returns it. */
export interface OfferRow {
  id: string;
  name: string;
  kind: OfferKind;
  buy_qty: number | null;
  get_qty: number | null;
  get_percent: number | string | null;
  free_item: "same" | "cheapest" | null;
  percent: number | string | null;
  combo_items: Array<{ product_id: string; quantity: number | string }> | null;
  combo_price_paise: number | string | null;
  min_bill_paise: number | string | null;
  reward_product_id: string | null;
  reward_price_paise: number | string | null;
  discount_paise: number | string | null;
  product_ids: string[] | null;
  category_ids: string[] | null;
  outlet_ids: string[] | null;
  starts_on: string | null;
  ends_on: string | null;
  is_active: boolean;
  funded_by: "shop" | "supplier";
  vendor_id: string | null;
}

const num = (v: number | string | null | undefined) => (v === null || v === undefined ? null : Number(v));

export function rowToOffer(row: OfferRow): Offer {
  return {
    id: row.id,
    name: row.name,
    kind: row.kind,
    buyQty: row.buy_qty,
    getQty: row.get_qty,
    getPercent: num(row.get_percent),
    freeItem: row.free_item,
    percent: num(row.percent),
    comboItems: row.combo_items?.map((c): ComboItem => ({ productId: c.product_id, quantity: Number(c.quantity) })) ?? null,
    comboPricePaise: num(row.combo_price_paise),
    minBillPaise: num(row.min_bill_paise),
    rewardProductId: row.reward_product_id,
    rewardPricePaise: num(row.reward_price_paise),
    discountPaise: num(row.discount_paise),
    productIds: row.product_ids ?? [],
    categoryIds: row.category_ids ?? [],
    outletIds: row.outlet_ids ?? [],
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    fundedBy: row.funded_by,
    vendorId: row.vendor_id,
  };
}

/**
 * Offers the till may need: switched on and not yet over. Start dates and
 * outlets are checked by the engine at billing time, so an offer that starts
 * tomorrow switches itself on in a till left open overnight.
 */
export async function loadLiveOffers(db: Db, businessId: string): Promise<Offer[]> {
  const today = istDateString();
  const { data, error } = await db
    .from("offers")
    .select(OFFER_COLUMNS)
    .eq("business_id", businessId)
    .eq("is_active", true)
    .or(`ends_on.is.null,ends_on.gte.${today}`)
    .order("name", { ascending: true })
    .limit(500);
  // Offers must never stop billing: a failed read means no offers.
  if (error) {
    console.error("[retail] could not load offers", error.message);
    return [];
  }
  return ((data ?? []) as OfferRow[]).map(rowToOffer);
}

// ── Pack sizes ──────────────────────────────────────────────────────────────

export interface PackRow {
  product_id: string;
  unit_code: string;
  factor: number | string;
  price_paise: number | string;
  mrp_paise: number | string | null;
  barcode: string | null;
  auto_pack: boolean;
}

export const PACK_COLUMNS = "product_id, unit_code, factor, price_paise, mrp_paise, barcode, auto_pack";

export function rowToPack(row: PackRow): PackUnit {
  return {
    unitCode: row.unit_code,
    factor: Number(row.factor),
    pricePaise: Number(row.price_paise),
    mrpPaise: num(row.mrp_paise),
    barcode: row.barcode,
    autoPack: row.auto_pack,
  };
}

/** Active pack sizes of every product, by product id. */
export async function loadPacks(db: Db, businessId: string): Promise<Map<string, PackUnit[]>> {
  const out = new Map<string, PackUnit[]>();
  const { data, error } = await db
    .from("product_units")
    .select(PACK_COLUMNS)
    .eq("business_id", businessId)
    .eq("is_active", true)
    .order("factor", { ascending: true })
    .limit(5000);
  if (error) {
    console.error("[retail] could not load pack sizes", error.message);
    return out;
  }
  for (const row of (data ?? []) as PackRow[]) out.set(row.product_id, [...(out.get(row.product_id) ?? []), rowToPack(row)]);
  return out;
}

// ── Settings ────────────────────────────────────────────────────────────────

export interface RetailSettingsRow {
  scale_enabled: boolean;
  scale_prefixes: string[];
  scale_code_digits: number;
  scale_value: "weight" | "price";
  scale_weight_decimals: number;
  scale_label_is_net: boolean;
}

export const RETAIL_SETTINGS_COLUMNS =
  "scale_enabled, scale_prefixes, scale_code_digits, scale_value, scale_weight_decimals, scale_label_is_net";

export function rowToScale(row: RetailSettingsRow | null): ScaleSettings {
  if (!row) return DEFAULT_SCALE_SETTINGS;
  return {
    enabled: row.scale_enabled,
    prefixes: row.scale_prefixes?.length ? row.scale_prefixes : DEFAULT_SCALE_SETTINGS.prefixes,
    codeDigits: Number(row.scale_code_digits) || 5,
    value: row.scale_value,
    weightDecimals: Number(row.scale_weight_decimals),
    labelIsNet: row.scale_label_is_net,
  };
}

export async function loadScaleSettings(ctx: Ctx): Promise<ScaleSettings> {
  const { data, error } = await ctx.supabase
    .from("retail_settings")
    .select(RETAIL_SETTINGS_COLUMNS)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  if (error) return DEFAULT_SCALE_SETTINGS;
  return rowToScale(data as RetailSettingsRow | null);
}
