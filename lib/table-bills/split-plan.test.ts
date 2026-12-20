import { describe, expect, it } from "vitest";
import { lineGross } from "@/lib/gst";
import { computeOrderBill, type OrderBillOptions } from "@/lib/restaurant/bill";
import { splitBills } from "@/lib/settle/split";
import { applySplitSchema, splitDraftInput } from "./split-input";
import {
  allOnOne,
  applyDraft,
  balanceShares,
  buildSplitPlan,
  dishGroups,
  dishLines,
  draftFrom,
  freeBillNumbers,
  fromMilli,
  giveOne,
  groupGiveOne,
  groupMilliOnBill,
  groupShare,
  groupTakeOne,
  groupWholeOn,
  milliOnBill,
  shareLine,
  shareMilli,
  shareOptions,
  splitEqually,
  takeOne,
  toggleShare,
  toMilli,
  type SplitDraft,
  type SplitRow,
} from "./split-plan";

/** Prices exclude GST (5 %), as in case C09 (a Pune restaurant). */
const OPTS: OrderBillOptions = { chargeTax: true, roundOff: true };

let seq = 0;
function row(over: Partial<SplitRow> = {}): SplitRow {
  seq += 1;
  const id = `00000000-0000-4000-8000-${String(seq).padStart(12, "0")}`;
  return {
    id,
    product_id: `10000000-0000-4000-8000-${String(seq).padStart(12, "0")}`,
    name: "Dish",
    variant_label: null,
    unit_price_paise: 10000,
    price_includes_tax: false,
    gst_rate: 5,
    cess_rate: 0,
    hsn_code: "996331",
    unit_code: "NOS",
    quantity: 1,
    modifiers: [],
    status: "served",
    bill_no: 1,
    is_comp: false,
    split_from: null,
    share_parts: null,
    ...over,
  };
}

/** Case C09: table 7, three colleagues, the biryani already cancelled. */
function tableSeven() {
  const paneer = row({ name: "Paneer tikka", unit_price_paise: 32000 });
  const dal = row({ name: "Dal makhani", unit_price_paise: 28000 });
  const naan1 = row({ name: "Butter naan", unit_price_paise: 6000, quantity: 4 });
  const biryani = row({ name: "Veg biryani", unit_price_paise: 30000, status: "void" });
  const soda = row({ name: "Fresh lime soda", unit_price_paise: 11000, quantity: 3 });
  const naan2 = row({ name: "Butter naan", unit_price_paise: 6000, quantity: 2, product_id: naan1.product_id });
  const jamun = row({ name: "Gulab jamun", unit_price_paise: 12000, quantity: 2 });
  return { paneer, dal, naan1, biryani, soda, naan2, jamun, items: [paneer, dal, naan1, biryani, soda, naan2, jamun] };
}

/** What apply_split_plan does, for the tests: the kept row takes the first part, copies take the rest. */
function applyPlan(items: SplitRow[], draft: SplitDraft, paid = new Set<number>()): SplitRow[] {
  const plan = buildSplitPlan(items, draft, paid);
  if (!plan.ok) throw new Error(plan.error);
  let out = [...items];
  for (const entry of plan.entries) {
    const keep = out.find((r) => r.id === entry.keep)!;
    const root = keep.split_from ?? keep.id;
    out = out.filter((r) => !entry.absorb.includes(r.id));
    out = out.flatMap((r) => {
      if (r.id !== keep.id) return [r];
      return entry.parts.map((p, i) => ({
        ...keep,
        id: i === 0 ? keep.id : `${keep.id.slice(0, -3)}${String(100 + i)}`,
        quantity: p.quantity,
        bill_no: p.bill_no,
        share_parts: entry.share_parts,
        split_from: i === 0 ? keep.split_from : root,
      }));
    });
  }
  return out;
}

