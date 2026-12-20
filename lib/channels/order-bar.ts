import "server-only";
import type { ChannelBarProps } from "@/components/channels/order-channel-bar";
import type { AppContext } from "@/lib/auth/context";
import { loadRiders } from "@/lib/delivery/queries";
import { formatQty } from "@/lib/money";
import { billNumbers, computeOrderBill, isBillableItem, orderBillOptions } from "@/lib/restaurant/bill";
import { itemDisplayName } from "@/lib/restaurant/labels";
import type { OrderDetail, OrderMenu } from "@/lib/restaurant/types";
import { applyChannelPricing } from "./prices";
import { loadBrands, loadChannelPrices, loadChannels } from "./queries";

/**
 * What the order screen adds for online orders: the menu at app prices, and
 * the strip with the app, the charges, the rider and the delivery steps.
 * Null strip for a table order, or a counter order when there is no app set up.
 */
export async function loadOrderOnline(
  ctx: AppContext,
  detail: OrderDetail,
  menu: OrderMenu,
  outletName: string,
  kotPrint = false,
): Promise<{ menu: OrderMenu; bar: ChannelBarProps | null }> {
  const { order, items } = detail;
  const delivery = order.order_type === "delivery";
  const [apps, prices, brands, riders] = await Promise.all([
    loadChannels(ctx, { includeInactive: !!order.sales_channel_id }),
    order.sales_channel_id ? loadChannelPrices(ctx, order.sales_channel_id) : Promise.resolve(new Map<string, number>()),
    order.brand_id ? loadBrands(ctx, { includeInactive: true }) : Promise.resolve([]),
    delivery && !order.sales_channel_id ? loadRiders(ctx, order.outlet_id) : Promise.resolve([]),
  ]);
  const app = order.sales_channel_id ? (apps.find((a) => a.id === order.sales_channel_id) ?? null) : null;
  const pricedMenu = app ? applyChannelPricing(menu, { markupPercent: app.price_markup_percent, prices }) : menu;
  // Food apps only: a marketplace (Amazon, ONDC store) is billed on the billing screen.
  const active = apps.filter((a) => a.is_active && a.kind !== "marketplace");
  // "Came on an app?" only on a counter / takeaway order not yet sent to the kitchen.
  if (!app && !delivery && (order.order_type === "dine_in" || active.length === 0 || detail.kots.length > 0)) return { menu: pricedMenu, bar: null };

  let totalPaise = 0;
  try {
    totalPaise = computeOrderBill(items, orderBillOptions(order, ctx.business)).totals.totalPaise;
  } catch {
    totalPaise = 0;
  }
  const live = items.filter(isBillableItem);
  const numbers = billNumbers(items);
  const bar: ChannelBarProps = {
    order: {
      id: order.id,
      outlet_id: order.outlet_id,
      order_no: order.order_no,
      order_type: order.order_type,
      status: order.status,
      customer_name: order.customer_name,
      customer_phone: order.customer_phone,
      delivery_address: order.delivery_address,
      note: order.note,
      channel_order_ref: order.channel_order_ref ?? null,
      packing_charge_paise: order.packing_charge_paise ?? 0,
      delivery_charge_paise: order.delivery_charge_paise ?? 0,
      rider_id: order.rider_id ?? null,
      collect_mode: order.collect_mode ?? null,
      pay_with_paise: order.pay_with_paise ?? null,
      dispatched_at: order.dispatched_at ?? null,
      delivered_at: order.delivered_at ?? null,
      refused_at: order.refused_at ?? null,
      rider_handover_id: order.rider_handover_id ?? null,
    },
    app: app ? { id: app.id, name: app.name, taxByOperator: order.tax_by_operator === true, operatorGstin: app.operator_gstin } : null,
    brand: order.brand_id ? (brands.find((b) => b.id === order.brand_id)?.name ?? null) : null,
    apps: active.map((a) => ({ id: a.id, name: a.name })),
    riders: riders.map((r) => ({ id: r.id, name: r.name, phone: r.phone, float_paise: r.float_paise })),
    outletName,
    totalPaise,
    singleBill: numbers.length <= 1 && (numbers[0] ?? 1) === 1 && !detail.bills.some((b) => !!b.invoice_id),
    itemCount: live.length,
    unsentCount: items.filter((i) => i.status === "new").length,
    items: live.map((i) => ({ quantity: formatQty(i.quantity), name: itemDisplayName(i) })),
    can: { settle: ctx.can("sales.create"), void: ctx.can("orders.void") },
    kotPrint,
  };
  return { menu: pricedMenu, bar };
}
