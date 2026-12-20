/**
 * Splitting a table's bill on one screen (cases C09, C10): give a guest one of
 * three coffees, share one dish between guests, or split the whole order
 * equally. Pure functions (no React, no network), shared by the split screen
 * (instant totals while tapping) and the server action, which turns the same
 * draft into the plan `apply_split_plan()` writes in one go. Unit tested.
 *
 * Words used here:
 *  - A dish line is one order line plus every part cut from it (rows with the
 *    same `split_from` root). A free dish (comp, reward) is always its own line
 *    and only moves as a whole.
 *  - A guest is a bill number (1..20).
 *  - Quantities are counted in thousandths ("milli"), so 0.333 is 333 exactly.
 *
 * A shared dish keeps the menu price: each share is a fraction of the dish
 * (1 dal for 3 guests → 0.333, 0.333 and 0.334), so stock, food cost and the
 * menu report stay right and no price-change permission is needed. The shares
 * are as even as 3 decimals allow and always add up to the dish's value to the
 * paisa (the extra thousandth goes to the last guests). When the bills, each
 * rounded to the rupee, would then collect a rupee more or less than the one
 * bill, `balanceShares` picks other near-even shares so they add up (D02).
 */
import { lineGross } from "@/lib/gst";
import { Decimal } from "@/lib/money";
import { isBillableItem, type BillItem } from "@/lib/restaurant/bill";
import { MAX_BILL_NO } from "@/lib/restaurant/types";

/** An order line as the split needs it (an `OrderItemRow` plus the split columns fits). */
export interface SplitRow extends BillItem {
  note?: string | null;
  split_from?: string | null;
  share_parts?: number | null;
}

const MILLI = 1000;
const STALE = "This order has just changed. Reload and split again.";

/** 0.333 → 333. Quantities have at most 3 decimals; anything unreadable is 0. */
export function toMilli(quantity: number | string): number {
  try {
    return new Decimal(quantity).times(MILLI).toDecimalPlaces(0).toNumber();
  } catch {
    return 0;
  }
}

/** 333 → "0.333", 2000 → "2". */
export function fromMilli(milli: number): string {
  return new Decimal(milli).dividedBy(MILLI).toFixed();
}

/** Value of `milli` thousandths at `pricePaise`, rounded half-up exactly like `lineGross`. */
function grossOf(milli: number, pricePaise: number): number {
  const product = milli * pricePaise;
  if (Number.isSafeInteger(product)) return Math.floor((product + 500) / MILLI);
  return lineGross(fromMilli(milli), pricePaise);
}

/** The dish line a row belongs to. */
export function lineKey(row: Pick<SplitRow, "id" | "is_comp" | "split_from">): string {
  return row.is_comp ? row.id : (row.split_from ?? row.id);
}

export interface DishLine {
  key: string;
  /** Billable rows of the line, in order. */
  rows: SplitRow[];
  /** The row that names and prices the line (the original when it is still there). */
  head: SplitRow;
  totalMilli: number;
  /** Thousandths on each bill. */
  byBill: Record<number, number>;
  /** Shared between guests ("shared by N" on each bill). */
  shared: boolean;
  /** Bills holding a share, lowest first (empty when not shared). */
  shareBills: number[];
  comp: boolean;
  /** Some of it is on a paid bill, so it cannot change. */
  locked: boolean;
  /** The dish price and each priced add-on: every one is its own invoice line. */
  prices: number[];
}

function billsOf(byBill: Record<number, number>): number[] {
  return Object.keys(byBill)
    .map(Number)
    .filter((b) => (byBill[b] ?? 0) > 0)
    .sort((a, b) => a - b);
}

function linePrices(row: SplitRow): number[] {
  const addons = (row.modifiers ?? []).map((m) => m.price_paise).filter((p) => Number.isInteger(p) && p > 0);
  return [row.unit_price_paise, ...addons];
}

