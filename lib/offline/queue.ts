/** Small pure helpers and the user-driven actions on queued bills (retry, re-issue, discard). */
import { Decimal } from "@/lib/money";
import type { CatalogProduct } from "@/lib/pos/types";
import type { SaleInput } from "@/lib/validation/sales";
import type { OfflineRepo, QueueRow, QueueStatus, StockDelta } from "./types";

/** Statuses of bills the server does not have yet. */
export const UNSYNCED: readonly QueueStatus[] = ["pending", "syncing", "failed", "conflict"];

export const isUnsynced = (row: Pick<QueueRow, "status">) => UNSYNCED.includes(row.status);

export interface QueueCounts {
  /** Waiting to be sent (includes those being sent right now). */
  pending: number;
  /** Need a person: refused by the server, or given up after repeated server errors. */
  attention: number;
  synced: number;
}

export function countQueue(rows: QueueRow[]): QueueCounts {
  const counts: QueueCounts = { pending: 0, attention: 0, synced: 0 };
  for (const row of rows) {
    if (row.status === "pending" || row.status === "syncing") counts.pending += 1;
    else if (row.status === "conflict" || row.status === "failed") counts.attention += 1;
    else counts.synced += 1;
  }
  return counts;
}

/** Stock leaving the shop on a bill: one entry per product line. */
export function stockDeltas(input: Pick<SaleInput, "lines">): StockDelta[] {
  return input.lines.filter((l) => !!l.product_id).map((l) => ({ productId: l.product_id as string, quantity: String(l.quantity) }));
}

/** Take quantities off a catalog. Products whose stock is unknown or not tracked are left alone. */
export function applyStockDeltas(catalog: CatalogProduct[], deltas: StockDelta[]): CatalogProduct[] {
  if (deltas.length === 0) return catalog;
  const sold = new Map<string, Decimal>();
  for (const d of deltas) sold.set(d.productId, (sold.get(d.productId) ?? new Decimal(0)).plus(d.quantity));
  return catalog.map((p) => {
    const qty = sold.get(p.id);
    if (!qty || p.stock === null || !p.track_inventory) return p;
    return { ...p, stock: new Decimal(p.stock).minus(qty).toNumber() };
  });
}

/**
 * A catalog fresh from the server does not know about bills still waiting on
 * this device. Take them off, so the till shows what is really on the shelf.
 */
export function subtractUnsynced(catalog: CatalogProduct[], rows: QueueRow[], outletId: string): CatalogProduct[] {
  const deltas = rows.filter((r) => r.outletId === outletId && isUnsynced(r)).flatMap((r) => stockDeltas(r.input));
  return applyStockDeltas(catalog, deltas);
}

export class QueueActionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "QueueActionError";
  }
}

/** Put a conflicted or failed bill back in line, to be sent again as it is. */
export async function retryBill(repo: OfflineRepo, clientUuid: string): Promise<void> {
  const row = await repo.getQueueRow(clientUuid);
  if (!row) throw new QueueActionError("This bill is no longer on this device");
  if (row.status === "synced") return;
  await repo.patchQueueRows([{ clientUuid, patch: { status: "pending", nextAttemptAt: 0 } }]);
}

/** Codes of a bill the server will take only with the manager's OK (wave 2 back-dating guard). */
export const BACKDATE_CODES = ["backdated", "backdated_closed"] as const;

/**
 * Who made a queued bill on this device (wave 3: meta.offline.billed_by), or null for a bill
 * queued by an older version of the app.
 */
export function billedByOf(row: Pick<QueueRow, "input">): string | null {
  const meta = (row.input.meta ?? {}) as Record<string, unknown>;
  const offline = meta.offline && typeof meta.offline === "object" ? (meta.offline as Record<string, unknown>) : null;
  return offline && typeof offline.billed_by === "string" && offline.billed_by ? offline.billed_by : null;
}

/** The person signed in made this bill (or the bill does not say who did: an older app). */
export function isOwnBill(row: Pick<QueueRow, "input">, userId: string | null | undefined): boolean {
  const by = billedByOf(row);
  return by === null || (!!userId && by === userId);
}

/**
 * The manager OK'd a back-dated bill (approval kind backdated_bill for this bill): send it
 * again carrying the approval. `redateToday`: the day it is dated has been closed, so post it
 * dated today instead (the printed slip keeps its date; the server records the original).
 */
