/**
 * Serial / IMEI helpers shared by the POS cart, the bill and the serial screens.
 * Pure (no React, no network) so the offline POS and the tests run the same code.
 */
import { Decimal } from "@/lib/money";
import { normaliseSerial, SERIAL_PATTERN } from "./sale-schema";

export { normaliseSerial, SERIAL_PATTERN };

/**
 * A line of a serial-tracked product must carry one serial per piece. Null when the line
 * is fine (or carries no serials at all: the cashier has not been asked, e.g. offline).
 */
export function serialIssue(line: { name: string; quantity: string; serials?: string[] }): string | null {
  if (!line.serials || line.serials.length === 0) return null;
  let qty: Decimal;
  try {
    qty = new Decimal(line.quantity);
  } catch {
    return null;
  }
  if (qty.equals(line.serials.length)) return null;
  return `Scan the serial number of each "${line.name}" (${line.serials.length} of ${qty.toFixed()} scanned)`;
}

/**
 * Splits what was pasted or scanned into serials: one per line, comma, semicolon or tab.
 * Spaces inside a serial are dropped ("3569 8712 3456 789" is one IMEI). Order kept, repeats removed.
 */
export function parseSerialList(text: string): { serials: string[]; invalid: string[]; repeated: string[] } {
  const seen = new Set<string>();
  const serials: string[] = [];
  const invalid: string[] = [];
  const repeated: string[] = [];
  for (const raw of text.split(/[\n\r,;\t]+/)) {
    const s = normaliseSerial(raw);
    if (!s) continue;
    if (!SERIAL_PATTERN.test(s)) {
      invalid.push(s);
      continue;
    }
    if (seen.has(s)) {
      if (!repeated.includes(s)) repeated.push(s);
      continue;
    }
    seen.add(s);
    serials.push(s);
  }
  return { serials, invalid, repeated };
}

/** "IMEI/Serial: A1001, A1002" printed under a bill line. */
export function serialNote(serials: string[]): string | null {
  return serials.length ? `S/N: ${serials.join(", ")}` : null;
}

/** "12 Dec 2027" or a plain word: the warranty of a piece on a given day. */
export function warrantyState(until: string | null, today: string): { active: boolean; label: string } {
  if (!until) return { active: false, label: "No warranty recorded" };
  return until >= today ? { active: true, label: `Under warranty till ${until}` } : { active: false, label: `Warranty ended ${until}` };
}