/** Every dish line of the order (billable rows only), in order of first appearance. */
export function dishLines(items: readonly SplitRow[], paidBills: ReadonlySet<number> = new Set()): DishLine[] {
  const map = new Map<string, DishLine>();
  for (const row of items) {
    if (!isBillableItem(row)) continue;
    const key = lineKey(row);
    let line = map.get(key);
    if (!line) {
      line = { key, rows: [], head: row, totalMilli: 0, byBill: {}, shared: false, shareBills: [], comp: row.is_comp, locked: false, prices: [] };
      map.set(key, line);
    }
    line.rows.push(row);
    if (row.id === key) line.head = row;
    const milli = toMilli(row.quantity);
    line.totalMilli += milli;
    line.byBill[row.bill_no] = (line.byBill[row.bill_no] ?? 0) + milli;
    if (row.share_parts) line.shared = true;
    if (paidBills.has(row.bill_no)) line.locked = true;
  }
  for (const line of map.values()) {
    line.shareBills = line.shared ? billsOf(line.byBill) : [];
    line.prices = linePrices(line.head);
  }
  return [...map.values()];
}

// ── Draft: where each dish line goes ────────────────────────────────────────

/**
 * Thousandths per bill, or an even share between bills (`offset` turns who gets the odd thousandth).
 * A share may carry its own thousandths per bill (`parts`): the shares saved on the order, or the
 * near-even ones `balanceShares` picked. They are used only while they match the bills and add up.
 */
export type LineAlloc =
  | { mode: "units"; byBill: Record<number, number> }
  | { mode: "share"; bills: number[]; offset?: number; parts?: Record<number, number> };

/** Allocation per dish line key. Lines not in the draft stay as they are. */
export type SplitDraft = Record<string, LineAlloc>;

/** Where a line is now. */
export function allocOf(line: DishLine): LineAlloc {
  if (line.shared && line.shareBills.length >= 2) {
    return { mode: "share", bills: [...line.shareBills], parts: Object.fromEntries(line.shareBills.map((b) => [b, line.byBill[b]])) };
  }
  return { mode: "units", byBill: { ...line.byBill } };
}

/** The draft for every line that can change (lines on a paid bill stay out). */
export function draftFrom(lines: readonly DishLine[]): SplitDraft {
  const draft: SplitDraft = {};
  for (const line of lines) if (!line.locked) draft[line.key] = allocOf(line);
  return draft;
}

/** How far one share may be from the even share (in thousandths) to make the values add up. */
const SHARE_DELTAS: readonly number[] = [-2, -1, 0, 1, 2];

/**
 * How many thousandths of the dish every share gets. As even as 3 decimals
 * allow, the extra thousandths on the last guests (turned by `offset`), and
 * adding up to the dish's value to the paisa: when rounding each share would
 * lose or gain a paisa, the nearest split (each share at most 2 thousandths
 * from even) that adds up exactly is used. Rarely none exists (an odd price
 * shared by many); then the even split stays, a paisa or two apart.
 * Null when there is too little to share.
 */
export function shareMilli(totalMilli: number, count: number, prices: readonly number[], offset = 0): number[] | null {
  const options = shareOptions(totalMilli, count, prices);
  if (!options) return null;
  const sorted = options[0];
  const turn = ((offset % count) + count) % count;
  return sorted.map((_, i) => sorted[(i + turn) % count]);
}

/**
 * Every near-even split of the dish (each share at most 2 thousandths from even, smallest
 * first) that adds up to its value to the paisa: the most even first (the one `shareMilli`
 * uses). When none adds up, only the plain even split. Null when there is too little to share.
 */
