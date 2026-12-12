/**
 * Invoice numbering (CGST Rule 46(b)): consecutive, unique per financial year,
 * at most 16 characters, only letters, digits, "-" and "/".
 * Format: {PREFIX}/{FY}/{SEQ}, e.g. C1/2627/00042.
 */
export const INVOICE_NUMBER_MAX_LENGTH = 16;
export const SERIES_PREFIX_MAX_LENGTH = 4;
export const SEQUENCE_MIN_DIGITS = 5;

const NUMBER_CHARS = /^[A-Z0-9/-]+$/;
const PREFIX_CHARS = /^[A-Z0-9-]+$/;

export function normalisePrefix(prefix: string): string {
  return prefix.trim().toUpperCase();
}

/** Returns an error message, or null when the prefix is usable. */
export function validateSeriesPrefix(input: string): string | null {
  const prefix = normalisePrefix(input);
  if (!prefix) return "Prefix is required";
  if (prefix.length > SERIES_PREFIX_MAX_LENGTH) {
    return `Prefix can be at most ${SERIES_PREFIX_MAX_LENGTH} characters`;
  }
  if (!PREFIX_CHARS.test(prefix)) return "Use only letters A–Z, digits 0–9 and hyphen";
  if (prefix.startsWith("-") || prefix.endsWith("-")) return "Prefix cannot start or end with a hyphen";
  return null;
}

export function formatInvoiceNumber(prefix: string, fy: string, sequence: number): string {
  if (!Number.isSafeInteger(sequence) || sequence < 1) throw new Error("Sequence must be a positive integer");
  if (!/^\d{4}$/.test(fy)) throw new Error("Financial year must be 4 digits, e.g. 2627");
  const number = `${normalisePrefix(prefix)}/${fy}/${String(sequence).padStart(SEQUENCE_MIN_DIGITS, "0")}`;
  if (number.length > INVOICE_NUMBER_MAX_LENGTH) {
    throw new Error(`Invoice number ${number} is longer than ${INVOICE_NUMBER_MAX_LENGTH} characters`);
  }
  if (!NUMBER_CHARS.test(number)) throw new Error(`Invoice number ${number} contains characters that are not allowed`);
  return number;
}

export interface ParsedInvoiceNumber {
  prefix: string;
  fy: string;
  sequence: number;
}

export function parseInvoiceNumber(number: string): ParsedInvoiceNumber | null {
  if (number.length > INVOICE_NUMBER_MAX_LENGTH) return null;
  const match = /^([A-Z0-9-]{1,4})\/(\d{4})\/(\d{5,})$/.exec(number);
  if (!match) return null;
  const sequence = Number(match[3]);
  if (!Number.isSafeInteger(sequence) || sequence < 1) return null;
  return { prefix: match[1], fy: match[2], sequence };
}

/** The largest sequence a prefix can reach before the number exceeds 16 characters. */
export function maxSequenceForPrefix(prefix: string): number {
  const digits = INVOICE_NUMBER_MAX_LENGTH - normalisePrefix(prefix).length - 1 - 4 - 1;
  return Number("9".repeat(Math.min(digits, 15)));
}

// ── Custom formats ──────────────────────────────────────────────────────────
// A server series may carry a format, so a shop keeps the numbering of its old
// bill book or software: literal A-Z 0-9 / -, exactly one running number {N} or
// {N:d} (d = minimum digits), optionally {FY} (e.g. 2627) and {P} (the prefix).
// Mirrors valid_number_format / format_series_number / series_sequence_of in
// supabase/migrations/20261213000200_bill_number_formats.sql.

export const DEFAULT_NUMBER_FORMAT = "{P}/{FY}/{N:5}";
const COUNTER = /\{N(?::(\d{1,2}))?\}/g;

/** Returns an error message, or null when the format is usable. */
export function validateNumberFormat(format: string): string | null {
  const counters = format.match(COUNTER) ?? [];
  if (counters.length !== 1) return "The number needs exactly one running number";
  if (format.length > 40) return "The format is too long";
  if (!/^[A-Z0-9/-]*$/.test(format.replace(COUNTER, "").replace(/\{FY\}|\{P\}/g, ""))) {
    return 'Use only capital letters, digits, "/" and "-"';
  }
  if (/\{N(?::\d{1,2})?\}(\d|\{FY\}|\{P\})/.test(format))
    return "A digit cannot come right after the running number";
  const digits = Number(/\{N:(\d{1,2})\}/.exec(format)?.[1] ?? 1);
  if (digits < 1 || digits > 10) return "Use 1 to 10 digits for the running number";
  return null;
}

interface FormatParts {
  head: string;
  tail: string;
  digits: number;
}

function formatParts(format: string | null | undefined, prefix: string, fy: string): FormatParts {
  const text = (format || DEFAULT_NUMBER_FORMAT)
    .replaceAll("{P}", normalisePrefix(prefix))
    .replaceAll("{FY}", fy);
  const match = /^(.*?)\{N(?::(\d{1,2}))?\}(.*)$/.exec(text);
  if (!match) throw new Error(`Number format ${format} has no running number`);
  return { head: match[1], digits: Number(match[2] ?? 1), tail: match[3] };
}

