"use client";

import Link from "next/link";
import { useEffect, useEffectEvent, useRef, useState, useTransition } from "react";
import { toast } from "sonner";
import { useShelf } from "@/components/both/use-shelf";
import { VoidQuantity, asksVoidQuantity } from "@/components/both/void-quantity";
import { RewardsPanel } from "@/components/loyalty/rewards-panel";
import {
  ArrowLeft,
  BadgeCheck,
  BellRing,
  ChefHat,
  ChevronUp,
  Clock,
  Merge,
  MoreVertical,
  NotebookPen,
  Printer,
  ReceiptText,
  RotateCcw,
  TableProperties,
  UserRoundCog,
  Users,
  XCircle,
  type LucideIcon,
} from "lucide-react";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import type { GstScheme } from "@/lib/gst";
import { formatQty } from "@/lib/money";
import { loadFloorAction } from "@/lib/orders/actions";
import { OFFLINE_MESSAGE } from "@/lib/orders/errors";
import { canEditItems, groupOrderItems, isUnsent, mergeableLine, openBillNo, orderTotals, readyItemIds } from "@/lib/orders/order-lines";
import { dishIndex, dishQuantities, foodTypeIndex, formatPrice, needsChoice } from "@/lib/orders/picker";
import { formatClock, formatElapsed, minutesSince } from "@/lib/orders/time";
import type { FloorTarget, MergeTarget } from "@/lib/orders/types";
import type { CatalogProduct } from "@/lib/pos/types";
import { newClientUuid } from "@/lib/pos/uuid";
import {
  acceptOrderAction,
  addOrderItemsAction,
  cancelOrderAction,
  compOrderItemAction,
  handOverOrderAction,
  mergeOrdersAction,
  moveOrderAction,
  rejectOrderAction,
  removeOrderItemAction,
  sendKotAction,
  setItemStatusAction,
  setOrderBilledAction,
  updateOrderAction,
  updateOrderItemAction,
  voidOrderItemAction,
} from "@/lib/restaurant/actions";
import { CHANNEL, ORDER_STATUS, ORDER_TYPE, itemDisplayName, orderTitle } from "@/lib/restaurant/labels";
import type { MenuDish, OrderDetail, OrderItemRow, OrderMenu } from "@/lib/restaurant/types";
import { useAppRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { DishDialog, type DishEntry } from "./dish-dialog";
import { MenuPicker } from "./menu-picker";
import { DetailsDialog, MergeDialog, MoveTableDialog, NoteDialog } from "./order-dialogs";
import { OrderPanel, type PanelHandlers, type PanelState } from "./order-panel";
import { cancelSlipUrl } from "@/components/both/cancel-slip-url";
import { closePrintWindow, kotPrintUrl, openBlankPrintWindow, openPrintView, showInPrintWindow } from "./print-window";
import { REASONS, ReasonDialog } from "./reason-dialog";
import { useNow, useOnline } from "./use-live";
import { callAction, useOrderAction } from "./use-order-action";
import { useApproval } from "@/components/approvals/ask-manager-dialog";
import { cancelOrderApprovedAction, compOrderItemApprovedAction, voidOrderItemApprovedAction } from "@/lib/approvals/actions";
import { HandOverDialog } from "@/components/cafe/hand-over-dialog";
import { KitchenIssues } from "@/components/cafe/kitchen-issues";
import { CafeOfflineBar } from "@/components/cafe/offline/cafe-offline-bar";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { recordVoidWastageAction, setShelfServedAction } from "@/lib/cafe/actions";
import { stillToPay } from "@/lib/cafe/paid-bills";
import { orderBillOptions } from "@/lib/restaurant/bill";

/** A quantity being changed: shown at once, saved shortly after the last tap. */
interface Draft {
  qty: number;
  /**
   * `updated_at` of the line when the change started. Once saved, the draft is
   * shown only until the refreshed line arrives (any newer row wins).
   */
  seen: string | null;
  /** Not saved yet. */
  pending: boolean;
}

type DialogState =
  | { kind: "note"; item: OrderItemRow }
  | { kind: "void"; item: OrderItemRow }
  | { kind: "comp"; item: OrderItemRow }
  | { kind: "cancel" | "reject" | "move" | "merge" | "details" | "handover" }
  | null;

/** Taps on the same dish within this time go to the server as one line. */
const TAP_FLUSH_MS = 350;
/** Quantity steps are saved this long after the last tap. */
const DRAFT_FLUSH_MS = 450;
/** A line just added (not yet in the refreshed order) can take more taps for this long. */
const RECENT_LINE_MS = 20_000;

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/** No shelf goods: an outlet that is a café only. */
const NO_SHELF: CatalogProduct[] = [];

export interface OrderScreenProps {
  detail: OrderDetail;
  menu: OrderMenu;
  business: { gst_scheme: GstScheme; round_off_enabled: boolean };
  /** The order's outlet prints a KOT from this device when it is sent. */
  kotPrint: boolean;
  /** Name of the order's outlet when it is not the active one (live updates follow the active outlet). */
  foreignOutlet: string | null;
  can: { void: boolean; settle: boolean; manageMenu: boolean; /** No orders.void: cancel / free after the KOT with a manager's PIN. */ askManager?: boolean };
  /**
   * Shelf goods a shop-and-café counter adds to the order (packed bread, cold drinks, sweets by
   * weight): handed over at once, never sent to the kitchen, paid on the same bill. Null elsewhere.
   */
  shelf?: {
    catalog: CatalogProduct[];
    allowNegativeStock: boolean;
    /** Café: the outlet serves shelf goods at the table on dine-in orders (each line then has an "At the table / Take away" switch). */
    servedAtTable?: boolean;
  } | null;
  /** App order or own delivery strip (components/channels), shown with the banners. */
  banner?: React.ReactNode;
}

/**
 * The order screen: menu picker on the left, the order on the right (on a
 * phone, the order opens as a sheet from the bottom bar). Taps are batched and
 * saved in order through one queue, so fast tapping never loses a dish and
 * "Send to kitchen" / "Pay" always wait for what is still being saved.
 */
export function OrderScreen({ detail, menu, business, kotPrint, foreignOutlet, can, shelf, banner }: OrderScreenProps) {
  const { order, items, kots, table } = detail;
  const router = useAppRouter();
  const online = useOnline();
  const now = useNow();
  const act = useOrderAction();
  const approval = useApproval();
  const [sending, startSending] = useTransition();
  const [leaving, startLeaving] = useTransition();

  const [pendingTaps, setPendingTaps] = useState<Record<string, number>>({});
  const [drafts, setDrafts] = useState<Record<string, Draft>>({});
  const [hidden, setHidden] = useState<Record<string, true>>({});
  const [saving, setSaving] = useState(0);
  const [dish, setDish] = useState<MenuDish | null>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [sheetOpen, setSheetOpen] = useState(false);
  const [floor, setFloor] = useState<{ tables: FloorTarget[]; orders: MergeTarget[] } | null>(null);
  /** How many of the dish being cancelled (a part cancel goes to the kitchen as "×1 CANCELLED"). */
  const [voidQty, setVoidQty] = useState(1);
  /** Café: a dish cancelled before the kitchen marked it started was already made (log it as wastage). */
  const [voidWasted, setVoidWasted] = useState(false);

  // What queued work and timers read later (after more renders).
  const live = useRef({ items, status: order.status, bills: detail.bills });
  const draftsRef = useRef<Record<string, Draft>>({});
  const notesRef = useRef<Record<string, string | null>>({});
  const hiddenRef = useRef(new Set<string>());
  const tapsRef = useRef<Record<string, number>>({});
  const recent = useRef(new Map<string, { id: string; quantity: number; at: number }>());
  /** Lines this device sent to the kitchen, though the order on screen may still show them as not sent. */
  const sentRef = useRef(new Set<string>());
  /** A KOT is on its way (a double tap must not send a second, empty one). */
  const sendingRef = useRef(false);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const tapTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const draftTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => {
    live.current = { items, status: order.status, bills: detail.bills };
    // A note override is no longer needed once the order shows it.
    for (const item of items) {
      if (item.id in notesRef.current && notesRef.current[item.id] === item.note) delete notesRef.current[item.id];
    }
  }, [items, order.status, detail.bills]);

  // Shelf goods (shop-and-café counter): saved through the same queue as the dishes.
  const shelfPart = useShelf({
    orderId: order.id,
    catalog: shelf?.catalog ?? NO_SHELF,
    allowNegativeStock: shelf?.allowNegativeStock ?? true,
    items,
    getItems: () => live.current.items,
    openBill: () => openBillNo(live.current.items, live.current.bills),
    enqueue,
    refuse,
    report: act.report,
    // Café: on a dine-in order a shelf item is served at the table (restaurant service) or taken away.
    // Only once the owner turned it on for the outlet (Menu > Happy hour), or to switch back a line already served.
    onServed:
      order.order_type === "dine_in" && (shelf?.servedAtTable || items.some((i) => i.is_shelf && i.restaurant_service))
        ? (item, served) => {
            if (refuse()) return;
            act.run(() => setShelfServedAction({ item_id: item.id, served }), {
              success: served ? `${itemDisplayName(item)} served at the table` : `${itemDisplayName(item)} to take away`,
              context: "item",
            });
          }
        : null,
  });

  // ── What the screen shows ──────────────────────────────────────────────────
  const visible = items.filter((i) => !hidden[i.id] && !shelfPart.isHidden(i.id));
  const quantityOf = (item: OrderItemRow): number => {
    const d = drafts[item.id];
    return d && (d.pending || d.seen === item.updated_at) ? d.qty : item.quantity;
  };
  const shownQuantities: Record<string, number> = {};
  for (const i of visible) shownQuantities[i.id] = i.is_shelf ? shelfPart.quantityOf(i) : quantityOf(i);

  const grouped = groupOrderItems(visible, kots);
  const totals = orderTotals(visible, order, business, shownQuantities);
  // A split table where some guests paid: their dishes are marked paid and the total is what is still to pay.
  const paidSoFar =
    order.status === "open" || order.status === "billed"
      ? stillToPay(
          visible.map((i) => ({ ...i, quantity: shownQuantities[i.id] ?? i.quantity })),
          detail.bills,
          orderBillOptions(order, business),
        )
      : null;
  const index = dishIndex(menu.categories);
  const foodTypes = foodTypeIndex(menu.categories);
  const quantities = dishQuantities(
    visible.map((i) => ({ ...i, quantity: shownQuantities[i.id] })),
    index,
    pendingTaps,
  );
  const adding = Object.entries(pendingTaps)
    .filter(([, n]) => n > 0)
    .map(([id, n]) => ({ key: id, label: index.get(id)?.name ?? "dish", quantity: n }));
  const unsentCount = grouped.unsent.length + adding.length;
  const readyCount = visible.filter((i) => i.status === "ready").length;
  const itemQuantity =
    visible.filter((i) => i.status !== "void").reduce((sum, i) => sum + shownQuantities[i.id], 0) + adding.reduce((s, a) => s + a.quantity, 0);

  const status = order.status;
  const title = orderTitle({ order_type: order.order_type, order_no: order.order_no, table_name: table?.name ?? null });
  const minutes = minutesSince(order.created_at, now);
  const showPicker = status === "open" || status === "pending" || status === "billed";
  const canPay = can.settle && (status === "open" || status === "billed") && totals.itemCount > 0;
  const blocked = !online
    ? OFFLINE_MESSAGE
    : status === "billed"
      ? "The check is printed. Reopen the order to add dishes."
      : status === "settled"
        ? "This order is paid. Start a new order for more dishes."
        : status === "cancelled"
          ? "This order is cancelled."
          : null;
  const editable = online && canEditItems(status);
  const closeDialog = () => setDialog(null);

  // ── The save queue ─────────────────────────────────────────────────────────

  function enqueue(work: () => Promise<void>): Promise<void> {
    setSaving((n) => n + 1);
    const next = queue.current
      .then(work)
      .catch(() => undefined)
      .finally(() => setSaving((n) => n - 1));
    queue.current = next;
    return next;
  }

  function setDraft(id: string, draft: Draft | null) {
    const next = { ...draftsRef.current };
    if (draft) next[id] = draft;
    else delete next[id];
    draftsRef.current = next;
    setDrafts(next);
  }

  function noteFor(id: string, fallback: string | null): string | null {
    return id in notesRef.current ? notesRef.current[id] : fallback;
  }

  function bumpDraft(id: string, serverQty: number, seen: string | null, delta: number) {
    const d = draftsRef.current[id];
    const current = d && (d.pending || d.seen === seen) ? d.qty : serverQty;
    setDraft(id, { qty: round3(current + delta), seen, pending: true });
    clearTimeout(draftTimer.current);
    draftTimer.current = setTimeout(() => void flushDrafts(), DRAFT_FLUSH_MS);
  }

  /** The unsent line more taps on this product should go to (from the order, or one just added). */
  function knownLine(productId: string, now: number): { id: string; quantity: number; seen: string | null } | null {
    const { items: current, status: orderStatus } = live.current;
    const candidates = current.filter((i) => !hiddenRef.current.has(i.id) && !notesRef.current[i.id] && !sentRef.current.has(i.id));
    const line = mergeableLine(candidates, productId, orderStatus);
    if (line) return { id: line.id, quantity: line.quantity, seen: line.updated_at };
    const r = recent.current.get(productId);
    if (r && now - r.at < RECENT_LINE_MS && !hiddenRef.current.has(r.id) && !sentRef.current.has(r.id) && !current.some((i) => i.id === r.id)) {
      return { id: r.id, quantity: r.quantity, seen: null };
    }
    return null;
  }

  function flushTaps(): Promise<void> {
    clearTimeout(tapTimer.current);
    const taps = tapsRef.current;
    tapsRef.current = {};
    const entries = Object.entries(taps).filter(([, n]) => n > 0);
    if (entries.length === 0) return queue.current;
    return enqueue(async () => {
      const adds: Array<{ product_id: string; quantity: string; client_uuid: string; bill_no?: number }> = [];
      const startedAt = Date.now();
      // Never bill 1 once it is paid: the new dishes go on the table's open bill.
      const bill = openBillNo(live.current.items, live.current.bills);
      for (const [productId, n] of entries) {
        const line = knownLine(productId, startedAt);
        if (line) bumpDraft(line.id, line.quantity, line.seen, n);
        else adds.push({ product_id: productId, quantity: String(n), client_uuid: newClientUuid(), ...(bill !== 1 ? { bill_no: bill } : {}) });
      }
      if (adds.length > 0) {
        const result = await callAction(() => addOrderItemsAction({ order_id: order.id, items: adds }));
        if (result.ok) {
          result.data.item_ids.forEach((id, i) => {
            const add = adds[i];
            if (add) recent.current.set(add.product_id, { id, quantity: Number(add.quantity), at: Date.now() });
          });
        } else {
          act.report(result.error);
        }
      }
      setPendingTaps((prev) => {
        const next = { ...prev };
        for (const [id, n] of entries) {
          const left = (next[id] ?? 0) - n;
          if (left > 0) next[id] = left;
          else delete next[id];
        }
        return next;
      });
    });
  }

  function flushDrafts(): Promise<void> {
    clearTimeout(draftTimer.current);
    const ids = Object.entries(draftsRef.current)
      .filter(([, d]) => d.pending)
      .map(([id]) => id);
    if (ids.length === 0) return queue.current;
    return enqueue(async () => {
      for (const id of ids) {
        const draft = draftsRef.current[id];
        if (!draft || !draft.pending || hiddenRef.current.has(id)) continue;
        const qty = draft.qty;
        const item = live.current.items.find((i) => i.id === id);
        const result = await callAction(() =>
          updateOrderItemAction({ item_id: id, quantity: String(qty), note: noteFor(id, item?.note ?? null) }),
        );
        const latest = draftsRef.current[id];
        if (result.ok) {
          if (latest && latest.qty === qty) setDraft(id, { ...latest, pending: false });
          for (const r of recent.current.values()) if (r.id === id) r.quantity = qty;
        } else {
          setDraft(id, null);
          act.report(result.error, "item");
        }
      }
    });
  }

  /** Everything tapped so far is on the server. */
  async function flushAll() {
    await flushTaps();
    await flushDrafts();
    await queue.current;
  }

  // Leaving the screen with taps not yet saved: save them anyway.
  const saveOnLeave = useEffectEvent(() => {
    void flushTaps().then(() => flushDrafts());
  });
  useEffect(() => () => saveOnLeave(), []);

  // ── Adding and changing lines ─────────────────────────────────────────────

  function refuse(): boolean {
    if (!blocked) return false;
    toast.error(blocked, status === "billed" && online ? { action: { label: "Reopen", onClick: reopen } } : undefined);
    return true;
  }

  function pick(d: MenuDish) {
    if (refuse() || d.sold_out) return;
    if (needsChoice(d)) {
      setDish(d);
      return;
    }
    // While a KOT is on its way, a tap never adds to a line that may be going with it.
    const line = sending
      ? null
      : mergeableLine(
          visible.filter((i) => !notesRef.current[i.id] && !sentRef.current.has(i.id)),
          d.id,
          status,
        );
    if (line) {
      bumpDraft(line.id, line.quantity, line.updated_at, 1);
      return;
    }
    tapsRef.current[d.id] = (tapsRef.current[d.id] ?? 0) + 1;
    setPendingTaps((prev) => ({ ...prev, [d.id]: (prev[d.id] ?? 0) + 1 }));
    clearTimeout(tapTimer.current);
    tapTimer.current = setTimeout(() => void flushTaps(), TAP_FLUSH_MS);
  }

  async function addEntry(entry: DishEntry): Promise<boolean> {
    if (refuse()) return false;
    let added = false;
    await enqueue(async () => {
      const bill = openBillNo(live.current.items, live.current.bills);
      const result = await callAction(() =>
        addOrderItemsAction({
          order_id: order.id,
          items: [
            {
              product_id: entry.product_id,
              quantity: entry.quantity,
              modifier_ids: entry.modifier_ids,
              note: entry.note,
              client_uuid: entry.client_uuid,
              ...(bill !== 1 ? { bill_no: bill } : {}),
            },
          ],
        }),
      );
      added = result.ok;
      if (result.ok) toast.success(`Added ${entry.quantity} × ${entry.label}`, { duration: 1500 });
      else act.report(result.error);
    });
    return added;
  }

  function remove(item: OrderItemRow) {
    if (refuse()) return;
    hiddenRef.current.add(item.id);
    setHidden((h) => ({ ...h, [item.id]: true }));
    setDraft(item.id, null);
    for (const [productId, r] of recent.current) if (r.id === item.id) recent.current.delete(productId);
    void enqueue(async () => {
      const result = await callAction(() => removeOrderItemAction({ item_id: item.id }));
      if (!result.ok) {
        hiddenRef.current.delete(item.id);
        setHidden((h) => {
          const next = { ...h };
          delete next[item.id];
          return next;
        });
        act.report(result.error, "item");
      }
    });
  }

  function saveNote(item: OrderItemRow, note: string | null) {
    closeDialog();
    if (refuse()) return;
    notesRef.current[item.id] = note;
    void enqueue(async () => {
      const result = await callAction(() => updateOrderItemAction({ item_id: item.id, quantity: null, note }));
      if (!result.ok) {
        delete notesRef.current[item.id];
        act.report(result.error, "item");
      }
    });
  }

  const handlers: PanelHandlers = {
    onStep: (item, delta) => {
      if (refuse()) return;
      const next = round3(quantityOf(item) + delta);
      if (next <= 0) return remove(item);
      if (next > 9999) return;
      bumpDraft(item.id, item.quantity, item.updated_at, delta);
    },
    onRemove: remove,
    onNote: (item) => setDialog({ kind: "note", item }),
    onVoid: (item) => {
      setVoidQty(asksVoidQuantity(item.quantity) ? 1 : item.quantity);
      setVoidWasted(false);
      setDialog({ kind: "void", item });
    },
    onComp: (item) => setDialog({ kind: "comp", item }),
    onUncomp: (item) =>
      act.run(() => compOrderItemAction({ item_id: item.id, comp: false }), {
        success: `${itemDisplayName(item)} is charged again`,
        context: "item",
      }),
    onServe: (item) =>
      act.run(() => setItemStatusAction({ item_ids: [item.id], status: "served" }), {
        success: `${itemDisplayName(item)} served`,
        context: "item",
      }),
    onSend: sendToKitchen,
    onPrintCheck: printCheck,
    onPay: pay,
    onHandOver: () =>
      act.run(() => handOverOrderAction({ order_id: order.id }), { success: `${title} handed over` }),
    onServeReady: () =>
      act.run(() => setItemStatusAction({ item_ids: readyItemIds(visible), status: "served" }), {
        success: "Ready dishes served",
        context: "item",
      }),
  };

  // ── Order actions ─────────────────────────────────────────────────────────

  function sendToKitchen() {
    if (!online) {
      toast.error(OFFLINE_MESSAGE);
      return;
    }
    if (sendingRef.current) return;
    sendingRef.current = true;
    // Opened inside the tap, or the browser would block it once the server answers.
    const win = kotPrint ? openBlankPrintWindow() : null;
    startSending(async () => {
      try {
        await sendQueued(win);
      } finally {
        sendingRef.current = false;
      }
    });
  }

  /** Save what is still on its way, then send the KOT through the same queue. */
  async function sendQueued(win: Window | null) {
    await flushAll();
    // The KOT goes through the save queue too: taps made while it is on its way are saved after it.
    await enqueue(async () => {
      const result = await callAction(() => sendKotAction({ order_id: order.id }));
      if (result.ok) {
        for (const i of live.current.items) if (isUnsent(i)) sentRef.current.add(i.id);
        for (const r of recent.current.values()) sentRef.current.add(r.id);
        recent.current.clear();
        const n = result.data.item_count;
        toast.success(`KOT #${result.data.kot_no} sent to the kitchen`, { description: `${n} ${n === 1 ? "dish" : "dishes"}` });
        if (kotPrint) showInPrintWindow(win, kotPrintUrl(order.id, result.data.kot_id), (url) => router.push(url));
      } else {
        closePrintWindow(win);
        act.report(result.error);
      }
    });
  }

  function printCheck() {
    if (!online) {
      toast.error(OFFLINE_MESSAGE);
      return;
    }
    const url = `/app/orders/${order.id}/check`;
    const win = openBlankPrintWindow("Preparing the check…");
    startLeaving(async () => {
      await flushAll();
      showInPrintWindow(win, url, (u) => router.push(u), "check");
    });
  }

  function pay() {
    startLeaving(async () => {
      await flushAll();
      router.push(`/app/orders/${order.id}/settle`);
    });
  }

  function reopen() {
    act.run(() => setOrderBilledAction({ order_id: order.id, billed: false }), { success: "Order reopened. You can add dishes again." });
  }

  function accept() {
    act.run(() => acceptOrderAction({ order_id: order.id }), { success: `Order #${order.order_no} accepted` });
  }

  /** Taps still on their way go into this order first, then it moves into the other one. */
  function mergeInto(target: MergeTarget) {
    startLeaving(async () => {
      await flushAll();
      act.run(() => mergeOrdersAction({ from_order_id: order.id, into_order_id: target.id }), {
        success: `Merged into ${target.title}`,
        onSuccess: () => router.push(`/app/orders/${target.id}`),
      });
    });
  }

  function openFloor(kind: "move" | "merge") {
    setFloor(null);
    setDialog({ kind });
    void (async () => {
      const result = await callAction(() => loadFloorAction({ outlet_id: order.outlet_id, order_id: order.id }));
      if (result.ok) setFloor(result.data);
      else {
        act.report(result.error);
        setDialog(null);
      }
    })();
  }

  const reasonDialog =
    dialog?.kind === "void" || dialog?.kind === "comp" || dialog?.kind === "cancel" || dialog?.kind === "reject" ? dialog : null;

  const panelState: PanelState = {
    order,
    grouped,
    totals,
    paidSoFar,
    foodTypes,
    quantityOf,
    adding,
    // No quantity changes while a KOT is on its way (the line may be going with it).
    editable: editable && !sending,
    online,
    saving: saving > 0,
    sending: sending || leaving,
    busy: act.pending || leaving,
    canVoid: can.void || !!can.askManager,
    canSettle: can.settle,
    unsentCount,
    readyCount,
    handOver: !order.table_id,
    kotPrint,
    kotPrintHref: (kotId) => kotPrintUrl(order.id, kotId),
    // Reward points of the order's guest (give a reward before the bill). The panel shows
    // nothing while points are off for the business.
    // Shelf lines show on every order that has them (also once it is paid). A cancelled order's
    // goods were never paid for and never left the stock: they are back on the shelf.
    shelfSection: status === "cancelled" ? null : shelfPart.renderSection(editable && !sending),
    shelfCount: status === "cancelled" ? 0 : shelfPart.lineCount,
    shelfQuantity: status === "cancelled" ? 0 : shelfPart.quantity,
    rewards:
      status === "open" || status === "billed" ? (
        <RewardsPanel orderId={order.id} customerId={order.customer_id} paidBills={detail.bills.filter((b) => !!b.invoice_id).length} />
      ) : null,
  };

  return (
    <div className="flex h-full flex-col">
      {/* ── Header ── */}
      <div className="flex shrink-0 items-center gap-1.5 border-b bg-background px-1.5 py-1.5 sm:gap-2 sm:px-3">
        <Link
          href="/app/orders"
          aria-label="Back to orders"
          className="inline-flex size-11 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none hover:bg-muted hover:text-foreground focus-visible:ring-3 focus-visible:ring-ring/50"
        >
          <ArrowLeft className="size-5" aria-hidden />
        </Link>
        <div className="min-w-0 flex-1">
          <h1 className="flex min-w-0 items-baseline gap-1.5 text-lg leading-tight font-bold">
            <span className="truncate">{title}</span>
            <span className="tabular shrink-0 text-sm font-normal text-muted-foreground">#{order.order_no}</span>
          </h1>
          <p className="flex min-w-0 items-center gap-1.5 truncate text-xs text-muted-foreground">
            <span>{ORDER_TYPE[order.order_type].label}</span>
            {order.guests ? (
              <span className="inline-flex items-center gap-0.5">
                · <Users className="size-3" aria-hidden /> {order.guests}
              </span>
            ) : null}
            {minutes !== null ? (
              <span className="tabular inline-flex items-center gap-0.5">
                · <Clock className="size-3" aria-hidden /> {formatElapsed(minutes)}
              </span>
            ) : null}
            {order.customer_name ? <span className="truncate">· {order.customer_name}</span> : null}
          </p>
        </div>
        <StatusBadge className="hidden sm:inline-flex" label={ORDER_STATUS[status].label} tone={ORDER_STATUS[status].tone} />
        <OrderMenu
          status={status}
          isDineIn={order.order_type === "dine_in"}
          hasItems={totals.itemCount > 0}
          lastKotHref={kots.length > 0 ? kotPrintUrl(order.id, kots[kots.length - 1].id) : null}
          online={online}
          onDetails={() => setDialog({ kind: "details" })}
          onMove={() => openFloor("move")}
          onMerge={() => openFloor("merge")}
          onPrintCheck={printCheck}
          onReopen={reopen}
          onCancel={() => setDialog({ kind: status === "pending" ? "reject" : "cancel" })}
          onHandOver={() => setDialog({ kind: "handover" })}
        />
      </div>

      {/* ── Banners ── */}
      <div className="shrink-0 space-y-2 empty:hidden [&>*]:mx-2 [&>*:first-child]:mt-2 sm:[&>*]:mx-3">
        <CafeOfflineBar
          businessId={order.business_id}
          outletId={order.outlet_id}
          outletName=""
          menu={menu}
          target={
            status === "open" || status === "billed"
              ? {
                  orderId: order.id,
                  orderNo: order.order_no,
                  orderType: order.order_type === "dine_in" ? "dine_in" : "takeaway",
                  tableId: order.table_id,
                  tableName: table?.name ?? null,
                  customerName: order.customer_name,
                }
              : null
          }
        />
        <KitchenIssues
          issues={items
            .filter((i) => i.kitchen_issue_at && !i.kitchen_issue_seen_at)
            .map((i) => ({ id: i.id, order_id: i.order_id, name: itemDisplayName(i), quantity: i.quantity, reason: i.kitchen_issue ?? null }))}
          onSwap={showPicker ? () => setSheetOpen(false) : undefined}
        />
        {banner}
        {foreignOutlet ? (
          <Banner tone="amber">
            This order belongs to <strong>{foreignOutlet}</strong>. Switch to that outlet in the top bar to see changes from other devices.
          </Banner>
        ) : null}
        {status === "pending" ? (
          <Banner tone="amber" icon={BellRing}>
            <span className="flex-1">
              <strong>{CHANNEL[order.channel].label} order waiting for you.</strong> Check the dishes, then accept it or send it straight to the kitchen.
            </span>
            <span className="flex shrink-0 gap-2">
              <Button size="sm" variant="outline" disabled={!online || act.pending} onClick={accept}>
                Accept
              </Button>
              <Button size="sm" variant="destructive" disabled={!online || act.pending} onClick={() => setDialog({ kind: "reject" })}>
                Reject
              </Button>
            </span>
          </Banner>
        ) : null}
        {status === "billed" ? (
          <Banner tone="indigo" icon={Printer}>
            <span className="flex-1">
              <strong>Check printed</strong>
              {order.billed_at ? ` at ${formatClock(order.billed_at)}` : ""}. Reopen to add items.
            </span>
            <Button size="sm" variant="outline" className="shrink-0" disabled={!online || act.pending} onClick={reopen}>
              <RotateCcw aria-hidden />
              Reopen
            </Button>
          </Banner>
        ) : null}
        {order.payment_claimed_at && status !== "settled" && status !== "cancelled" ? (
          <Banner tone="green" icon={BadgeCheck}>
            <span className="flex-1">
              Guest says they paid by UPI at {formatClock(order.payment_claimed_at)}. Check your UPI app before settling.
            </span>
            {canPay ? (
              <Button size="sm" className="shrink-0" disabled={leaving} onClick={pay}>
                Settle
              </Button>
            ) : null}
          </Banner>
        ) : null}
        {status === "settled" ? (
          <Banner tone="green" icon={BadgeCheck}>
            <span className="flex-1">
              <strong>Paid</strong>
              {order.settled_at ? ` at ${formatClock(order.settled_at)}` : ""}. Dishes can no longer be added; start a new order for more.
            </span>
            {detail.bills.filter((b) => b.invoice_id).map((b) => (
              <Button key={b.id} asChild size="sm" variant="outline" className="shrink-0">
                <Link href={`/app/sales/${b.invoice_id}`}>{detail.bills.length > 1 ? `Bill ${b.bill_no}` : "View bill"}</Link>
              </Button>
            ))}
          </Banner>
        ) : null}
        {status === "cancelled" ? (
          <Banner tone="red" icon={XCircle}>
            <span className="flex-1">
              <strong>Cancelled</strong>
              {order.cancel_reason ? `: ${order.cancel_reason}` : ""}
            </span>
          </Banner>
        ) : null}
      </div>

      {/* ── Body ── */}
      {showPicker ? (
        <div className="flex min-h-0 flex-1">
          <div className="flex min-w-0 flex-1 flex-col">
            <MenuPicker
              categories={menu.categories}
              quantities={quantities}
              blocked={blocked}
              canManageMenu={can.manageMenu}
              onPick={pick}
              shelf={shelf ? shelfPart.pickerFor(blocked) : undefined}
            />
          </div>
          <aside aria-label="Order" className="hidden w-[340px] shrink-0 flex-col border-l bg-background md:flex lg:w-[400px]">
            <OrderPanel state={panelState} handlers={handlers} />
          </aside>
        </div>
      ) : (
        <div className="min-h-0 flex-1">
          <div className="mx-auto flex h-full max-w-2xl flex-col bg-background md:border-x">
            <OrderPanel state={panelState} handlers={handlers} />
          </div>
        </div>
      )}

      {/* ── Phone bottom bar ── */}
      {showPicker ? (
        <div className="flex shrink-0 items-center gap-2 border-t bg-background px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))] md:hidden">
          <button
            type="button"
            onClick={() => setSheetOpen(true)}
            aria-label={`Show the order: ${formatQty(itemQuantity)} items, ${paidSoFar ? `still to pay ${formatPrice(paidSoFar.stillToPayPaise)}` : formatPrice(totals.totalPaise)}`}
            className="flex h-12 min-w-0 flex-1 items-center gap-2 rounded-xl border bg-background px-3 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
          >
            <span className="tabular flex h-7 min-w-7 items-center justify-center rounded-full bg-navy px-1.5 text-sm font-bold text-white">{formatQty(itemQuantity)}</span>
            <span className="tabular min-w-0 flex-1 truncate text-base font-semibold">
              {paidSoFar ? <span className="mr-1 text-xs font-normal text-muted-foreground">To pay</span> : null}
              {formatPrice(paidSoFar ? paidSoFar.stillToPayPaise : totals.totalPaise)}
            </span>
            {saving > 0 ? <span className="text-xs text-muted-foreground">Saving…</span> : null}
            <ChevronUp className="size-5 shrink-0 text-muted-foreground" aria-hidden />
          </button>
          {unsentCount > 0 ? (
            <Button size="lg" variant="brand" className="h-12 px-3" disabled={!online || sending} onClick={sendToKitchen}>
              <ChefHat aria-hidden />
              Send
              <span className="tabular rounded-full bg-navy/10 px-1.5 text-sm">{unsentCount}</span>
            </Button>
          ) : null}
          {canPay ? (
            <Button size="lg" className="h-12 px-3" disabled={leaving} onClick={pay}>
              <ReceiptText aria-hidden />
              Pay
            </Button>
          ) : null}
        </div>
      ) : null}

      <Sheet open={sheetOpen && showPicker} onOpenChange={setSheetOpen}>
        <SheetContent side="bottom" showCloseButton={false} className="h-[90dvh] gap-0 rounded-t-2xl p-0 md:hidden">
          <SheetTitle className="sr-only">{title}</SheetTitle>
          <SheetDescription className="sr-only">The dishes in this order</SheetDescription>
          <OrderPanel state={panelState} handlers={handlers} onClose={() => setSheetOpen(false)} />
        </SheetContent>
      </Sheet>

      {/* ── Dialogs ── */}
      <DishDialog dish={dish} groups={menu.modifier_groups} onOpenChange={(open) => !open && setDish(null)} onAdd={addEntry} />
      {shelf ? shelfPart.dialogs : null}
      <NoteDialog
        item={dialog?.kind === "note" ? dialog.item : null}
        currentNote={dialog?.kind === "note" ? (visible.find((i) => i.id === dialog.item.id)?.note ?? dialog.item.note) : null}
        onOpenChange={(open) => !open && closeDialog()}
        onSave={saveNote}
      />
      <ReasonDialog
        open={reasonDialog !== null}
        onOpenChange={(open) => !open && closeDialog()}
        pending={act.pending}
        destructive={reasonDialog?.kind !== "comp"}
        presets={
          reasonDialog?.kind === "comp"
            ? REASONS.comp
            : reasonDialog?.kind === "reject"
              ? REASONS.reject
              : reasonDialog?.kind === "cancel"
                ? REASONS.cancel
                : REASONS.void
        }
        title={
          reasonDialog?.kind === "void"
            ? `Cancel ${formatQty(voidQty)} × ${itemDisplayName(reasonDialog.item)}?`
            : reasonDialog?.kind === "comp"
              ? `Give ${itemDisplayName(reasonDialog.item)} free?`
              : reasonDialog?.kind === "reject"
                ? `Reject order #${order.order_no}?`
                : `Cancel ${title}?`
        }
        description={
          reasonDialog?.kind === "void"
            ? "The kitchen sees it struck through as cancelled, and it comes off the bill. The owner sees who cancelled it and why."
            : reasonDialog?.kind === "comp"
              ? "It stays on the bill at ₹0. The owner sees who gave it free and why."
              : reasonDialog?.kind === "reject"
                ? "The guest sees that the order was not accepted."
                : "Every dish is cancelled and the table is freed. This cannot be undone."
        }
        confirmLabel={
          reasonDialog?.kind === "void"
            ? "Cancel dish"
            : reasonDialog?.kind === "comp"
              ? "Give free"
              : reasonDialog?.kind === "reject"
                ? "Reject order"
                : "Cancel order"
        }
        onConfirm={(reason) => {
          if (!reasonDialog) return;
          // Without orders.void: the same action, once a manager approves it with their PIN.
          if (!can.void && can.askManager && reasonDialog.kind !== "reject") {
            const rd = reasonDialog;
            const sent = rd.kind === "cancel" ? items.some((i) => i.status !== "void" && i.status !== "new" && i.status !== "pending") : true;
            if (rd.kind === "void" || rd.kind === "comp" || sent) {
              const item = rd.kind === "void" || rd.kind === "comp" ? rd.item : null;
              // A part cancel ("1 of 2 cappuccinos") keeps the rest of the line.
              const part = !!item && rd.kind === "void" && voidQty < item.quantity;
              const qty = item ? (part ? voidQty : item.quantity) : 0;
              const label = item ? `${formatQty(qty)} × ${itemDisplayName(item)}` : title;
              void approval
                .request(rd.kind === "void" ? "void_item" : rd.kind === "comp" ? "comp_item" : "cancel_order", {
                  outletId: order.outlet_id,
                  reason,
                  amountPaise: item ? Math.round(Number(qty) * item.unit_price_paise) : null,
                  documentType: item ? "order_item" : "order",
                  documentId: item ? item.id : order.id,
                  documentLabel: `#${order.order_no} · ${label}`,
                  summary:
                    rd.kind === "void"
                      ? `Cancel ${label}. The kitchen has it already.`
                      : rd.kind === "comp"
                        ? `Give ${label} free.`
                        : `Cancel ${title}. Food has gone to the kitchen.`,
                })
                .then((granted) => {
                  if (!granted) return;
                  if (item && rd.kind === "void") {
                    act.run(
                      () => voidOrderItemApprovedAction({ item_id: item.id, reason, approval_id: granted.id, quantity: part ? String(qty) : null }),
                      {
                        success: `${part ? `${formatQty(qty)} × ` : ""}${itemDisplayName(item)} cancelled (approved by ${granted.approverName}). The kitchen sees it.`,
                        context: "item",
                        onSuccess: (data) => {
                          closeDialog();
                          if (voidWasted && item.status === "sent") void callAction(() => recordVoidWastageAction({ item_id: data.void_item_id }));
                          // After the PIN the browser no longer allows a popup: the slip is one tap away.
                          if (kotPrint && item.kot_id) {
                            const url = cancelSlipUrl(order.id, data.void_item_id);
                            toast.message("Print the cancel slip for the kitchen?", {
                              action: { label: "Print slip", onClick: () => openPrintView(url, (u) => router.push(u)) },
                              duration: 10_000,
                            });
                          }
                        },
                      },
                    );
                  } else if (item) {
                    act.run(() => compOrderItemApprovedAction({ item_id: item.id, comp: true, reason, approval_id: granted.id }), {
                      success: `${itemDisplayName(item)} is free (approved by ${granted.approverName})`,
                      context: "item",
                      onSuccess: closeDialog,
                    });
                  } else {
                    act.run(() => cancelOrderApprovedAction({ order_id: order.id, reason, approval_id: granted.id }), {
                      success: `${title} cancelled (approved by ${granted.approverName})`,
                      onSuccess: () => router.push("/app/orders"),
                    });
                  }
                });
              return;
            }
          }
          if (reasonDialog.kind === "void") {
            const item = reasonDialog.item;
            const part = voidQty < item.quantity;
            const wasteIt = voidWasted && item.status === "sent";
            // A cancel slip for the kitchen printer, opened inside the tap so the browser allows it.
            const win = kotPrint && item.kot_id ? openBlankPrintWindow("Preparing the cancel slip…") : null;
            act.run(() => voidOrderItemAction({ item_id: item.id, reason, quantity: part ? String(voidQty) : null }), {
              success: `${part ? `${formatQty(voidQty)} × ` : ""}${itemDisplayName(item)} cancelled. The kitchen sees it.`,
              context: "item",
              onSuccess: (data) => {
                closeDialog();
                if (wasteIt) void callAction(() => recordVoidWastageAction({ item_id: data.void_item_id }));
                if (win) showInPrintWindow(win, cancelSlipUrl(order.id, data.void_item_id), (url) => router.push(url), "cancel slip");
              },
              onError: () => closePrintWindow(win),
            });
          } else if (reasonDialog.kind === "comp") {
            const item = reasonDialog.item;
            act.run(() => compOrderItemAction({ item_id: item.id, comp: true, reason }), {
              success: `${itemDisplayName(item)} is free`,
              context: "item",
              onSuccess: closeDialog,
            });
          } else if (reasonDialog.kind === "reject") {
            act.run(() => rejectOrderAction({ order_id: order.id, reason }), {
              success: `Order #${order.order_no} rejected`,
              onSuccess: () => router.push("/app/orders"),
            });
          } else {
            act.run(() => cancelOrderAction({ order_id: order.id, reason }), {
              success: `${title} cancelled`,
              onSuccess: () => router.push("/app/orders"),
            });
          }
        }}
      >
        {/* Cancelling part of a line: "1 of 2 cappuccinos". */}
        {reasonDialog?.kind === "void" && asksVoidQuantity(reasonDialog.item.quantity) ? (
          <VoidQuantity value={voidQty} max={reasonDialog.item.quantity} onChange={setVoidQty} />
        ) : null}
        {/* Café: a cooked dish that is cancelled is wastage (its ingredients are used up). */}
        {reasonDialog?.kind === "void" && reasonDialog.item.status === "sent" && reasonDialog.item.product_id ? (
          <Label className="flex min-h-11 items-center gap-3 rounded-xl border px-3 py-2 text-sm font-medium">
            <Checkbox checked={voidWasted} onCheckedChange={(v) => setVoidWasted(v === true)} />
            It was already made: count it as wastage
          </Label>
        ) : null}
        {reasonDialog?.kind === "void" && reasonDialog.item.product_id && ["preparing", "ready", "served"].includes(reasonDialog.item.status) ? (
          <p className="rounded-xl bg-muted/50 px-3 py-2 text-sm text-muted-foreground">The kitchen had started it, so it is logged as wastage.</p>
        ) : null}
      </ReasonDialog>
      {approval.dialog}
      <MoveTableDialog
        open={dialog?.kind === "move"}
        onOpenChange={(open) => !open && closeDialog()}
        tables={floor?.tables ?? null}
        currentTableId={order.table_id}
        isDineIn={order.order_type === "dine_in"}
        pending={act.pending}
        onMove={(tableId) => {
          const name = floor?.tables.find((t) => t.id === tableId)?.name;
          act.run(() => moveOrderAction({ order_id: order.id, table_id: tableId }), {
            success: tableId ? `Moved to ${name && /^table\b/i.test(name) ? name : `Table ${name ?? ""}`}` : "Taken off the table",
            onSuccess: closeDialog,
          });
        }}
      />
      <MergeDialog
        open={dialog?.kind === "merge"}
        onOpenChange={(open) => !open && closeDialog()}
        orders={floor?.orders ?? null}
        thisTitle={title}
        pending={act.pending || leaving}
        onMerge={mergeInto}
      />
      <HandOverDialog
        open={dialog?.kind === "handover"}
        onOpenChange={(open) => !open && closeDialog()}
        outletId={order.outlet_id}
        orderIds={[order.id]}
        fromUser={null}
        currentWaiter={order.captain_id ?? order.created_by}
        title={`Hand ${title} to`}
      />
      <DetailsDialog
        order={order}
        open={dialog?.kind === "details"}
        onOpenChange={(open) => !open && closeDialog()}
        pending={act.pending}
        onSave={(patch) =>
          act.run(() => updateOrderAction({ order_id: order.id, ...patch }), { success: "Order details saved", onSuccess: closeDialog })
        }
      />
    </div>
  );
}