export function shareOptions(totalMilli: number, count: number, prices: readonly number[]): number[][] | null {
  if (!Number.isInteger(count) || count < 2 || count > MAX_BILL_NO || totalMilli < count) return null;
  const base = Math.floor(totalMilli / count);
  const extra = totalMilli - base * count;
  const targets = prices.map((p) => grossOf(totalMilli, p));
  const values = SHARE_DELTAS.map((d) => (base + d >= 1 ? prices.map((p) => grossOf(base + d, p)) : null));

  // Counts of shares at each distance from even: the even split is (count - extra) at 0 and extra at +1.
  const found: Array<{ counts: number[]; spread: number; cost: number }> = [];
  const counts = SHARE_DELTAS.map(() => 0);
  const consider = () => {
    for (let p = 0; p < prices.length; p++) {
      let sum = 0;
      for (let b = 0; b < SHARE_DELTAS.length; b++) if (counts[b] > 0) sum += counts[b] * (values[b] as number[])[p];
      if (sum !== targets[p]) return;
    }
    const used = SHARE_DELTAS.filter((_, b) => counts[b] > 0);
    const spread = Math.max(...used) - Math.min(...used);
    const cost = SHARE_DELTAS.reduce((sum, d, b) => sum + counts[b] * Math.abs(d), 0);
    found.push({ counts: [...counts], spread, cost });
  };
  const walk = (b: number, left: number, deltaSum: number) => {
    if (b === SHARE_DELTAS.length - 1) {
      if (left > 0 && !values[b]) return;
      if (deltaSum + left * SHARE_DELTAS[b] !== extra) return;
      counts[b] = left;
      consider();
      counts[b] = 0;
      return;
    }
    for (let c = 0; c <= left; c++) {
      if (c > 0 && !values[b]) break;
      counts[b] = c;
      walk(b + 1, left - c, deltaSum + c * SHARE_DELTAS[b]);
    }
    counts[b] = 0;
  };
  walk(0, count, 0);

  // Most even first (fewest thousandths moved on a tie, then the order found). Smallest shares
  // first in each, so the larger ones fall on the last guests.
  const ranked = found.map((f, i) => ({ ...f, i })).sort((a, b) => a.spread - b.spread || a.cost - b.cost || a.i - b.i);
  const chosen = ranked.length > 0 ? ranked.map((r) => r.counts) : [SHARE_DELTAS.map((d) => (d === 0 ? count - extra : d === 1 ? extra : 0))];
  return chosen.map((c) => {
    const sorted: number[] = [];
    SHARE_DELTAS.forEach((d, b) => {
      for (let k = 0; k < c[b]; k++) sorted.push(base + d);
    });
    return sorted;
  });
}

/** The share's own thousandths per bill, when they still match its bills and add up to the line. */
function ownParts(line: DishLine, alloc: Extract<LineAlloc, { mode: "share" }>): Record<number, number> | null {
  const parts = alloc.parts;
  if (!parts) return null;
  const bills = [...new Set(alloc.bills)];
  if (Object.keys(parts).length !== bills.length) return null;
  if (!bills.every((b) => Number.isInteger(parts[b]) && parts[b] >= 1)) return null;
  return bills.reduce((sum, b) => sum + parts[b], 0) === line.totalMilli ? parts : null;
}

/** Thousandths of the line on `bill` under `alloc`. */
export function milliOnBill(line: DishLine, alloc: LineAlloc, bill: number): number {
  if (alloc.mode === "units") return alloc.byBill[bill] ?? 0;
  const own = ownParts(line, alloc);
  if (own) return own[bill] ?? 0;
  const index = alloc.bills.indexOf(bill);
  if (index < 0) return 0;
  return shareMilli(line.totalMilli, alloc.bills.length, line.prices, alloc.offset ?? 0)?.[index] ?? 0;
}

/** Bills that hold some of the line under `alloc`, lowest first. */
export function allocBills(alloc: LineAlloc): number[] {
  return alloc.mode === "share" ? [...alloc.bills].sort((a, b) => a - b) : billsOf(alloc.byBill);
}

/** Share the line evenly between `bills`. Whole units each stay a plain split (6 naan for 3 → 2 each). */
export function shareLine(line: DishLine, bills: readonly number[], offset = 0): LineAlloc | null {
  const unique = [...new Set(bills)].sort((a, b) => a - b);
  if (line.comp || unique.length < 2 || line.totalMilli < unique.length) return null;
  if (line.totalMilli % (unique.length * MILLI) === 0) {
    const each = line.totalMilli / unique.length;
    return { mode: "units", byBill: Object.fromEntries(unique.map((b) => [b, each])) };
  }
  return { mode: "share", bills: unique, offset: offset % unique.length };
}