describe("quantities in thousandths", () => {
  it("reads and writes 3 decimals exactly", () => {
    expect(toMilli("0.333")).toBe(333);
    expect(toMilli(2)).toBe(2000);
    expect(toMilli("1.5")).toBe(1500);
    expect(fromMilli(333)).toBe("0.333");
    expect(fromMilli(2000)).toBe("2");
    expect(fromMilli(2500)).toBe("2.5");
  });
});

describe("shareMilli: one dish shared evenly", () => {
  it("1 dal for 3 guests: 0.333 / 0.333 / 0.334, the extra thousandth on the last guest", () => {
    expect(shareMilli(1000, 3, [28000])).toEqual([333, 333, 334]);
  });

  it("adds up to the dish's value to the paisa for menu prices in whole rupees, even when rounding would lose one", () => {
    const misses: string[] = [];
    for (let rupees = 10; rupees <= 1500; rupees += 5) {
      for (const count of [2, 3, 4, 5, 6, 7, 8, 9, 10]) {
        const price = rupees * 100;
        const parts = shareMilli(1000, count, [price]);
        expect(parts).not.toBeNull();
        expect(parts!.reduce((a, b) => a + b, 0)).toBe(1000);
        // As even as 3 decimals allow: at most 4 thousandths apart.
        expect(Math.max(...parts!) - Math.min(...parts!)).toBeLessThanOrEqual(4);
        const value = parts!.reduce((sum, m) => sum + lineGross(fromMilli(m), price), 0);
        if (value !== price) misses.push(`₹${rupees}/${count}: ${value - price}`);
      }
    }
    expect(misses).toEqual([]);
  });

  it("an odd price shared by many is at most a paisa or two off when no near-even split adds up", () => {
    for (const price of [29999, 12345, 9999]) {
      for (const count of [3, 7, 9]) {
        const parts = shareMilli(1000, count, [price])!;
        expect(parts.reduce((a, b) => a + b, 0)).toBe(1000);
        const value = parts.reduce((sum, m) => sum + lineGross(fromMilli(m), price), 0);
        expect(Math.abs(value - price)).toBeLessThanOrEqual(2);
      }
    }
  });

  it("keeps a priced add-on adding up too", () => {
    const parts = shareMilli(1000, 3, [28500, 4500])!;
    for (const price of [28500, 4500]) expect(parts.reduce((s, m) => s + lineGross(fromMilli(m), price), 0)).toBe(price);
  });

  it("turns who gets the odd thousandth with an offset, and refuses too little to share", () => {
    expect(shareMilli(1000, 3, [30000], 1)).toEqual([333, 334, 333]);
    expect(shareMilli(1000, 3, [30000], 2)).toEqual([334, 333, 333]);
    expect(shareMilli(2, 3, [30000])).toBeNull();
    expect(shareMilli(1000, 1, [30000])).toBeNull();
    expect(shareMilli(1000, 21, [30000])).toBeNull();
  });
});

