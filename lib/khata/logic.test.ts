import { describe, expect, it } from "vitest";
import { ageTone, creditLimitCheck, daysBetween, duesTotals, previewSettlement, resolvePeriod, sortDues } from "./logic";
import type { DuesRow, OpenItem } from "./types";

const item = (id: string, kind: OpenItem["kind"], date: string, due: number, label = id): OpenItem => ({
  id,
  kind,
  date,
  label,
  amount_paise: due,
  due_paise: due,
});

// The brief: opening ₹2,350 on 1 Dec, bills ₹540, ₹1,210, ₹800.
const sharma = [
  item("op", "opening", "2026-12-01", 2350_00, "Opening balance"),
  item("b1", "invoice", "2026-12-03", 540_00, "K/2627/00001"),
  item("b2", "invoice", "2026-12-09", 1210_00, "K/2627/00002"),
  item("b3", "invoice", "2026-12-15", 800_00, "K/2627/00003"),
];

describe("previewSettlement", () => {
  it("₹3,000 clears the opening balance and ₹540, puts ₹110 on ₹1,210 and leaves ₹1,900", () => {
    const p = previewSettlement(sharma, 3000_00);
    expect(p.lines.map((l) => [l.item.id, l.amountPaise, l.dueAfterPaise])).toEqual([
      ["op", 2350_00, 0],
      ["b1", 540_00, 0],
      ["b2", 110_00, 1100_00],
    ]);
    expect(p.advancePaise).toBe(0);
    expect(p.dueAfterPaise).toBe(1900_00);
  });

  it("keeps the extra as an advance", () => {
    const p = previewSettlement(sharma, 5000_00);
    expect(p.lines).toHaveLength(4);
    expect(p.advancePaise).toBe(100_00);
    expect(p.dueAfterPaise).toBe(0);
  });

  it("settles picked bills first, then the oldest; a part amount on a pick", () => {
    const p = previewSettlement(sharma, 1000_00, [{ kind: "invoice", id: "b3" }]);
    expect(p.lines.map((l) => [l.item.id, l.amountPaise])).toEqual([
      ["b3", 800_00],
      ["op", 200_00],
    ]);
    const part = previewSettlement(sharma, 1000_00, [{ kind: "invoice", id: "b3", amountPaise: 300_00 }]);
    expect(part.lines.map((l) => [l.item.id, l.amountPaise, l.dueAfterPaise])).toEqual([
      ["b3", 300_00, 500_00],
      ["op", 700_00, 1650_00],
    ]);
  });

  it("a pick that is also the oldest item is one line", () => {
    const p = previewSettlement(sharma, 2500_00, [{ kind: "opening", id: "op", amountPaise: 100_00 }]);
    expect(p.lines.map((l) => [l.item.id, l.amountPaise])).toEqual([
      ["op", 2350_00],
      ["b1", 150_00],
    ]);
  });

  it("nothing for zero, nothing due means all advance", () => {
    expect(previewSettlement(sharma, 0).lines).toEqual([]);
    const none = previewSettlement([], 500_00);
    expect(none.advancePaise).toBe(500_00);
    expect(none.dueAfterPaise).toBe(0);
  });
});

describe("creditLimitCheck", () => {
  it("₹1,900 owed, ₹5,000 limit: a ₹3,500 khata bill is ₹400 over", () => {
    expect(creditLimitCheck(1900_00, 5000_00, 3500_00)).toEqual({ afterPaise: 5400_00, overByPaise: 400_00, roomPaise: 3100_00, over: true });
  });
  it("within the limit, no limit, an advance gives room", () => {
    expect(creditLimitCheck(1900_00, 5000_00, 3100_00).over).toBe(false);
    expect(creditLimitCheck(1900_00, null, 99999_00)).toEqual({ afterPaise: 101899_00, overByPaise: 0, roomPaise: null, over: false });
    expect(creditLimitCheck(-200_00, 1000_00, 1200_00).over).toBe(false);
    expect(creditLimitCheck(-200_00, 1000_00, 1200_00).roomPaise).toBe(1200_00);
  });
  it("a zero limit means no khata at all", () => {
    expect(creditLimitCheck(0, 0, 1).over).toBe(true);
  });
});

