/**
 * App prices: the same dish costs more on Swiggy than at the table. The
 * database prices every dish added to an app order (apply_channel_price in
 * migration 20261219090000); these pure functions do the same sums so the
 * menu on the order screen and the price list show what the order will say.
 */
import { Decimal } from "@/lib/money";
import type { OrderMenu } from "@/lib/restaurant/types";

/** Same as channel_marked_up(): ₹320 + 15% = ₹368, rounded to the rupee (halves up). */
export function markedUpPaise(pricePaise: number, percent: number | string | null | undefined): number {
  const pct = Number(percent ?? 0);
  if (!Number.isFinite(pct) || pct <= 0) return pricePaise;
  return new Decimal(pricePaise)
    .times(new Decimal(100).plus(pct))
    .div(10_000)
    .toDecimalPlaces(0, Decimal.ROUND_HALF_UP)
    .times(100)
    .toNumber();
}

export interface ChannelPricing {
  /** % on top of the menu price (0 = same price). */
  markupPercent: number;
  /** Exact app prices by product id. */
  prices: ReadonlyMap<string, number>;
}

/** Same as channel_price_for(): the exact app price, else the marked-up menu price (not for shelf goods). */
export function channelPrice(menuPricePaise: number, productId: string, pricing: ChannelPricing, isShelf = false): number {
  const exact = pricing.prices.get(productId);
  if (exact !== undefined) return exact;
  return isShelf ? menuPricePaise : markedUpPaise(menuPricePaise, pricing.markupPercent);
}

/** The order screen's menu with app prices, so the picker shows what the line will cost. */
export function applyChannelPricing(menu: OrderMenu, pricing: ChannelPricing): OrderMenu {
  return {
    ...menu,
    categories: menu.categories.map((category) => ({
      ...category,
      dishes: category.dishes.map((dish) => {
        const variants = dish.variants.map((v) => ({ ...v, sale_price_paise: channelPrice(v.sale_price_paise, v.id, pricing) }));
        const own = channelPrice(dish.sale_price_paise, dish.id, pricing);
        return {
          ...dish,
          sale_price_paise: own,
          variants,
          from_price_paise: variants.length > 0 ? Math.min(...variants.map((v) => v.sale_price_paise)) : own,
        };
      }),
    })),
    modifier_groups: menu.modifier_groups.map((group) => ({
      ...group,
      modifiers: group.modifiers.map((m) => ({
        ...m,
        price_paise: m.price_paise > 0 ? markedUpPaise(m.price_paise, pricing.markupPercent) : m.price_paise,
      })),
    })),
  };
}

/** "₹49 more than the menu (+15%)" for the price list. */
export function priceDifferenceText(menuPaise: number, appPaise: number): string | null {
  if (menuPaise <= 0 || appPaise === menuPaise) return null;
  const pct = new Decimal(appPaise - menuPaise).times(100).div(menuPaise).toDecimalPlaces(1).toNumber();
  return `${pct > 0 ? "+" : ""}${pct}%`;
}
