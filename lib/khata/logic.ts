/**
 * Pure khata maths, shared by the screens. The database does the real work
 * (receive_customer_payment); these mirror it so the screen can show, before
 * saving, exactly which bills a payment will settle.
 */
import { addDays } from "@/lib/dates";
import type { DuesRow, OpenItem, OpenItemKind, Statement, StatementRow } from "./types";

// ── Which bills a payment settles ───────────────────────────────────────────

export interface SettlePick {
  kind: OpenItemKind;
  id: string;
  /** Only part of this item. Unset: as much as is due. */
  amountPaise?: number;
}

export interface SettleLine {
  item: OpenItem;
  amountPaise: number;
  /** Left unpaid on this item afterwards. */
  dueAfterPaise: number;
}

export interface SettlePreview {
  lines: SettleLine[];
  /** Money left over: stays on the khata as an advance. */
  advancePaise: number;
  /** Still unpaid across all items afterwards. */
  dueAfterPaise: number;
}

export interface SettleOptions {
  /** Unpaid items of the other members of the payer's group (oldest first). */
  groupItems?: readonly OpenItem[];
  /** After the payer's own oldest, settle the group's oldest too. */
  group?: boolean;
}

/**
 * Picked items first (in the order picked), then the oldest, then (with
 * `group`) the group's oldest. Items with a disputed part are left for the shop
 * to pick. `items` must be in settling order, as khata_customer_summary returns
 * them. Mirrors khata_allocate_receipt().
 */
export function previewSettlement(
  items: readonly OpenItem[],
  amountPaise: number,
  picks: readonly SettlePick[] = [],
  options: SettleOptions = {},
): SettlePreview {
  const groupItems = options.groupItems ?? [];
  const all = [...items, ...groupItems];
  const due = new Map(all.map((i) => [i.id, i.due_paise]));
  const paid = new Map<string, number>();
  const order: string[] = [];
  let left = Math.max(0, Math.round(amountPaise));

  const take = (id: string, max: number) => {
    const owing = due.get(id) ?? 0;
    const amount = Math.min(left, max, owing);
    if (amount <= 0) return;
    due.set(id, owing - amount);
    if (!paid.has(id)) order.push(id);
    paid.set(id, (paid.get(id) ?? 0) + amount);
    left -= amount;
  };

  for (const pick of picks) {
    if (left <= 0) break;
    take(pick.id, pick.amountPaise !== undefined && pick.amountPaise > 0 ? pick.amountPaise : left);
  }
  const auto = options.group ? all : items;
  for (const item of auto) {
    if (left <= 0) break;
    if ((item.disputed_paise ?? 0) > 0) continue;
    take(item.id, left);
  }

  const byId = new Map(all.map((i) => [i.id, i]));
  return {
    lines: order.map((id) => ({ item: byId.get(id)!, amountPaise: paid.get(id)!, dueAfterPaise: due.get(id)! })),
    advancePaise: left,
    dueAfterPaise: items.reduce((a, i) => a + (due.get(i.id) ?? 0), 0),
  };
}

// ── Credit limit at billing ─────────────────────────────────────────────────

export interface LimitCheck {
  /** The khata after this bill. */
  afterPaise: number;
  /** How far over the limit the bill takes it (0 when within, or no limit). */
  overByPaise: number;
  /** Room left under the limit before this bill (null: no limit). */
  roomPaise: number | null;
  over: boolean;
}

export function creditLimitCheck(balancePaise: number, limitPaise: number | null, newCreditPaise: number): LimitCheck {
  const afterPaise = balancePaise + Math.max(0, newCreditPaise);
  if (limitPaise === null || limitPaise === undefined) return { afterPaise, overByPaise: 0, roomPaise: null, over: false };
  const overByPaise = Math.max(0, afterPaise - limitPaise);
  return { afterPaise, overByPaise, roomPaise: Math.max(0, limitPaise - balancePaise), over: overByPaise > 0 };
}

// ── Who owes me ─────────────────────────────────────────────────────────────

export interface DuesTotals {
  customers: number;
  totalPaise: number;
  age0to30Paise: number;
  age31to60Paise: number;
  age61to90Paise: number;
  age90PlusPaise: number;
  /** Customers holding an advance, and how much. */
  advanceCustomers: number;
  advancePaise: number;
}

export function duesTotals(rows: readonly DuesRow[]): DuesTotals {
  const t: DuesTotals = {
    customers: 0,
    totalPaise: 0,
    age0to30Paise: 0,
    age31to60Paise: 0,
    age61to90Paise: 0,
    age90PlusPaise: 0,
    advanceCustomers: 0,
    advancePaise: 0,
  };
  for (const r of rows) {
    if (r.balance_paise > 0) {
      t.customers += 1;
      t.totalPaise += r.balance_paise;
      t.age0to30Paise += r.age_0_30_paise;
      t.age31to60Paise += r.age_31_60_paise;
      t.age61to90Paise += r.age_61_90_paise;
      t.age90PlusPaise += r.age_90_plus_paise;
    } else if (r.balance_paise < 0) {
      t.advanceCustomers += 1;
      t.advancePaise += -r.balance_paise;
    }
  }
  return t;
}

export type DuesSort = "amount" | "oldest" | "name";