const row = (over: Partial<DuesRow>): DuesRow => ({
  customer_id: over.name ?? "x",
  name: "x",
  phone: null,
  balance_paise: 0,
  age_0_30_paise: 0,
  age_31_60_paise: 0,
  age_61_90_paise: 0,
  age_90_plus_paise: 0,
  oldest_due_date: null,
  last_receipt_date: null,
  credit_limit_paise: null,
  ...over,
});

describe("who owes me", () => {
  const rows = [
    row({ name: "Sharma", balance_paise: 1900_00, age_0_30_paise: 1900_00, oldest_due_date: "2026-12-09" }),
    row({ name: "anand", balance_paise: 500_00, age_61_90_paise: 500_00, oldest_due_date: "2026-09-20" }),
    row({ name: "Ravi", balance_paise: 2500_00, age_0_30_paise: 1000_00, age_31_60_paise: 1500_00, oldest_due_date: "2026-11-01" }),
    row({ name: "Advance Ltd", balance_paise: -300_00 }),
  ];

  it("adds up the buckets and keeps advances apart", () => {
    expect(duesTotals(rows)).toEqual({
      customers: 3,
      totalPaise: 4900_00,
      age0to30Paise: 2900_00,
      age31to60Paise: 1500_00,
      age61to90Paise: 500_00,
      age90PlusPaise: 0,
      advanceCustomers: 1,
      advancePaise: 300_00,
    });
  });

  it("sorts by amount, oldest or name", () => {
    expect(sortDues(rows, "amount").map((r) => r.name)).toEqual(["Ravi", "Sharma", "anand", "Advance Ltd"]);
    expect(sortDues(rows, "oldest").map((r) => r.name)).toEqual(["anand", "Ravi", "Sharma", "Advance Ltd"]);
    expect(sortDues(rows, "name").map((r) => r.name)).toEqual(["Advance Ltd", "anand", "Ravi", "Sharma"]);
  });

  it("says how old the money is", () => {
    expect(rows.map(ageTone)).toEqual(["fresh", "old", "late", "fresh"]);
    expect(daysBetween("2026-12-01", "2026-12-19")).toBe(18);
  });
});

describe("resolvePeriod", () => {
  const today = "2026-12-19";
  it("presets", () => {
    expect(resolvePeriod(null, today)).toEqual({ key: "this_month", from: "2026-12-01", to: today });
    expect(resolvePeriod("last_month", today)).toEqual({ key: "last_month", from: "2026-11-01", to: "2026-11-30" });
    expect(resolvePeriod("last_month", "2027-01-05")).toEqual({ key: "last_month", from: "2026-12-01", to: "2026-12-31" });
    expect(resolvePeriod("3m", today)).toEqual({ key: "3m", from: "2026-10-01", to: today });
    expect(resolvePeriod("3m", "2027-02-10")).toEqual({ key: "3m", from: "2026-12-01", to: "2027-02-10" });
    expect(resolvePeriod("fy", today)).toEqual({ key: "fy", from: "2026-04-01", to: today });
    expect(resolvePeriod("fy", "2027-03-02")).toEqual({ key: "fy", from: "2026-04-01", to: "2027-03-02" });
    expect(resolvePeriod("all", today).from).toBe("2000-01-01");
  });
  it("custom ranges are checked and put in order", () => {
    expect(resolvePeriod("custom", today, { from: "2026-12-10", to: "2026-12-01" })).toEqual({ key: "custom", from: "2026-12-01", to: "2026-12-10" });
    expect(resolvePeriod("custom", today, { from: "junk" })).toEqual({ key: "custom", from: "2026-12-01", to: today });
  });
});
