import { describe, expect, it } from "vitest";
import { QUICK_ITEM_PACKS, findPack, missingFromPack } from "./packs";

describe("quick item packs", () => {
  it("the jewellery pack bills at 3% GST under HSN 7117, rate before GST (unchanged)", () => {
    const pack = findPack("jewellery")!;
    expect(pack.items.length).toBeGreaterThanOrEqual(15);
    expect(pack.items.map((i) => i.name)).toEqual(expect.arrayContaining(["Necklace", "Finger Ring", "Bracelet", "Earrings"]));
    expect(pack.items.every((i) => i.gstRate === 3 && i.hsnCode === "7117" && i.unitCode === "PCS" && !i.priceIncludesTax)).toBe(true);
  });

  it("every pack has unique names that fit the database limits", () => {
    for (const pack of QUICK_ITEM_PACKS) {
      const names = pack.items.map((i) => i.name.toLowerCase());
      expect(new Set(names).size).toBe(names.length);
      expect(pack.items.every((i) => i.name.length <= 60)).toBe(true);
    }
  });

  it("adds only what is missing, ignoring case and spaces", () => {
    const pack = findPack("jewellery")!;
    const missing = missingFromPack(pack, [" necklace ", "FINGER RING"]);
    expect(missing.map((i) => i.name)).not.toContain("Necklace");
    expect(missing.map((i) => i.name)).not.toContain("Finger Ring");
    expect(missing).toHaveLength(pack.items.length - 2);
  });
});

describe("packs for every kind of shop", () => {
  it("offers several trades, each with a current GST slab and a real unit", () => {
    expect(QUICK_ITEM_PACKS.map((p) => p.key)).toEqual(
      expect.arrayContaining(["jewellery", "clothing", "footwear", "personal-care", "mobile"]),
    );
    for (const pack of QUICK_ITEM_PACKS) {
      expect([0, 3, 5, 18]).toContain(pack.gstRate);
      expect(
        pack.items.every((i) => i.gstRate === pack.gstRate && ["PCS", "PRS"].includes(i.unitCode)),
      ).toBe(true);
      expect(pack.exampleProduct.length).toBeGreaterThan(2);
    }
  });

  it("onboarding suggests products with stock, except jewellery (priced piece by piece)", () => {
    expect(findPack("jewellery")!.defaultUse).toBe("buttons");
    for (const pack of QUICK_ITEM_PACKS.filter((p) => p.key !== "jewellery")) {
      expect(pack.defaultUse, pack.key).toBe("products");
    }
  });
});
