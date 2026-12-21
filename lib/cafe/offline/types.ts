import type { OrderMenu } from "@/lib/restaurant/types";

/**
 * Offline café orders: what a tablet keeps while the internet is down (its own
 * IndexedDB, never the POS database), and what it sends when it is back
 * (sync_offline_order, 20261221050000_cafe_wave2.sql).
 */

/** A table as the board last saw it: free, or with a running order. */
export interface OfflineTable {
  id: string;
  name: string;
  area: string | null;
  orderId: string | null;
  orderNo: number | null;
}

/** A running order as the board or its order screen last saw it (wave 3: the order screen opens offline). */
export interface OfflineOrderRef {
  orderId: string;
  orderNo: number;
  orderType: "dine_in" | "takeaway";
  tableId: string | null;
  tableName: string | null;
  customerName: string | null;
}

/** The menu and the tables of one outlet, saved while online. */
export interface OfflineSnapshot {
  outletId: string;
  /** Device time it was saved (ms). */
  savedAt: number;
  menu: OrderMenu;
  tables: OfflineTable[];
  /** Running orders (optional: snapshots saved before wave 3 have none). */
  orders?: OfflineOrderRef[];
}

export interface OfflineKotLine {
  /** The dish (or the size of a dish) ordered. */
  productId: string;
  name: string;
  quantity: number;
  modifierIds: string[];
  modifierNames: string[];
  note: string | null;
  /** The menu price when it was taken (for the running total on the tablet only). */
  pricePaise: number;
  clientUuid: string;
}

export type OfflineKotStatus = "pending" | "syncing" | "synced" | "failed";

/** How a takeaway guest paid at the counter while offline (settled after sync). */
export interface OfflinePaid {
  mode: "cash" | "upi";
  amountPaise: number;
}

/** One KOT taken offline: one order (new, or more dishes for a running one) and its dishes. */
export interface OfflineKot {
  /** client_uuid: the server's idempotency key for the order and the KOT. */
  id: string;
  outletId: string;
  /** "T1-3": the tablet's own KOT number, printed on the slip. */
  label: string;
  deviceLabel: string;
  seq: number;
  orderType: "dine_in" | "takeaway";
  tableId: string | null;
  tableName: string | null;
  /** The running order the dishes are for (known when the tablet went offline), or null for a new order. */
  orderId: string | null;
  orderNo: number | null;
  customerName: string | null;
  note: string | null;
  lines: OfflineKotLine[];
  /** Device time the KOT was taken (ms). */
  takenAt: number;
  printed: boolean;
  paid: OfflinePaid | null;
  takenBy: string | null;
  status: OfflineKotStatus;
  attempts: number;
  lastError: string | null;
  /** Earliest time (ms) of the next automatic try. */
  nextAttemptAt: number;
  /** After sync: where it went, and anything staff should check. */
  result: { orderId: string; orderNo: number; kotNo: number; notes: string[] } | null;
  /** Staff looked at the notes / settled it: it leaves the "needs a look" list. */
  doneAt: number | null;
}

/** What the tablet needs to take a new offline KOT (the queue fills in the rest). */
export type OfflineKotDraft = Pick<
  OfflineKot,
  "orderType" | "tableId" | "tableName" | "orderId" | "orderNo" | "customerName" | "note" | "lines" | "paid" | "takenBy"
>;
