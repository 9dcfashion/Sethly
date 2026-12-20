import { istDateString } from "@/lib/dates";

/**
 * A return period is a calendar month, written "YYYY-MM" in URLs. GSTR-1 for a
 * month is filed in the first days of the next month, so the pack opens on the
 * month that has just ended.
 */
export interface ReturnPeriod {
  /** "2026-11" */
  key: string;
  /** "2026-11-01" */
  from: string;
  /** "2026-11-30" */
  to: string;
  /** "November 2026" */
  label: string;
  /** "Nov 2026" */
  shortLabel: string;
  /** The portal's filing period "MMYYYY": "112026". */
  fp: string;
}

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

const KEY = /^(\d{4})-(0[1-9]|1[0-2])$/;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

export function periodFromKey(key: string): ReturnPeriod | null {
  const m = KEY.exec(key);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (year < 2017 || year > 2100) return null;
  const mm = m[2];
  return {
    key,
    from: `${year}-${mm}-01`,
    to: `${year}-${mm}-${String(daysInMonth(year, month)).padStart(2, "0")}`,
    label: `${MONTHS[month - 1]} ${year}`,
    shortLabel: `${MONTHS[month - 1].slice(0, 3)} ${year}`,
    fp: `${mm}${year}`,
  };
}

/** The month of a "YYYY-MM-DD" date. */
export function periodOfDate(date: string): ReturnPeriod {
  return periodFromKey(date.slice(0, 7)) as ReturnPeriod;
}

/** The month before `key`. */
export function previousPeriod(key: string): ReturnPeriod {
  const [y, m] = key.split("-").map(Number);
  const year = m === 1 ? y - 1 : y;
  const month = m === 1 ? 12 : m - 1;
  return periodFromKey(`${year}-${String(month).padStart(2, "0")}`) as ReturnPeriod;
}

/** The month that has just ended (IST). */
export function defaultPeriod(now: Date = new Date()): ReturnPeriod {
  return previousPeriod(istDateString(now).slice(0, 7));
}

/** The month in the URL, else the month that has just ended. Never a future month. */
export function resolvePeriod(key: string | null | undefined, now: Date = new Date()): ReturnPeriod {
  const current = istDateString(now).slice(0, 7);
  const wanted = key ? periodFromKey(key) : null;
  return wanted && wanted.key <= current ? wanted : defaultPeriod(now);
}

/** Months offered in the picker: this month and the 17 before it, newest first. */
export function recentPeriods(now: Date = new Date(), count = 18): ReturnPeriod[] {
  const list: ReturnPeriod[] = [];
  let p = periodOfDate(istDateString(now));
  for (let i = 0; i < count; i++) {
    list.push(p);
    p = previousPeriod(p.key);
  }
  return list;
}

/** A month can be locked once it has ended. */
export function hasEnded(period: ReturnPeriod, now: Date = new Date()): boolean {
  return period.key < istDateString(now).slice(0, 7);
}

/** "2026-11-05" → "05-11-2026", the date format of the GSTR-1 JSON. */
export function portalDate(date: string): string {
  const [y, m, d] = date.slice(0, 10).split("-");
  return `${d}-${m}-${y}`;
}

/** "2026-11-05" → "05/11/2026", the date format of the e-invoice JSON. */
export function irpDate(date: string): string {
  const [y, m, d] = date.slice(0, 10).split("-");
  return `${d}/${m}/${y}`;
}

/**
 * The last day a GST credit note may reduce the tax on a bill (CGST Act s.34(2)): 30 November after
 * the end of the bill's financial year. "2025-03-15" → "2025-11-30"; "2025-04-01" → "2026-11-30".
 * (The annual return, if filed earlier, ends it sooner; the app does not know that date.)
 */
export function creditNoteDeadline(invoiceDate: string): string {
  const [y, m] = invoiceDate.slice(0, 7).split("-").map(Number);
  const fyEnd = m >= 4 ? y + 1 : y;
  return `${fyEnd}-11-30`;
}
