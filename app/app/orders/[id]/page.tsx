import { notFound } from "next/navigation";
import { navModeOf } from "@/components/app/nav";
import { OrderChannelBar } from "@/components/channels/order-channel-bar";
import { OrderScreen } from "@/components/orders/order-screen";
import { loadOrderOnline } from "@/lib/channels/order-bar";
import { requirePage } from "@/lib/auth/context";
import { loadShelfCatalog } from "@/lib/both/load";
import { loadShelfServedDefaults } from "@/lib/cafe/queries";
import { loadOrder, loadOrderMenu } from "@/lib/restaurant/queries";

export const metadata = { title: "Order" };

/** One order: menu picker, lines, KOTs, totals. Kept live by the orders layout. */
export default async function OrderPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("orders.take");
  const { id } = await params;

  // loadOrder checks the id shape and reads under RLS (outlet access included). The menu is
  // business-wide (only stock is per outlet), so it loads alongside for the active outlet.
  const activeId = ctx.outlet?.id ?? null;
  const [detail, activeMenu] = await Promise.all([loadOrder(ctx, id), activeId ? loadOrderMenu(ctx, activeId) : null]);
  if (!detail) notFound();
  const { order } = detail;
  const orderOutlet = ctx.outlets.find((o) => o.id === order.outlet_id);
  if (!orderOutlet) notFound();
  // A shop-and-café counter also sells shelf goods on the order (one bill, one payment).
  const both = navModeOf(ctx.business.business_type, orderOutlet.kind) === "both";
  const running = order.status === "open" || order.status === "billed" || order.status === "pending";
  const [baseMenu, shelf, servedDefaults] = await Promise.all([
    activeMenu && order.outlet_id === activeId ? activeMenu : loadOrderMenu(ctx, order.outlet_id),
    both && running ? loadShelfCatalog(ctx, order.outlet_id) : null,
    // Café: the outlet turned on "shelf items on a dine-in order are served at the table".
    both && running && order.order_type === "dine_in" ? loadShelfServedDefaults(ctx, [order.outlet_id]) : null,
  ]);
  // App orders and own deliveries (lib/channels): app prices on the menu, and their strip.
  const online = await loadOrderOnline(ctx, detail, baseMenu, orderOutlet.name, orderOutlet.kot_print_enabled);
  const menu = online.menu;

  return (
    <OrderScreen
      // A different order must not inherit the taps and dialogs of the last one.
      key={order.id}
      detail={detail}
      menu={menu}
      business={{ gst_scheme: ctx.business.gst_scheme, round_off_enabled: ctx.business.round_off_enabled }}
      kotPrint={orderOutlet.kot_print_enabled}
      foreignOutlet={ctx.outlet && ctx.outlet.id !== order.outlet_id ? orderOutlet.name : null}
      can={{
        void: ctx.can("orders.void"),
        settle: ctx.can("sales.create"),
        manageMenu: ctx.can("menu.manage"),
        askManager: ctx.can("orders.take") && !ctx.can("orders.void"),
      }}
      shelf={shelf ? { catalog: shelf, allowNegativeStock: ctx.business.allow_negative_stock, servedAtTable: servedDefaults?.[order.outlet_id] === true } : null}
      banner={online.bar ? <OrderChannelBar {...online.bar} /> : null}
    />
  );
}
