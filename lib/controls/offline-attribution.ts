/**
 * What an offline bill says about who made it (wave 3, meta.offline written by the till:
 * lib/offline/sale.ts). Pure: shared by the bill page and the tests.
 */
export interface OfflineFacts {
  /** The person signed in on the till when the bill was made; null for a bill from an older app. */
  billedBy: string | null;
  /** The till's registration id. */
  deviceId: string | null;
  /** When the till made it (ISO). */
  madeAt: string | null;
  /** The date it was printed with, when it was posted dated today because that day was closed. */
  redatedFrom: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Null when the bill was not made offline. */
export function offlineAttribution(invoice: { source: string; meta?: unknown }): OfflineFacts | null {
  if (invoice.source !== "pos_offline") return null;
  const meta = invoice.meta && typeof invoice.meta === "object" ? (invoice.meta as Record<string, unknown>) : {};
  const off = meta.offline && typeof meta.offline === "object" ? (meta.offline as Record<string, unknown>) : {};
  const billedBy = str(off.billed_by);
  const deviceId = str(off.device_id);
  return {
    billedBy: billedBy && UUID.test(billedBy) ? billedBy : null,
    deviceId: deviceId && UUID.test(deviceId) ? deviceId : null,
    madeAt: str(off.made_at),
    redatedFrom: str(off.redated_from),
  };
}