/** The whole line on one bill. */
export function wholeOn(line: DishLine, bill: number): LineAlloc {
  return { mode: "units", byBill: { [bill]: line.totalMilli } };
}

/** Add `bill` to a shared dish, or take it out (back to one bill when one share is left). */
export function toggleShare(line: DishLine, alloc: LineAlloc, bill: number): LineAlloc {
  const bills = allocBills(alloc);
  if (bills.includes(bill)) {
    const rest = bills.filter((b) => b !== bill);
    if (rest.length === 0) return alloc;
    if (rest.length === 1) return wholeOn(line, rest[0]);
    return shareLine(line, rest) ?? alloc;
  }
  return shareLine(line, [...bills, bill]) ?? alloc;
}

/**
 * The guest on `to` takes one more of the line: one unit from the first guest
 * who still has some (everything starts on guest 1, so guest 1 keeps "the
 * rest"), or the whole of a part smaller than one unit (0.5 kg moves as it
 * is). A free dish moves as a whole; tapping a shared dish adds or removes the
 * guest from the share.
 */
export function giveOne(line: DishLine, alloc: LineAlloc, to: number): LineAlloc {
  if (alloc.mode === "share") return toggleShare(line, alloc, to);
  if (line.comp) return wholeOn(line, to);
  const byBill = { ...alloc.byBill };
  const from = billsOf(byBill).find((b) => b !== to);
  if (from === undefined) return alloc;
  const have = byBill[from];
  const move = have >= MILLI ? MILLI : have;
  byBill[from] = have - move;
  if (byBill[from] === 0) delete byBill[from];
  byBill[to] = (byBill[to] ?? 0) + move;
  return { mode: "units", byBill };
}

/**
 * The guest on `from` gives one back: to the lowest other guest that already has
 * some of the line, else the lowest other guest in `guests`.
 */
export function takeOne(line: DishLine, alloc: LineAlloc, from: number, guests: readonly number[]): LineAlloc {
  if (alloc.mode === "share") return toggleShare(line, alloc, from);
  const byBill = { ...alloc.byBill };
  const have = byBill[from] ?? 0;
  if (have <= 0) return alloc;
  const holders = billsOf(byBill).filter((b) => b !== from);
  const others = [...guests].filter((b) => b !== from).sort((a, b) => a - b);
  const to = holders[0] ?? others[0];
  if (to === undefined) return alloc;
  if (line.comp) return wholeOn(line, to);
  const move = have >= MILLI ? MILLI : have;
  byBill[from] = have - move;
  if (byBill[from] === 0) delete byBill[from];
  byBill[to] = (byBill[to] ?? 0) + move;
  return { mode: "units", byBill };
}

/**
 * Split the whole order equally between `guests`: every dish is shared by all
 * of them (whole units stay whole), and who gets an odd thousandth turns from
 * dish to dish so no guest always pays the extra paisa. Free dishes go to the
 * first guest. Lines on a paid bill stay out.
 */
export function splitEqually(lines: readonly DishLine[], guests: readonly number[]): SplitDraft {
  const draft: SplitDraft = {};
  const bills = [...new Set(guests)].sort((a, b) => a - b);
  if (bills.length === 0) return draft;
  let turn = 0;
  for (const line of lines) {
    if (line.locked) continue;
    if (line.comp || bills.length < 2) {
      draft[line.key] = wholeOn(line, bills[0]);
      continue;
    }
    const shared = shareLine(line, bills, turn);
    draft[line.key] = shared ?? wholeOn(line, bills[0]);
    if (shared?.mode === "share") turn += 1;
  }
  return draft;
}