describe("giving and taking dishes", () => {
  it("3 coffees on one line: one each to three guests in two taps", () => {
    const coffee = row({ name: "Cappuccino", unit_price_paise: 18000, quantity: 3 });
    const [line] = dishLines([coffee]);
    let alloc = giveOne(line, { mode: "units", byBill: { 1: 3000 } }, 2);
    alloc = giveOne(line, alloc, 3);
    expect(alloc).toEqual({ mode: "units", byBill: { 1: 1000, 2: 1000, 3: 1000 } });
    // Another tap for guest 3 takes from the first guest who still has one.
    expect(giveOne(line, alloc, 3)).toEqual({ mode: "units", byBill: { 2: 1000, 3: 2000 } });
  });

  it("a weighed part smaller than one unit moves as it is; one fractional part stays together", () => {
    const sweets = row({ name: "Kaju katli", unit_code: "KGS", quantity: "1.5", unit_price_paise: 120000 });
    const [line] = dishLines([sweets]);
    let alloc = giveOne(line, { mode: "units", byBill: { 1: 1500 } }, 2);
    expect(alloc).toEqual({ mode: "units", byBill: { 1: 500, 2: 1000 } });
    alloc = giveOne(line, alloc, 2);
    expect(alloc).toEqual({ mode: "units", byBill: { 2: 1500 } });
  });

  it("takes one back to the lowest other guest holding the dish", () => {
    const naan = row({ quantity: 4 });
    const [line] = dishLines([naan]);
    const alloc = { mode: "units" as const, byBill: { 1: 2000, 3: 2000 } };
    expect(takeOne(line, alloc, 3, [1, 2, 3])).toEqual({ mode: "units", byBill: { 1: 3000, 3: 1000 } });
    expect(takeOne(line, { mode: "units", byBill: { 2: 4000 } }, 2, [1, 2])).toEqual({ mode: "units", byBill: { 1: 1000, 2: 3000 } });
    expect(takeOne(line, { mode: "units", byBill: { 1: 4000 } }, 1, [1])).toEqual({ mode: "units", byBill: { 1: 4000 } });
  });

  it("a free dish moves as a whole and is never shared", () => {
    const comp = row({ is_comp: true, quantity: 2 });
    const [line] = dishLines([comp]);
    expect(giveOne(line, { mode: "units", byBill: { 1: 2000 } }, 2)).toEqual({ mode: "units", byBill: { 2: 2000 } });
    expect(shareLine(line, [1, 2])).toBeNull();
  });

  it("tapping a shared dish adds or removes the guest; one share left goes back to one bill", () => {
    const dal = row({ unit_price_paise: 28000 });
    const [line] = dishLines([dal]);
    let alloc = shareLine(line, [1, 2])!;
    expect(alloc).toEqual({ mode: "share", bills: [1, 2], offset: 0 });
    alloc = giveOne(line, alloc, 3);
    expect(alloc).toEqual({ mode: "share", bills: [1, 2, 3], offset: 0 });
    expect(milliOnBill(line, alloc, 3)).toBe(334);
    alloc = toggleShare(line, alloc, 2);
    alloc = toggleShare(line, alloc, 3);
    expect(alloc).toEqual({ mode: "units", byBill: { 1: 1000 } });
  });

  it("whole units shared stay a plain split (6 naan for 3 → 2 each)", () => {
    const [line] = dishLines([row({ quantity: 6 })]);
    expect(shareLine(line, [1, 2, 3])).toEqual({ mode: "units", byBill: { 1: 2000, 2: 2000, 3: 2000 } });
  });
});

