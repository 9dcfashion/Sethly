import { headers } from "next/headers";
import { BookingsStrip } from "@/components/advances/bookings-strip";
import { AppOrderButtons } from "@/components/channels/app-order-buttons";
import { OrdersBoard } from "@/components/orders/orders-board";
import { loadBoardBookings } from "@/lib/advances/queries";
import { loadBrands, loadChannels } from "@/lib/channels/queries";
import { requirePage, type AppContext } from "@/lib/auth/context";
import { loadWaitingOrders } from "@/lib/orders/queries";
import { loadActiveOrders, loadTables } from "@/lib/restaurant/queries";
import { orderTitle } from "@/lib/restaurant/labels";
import { HandOverMine } from "@/components/cafe/hand-over-mine";
import { KitchenIssues, type KitchenIssueView } from "@/components/cafe/kitchen-issues";
import { CafeOfflineBar } from "@/components/cafe/offline/cafe-offline-bar";
import { OrdersOfflineShell } from "@/components/cafe/offline/orders-offline-shell";
import { POS_SHELL_HEADER } from "@/lib/offline/protocol";
import { loadKitchenIssues } from "@/lib/cafe/queries";
import type { OfflineOrderRef, OfflineTable } from "@/lib/cafe/offline/types";

/** Running orders at the outlet this person looks after (their tables, for "Hand over my tables"). */
async function countMyTables(ctx: AppContext, outletId: string): Promise<number> {
  const { count, error } = await ctx.supabase
    .from("orders")
    .select("id", { count: "exact", head: true })
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .in("status", ["pending", "open", "billed"])
    .or(`captain_id.eq.${ctx.user.id},and(captain_id.is.null,created_by.eq.${ctx.user.id})`);
  return error ? 0 : (count ?? 0);
}

export const metadata = { title: "Orders" };

/**
 * Order id → dishes guests added from the table QR to a running order that are still
 * waiting for staff to press Send ("Staff accept each order" mode). Guest dishes are
 * the only ones saved without a staff member (created_by is null). A badge only: an
 * error just leaves it out.
 */
async function loadGuestUnsent(ctx: AppContext, outletId: string): Promise<Record<string, number>> {
  const { data, error } = await ctx.supabase
    .from("order_items")
    .select("order_id")
    .eq("business_id", ctx.business.id)
    .eq("outlet_id", outletId)
    .eq("status", "new")
    .is("created_by", null)
    .limit(1000);
  if (error) return {};
  const counts: Record<string, number> = {};
  for (const row of (data ?? []) as Array<{ order_id: string }>) counts[row.order_id] = (counts[row.order_id] ?? 0) + 1;
  return counts;
}