const BANNER_TONES = {
  amber: "border-amber-200 bg-amber-50 text-amber-900",
  indigo: "border-indigo-200 bg-indigo-50 text-indigo-900",
  green: "border-emerald-200 bg-emerald-50 text-emerald-900",
  red: "border-red-200 bg-red-50 text-red-900",
} as const;

function Banner({ tone, icon: Icon, children }: { tone: keyof typeof BANNER_TONES; icon?: LucideIcon; children: React.ReactNode }) {
  return (
    <div role="status" className={cn("flex flex-wrap items-center gap-2 rounded-xl border px-3 py-2 text-sm", BANNER_TONES[tone])}>
      {Icon ? <Icon className="size-4 shrink-0" aria-hidden /> : null}
      {children}
    </div>
  );
}

function OrderMenu({
  status,
  isDineIn,
  hasItems,
  lastKotHref,
  online,
  onDetails,
  onMove,
  onMerge,
  onPrintCheck,
  onReopen,
  onCancel,
  onHandOver,
}: {
  status: OrderDetail["order"]["status"];
  isDineIn: boolean;
  hasItems: boolean;
  lastKotHref: string | null;
  online: boolean;
  onDetails: () => void;
  onMove: () => void;
  onMerge: () => void;
  onPrintCheck: () => void;
  onReopen: () => void;
  onCancel: () => void;
  /** Café: hand this table to another waiter. */
  onHandOver: () => void;
}) {
  const running = status === "pending" || status === "open" || status === "billed";
  if (!running && !lastKotHref) return null;
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="icon" className="size-11 shrink-0" aria-label="More for this order">
          <MoreVertical aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-60">
        {running ? (
          <DropdownMenuItem className="min-h-11" disabled={!online} onSelect={onDetails}>
            <NotebookPen aria-hidden />
            Guests, name and note
          </DropdownMenuItem>
        ) : null}
        {running && isDineIn ? (
          <DropdownMenuItem className="min-h-11" disabled={!online} onSelect={onMove}>
            <TableProperties aria-hidden />
            Change table
          </DropdownMenuItem>
        ) : null}
        {running ? (
          <DropdownMenuItem className="min-h-11" disabled={!online} onSelect={onHandOver}>
            <UserRoundCog aria-hidden />
            Hand to another waiter
          </DropdownMenuItem>
        ) : null}
        {status === "open" ? (
          <DropdownMenuItem className="min-h-11" disabled={!online} onSelect={onMerge}>
            <Merge aria-hidden />
            Merge into another order
          </DropdownMenuItem>
        ) : null}
        {(status === "open" || status === "billed") && hasItems ? (
          <DropdownMenuItem className="min-h-11" disabled={!online} onSelect={onPrintCheck}>
            <Printer aria-hidden />
            Print check
          </DropdownMenuItem>
        ) : null}
        {status === "billed" ? (
          <DropdownMenuItem className="min-h-11" disabled={!online} onSelect={onReopen}>
            <RotateCcw aria-hidden />
            Reopen order
          </DropdownMenuItem>
        ) : null}
        {lastKotHref ? (
          <DropdownMenuItem asChild className="min-h-11">
            <a href={lastKotHref} target="_blank" rel="noreferrer">
              <ChefHat aria-hidden />
              Print last KOT again
            </a>
          </DropdownMenuItem>
        ) : null}
        {running ? (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" className="min-h-11" disabled={!online} onSelect={onCancel}>
              <XCircle aria-hidden />
              {status === "pending" ? "Reject order" : "Cancel order"}
            </DropdownMenuItem>
          </>
        ) : null}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