describe("case C09: split three ways, the dal shared, rounding per bill", () => {
  it("each guest's bill, and the bills add up to the food exactly", () => {
    const t = tableSeven();
    const lines = dishLines(t.items);
    let draft = draftFrom(lines);
    const groups = dishGroups(lines, draft);
    // The naan from two tickets reads as one row of 6.
    const naanGroup = groups.find((g) => g.lines.some((l) => l.key === t.naan1.id))!;
    expect(naanGroup.lines.map((l) => l.key)).toEqual([t.naan1.id, t.naan2.id]);
    expect(groups).toHaveLength(5);

    const group = (id: string) => dishGroups(lines, draft).find((g) => g.lines.some((l) => l.key === id))!;
    // Priya (2): 2 naan, 1 soda, 1 gulab jamun. Arjun (3): the same.
    for (const guest of [2, 3]) {
      draft = groupGiveOne(draft, group(t.naan1.id), guest);
      draft = groupGiveOne(draft, group(t.naan1.id), guest);
      draft = groupGiveOne(draft, group(t.soda.id), guest);
      draft = groupGiveOne(draft, group(t.jamun.id), guest);
    }
    // The dal is shared by all three.
    draft = groupShare(draft, group(t.dal.id), [1, 2, 3]);
    expect(groupMilliOnBill(group(t.naan1.id), draft, 1)).toBe(2000);
    expect(groupMilliOnBill(group(t.jamun.id), draft, 1)).toBe(0);

    const after = applyPlan(t.items, draft);
    const split = splitBills(after, [], OPTS);
    if (!split.ok) throw new Error(split.error);
    const [rohit, priya, arjun] = split.bills;
    expect(split.bills.map((b) => b.billNo)).toEqual([1, 2, 3]);
    expect(rohit.bill.subtotalPaise).toBe(32000 + 9324 + 12000 + 11000);
    expect(priya.bill.subtotalPaise).toBe(9324 + 12000 + 11000 + 12000);
    expect(arjun.bill.subtotalPaise).toBe(9352 + 12000 + 11000 + 12000);
    // Not a paisa of food lost or added by the split.
    expect(split.bills.reduce((s, b) => s + b.bill.subtotalPaise, 0)).toBe(153000);
    // CGST + SGST 2.5 % each, each bill rounded on its own: ₹675 + ₹465 + ₹466 = ₹1,606.
    expect(split.bills.map((b) => b.bill.totals.totalPaise)).toEqual([67500, 46500, 46600]);
    for (const b of split.bills) {
      expect(b.bill.totals.igstPaise).toBe(0);
      expect(b.bill.totals.cgstPaise).toBe(b.bill.totals.sgstPaise);
    }
    // The unsplit bill would have been ₹1,606.50 → ₹1,607.
    expect(computeOrderBill(t.items, OPTS).totals.totalPaise).toBe(160700);
    // Shares say so on the bill.
    const dalLine = rohit.bill.lines.find((l) => l.description.startsWith("Dal makhani"))!;
    expect(dalLine).toMatchObject({ description: "Dal makhani (shared by 3)", quantity: "0.333", unit_price_paise: 28000 });
  });

  it("the preview on screen matches what is saved", () => {
    const t = tableSeven();
    const lines = dishLines(t.items);
    const draft = splitEqually(lines, [1, 2, 3]);
    const preview = splitBills(applyDraft(t.items, draft, new Set()), [], OPTS);
    const saved = splitBills(applyPlan(t.items, draft), [], OPTS);
    if (!preview.ok || !saved.ok) throw new Error("not priced");
    expect(preview.bills.map((b) => b.bill.totals)).toEqual(saved.bills.map((b) => b.bill.totals));
  });

  it("saving the same split again changes nothing; a changed order is refused", () => {
    const t = tableSeven();
    const draft = splitEqually(dishLines(t.items), [1, 2, 3]);
    const after = applyPlan(t.items, draft);
    const again = buildSplitPlan(after, draftFrom(dishLines(after)), new Set());
    expect(again).toEqual({ ok: true, entries: [] });

    // A soda added on another device after the draft was made.
    const changed = t.items.map((r) => (r.id === t.soda.id ? { ...r, quantity: 4 } : r));
    expect(buildSplitPlan(changed, draft, new Set())).toMatchObject({ ok: false, error: expect.stringMatching(/changed/) });
  });
});

