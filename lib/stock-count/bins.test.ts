import { describe, expect, it } from "vitest";
import { countFromPacks, countFromWeight, countPayloadItems, needsRecount, residualVariance, rowLossPaise, summariseCount, type CountRowState } from "./count";

// D25 at the moment of counting: oil 64, noodles 294, sugar 177.9 kg, salt 135, butter 40.
const row = (over: Partial<CountRowState> & { productId: string; stock: string; counted: string }): CountRowState => ({
  costPaise: null,
  reason: "recount",
  ...over,
});
const oil = row({ productId: "oil", stock: "64", counted: "63", costPaise: 128_00 });
const noodles = row({ productId: "noodles", stock: "294", counted: "262", damaged: "32", costPaise: 12_00 });
const sugar = row({ productId: "sugar", stock: "177.9", counted: "176", costPaise: 40_00 });
const salt = row({ productId: "salt", stock: "135", counted: "133", costPaise: 22_00 });
const butter = row({ productId: "butter", stock: "40", counted: "36", expired: "4", costPaise: 52_00 });

describe("count with cartons, tare and bins (D25)", () => {
  it("cartons + pieces and sacks with tare give the base quantity", () => {
    expect(countFromPacks("5", 12, "3")).toBe("63");
    expect(countFromPacks("2", 96, "70")).toBe("262");
    expect(countFromPacks("6", 20, "13")).toBe("133");
    expect(countFromPacks("x", 20, "1")).toBeNull();
    expect(countFromWeight("150", "26.150", "0.150")).toBe("176");
    expect(countFromWeight("", "0.1", "0.2")).toBeNull();
  });

  it("torn noodles and expired butter are set aside, not missing", () => {
    expect(residualVariance(noodles)?.toNumber()).toBe(0);
    expect(residualVariance(butter)?.toNumber()).toBe(0);
    expect(residualVariance(sugar)?.toNumber()).toBe(-1.9);
  });

  it("write-offs at cost: salt ₹44, oil ₹128, sugar ₹76, noodles ₹384, butter ₹208", () => {
    expect([salt, oil, sugar, noodles, butter].map(rowLossPaise)).toEqual([44_00, 128_00, 76_00, 384_00, 208_00]);
    const s = summariseCount([salt, oil, sugar, noodles, butter]);
    expect(s.lossByReason).toEqual({ recount: 248_00, damage: 384_00, expired: 208_00 });
    expect(s.differing).toBe(5);
  });

  it("asks for a recount above 5 % (noodles −32 of 294 before the torn packs were found)", () => {
    expect(needsRecount({ ...noodles, damaged: undefined }, 5)).toBe(true);
    expect(needsRecount(noodles, 5)).toBe(false);
    expect(needsRecount(oil, 5)).toBe(false);
  });

  it("sends the bins, how it was counted and the first count", () => {
    const [n] = countPayloadItems([{ ...noodles, firstCounted: "262", detail: { packs: 2, pack_unit: "CTN", factor: 96, pieces: 70 } }]);
    expect(n).toEqual({
      product_id: "noodles",
      counted: "262",
      reason: "recount",
      damaged: "32",
      first_counted: "262",
      detail: { packs: 2, pack_unit: "CTN", factor: 96, pieces: 70 },
    });
    const [b] = countPayloadItems([{ ...butter, reason: "wasted" }]);
    expect(b.reason).toBe("recount"); // nothing missing once the 4 are in the Expired bin
    expect(b.expired).toBe("4");
  });
});
