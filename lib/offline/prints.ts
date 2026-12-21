import type { QueueRow } from "./types";

/**
 * Prints of a bill made on this device (D20: T2's printer jams on K2-0207 while
 * offline and Aman presses Print three times). The slip of every print after the
 * first says "DUPLICATE · reprint N", like the server's print page. While the bill
 * has not synced yet, the count rides on it (`meta.offline_prints`), so the server
 * logs those prints when it arrives (20261223040200) and they show under reprints.
 * Pure, unit tested.
 */

/** The reprint number the next slip prints: 0 for the original. */
export function nextReprintNo(row: Pick<QueueRow, "prints">): number {
  return Math.max(0, Math.floor(row.prints ?? 0));
}

/** What to save on the bill after one more print. */
export function afterPrint(row: Pick<QueueRow, "prints" | "status" | "input">): Partial<QueueRow> {
  const prints = nextReprintNo(row) + 1;
  if (row.status === "synced") return { prints };
  return { prints, input: { ...row.input, meta: { ...(row.input.meta ?? {}), offline_prints: Math.min(prints, 20) } } };
}