export async function approveBackdatedBill(
  repo: OfflineRepo,
  clientUuid: string,
  /** Null: the person at the till can accept it themselves (owner / manager); the server checks that. */
  approvalId: string | null,
  /**
   * acceptedBy: the owner / manager signed in accepts SOMEONE ELSE's bill with one tap (wave 3):
   * their own user id, which the server takes only from the person syncing.
   */
  opts: { redateToday?: string; acceptedBy?: string | null } = {},
): Promise<void> {
  const row = await repo.getQueueRow(clientUuid);
  if (!row) throw new QueueActionError("This bill is no longer on this device");
  if (row.status === "synced") return;
  const meta = (row.input.meta ?? {}) as Record<string, unknown>;
  const offline = (meta.offline && typeof meta.offline === "object" ? meta.offline : {}) as Record<string, unknown>;
  const redate = opts.redateToday && row.input.invoice_date && opts.redateToday !== row.input.invoice_date;
  const input = {
    ...row.input,
    ...(redate ? { invoice_date: opts.redateToday } : {}),
    meta: {
      ...meta,
      ...(approvalId ? { backdate_approval_id: approvalId } : {}),
      offline: {
        ...offline,
        ...(redate ? { redated_from: row.input.invoice_date } : {}),
        ...(opts.acceptedBy ? { accepted_by: opts.acceptedBy } : {}),
      },
    },
  };
  await repo.patchQueueRows([{ clientUuid, patch: { input, status: "pending", nextAttemptAt: 0, lastError: null, lastCode: null } }]);
}

/**
 * The owner is the one who would OK a back-dated bill, so the server takes the owner's own
 * bill without anyone's PIN (20261222030000). The till sends such a bill again by itself:
 * dated `today` when its day has been closed (the slip keeps its date; the server records the
 * original as redated_from). Returns false when the row is not such a conflict, or when someone
 * else made it (wave 3: that one waits for the owner's tap, see approveBackdatedBill).
 */
export async function ownerAcceptBackdatedBill(repo: OfflineRepo, clientUuid: string, today: string, userId?: string | null): Promise<boolean> {
  const row = await repo.getQueueRow(clientUuid);
  if (!row || row.status !== "conflict" || !(BACKDATE_CODES as readonly string[]).includes(row.lastCode ?? "")) return false;
  if (!isOwnBill(row, userId)) return false;
  await approveBackdatedBill(repo, clientUuid, null, row.lastCode === "backdated_closed" ? { redateToday: today } : {});
  return true;
}

/**
 * Give a bill whose number was already taken the device's next number.
 * Explicit only: the printed copy carries the old number and must be reprinted.
 */
export async function reissueBill(repo: OfflineRepo, clientUuid: string): Promise<QueueRow> {
  return repo.reissueNumber(clientUuid, (row, issue) => {
    if (row.status !== "conflict" || row.lastCode !== "number_conflict") {
      throw new QueueActionError("Only a bill whose number was already used can get a new number");
    }
    const receipt = {
      ...row.receipt,
      number: issue.number,
      upi: row.receipt.upi ? { ...row.receipt.upi, uri: row.receipt.upi.uri.split(encodeURIComponent(row.number)).join(encodeURIComponent(issue.number)) } : null,
    };
    return {
      ...row,
      number: issue.number,
      fy: issue.fy,
      sequence: issue.sequence,
      input: { ...row.input, invoice_number: issue.number },
      receipt,
      status: "pending",
      attempts: 0,
      nextAttemptAt: 0,
      lastError: null,
      lastCode: null,
      reissuedFrom: row.reissuedFrom ?? row.number,
    };
  });
}

/**
 * Remove a bill the server refused. The printed copy then has no record
 * anywhere, so the caller must have confirmed by typing the bill number.
 */
export async function discardBill(repo: OfflineRepo, clientUuid: string, typedNumber: string): Promise<void> {
  const row = await repo.getQueueRow(clientUuid);
  if (!row) return;
  if (row.status !== "conflict" && row.status !== "failed") throw new QueueActionError("Only a bill the server refused can be discarded");
  if (typedNumber.trim().toUpperCase() !== row.number) throw new QueueActionError("The bill number does not match");
  await repo.deleteQueueRows([clientUuid]);
}