/** Everything that can move goes back on one bill. */
export function allOnOne(lines: readonly DishLine[], bill: number): SplitDraft {
  const draft: SplitDraft = {};
  for (const line of lines) if (!line.locked) draft[line.key] = wholeOn(line, bill);
  return draft;
}

// ── From the draft to the rows the database writes ──────────────────────────

export interface PlanPart {
  bill_no: number;
  /** Plain decimal string, at most 3 decimals. */
  quantity: string;
}

/** One entry of `apply_split_plan`: the kept row, the rows joined into it, and the parts. */
export interface PlanEntry {
  keep: string;
  absorb: string[];
  share_parts: number | null;
  parts: PlanPart[];
}

export type TargetResult = { ok: true; parts: PlanPart[]; shareParts: number | null } | { ok: false; error: string };

function isBillNo(value: number): boolean {
  return Number.isInteger(value) && value >= 1 && value <= MAX_BILL_NO;
}

/** The parts a line becomes under `alloc`, checked against what the line holds. */
export function targetParts(line: DishLine, alloc: LineAlloc): TargetResult {
  if (alloc.mode === "units") {
    const entries = Object.entries(alloc.byBill).map(([bill, milli]) => ({ bill: Number(bill), milli }));
    if (entries.some((e) => !isBillNo(e.bill) || !Number.isInteger(e.milli) || e.milli < 0)) {
      return { ok: false, error: "Pick a bill between 1 and 20 and a quantity with at most 3 decimals." };
    }
    const parts = entries.filter((e) => e.milli > 0).sort((a, b) => a.bill - b.bill);
    if (parts.reduce((sum, e) => sum + e.milli, 0) !== line.totalMilli || parts.length === 0) return { ok: false, error: STALE };
    if (line.comp && parts.length !== 1) return { ok: false, error: "A free dish moves as a whole. It cannot be split." };
    return { ok: true, parts: parts.map((e) => ({ bill_no: e.bill, quantity: fromMilli(e.milli) })), shareParts: null };
  }
  const bills = [...new Set(alloc.bills)].sort((a, b) => a - b);
  if (bills.length !== alloc.bills.length || bills.some((b) => !isBillNo(b))) {
    return { ok: false, error: "Pick different guests between 1 and 20 to share a dish." };
  }
  if (line.comp) return { ok: false, error: "A free dish moves as a whole. It cannot be shared." };
  const own = ownParts(line, alloc);
  const milli = own ? bills.map((b) => own[b]) : shareMilli(line.totalMilli, bills.length, line.prices, alloc.offset ?? 0);
  if (!milli) return { ok: false, error: `There is too little of ${line.head.name} to share between ${bills.length} guests.` };
  return { ok: true, parts: bills.map((bill, i) => ({ bill_no: bill, quantity: fromMilli(milli[i]) })), shareParts: bills.length };
}

/** The line is already like that (a share counts as the same when each guest has one share). */
function sameAsNow(line: DishLine, target: { parts: PlanPart[]; shareParts: number | null }): boolean {
  if (line.rows.length !== target.parts.length) return false;
  const bills = new Set(line.rows.map((r) => r.bill_no));
  if (bills.size !== line.rows.length || target.parts.some((p) => !bills.has(p.bill_no))) return false;
  if (target.shareParts) {
    return target.parts.every((p) => {
      const row = line.rows.find((r) => r.bill_no === p.bill_no);
      return !!row && row.share_parts === target.shareParts && toMilli(row.quantity) === toMilli(p.quantity);
    });
  }
  return target.parts.every((p) => {
    const row = line.rows.find((r) => r.bill_no === p.bill_no);
    return !!row && !row.share_parts && toMilli(row.quantity) === toMilli(p.quantity);
  });
}

export type PlanResult = { ok: true; entries: PlanEntry[] } | { ok: false; error: string };

/**
 * What `apply_split_plan` must write to turn the order into the draft. Lines
 * already as drafted are left alone. Fails (and writes nothing) when the order
 * changed since the draft was made or a line touches a paid bill.
 */
