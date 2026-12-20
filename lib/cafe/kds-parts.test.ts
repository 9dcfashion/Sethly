import { describe, expect, it } from "vitest";
import { groupKitchenParts, partIds, sharedLabel, strikeParts } from "./kds-parts";

const row = (id: string, over: Partial<{ split_from: string | null; share_parts: number | null; status: string; quantity: number; kot_id: string; name: string }> = {}) => ({
  id,
  split_from: null as string | null,
  share_parts: null as number | null,
  status: "sent",
  quantity: 1,
  kot_id: "k1",
  name: "Dish",
  ...over,
});

describe("kitchen screen: parts of one dish are one line (D01, D02)", () => {
  it("shows one nachos shared by 3 as 1× with 'shared by 3', and a tap moves every part", () => {
    const grouped = groupKitchenParts([
      row("n1", { name: "Loaded nachos", quantity: 0.333, share_parts: 3 }),
      row("c1", { name: "Cappuccino", quantity: 1 }),
      row("n2", { name: "Loaded nachos", quantity: 0.333, share_parts: 3, split_from: "n1" }),
      row("n3", { name: "Loaded nachos", quantity: 0.334, share_parts: 3, split_from: "n1" }),
    ]);
    expect(grouped.map((g) => [g.name, g.quantity, g.shared_by])).toEqual([
      ["Loaded nachos", 1, 3],
      ["Cappuccino", 1, null],
    ]);
    expect(partIds(grouped[0])).toEqual(["n1", "n2", "n3"]);
    expect(sharedLabel(grouped[0])).toBe("shared by 3");
    expect(sharedLabel(grouped[1])).toBeNull();
  });

  it("joins 2 cappuccinos split 1 + 1 back to 2×, but keeps different statuses and KOTs apart", () => {
    const grouped = groupKitchenParts([
      row("c1", { quantity: 1 }),
      row("c2", { quantity: 1, split_from: "c1" }),
      row("c3", { quantity: 1, split_from: "c1", status: "ready" }),
      row("d1", { quantity: 2, kot_id: "k2" }),
    ]);
    expect(grouped.map((g) => [g.id, g.quantity, g.status, g.part_ids])).toEqual([
      ["c1", 2, "sent", ["c1", "c2"]],
      ["c3", 1, "ready", ["c3"]],
      ["d1", 2, "sent", ["d1"]],
    ]);
    expect(partIds({ id: "x" })).toEqual(["x"]);
  });

  it("strikes 1 of 3 ice creams split 2 + 1 from the last bill's part, not all three (D05)", () => {
    const [ice] = groupKitchenParts([row("i1", { name: "Ice cream", quantity: 2 }), row("i2", { name: "Ice cream", quantity: 1, split_from: "i1" })]);
    expect([ice.quantity, ice.part_ids, ice.part_qty]).toEqual([3, ["i1", "i2"], [2, 1]]);
    expect(strikeParts(ice.part_ids, ice.part_qty, 1)).toEqual([{ itemIds: ["i2"], quantity: null }]);
    expect(strikeParts(ice.part_ids, ice.part_qty, 2)).toEqual([{ itemIds: ["i2"], quantity: null }, { itemIds: ["i1"], quantity: 1 }]);
    expect(strikeParts(ice.part_ids, ice.part_qty, 3)).toEqual([{ itemIds: ["i2", "i1"], quantity: null }]);
    expect(strikeParts(["a", "b"], [1, 3], 2)).toEqual([{ itemIds: ["b"], quantity: 2 }]);
  });
});
