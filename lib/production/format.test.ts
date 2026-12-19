import { describe, expect, it } from "vitest";
import { ingredientUse, isMadeQuantity, totalIngredientUse, type RecipeIngredientLine } from "./format";

const croissant: RecipeIngredientLine[] = [
  { ingredientId: "flour", name: "Maida", quantity: "60", unit: "GMS", stockUnit: "KGS" },
  { ingredientId: "butter", name: "Butter", quantity: "25", unit: "GMS", stockUnit: "KGS" },
  { ingredientId: "yeast", name: "Yeast sachet", quantity: "1", unit: "PCS", stockUnit: "PCS" },
  { ingredientId: "broken", name: "Milk", quantity: "10", unit: "GMS", stockUnit: "LTR" }, // does not convert
];

describe("C21 morning production", () => {
  it("60 croissants use 3.6 kg flour, 1.5 kg butter and 60 sachets", () => {
    const use = ingredientUse(croissant, "60");
    expect(use.map((u) => [u.ingredientId, u.quantity.toString()])).toEqual([
      ["flour", "3.6"],
      ["butter", "1.5"],
      ["yeast", "60"],
    ]);
  });

  it("adds up an ingredient shared by two items", () => {
    const puff: RecipeIngredientLine[] = [{ ingredientId: "flour", name: "Maida", quantity: "45", unit: "GMS", stockUnit: "KGS" }];
    const total = totalIngredientUse([
      { recipe: croissant, made: "60" },
      { recipe: puff, made: "40" },
    ]);
    expect(total.find((u) => u.ingredientId === "flour")?.quantity.toString()).toBe("5.4");
    expect(total.map((u) => u.name)).toEqual(["Butter", "Maida", "Yeast sachet"]);
  });

  it("rounds to the ledger's 3 decimals and ignores nothing made", () => {
    expect(ingredientUse([{ ingredientId: "s", name: "Salt", quantity: "0.4", unit: "GMS", stockUnit: "KGS" }], "1")).toEqual([]);
    expect(ingredientUse(croissant, "0")).toEqual([]);
    expect(ingredientUse(croissant, "abc")).toEqual([]);
  });

  it("accepts a made quantity above zero with up to 3 decimals", () => {
    expect(isMadeQuantity("40")).toBe(true);
    expect(isMadeQuantity("2.5")).toBe(true);
    expect(isMadeQuantity("0")).toBe(false);
    expect(isMadeQuantity("1.2345")).toBe(false);
  });
});