export function buildSplitPlan(items: readonly SplitRow[], draft: SplitDraft, paidBills: ReadonlySet<number>): PlanResult {
  const lines = new Map(dishLines(items, paidBills).map((l) => [l.key, l]));
  const entries: PlanEntry[] = [];
  for (const [key, alloc] of Object.entries(draft)) {
    const line = lines.get(key);
    if (!line) return { ok: false, error: STALE };
    if (line.locked) return { ok: false, error: "Part of this dish is on a paid bill, so it stays where it is." };
    const target = targetParts(line, alloc);
    if (!target.ok) return target;
    if (target.parts.some((p) => paidBills.has(p.bill_no))) {
      return { ok: false, error: "That bill is already paid. Give the dish to another guest." };
    }
    if (sameAsNow(line, target)) continue;
    const keep = line.rows.find((r) => r.id === line.key) ?? line.rows[0];
    entries.push({
      keep: keep.id,
      absorb: line.rows.filter((r) => r.id !== keep.id).map((r) => r.id),
      share_parts: target.shareParts,
      parts: target.parts,
    });
  }
  return { ok: true, entries };
}

/**
 * The order as it will be once the draft is saved, for the totals on screen.
 * Parts of a line take the place of its rows (ids `key~bill`); other rows stay.
 */
export function applyDraft<T extends SplitRow>(items: readonly T[], draft: SplitDraft, paidBills: ReadonlySet<number>): T[] {
  const lines = new Map(dishLines(items, paidBills).map((l) => [l.key, l]));
  const virtual = new Map<string, T[]>();
  for (const [key, alloc] of Object.entries(draft)) {
    const line = lines.get(key);
    if (!line || line.locked) continue;
    const target = targetParts(line, alloc);
    if (!target.ok) continue;
    const head = line.head as T;
    virtual.set(
      key,
      target.parts.map(
        (p) => ({ ...head, id: `${key}~${p.bill_no}`, bill_no: p.bill_no, quantity: p.quantity, share_parts: target.shareParts }) as unknown as T,
      ),
    );
  }
  const out: T[] = [];
  const emitted = new Set<string>();
  for (const row of items) {
    if (!isBillableItem(row)) {
      out.push(row);
      continue;
    }
    const key = lineKey(row);
    const parts = virtual.get(key);
    if (!parts) {
      out.push(row);
      continue;
    }
    if (emitted.has(key)) continue;
    emitted.add(key);
    out.push(...parts);
  }
  return out;
}

/** The next arrangement of `values` (ascending order of arrangements), or false after the last. */
function nextArrangement(values: number[]): boolean {
  let i = values.length - 2;
  while (i >= 0 && values[i] >= values[i + 1]) i--;
  if (i < 0) return false;
  let j = values.length - 1;
  while (values[j] <= values[i]) j--;
  [values[i], values[j]] = [values[j], values[i]];
  for (let a = i + 1, b = values.length - 1; a < b; a++, b--) [values[a], values[b]] = [values[b], values[a]];
  return true;
}

/** The split bills and the one bill, in paise, for a draft (null when it cannot be priced). */
export type DraftTotals = (draft: SplitDraft) => { split: number; whole: number } | null;

/**
 * Each split bill rounds to the rupee on its own, so shared dishes can make the bills
 * collect a rupee more (or less) than the one bill: nachos ₹350 shared by 3 is ₹116.55 +
 * ₹116.55 + ₹116.90, and ₹327 + ₹612 + ₹567 = ₹1,506 for a ₹1,505 table (case D02). This
 * tries the other near-even shares of each shared dish (still adding up to the dish's
 * value, each at most 2 thousandths from even) on each arrangement of the guests, and
 * keeps the first draft whose bills add up to the one bill. The draft comes back as it was
 * when it already adds up, or when nothing does (or after `maxTries` prices).
 */