export function sortDues(rows: readonly DuesRow[], sort: DuesSort): DuesRow[] {
  const copy = [...rows];
  if (sort === "name") copy.sort((a, b) => a.name.localeCompare(b.name, "en-IN", { sensitivity: "base" }));
  else if (sort === "oldest")
    copy.sort((a, b) => (a.oldest_due_date ?? "9999").localeCompare(b.oldest_due_date ?? "9999") || b.balance_paise - a.balance_paise);
  else copy.sort((a, b) => b.balance_paise - a.balance_paise || a.name.localeCompare(b.name));
  return copy;
}

/** Days between two "YYYY-MM-DD" dates (b - a). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86_400_000);
}

/** The oldest bucket that holds money: how worried to be about this customer. */
export function ageTone(row: DuesRow): "fresh" | "late" | "old" {
  if (row.age_61_90_paise > 0 || row.age_90_plus_paise > 0) return "old";
  if (row.age_31_60_paise > 0) return "late";
  return "fresh";
}

// ── Statement period ────────────────────────────────────────────────────────

export const PERIODS = [
  { key: "this_month", label: "This month" },
  { key: "last_month", label: "Last month" },
  { key: "3m", label: "3 months" },
  { key: "fy", label: "This year" },
  { key: "all", label: "All" },
] as const;

export type PeriodKey = (typeof PERIODS)[number]["key"] | "custom";

/** Earliest date "All" reaches back to. */
export const ALL_TIME_FROM = "2000-01-01";

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Inclusive from/to for a period, as of `today` (IST). A custom range is checked and put in order. */
export function resolvePeriod(
  key: string | null | undefined,
  today: string,
  custom: { from?: string | null; to?: string | null } = {},
): { key: PeriodKey; from: string; to: string } {
  const [y, m] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const monthStart = `${today.slice(0, 7)}-01`;
  switch (key) {
    case "last_month": {
      const start = m === 1 ? `${y - 1}-12-01` : `${y}-${String(m - 1).padStart(2, "0")}-01`;
      return { key: "last_month", from: start, to: addDays(monthStart, -1) };
    }
    case "3m": {
      const back = m - 2;
      const start = back >= 1 ? `${y}-${String(back).padStart(2, "0")}-01` : `${y - 1}-${String(back + 12).padStart(2, "0")}-01`;
      return { key: "3m", from: start, to: today };
    }
    case "fy":
      return { key: "fy", from: `${m >= 4 ? y : y - 1}-04-01`, to: today };
    case "all":
      return { key: "all", from: ALL_TIME_FROM, to: today };
    case "custom": {
      const from = custom.from && ISO.test(custom.from) ? custom.from : monthStart;
      const to = custom.to && ISO.test(custom.to) ? custom.to : today;
      return from <= to ? { key: "custom", from, to } : { key: "custom", from: to, to: from };
    }
    default:
      return { key: "this_month", from: monthStart, to: today };
  }
}

// ── Group statement ─────────────────────────────────────────────────────────

export interface GroupStatementRow extends StatementRow {
  /** Which member's khata the row is on. */
  member_id: string;
  member_name: string;
}

export interface GroupStatement {
  from: string;
  to: string;
  opening_paise: number;
  debit_paise: number;
  credit_paise: number;
  closing_paise: number;
  rows: GroupStatementRow[];
}

/**
 * One statement for a head office and its branches: every member's rows by
 * date, with a running balance for the group. A payment one member made for
 * another member's bill shows once (the payment itself); the "paid for / paid
 * by" rows between members cancel out and are left out.
 */
export function mergeGroupStatements(members: ReadonlyArray<{ id: string; name: string; statement: Statement }>): GroupStatement {
  const ids = new Set(members.map((m) => m.id));
  const tagged = members.flatMap((m, memberIndex) =>
    m.statement.rows
      .filter((r) => !((r.kind === "paid_for_member" || r.kind === "paid_by_member") && r.member_id && ids.has(r.member_id)))
      .map((r, rowIndex) => ({ row: r, memberIndex, rowIndex, member: m })),
  );
  tagged.sort((a, b) => a.row.date.localeCompare(b.row.date) || a.memberIndex - b.memberIndex || a.rowIndex - b.rowIndex);
  const opening = members.reduce((s, m) => s + Number(m.statement.opening_paise), 0);
  let running = opening;
  let debit = 0;
  let credit = 0;
  const rows: GroupStatementRow[] = tagged.map(({ row, member }) => {
    const d = Number(row.debit_paise);
    const c = Number(row.credit_paise);
    debit += d;
    credit += c;
    running += d - c;
    return { ...row, debit_paise: d, credit_paise: c, balance_paise: running, member_id: member.id, member_name: member.name };
  });
  return {
    from: members[0]?.statement.from ?? "",
    to: members[0]?.statement.to ?? "",
    opening_paise: opening,
    debit_paise: debit,
    credit_paise: credit,
    closing_paise: opening + debit - credit,
    rows,
  };
}

/** What a reminder asks for: the balance less anything under dispute (never below zero). */
export function remindablePaise(balancePaise: number, disputedPaise: number | null | undefined): number {
  return Math.max(0, balancePaise - Math.max(0, disputedPaise ?? 0));
}
