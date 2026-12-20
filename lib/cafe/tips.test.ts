import { describe, expect, it } from "vitest";
import { servedValues, splitTip } from "./tips";

describe("tip split by the value each waiter served (D03)", () => {
  it("₹150 on ₹1,125 (Karthik) and ₹930 (Divya) is ₹82.12 and ₹67.88", () => {
    const values = servedValues([
      { servedBy: "karthik", valuePaise: 420_00 },
      { servedBy: "karthik", valuePaise: 480_00 },
      { servedBy: "karthik", valuePaise: 225_00 },
      { servedBy: "divya", valuePaise: 680_00 },
      { servedBy: "divya", valuePaise: 160_00 },
      { servedBy: "divya", valuePaise: 90_00 },
      { servedBy: null, valuePaise: 50_00 },
    ]);
    expect(splitTip(150_00, values)).toEqual([
      { staffId: "karthik", valuePaise: 1125_00, amountPaise: 82_12 },
      { staffId: "divya", valuePaise: 930_00, amountPaise: 67_88 },
    ]);
  });

  it("always adds up to the tip, and with nobody to go by the whole tip goes to the table's waiter", () => {
    const shares = splitTip(100, new Map([["a", 1], ["b", 1], ["c", 1]]));
    expect(shares.reduce((s, x) => s + x.amountPaise, 0)).toBe(100);
    expect(shares.map((x) => x.amountPaise).sort()).toEqual([33, 33, 34]);
    expect(splitTip(60_00, new Map(), "rahul")).toEqual([{ staffId: "rahul", valuePaise: 0, amountPaise: 60_00 }]);
    expect(splitTip(0, new Map([["a", 1]]))).toEqual([]);
  });
});