export function balanceShares(lines: readonly DishLine[], draft: SplitDraft, totals: DraftTotals, maxTries = 300): SplitDraft {
  const now = totals(draft);
  if (!now || now.split === now.whole) return draft;
  let tries = 0;
  for (const line of lines) {
    const alloc = draft[line.key];
    if (!alloc || alloc.mode !== "share" || line.locked || line.comp) continue;
    const bills = [...new Set(alloc.bills)].sort((a, b) => a - b);
    const current = bills.map((b) => milliOnBill(line, alloc, b));
    for (const option of shareOptions(line.totalMilli, bills.length, line.prices) ?? []) {
      const values = [...option];
      do {
        if (values.every((v, i) => v === current[i])) continue;
        if (++tries > maxTries) return draft;
        const trial: SplitDraft = { ...draft, [line.key]: { ...alloc, parts: Object.fromEntries(bills.map((b, i) => [b, values[i]])) } };
        const t = totals(trial);
        if (t && t.split === t.whole) return trial;
      } while (nextArrangement(values));
    }
  }
  return draft;
}

/** The first `count` bill numbers that are not paid (the guests of an equal split). */
export function freeBillNumbers(count: number, paidBills: ReadonlySet<number>): number[] {
  const out: number[] = [];
  for (let b = 1; b <= MAX_BILL_NO && out.length < count; b++) if (!paidBills.has(b)) out.push(b);
  return out;
}

// ── Dish groups: the same dish ordered on two tickets reads as one row ──────

/**
 * One row of the split screen: dish lines of the same dish (same item, price,
 * add-ons and note) that are not shared, free or paid, so "Butter naan × 4"
 * from the first ticket and "× 2" from the second read as "Butter naan × 6".
 * A shared, free or paid line is a row of its own.
 */
export interface DishGroup {
  key: string;
  lines: DishLine[];
}

function signature(row: SplitRow): string {
  const mods = [...(row.modifiers ?? [])]
    .map((m) => `${m.modifier_id}:${m.price_paise}`)
    .sort()
    .join(",");
  return [row.product_id ?? `open:${row.name}`, row.variant_label ?? "", row.unit_price_paise, row.price_includes_tax, row.gst_rate, mods, row.note ?? ""].join("|");
}

/** Rows of the split screen, in order of first appearance. */
export function dishGroups(lines: readonly DishLine[], draft: SplitDraft): DishGroup[] {
  const groups: DishGroup[] = [];
  const bySignature = new Map<string, DishGroup>();
  for (const line of lines) {
    const alloc = draft[line.key] ?? allocOf(line);
    if (line.comp || line.locked || alloc.mode === "share") {
      groups.push({ key: line.key, lines: [line] });
      continue;
    }
    const sig = signature(line.head);
    const group = bySignature.get(sig);
    if (group) {
      group.lines.push(line);
      continue;
    }
    const created = { key: line.key, lines: [line] };
    bySignature.set(sig, created);
    groups.push(created);
  }
  return groups;
}

function allocFor(draft: SplitDraft, line: DishLine): LineAlloc {
  return draft[line.key] ?? allocOf(line);
}

/** Thousandths of the group on `bill`. */
export function groupMilliOnBill(group: DishGroup, draft: SplitDraft, bill: number): number {
  return group.lines.reduce((sum, line) => sum + milliOnBill(line, allocFor(draft, line), bill), 0);
}

export function groupTotalMilli(group: DishGroup): number {
  return group.lines.reduce((sum, line) => sum + line.totalMilli, 0);
}

/** Move one unit (or a part smaller than one unit) of a plain line from one bill to another. */
function moveUnit(alloc: Extract<LineAlloc, { mode: "units" }>, from: number, to: number): LineAlloc {
  const byBill = { ...alloc.byBill };
  const have = byBill[from] ?? 0;
  if (have <= 0 || from === to) return alloc;
  const move = have >= MILLI ? MILLI : have;
  byBill[from] = have - move;
  if (byBill[from] === 0) delete byBill[from];
  byBill[to] = (byBill[to] ?? 0) + move;
  return { mode: "units", byBill };
}