/** The bill number for a running number, in the series' format (null = the default). */
export function formatSeriesNumber(
  format: string | null | undefined,
  prefix: string,
  fy: string,
  sequence: number,
): string {
  if (!format) return formatInvoiceNumber(prefix, fy, sequence);
  if (!Number.isSafeInteger(sequence) || sequence < 1)
    throw new Error("Sequence must be a positive integer");
  const { head, tail, digits } = formatParts(format, prefix, fy);
  const number = `${head}${String(sequence).padStart(digits, "0")}${tail}`;
  if (number.length > INVOICE_NUMBER_MAX_LENGTH) {
    throw new Error(`Bill number ${number} is longer than ${INVOICE_NUMBER_MAX_LENGTH} characters`);
  }
  if (!NUMBER_CHARS.test(number))
    throw new Error(`Bill number ${number} contains characters that are not allowed`);
  return number;
}

/** The largest running number before a bill number in this format passes 16 characters. */
export function maxSequenceForFormat(
  format: string | null | undefined,
  prefix: string,
  fy: string,
): number {
  if (!format) return maxSequenceForPrefix(prefix);
  const { head, tail } = formatParts(format, prefix, fy);
  const room = INVOICE_NUMBER_MAX_LENGTH - head.length - tail.length;
  return room > 0 ? Number("9".repeat(Math.min(room, 15))) : 0;
}

export interface ContinuedNumbering {
  /** The cleaned last number, e.g. "B/1312/01". */
  last: string;
  /** Each digit run in it, in order (["1312", "01"]). */
  groups: string[];
  /** Which digit run goes up with every bill. */
  counter: number;
  format: string;
  nextNumber: number;
  /** The digit run that is the financial year (shown as {FY}), if any. */
  yearGroup: number | null;
}

/**
 * From the last bill number a shop issued ("B/1312/01", "A657583",
 * "INV-2627-0042") to a format and the next running number. The running
 * number is the last digit run unless `counter` picks another. A digit run
 * equal to the financial year ("2627") becomes {FY}, so it changes each April.
 */
export function continueFromLastNumber(
  input: string,
  fy: string,
  counter?: number,
): { ok: true; value: ContinuedNumbering } | { ok: false; error: string } {
  const last = input.trim().toUpperCase().replace(/\s+/g, "");
  if (!last) return { ok: false, error: "Type the last bill number you issued" };
  if (last.length > INVOICE_NUMBER_MAX_LENGTH)
    return { ok: false, error: "GST bill numbers have at most 16 characters" };
  if (!NUMBER_CHARS.test(last))
    return { ok: false, error: 'Use only letters, digits, "/" and "-", as GST allows' };

  const runs = [...last.matchAll(/\d+/g)].map((m) => ({ text: m[0], start: m.index ?? 0 }));
  if (runs.length === 0)
    return { ok: false, error: "The number needs digits that go up with each bill" };
  const index =
    counter !== undefined && counter >= 0 && counter < runs.length ? counter : runs.length - 1;
  const run = runs[index];
  const current = Number(run.text);
  if (!Number.isSafeInteger(current)) return { ok: false, error: "That number is too large" };

  let yearGroup: number | null = null;
  let format = "";
  let cursor = 0;
  runs.forEach((r, i) => {
    format += last.slice(cursor, r.start);
    if (i === index) format += `{N:${r.text.length}}`;
    else if (r.text === fy && yearGroup === null) {
      format += "{FY}";
      yearGroup = i;
    } else format += r.text;
    cursor = r.start + r.text.length;
  });
  format += last.slice(cursor);

  const error = validateNumberFormat(format);
  if (error) return { ok: false, error };
  const nextNumber = current + 1;
  try {
    formatSeriesNumber(format, "", fy, nextNumber);
  } catch {
    return {
      ok: false,
      error: "The next number would pass 16 characters. Start a new series instead.",
    };
  }
  return {
    ok: true,
    value: { last, groups: runs.map((r) => r.text), counter: index, format, nextNumber, yearGroup },
  };
}

/** A series prefix (1-4 characters, unique per business) for a custom format: its letters, else a free one. */
export function prefixForFormat(format: string, used: Iterable<string>): string {
  const taken = new Set([...used].map(normalisePrefix));
  const letters = format.replace(/\{[^}]*\}/g, "").replace(/[^A-Z]/g, "");
  const candidates = [
    letters.slice(0, 4),
    letters.slice(0, 3),
    letters.slice(0, 2),
    letters.slice(0, 1),
  ].filter(Boolean);
  for (const l of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") candidates.push(l);
  for (let d = 1; d <= 9; d++)
    for (const l of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") candidates.push(`${l}${d}`);
  return candidates.find((c) => !taken.has(c) && validateSeriesPrefix(c) === null) ?? "S1";
}