describe("splitEqually", () => {
  it("shares every dish by all guests, turning the odd thousandth, free dishes to the first guest", () => {
    const a = row({ unit_price_paise: 30000 });
    const b = row({ unit_price_paise: 30000 });
    const c = row({ quantity: 3 });
    const comp = row({ is_comp: true });
    const lines = dishLines([a, b, c, comp]);
    const draft = splitEqually(lines, [1, 2, 3]);
    expect(draft[a.id]).toEqual({ mode: "share", bills: [1, 2, 3], offset: 0 });
    expect(draft[b.id]).toEqual({ mode: "share", bills: [1, 2, 3], offset: 1 });
    expect(draft[c.id]).toEqual({ mode: "units", byBill: { 1: 1000, 2: 1000, 3: 1000 } });
    expect(draft[comp.id]).toEqual({ mode: "units", byBill: { 1: 1000 } });
    // The two odd thousandths land on different guests.
    const [la, lb] = lines;
    expect([1, 2, 3].map((g) => milliOnBill(la, draft[a.id], g))).toEqual([333, 333, 334]);
    expect([1, 2, 3].map((g) => milliOnBill(lb, draft[b.id], g))).toEqual([333, 334, 333]);
  });

  it("bills add up to the order's food to the paisa", () => {
    const items = [
      row({ unit_price_paise: 28500 }),
      row({ unit_price_paise: 19900, quantity: 2 }),
      row({ unit_price_paise: 4500, modifiers: [{ modifier_id: "m", group_id: "g", name: "Extra cheese", price_paise: 3000 }] }),
    ];
    const draft = splitEqually(dishLines(items), [1, 2, 3, 4]);
    const split = splitBills(applyPlan(items, draft), [], OPTS);
    if (!split.ok) throw new Error(split.error);
    expect(split.bills).toHaveLength(4);
    expect(split.bills.reduce((s, b) => s + b.bill.subtotalPaise, 0)).toBe(computeOrderBill(items, OPTS).subtotalPaise);
  });

  it("leaves lines on a paid bill alone and uses only unpaid bill numbers", () => {
    const paidDish = row({ bill_no: 1 });
    const rest = row({ bill_no: 2, quantity: 2 });
    const paid = new Set([1]);
    const lines = dishLines([paidDish, rest], paid);
    const guests = freeBillNumbers(2, paid);
    expect(guests).toEqual([2, 3]);
    const draft = splitEqually(lines, guests);
    expect(Object.keys(draft)).toEqual([rest.id]);
    expect(draft[rest.id]).toEqual({ mode: "units", byBill: { 2: 1000, 3: 1000 } });
  });
});

describe("buildSplitPlan", () => {
  it("joins the parts of a line back when everything goes on one bill", () => {
    const coffee = row({ quantity: 3 });
    const parts = applyPlan([coffee], { [coffee.id]: { mode: "units", byBill: { 1: 1000, 2: 1000, 3: 1000 } } });
    expect(parts).toHaveLength(3);
    const lines = dishLines(parts);
    expect(lines).toHaveLength(1);
    const plan = buildSplitPlan(parts, allOnOne(lines, 1), new Set());
    expect(plan).toEqual({
      ok: true,
      entries: [{ keep: coffee.id, absorb: parts.slice(1).map((p) => p.id), share_parts: null, parts: [{ bill_no: 1, quantity: "3" }] }],
    });
  });

  it("refuses a line on a paid bill and a paid bill as a target", () => {
    const a = row({ bill_no: 1 });
    const b = row({ bill_no: 2 });
    const paid = new Set([1]);
    expect(buildSplitPlan([a, b], { [a.id]: { mode: "units", byBill: { 2: 1000 } } }, paid)).toMatchObject({ ok: false });
    expect(buildSplitPlan([a, b], { [b.id]: { mode: "units", byBill: { 1: 1000 } } }, paid)).toMatchObject({
      ok: false,
      error: expect.stringMatching(/paid/),
    });
  });

  it("refuses quantities that do not add up, a split free dish, and bad bill numbers", () => {
    const a = row({ quantity: 2 });
    const comp = row({ is_comp: true, quantity: 2 });
    expect(buildSplitPlan([a], { [a.id]: { mode: "units", byBill: { 1: 1000 } } }, new Set())).toMatchObject({ ok: false });
    expect(buildSplitPlan([comp], { [comp.id]: { mode: "units", byBill: { 1: 1000, 2: 1000 } } }, new Set())).toMatchObject({ ok: false });
    expect(buildSplitPlan([a], { [a.id]: { mode: "units", byBill: { 21: 2000 } } }, new Set())).toMatchObject({ ok: false });
    expect(buildSplitPlan([a], { [a.id]: { mode: "share", bills: [2, 2] } }, new Set())).toMatchObject({ ok: false });
  });

  it("turns into the action's input and back without changing quantities", () => {
    const a = row({ quantity: "2.5" });
    const draft: SplitDraft = { [a.id]: { mode: "units", byBill: { 1: 1500, 2: 1000 } } };
    expect(splitDraftInput("o", draft).lines[0]).toEqual({
      key: a.id,
      alloc: { mode: "units", parts: [{ bill_no: 1, quantity: "1.5" }, { bill_no: 2, quantity: "1" }] },
    });
  });
});