/** The guest on `to` takes one more of the dish (see `giveOne`): from the first guest who has some, out of the line they hold most of. */
export function groupGiveOne(draft: SplitDraft, group: DishGroup, to: number): SplitDraft {
  if (group.lines.some((l) => l.locked)) return draft;
  const [first] = group.lines;
  if (group.lines.length === 1) return { ...draft, [first.key]: giveOne(first, allocFor(draft, first), to) };
  let best: { line: DishLine; from: number; milli: number } | null = null;
  for (const line of group.lines) {
    const alloc = allocFor(draft, line);
    if (alloc.mode !== "units") continue;
    const from = billsOf(alloc.byBill).find((b) => b !== to);
    if (from === undefined) continue;
    const milli = alloc.byBill[from];
    if (!best || from < best.from || (from === best.from && milli > best.milli)) best = { line, from, milli };
  }
  if (!best) return draft;
  const alloc = allocFor(draft, best.line) as Extract<LineAlloc, { mode: "units" }>;
  return { ...draft, [best.line.key]: moveUnit(alloc, best.from, to) };
}

/** The guest on `from` gives one of the dish back (see `takeOne`). */
export function groupTakeOne(draft: SplitDraft, group: DishGroup, from: number, guests: readonly number[]): SplitDraft {
  if (group.lines.some((l) => l.locked)) return draft;
  const [first] = group.lines;
  if (group.lines.length === 1) return { ...draft, [first.key]: takeOne(first, allocFor(draft, first), from, guests) };
  const holders = new Set<number>();
  let best: { line: DishLine; milli: number } | null = null;
  for (const line of group.lines) {
    const alloc = allocFor(draft, line);
    if (alloc.mode !== "units") continue;
    for (const bill of billsOf(alloc.byBill)) if (bill !== from) holders.add(bill);
    const milli = alloc.byBill[from] ?? 0;
    if (milli > 0 && (!best || milli > best.milli)) best = { line, milli };
  }
  if (!best) return draft;
  const to = [...holders].sort((a, b) => a - b)[0] ?? [...guests].filter((b) => b !== from).sort((a, b) => a - b)[0];
  if (to === undefined) return draft;
  const alloc = allocFor(draft, best.line) as Extract<LineAlloc, { mode: "units" }>;
  return { ...draft, [best.line.key]: moveUnit(alloc, from, to) };
}

/**
 * Share the dish evenly between `bills`. Whole units each stay a plain split
 * across the lines (6 naan from two tickets for 3 guests → 2 each); otherwise
 * every line is shared by all of them.
 */
export function groupShare(draft: SplitDraft, group: DishGroup, bills: readonly number[]): SplitDraft {
  if (group.lines.some((l) => l.locked || l.comp)) return draft;
  const unique = [...new Set(bills)].sort((a, b) => a - b);
  if (unique.length < 2) return draft;
  const next = { ...draft };
  const total = groupTotalMilli(group);
  if (group.lines.length > 1 && total % (unique.length * MILLI) === 0) {
    const each = total / unique.length;
    const want = unique.map((bill) => ({ bill, left: each }));
    for (const line of group.lines) {
      let left = line.totalMilli;
      const byBill: Record<number, number> = {};
      for (const w of want) {
        if (left === 0) break;
        const take = Math.min(w.left, left);
        if (take <= 0) continue;
        byBill[w.bill] = (byBill[w.bill] ?? 0) + take;
        w.left -= take;
        left -= take;
      }
      next[line.key] = { mode: "units", byBill };
    }
    return next;
  }
  for (const line of group.lines) {
    const shared = shareLine(line, unique);
    if (shared) next[line.key] = shared;
  }
  return next;
}

/** The whole dish on one guest's bill (undo a share or a split of this dish). */
export function groupWholeOn(draft: SplitDraft, group: DishGroup, bill: number): SplitDraft {
  if (group.lines.some((l) => l.locked)) return draft;
  const next = { ...draft };
  for (const line of group.lines) next[line.key] = wholeOn(line, bill);
  return next;
}