/** The orders board of the active outlet (the layout checks it is a restaurant). */
export default async function OrdersPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const ctx = await requirePage("orders.take");
  const sp = await searchParams;
  // From the payout check: "Add it" for an app order that never reached us.
  const startApp = typeof sp.app === "string" ? sp.app : null;
  const startRef = typeof sp.ref === "string" ? sp.ref.slice(0, 40) : "";
  const outlet = ctx.outlet;
  if (!outlet || outlet.kind !== "restaurant") return null;

  // The copy the tablet keeps for an outage (the service worker asks with a header, app/sw.ts): no orders in it,
  // only the "take orders offline" strip, which reads the menu and tables saved on the tablet.
  if ((await headers()).get(POS_SHELL_HEADER) === "1") {
    return <OrdersOfflineShell businessId={ctx.business.id} outletId={outlet.id} outletName={outlet.name} takenBy={ctx.profile.full_name || null} />;
  }

  const [orders, floor, guestUnsent, bookings, apps, brands, kitchenIssues, myTables] = await Promise.all([
    loadActiveOrders(ctx, outlet.id),
    loadTables(ctx, outlet.id),
    loadGuestUnsent(ctx, outlet.id),
    loadBoardBookings(ctx, outlet.id),
    // Food apps only: marketplace orders (Amazon, ONDC store) are billed on the billing screen.
    loadChannels(ctx).then((list) => list.filter((c) => c.kind !== "marketplace")),
    loadBrands(ctx),
    // Café (wave 2): dishes the kitchen could not make, and the tables this person looks after.
    loadKitchenIssues(ctx, outlet.id),
    countMyTables(ctx, outlet.id),
  ]);
  const waiting = await loadWaitingOrders(
    ctx,
    orders.filter((o) => o.status === "pending").map((o) => o.id),
  );
  // Dishes of an order waiting to be accepted are on no bill yet (the running total says ₹0):
  // show what the guest will pay instead, on its card and on its table.
  const expected = (id: string, total: number) => waiting.totals[id] ?? total;
  const boardOrders = orders.map((o) => (o.status === "pending" ? { ...o, total_paise: expected(o.id, o.total_paise) } : o));
  const boardFloor = {
    ...floor,
    tables: floor.tables.map((t) =>
      t.order?.status === "pending" ? { ...t, order: { ...t.order, total_paise: expected(t.order.id, t.order.total_paise) } } : t,
    ),
  };

  const titles = new Map(orders.map((o) => [o.id, orderTitle(o)]));
  const boardIssues: KitchenIssueView[] = Object.values(kitchenIssues)
    .flat()
    .map((i) => ({ ...i, title: titles.get(i.order_id) }));
  const areaNames = new Map(floor.areas.map((a) => [a.id, a.name]));
  const offlineTables: OfflineTable[] = floor.tables
    .filter((t) => t.is_active)
    .map((t) => ({
      id: t.id,
      name: t.name,
      area: t.area_id ? (areaNames.get(t.area_id) ?? null) : null,
      orderId: t.order?.id ?? null,
      orderNo: t.order?.order_no ?? null,
    }));

  // Running orders, saved on the tablet so an order screen opens with no internet too (D20).
  const offlineOrders: OfflineOrderRef[] = orders
    .filter((o) => o.status === "open" || o.status === "billed")
    .map((o) => ({
      orderId: o.id,
      orderNo: o.order_no,
      orderType: o.order_type === "dine_in" ? "dine_in" : "takeaway",
      tableId: o.table_id,
      tableName: o.table_name,
      customerName: o.customer_name,
    }));

  return (
    <OrdersBoard
      outlet={{
        id: outlet.id,
        name: outlet.name,
        service_mode: outlet.service_mode,
        kot_print_enabled: outlet.kot_print_enabled,
        kds_alert_minutes: outlet.kds_alert_minutes,
      }}
      orders={boardOrders}
      floor={boardFloor}
      waitingItems={waiting.items}
      guestUnsent={guestUnsent}
      can={{ settle: ctx.can("sales.create"), manageTables: ctx.can("tables.manage") }}
      reserved={bookings.reserved}
      top={
        <>
          <KitchenIssues issues={boardIssues} showOrderLink />
          <BookingsStrip bookings={bookings.bookings} canSeat={ctx.can("orders.take")} />
        </>
      }
      offline={
        <div className="mb-3 empty:hidden">
          <CafeOfflineBar
            businessId={ctx.business.id}
            outletId={outlet.id}
            outletName={outlet.name}
            tables={offlineTables}
            orders={offlineOrders}
            takenBy={ctx.profile.full_name || null}
          />
        </div>
      }
      extraActions={
        <>
        <HandOverMine outletId={outlet.id} userId={ctx.user.id} count={myTables} />
        <AppOrderButtons
          outletId={outlet.id}
          apps={apps.map((a) => ({ id: a.id, name: a.name }))}
          brands={brands.map((b) => ({ id: b.id, name: b.name, color: b.color }))}
          deliveries
          startWith={startApp ? { appId: startApp, ref: startRef } : null}
        />
        </>
      }
    />
  );
}
