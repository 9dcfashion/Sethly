/**
 * The IRN of an e-invoice, from the IRP's reply. Sethly does not call the IRP (that needs a
 * GSP account): the shop pastes or uploads the reply JSON, or types the three numbers.
 *
 * The reply comes in a few shapes: the IRP's own ({ AckNo, AckDt, Irn, SignedQRCode, … }),
 * wrapped by a GSP ({ Status: 1, Data: "<that JSON as a string>" }, { data: {…} },
 * { results: { message: {…} } }), or the e-invoice JSON downloaded from the portal with
 * those keys added. Field names are matched without regard to case.
 */

export interface IrnDetails {
  irn: string;
  ackNo: string;
  /** ISO timestamp with the IST offset, e.g. "2026-12-20T20:15:00+05:30". */
  ackDate: string;
  signedQr: string | null;
}

export type IrnParse = { ok: true; value: IrnDetails } | { ok: false; error: string };

export const IRN_PATTERN = /^[0-9a-f]{64}$/;

/** IRP cancel reasons (code → words). */
export const IRN_CANCEL_REASONS: ReadonlyArray<{ code: 1 | 2 | 3 | 4; label: string }> = [
  { code: 2, label: "Data entry mistake (wrong buyer, GSTIN, amount)" },
  { code: 1, label: "Duplicate" },
  { code: 3, label: "Order cancelled" },
  { code: 4, label: "Other" },
];

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

function lowerKeys(o: { [key: string]: Json }): Map<string, Json> {
  return new Map(Object.entries(o).map(([k, v]) => [k.toLowerCase(), v]));
}

/** Finds the object that carries the IRN, unwrapping GSP envelopes (also JSON inside a string). */
function findIrnObject(node: Json, depth = 0): Map<string, Json> | null {
  if (depth > 6 || node === null) return null;
  if (typeof node === "string") {
    const t = node.trim();
    if (!t.startsWith("{")) return null;
    try {
      return findIrnObject(JSON.parse(t) as Json, depth + 1);
    } catch {
      return null;
    }
  }
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = findIrnObject(item, depth + 1);
      if (found) return found;
    }
    return null;
  }
  if (typeof node !== "object") return null;
  const keys = lowerKeys(node);
  if (typeof keys.get("irn") === "string") return keys;
  for (const value of keys.values()) {
    const found = findIrnObject(value, depth + 1);
    if (found) return found;
  }
  return null;
}

/**
 * "2026-12-20 20:15:00", "2026-12-20T20:15:00", "20/12/2026 20:15:00", "20-12-2026 08:15:00 PM"
 * (IST, as the IRP writes it), or an ISO string with an offset → ISO with +05:30 (null if unreadable).
 */
export function irpDateToIso(text: string): string | null {
  const t = text.trim();
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(t) && !Number.isNaN(Date.parse(t))) return new Date(t).toISOString();
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
  let y: string, mo: string, d: string;
  if (m) {
    [y, mo, d] = [m[1], m[2], m[3]];
  } else {
    m = t.match(/^(\d{2})[/-](\d{2})[/-](\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?\s*(AM|PM)?$/i);
    if (!m) return null;
    [d, mo, y] = [m[1], m[2], m[3]];
  }
  let hour = Number(m[4]);
  const ampm = m[7]?.toUpperCase();
  if (ampm === "PM" && hour < 12) hour += 12;
  if (ampm === "AM" && hour === 12) hour = 0;
  if (hour > 23 || Number(m[5]) > 59 || Number(mo) < 1 || Number(mo) > 12 || Number(d) < 1 || Number(d) > 31) return null;
  return `${y}-${mo}-${d}T${String(hour).padStart(2, "0")}:${m[5]}:${m[6] ?? "00"}+05:30`;
}

export function parseIrpResponse(text: string): IrnParse {
  let root: Json;
  try {
    root = JSON.parse(text) as Json;
  } catch {
    return { ok: false, error: "This is not a JSON file. Upload the reply the IRP gave for this bill." };
  }
  const found = findIrnObject(root);
  if (!found) return { ok: false, error: "No IRN found in this file. Upload the IRP's reply (it has Irn, AckNo and AckDt)." };
  const irn = String(found.get("irn") ?? "").trim().toLowerCase();
  if (!IRN_PATTERN.test(irn)) return { ok: false, error: "The IRN in this file is not 64 characters long." };
  const ackNoRaw = found.get("ackno");
  const ackNo = ackNoRaw === null || ackNoRaw === undefined ? "" : String(ackNoRaw).replace(/\s/g, "");
  if (!/^\d{1,20}$/.test(ackNo)) return { ok: false, error: "The acknowledgement number (AckNo) is missing in this file." };
  const ackDate = typeof found.get("ackdt") === "string" ? irpDateToIso(found.get("ackdt") as string) : null;
  if (!ackDate) return { ok: false, error: "The acknowledgement date (AckDt) is missing in this file." };
  const qr = found.get("signedqrcode");
  return { ok: true, value: { irn, ackNo, ackDate, signedQr: typeof qr === "string" && qr.trim().length >= 20 ? qr.trim() : null } };
}

/** The IRP lets an IRN be cancelled only within 24 hours of its acknowledgement. */
export function irnCancelOpen(ackDateIso: string, now: Date = new Date()): boolean {
  const ack = Date.parse(ackDateIso);
  return !Number.isNaN(ack) && now.getTime() - ack <= 24 * 3_600_000;
}

/** Hours and minutes left to cancel, in words ("5 h 20 min left"), or null when the window has closed. */
export function irnCancelLeft(ackDateIso: string, now: Date = new Date()): string | null {
  const left = Date.parse(ackDateIso) + 24 * 3_600_000 - now.getTime();
  if (Number.isNaN(left) || left <= 0) return null;
  const h = Math.floor(left / 3_600_000);
  const m = Math.floor((left % 3_600_000) / 60_000);
  return h > 0 ? `${h} h ${m} min left` : `${m} min left`;
}
