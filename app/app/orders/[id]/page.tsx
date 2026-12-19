import { notFound } from "next/navigation";
import { OrderScreen } from "@/components/orders/order-screen";
import { requirePage } from "@/lib/auth/context";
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
  const menu = activeMenu && order.outlet_id === activeId ? activeMenu : await loadOrderMenu(ctx, order.outlet_id);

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
    />
  );
}