describe("dish groups", () => {
  it("takes back, wholes and shares across the lines of one dish", () => {
    const n1 = row({ name: "Naan", quantity: 4, unit_price_paise: 6000 });
    const n2 = row({ name: "Naan", quantity: 2, unit_price_paise: 6000, product_id: n1.product_id });
    const lines = dishLines([n1, n2]);
    let draft = draftFrom(lines);
    let [group] = dishGroups(lines, draft);
    draft = groupShare(draft, group, [1, 2, 3]);
    expect([1, 2, 3].map((b) => groupMilliOnBill(group, draft, b))).toEqual([2000, 2000, 2000]);
    draft = groupTakeOne(draft, group, 3, [1, 2, 3]);
    expect([1, 2, 3].map((b) => groupMilliOnBill(group, draft, b))).toEqual([3000, 2000, 1000]);
    [group] = dishGroups(lines, draft);
    draft = groupWholeOn(draft, group, 2);
    expect([1, 2, 3].map((b) => groupMilliOnBill(group, draft, b))).toEqual([0, 6000, 0]);
  });

  it("a shared or free line is a row of its own", () => {
    const n1 = row({ name: "Naan", product_id: "p" });
    const n2 = row({ name: "Naan", product_id: "p" });
    const comp = row({ name: "Naan", product_id: "p", is_comp: true });
    const lines = dishLines([n1, n2, comp]);
    const draft = { ...draftFrom(lines), [n2.id]: { mode: "share" as const, bills: [1, 2] } };
    expect(dishGroups(lines, draft).map((g) => g.lines.length)).toEqual([1, 1, 1]);
    expect(dishGroups(lines, draftFrom(lines)).map((g) => g.lines.length)).toEqual([2, 1]);
  });
});

