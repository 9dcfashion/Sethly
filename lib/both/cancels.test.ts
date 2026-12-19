import { describe, expect, it } from "vitest";
import {
  applyCancelSeen,
  applyItemStatus,
  cancelledItemIds,
  hasCancels,
  splitTickets,
  ticketsForStation,
  unseenCancelIds,
  type KdsCancelledItem,
  type KdsItem,
  type KdsTicket,
} from "@/lib/kitchen/tickets";
import { cancelLine, cancelReason, mergeCancels, type CancelRow } from "./cancels";

const BAR = "station-bar";
const GRILL = "station-grill";
const NOW = Date.parse("2026-12-19T10:10:00.000Z");

function item(id: string, over: Partial<KdsItem> = {}): KdsItem {
  return {
    id,
    name: "Cappuccino",
    variant_label: null,
    quantity: 1,
    unit_code: "NOS",
    modifiers: [],
    note: null,
    status: "sent",
    station_id: BAR,
    sent_at: "2026-12-19T10:00:00.000Z",
    ready_at: null,
    food_type: "veg",
    ...over,
  };
}

function cancelled(id: string, over: Partial<KdsCancelledItem> = {}): KdsCancelledItem {
  return {
    id,
    name: "Cappuccino",
    variant_label: null,
    quantity: 1,
    unit_code: "NOS",
    modifiers: [],
    note: null,
    station_id: BAR,
    reason: "guest changed mind",
    voided_at: "2026-12-19T10:05:00.000Z",
    food_type: "veg",
    ...over,
  };
}

function ticket(kotId: string, items: KdsItem[], over: Partial<KdsTicket> = {}): KdsTicket {
  return {
    kot_id: kotId,
    kot_no: Number(kotId.replace(/\D/g, "")) || 1,
    order_id: `order-${kotId}`,
    order_no: 7,
    order_type: "dine_in",
    channel: "captain",
    table_name: "4",
    customer_name: null,
    order_note: null,
    created_at: "2026-12-19T10:00:00.000Z",
    age_minutes: 10,
    items,
    all_ready: items.every((i) => i.status === "ready"),
    ...over,
  };
}

function row(itemRow: KdsCancelledItem, kotId: string, over: Partial<CancelRow["order"]> = {}): CancelRow {
  return {
    item: itemRow,
    kot: { id: kotId, kot_no: Number(kotId.replace(/\D/g, "")) || 1, created_at: "2026-12-19T09:50:00.000Z" },
    order: {
      id: `order-${kotId}`,
      order_no: 7,
      order_type: "dine_in",
      channel: "captain",
      status: "open",
      table_name: "4",
      customer_name: null,
      note: null,
      ...over,
    },
  };
}

describe("how a cancellation reads", () => {
  it("Cappuccino ×1 CANCELLED (guest changed mind)", () => {
    expect(cancelLine(cancelled("c"))).toBe("Cappuccino ×1 CANCELLED (guest changed mind)");
    expect(cancelLine(cancelled("c", { variant_label: "Large", quantity: 2, reason: null }))).toBe("Cappuccino (Large) ×2 CANCELLED");
  });

  it("drops the prefix the database adds when the whole order goes", () => {
    expect(cancelReason("Order cancelled: Guest left")).toEqual({ reason: "Guest left", wholeOrder: true });
    expect(cancelReason("Kitchen mistake")).toEqual({ reason: "Kitchen mistake", wholeOrder: false });
    expect(cancelReason(null)).toEqual({ reason: null, wholeOrder: false });
  });
});

describe("cancelled dishes on the kitchen board", () => {
  it("joins its own ticket, and a ticket with nothing else left comes back with just the cancellation", () => {
    const live = ticket("kot-12", [item("a")]);
    const merged = mergeCancels([live], [row(cancelled("c1"), "kot-12"), row(cancelled("c2", { name: "Veg puff" }), "kot-9", { status: "cancelled" })], NOW);
    expect(merged.map((t) => [t.kot_id, t.items.map((i) => i.id), cancelledItemIds(t)])).toEqual([
      ["kot-9", [], ["c2"]],
      ["kot-12", ["a"], ["c1"]],
    ]);
    expect(merged[0]).toMatchObject({ order_cancelled: true, all_ready: false, age_minutes: 20, table_name: "4" });
    // The same row twice (two loads) is shown once.
    expect(cancelledItemIds(mergeCancels(merged, [row(cancelled("c1"), "kot-12")], NOW)[1])).toEqual(["c1"]);
  });

  it("keeps a ticket with a cancellation on the main board, even when the rest is ready", () => {
    const ready = ticket("kot-1", [item("a", { status: "ready" })], { cancelled: [cancelled("c")] });
    const onlyCancel = ticket("kot-2", [], { cancelled: [cancelled("d")] });
    const plainReady = ticket("kot-3", [item("b", { status: "ready" })]);
    const empty = ticket("kot-4", []);
    const { cooking, ready: tray } = splitTickets([ready, onlyCancel, plainReady, empty]);
    expect(cooking.map((t) => t.kot_id)).toEqual(["kot-1", "kot-2"]);
    expect(tray.map((t) => t.kot_id)).toEqual(["kot-3"]);
    expect(hasCancels(ready)).toBe(true);
    expect(hasCancels(plainReady)).toBe(false);
  });

  it("shows each station its own cancellations (and unassigned ones)", () => {
    const t = ticket("kot-1", [item("a", { station_id: GRILL })], {
      cancelled: [cancelled("bar"), cancelled("none", { station_id: null }), cancelled("grill", { station_id: GRILL })],
    });
    const bar = ticketsForStation([t], BAR);
    expect(bar).toHaveLength(1);
    expect(bar[0].items).toEqual([]);
    expect(cancelledItemIds(bar[0])).toEqual(["bar", "none"]);
    expect(bar[0].all_ready).toBe(false);
    expect(ticketsForStation([ticket("kot-2", [item("x", { station_id: GRILL })])], BAR)).toEqual([]);
  });

  it("serving the rest keeps the ticket while the cancellation is unseen; Seen clears it", () => {
    const t = ticket("kot-1", [item("a", { status: "ready" })], { cancelled: [cancelled("c")] });
    const served = applyItemStatus([t], ["a"], "served", "2026-12-19T10:11:00.000Z");
    expect(served).toHaveLength(1);
    expect(served[0].items).toEqual([]);
    expect(applyCancelSeen(served, ["c"])).toEqual([]);
    const both = ticket("kot-2", [item("b")], { cancelled: [cancelled("d"), cancelled("e")] });
    expect(cancelledItemIds(applyCancelSeen([both], ["d"])[0])).toEqual(["e"]);
    expect(applyCancelSeen([both], [])).toEqual([both]);
  });

  it("chimes only for cancellations this screen has not seen", () => {
    const t = ticket("kot-1", [], { cancelled: [cancelled("old"), cancelled("new")] });
    expect(unseenCancelIds(new Set(["old"]), [t])).toEqual(["new"]);
    expect(unseenCancelIds(new Set(["old", "new"]), [t])).toEqual([]);
  });
});
