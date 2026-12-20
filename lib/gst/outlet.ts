/**
 * GST that depends on where the food is served (D19, D01).
 *
 * Restaurant service (SAC 996331: dine-in, takeaway, room service, delivery of food) is
 * taxed by the premises, not by the dish:
 *  - a standalone restaurant or café: 5 % without input tax credit;
 *  - "specified premises" (a restaurant inside a hotel whose rooms were above ₹7,500 a
 *    night): 18 % with input tax credit.
 * The outlet carries the choice (`outlets.restaurant_gst_rate`, migration 20261221010100):
 * null keeps each dish's own rate (how every outlet worked before), 5 or 18 applies to
 * every restaurant-service line billed there. Outdoor catering (996334), rooms (996311)
 * and packed shelf goods keep their own rates. A shelf item served at a table
 * (`meta.restaurant_service`) is restaurant service: the outlet's rate, or 5 % when the
 * outlet has none.
 */

export const RESTAURANT_SERVICE_SAC = "996331";
export const DEFAULT_RESTAURANT_GST_RATE = 5;
export const RESTAURANT_GST_RATES = [5, 18] as const;
export type RestaurantGstRate = (typeof RESTAURANT_GST_RATES)[number];

/** True for a restaurant-service code (996331, or a longer code that starts with it). */
export function isRestaurantServiceCode(hsn: string | null | undefined): boolean {
  return (hsn ?? "").trim().startsWith(RESTAURANT_SERVICE_SAC);
}

/** The outlet's restaurant rate as a number, or null when each dish keeps its own. */
export function outletRestaurantRate(outlet: { restaurant_gst_rate?: number | string | null } | null | undefined): number | null {
  const raw = outlet?.restaurant_gst_rate;
  if (raw === null || raw === undefined || raw === "") return null;
  const n = Number(raw);
  return n === 5 || n === 18 ? n : null;
}

/** True when restaurant service here earns input tax credit (specified premises, 18 %). */
export function restaurantServiceHasItc(outletRate: number | null): boolean {
  return outletRate === 18;
}

/** True for a bill line that is a shelf item served at a table (`items[i].meta.restaurant_service`). */
export function isServedLine(meta: Record<string, unknown> | null | undefined): boolean {
  return meta?.restaurant_service === true;
}

/**
 * The GST rate a line must carry. `ownRate` is the product's (or the typed) rate.
 * Restaurant-service lines follow the outlet; a served shelf item is restaurant service
 * even without an outlet rate (5 %).
 */
export function expectedLineRate(args: { ownRate: number; hsn: string | null | undefined; served: boolean; outletRate: number | null }): number {
  if (args.served) return args.outletRate ?? DEFAULT_RESTAURANT_GST_RATE;
  if (args.outletRate !== null && isRestaurantServiceCode(args.hsn)) return args.outletRate;
  return args.ownRate;
}

/** Plain words for the setting (Settings → Restaurant). */
export function restaurantRateLabel(rate: number | null): string {
  if (rate === 18) return "18% with input credit (inside a hotel with rooms above ₹7,500 a night)";
  if (rate === 5) return "5% without input credit (standalone restaurant or café)";
  return "Each dish's own rate";
}