describe("case D02: the split bills collect what the one bill would", () => {
  /** Table 7: 3 cappuccinos, one nachos to share, a cheesecake and a cold brew; menu prices include 5 % GST. */
  function tableSevenD02() {
    const incl = { price_includes_tax: true };
    const cappuccino = row({ name: "Cappuccino", unit_price_paise: 21000, quantity: 3, ...incl });
    const nachos = row({ name: "Loaded nachos", unit_price_paise: 35000, ...incl });
    const cheesecake = row({ name: "Cheesecake", unit_price_paise: 28500, ...incl });
    const coldBrew = row({ name: "Cold brew", unit_price_paise: 24000, ...incl });
    return { cappuccino, nachos, cheesecake, coldBrew, items: [cappuccino, nachos, cheesecake, coldBrew] };
  }
  const totalsOf = (items: SplitRow[]) => (d: SplitDraft) => {
    const view = applyDraft(items, d, new Set());
    const bills = splitBills(view, [], OPTS);
    if (!bills.ok) return null;
    return { split: bills.bills.reduce((s, b) => s + b.bill.totals.totalPaise, 0), whole: computeOrderBill(view, OPTS).totals.totalPaise };
  };
  function draftD02(items: ReturnType<typeof tableSevenD02>) {
    const lines = dishLines(items.items);
    let draft = draftFrom(lines);
    const group = (id: string) => dishGroups(lines, draft).find((g) => g.lines.some((l) => l.key === id))!;
    draft = groupGiveOne(draft, group(items.cappuccino.id), 2);
    draft = groupGiveOne(draft, group(items.cheesecake.id), 2);
    draft = groupGiveOne(draft, group(items.cappuccino.id), 3);
    draft = groupGiveOne(draft, group(items.coldBrew.id), 3);
    draft = groupShare(draft, group(items.nachos.id), [1, 2, 3]);
    return { lines, draft };
  }

  it("the even shares round to ₹327 + ₹612 + ₹567 = ₹1,506 for a ₹1,505 table", () => {
    const t = tableSevenD02();
    const { draft } = draftD02(t);
    expect(totalsOf(t.items)(draft)).toEqual({ split: 150600, whole: 150500 });
  });

  it("other near-even shares make the bills add up to ₹1,505, and that is what is saved", () => {
    const t = tableSevenD02();
    const { lines, draft } = draftD02(t);
    const balanced = balanceShares(lines, draft, totalsOf(t.items));
    expect(totalsOf(t.items)(balanced)).toEqual({ split: 150500, whole: 150500 });
    const nachos = dishLines(t.items).find((l) => l.key === t.nachos.id)!;
    const shares = [1, 2, 3].map((b) => milliOnBill(nachos, balanced[t.nachos.id], b));
    expect(shares.reduce((a, b) => a + b, 0)).toBe(1000);
    for (const m of shares) expect(Math.abs(m - 333)).toBeLessThanOrEqual(2);
    // The nachos still add up to ₹350 to the paisa.
    expect(shares.reduce((sum, m) => sum + Math.floor((m * 35000 + 500) / 1000), 0)).toBe(35000);

    // Saved as previewed; opening the split again shows the same and changes nothing.
    const after = applyPlan(t.items, balanced);
    const saved = splitBills(after, [], OPTS);
    if (!saved.ok) throw new Error(saved.error);
    expect(saved.bills.reduce((s, b) => s + b.bill.totals.totalPaise, 0)).toBe(150500);
    expect(saved.bills.map((b) => b.bill.lines.find((l) => l.description.startsWith("Loaded nachos"))?.description)).toEqual([
      "Loaded nachos (shared by 3)",
      "Loaded nachos (shared by 3)",
      "Loaded nachos (shared by 3)",
    ]);
    const reopened = draftFrom(dishLines(after));
    expect(totalsOf(after)(reopened)).toEqual({ split: 150500, whole: 150500 });
    expect(buildSplitPlan(after, reopened, new Set())).toEqual({ ok: true, entries: [] });
  });

  it("the picked shares reach the server action and build the same plan there", () => {
    const t = tableSevenD02();
    const { lines, draft } = draftD02(t);
    const balanced = balanceShares(lines, draft, totalsOf(t.items));
    const input = applySplitSchema.parse(splitDraftInput("00000000-0000-4000-8000-00000000aaaa", balanced));
    // What applySplitAction does with the input.
    const back: SplitDraft = {};
    for (const line of input.lines) {
      if (line.alloc.mode === "share") {
        const parts = line.alloc.parts ? Object.fromEntries(line.alloc.parts.map((p) => [p.bill_no, toMilli(p.quantity)])) : undefined;
        back[line.key] = { mode: "share", bills: line.alloc.bills, offset: line.alloc.offset, ...(parts ? { parts } : {}) };
      } else {
        const byBill: Record<number, number> = {};
        for (const p of line.alloc.parts) byBill[p.bill_no] = (byBill[p.bill_no] ?? 0) + toMilli(p.quantity);
        back[line.key] = { mode: "units", byBill };
      }
    }
    expect(buildSplitPlan(t.items, back, new Set())).toEqual(buildSplitPlan(t.items, balanced, new Set()));
  });

  it("leaves a draft alone when it already adds up, and keeps the most even share first", () => {
    const t = tableSevenD02();
    const lines = dishLines(t.items);
    const draft = draftFrom(lines);
    expect(balanceShares(lines, draft, totalsOf(t.items))).toBe(draft);
    expect(shareOptions(1000, 3, [35000])?.[0]).toEqual([333, 333, 334]);
    expect(shareMilli(1000, 3, [35000])).toEqual([333, 333, 334]);
  });
});
