import { describe, expect, it } from "vitest";
import { addStyleVariantsSchema, makeStyleSchema, updateStyleVariantSchema } from "@/lib/validation/styles";
import {
  MAX_STYLE_VARIANTS,
  addOptions,
  assignVariantSkus,
  blockerSentence,
  buildStyleGrid,
  comboKey,
  compareSizes,
  defaultVariantSku,
  firstRepeat,
  planNewVariants,
  sharedDetails,
  skuPart,
  sortSizes,
  splitTyped,
  styleCombos,
  styleSkuBase,
  uniqueSku,
  variantDisplayName,
  variantLabel,
  variantsOutOfStep,
} from "./styles";

const PRODUCT = "00000000-0000-4000-8000-00000000000a";

describe("labels and names", () => {
  it("joins size and colour, or shows the size alone", () => {
    expect(variantLabel("L", "Blue")).toBe("L / Blue");
    expect(variantLabel(" L ", null)).toBe("L");
    expect(variantLabel("Free size", "  Sky   blue ")).toBe("Free size / Sky blue");
  });

  it("shows the style name with the size, like a dish size", () => {
    expect(variantDisplayName("Cotton shirt", "L / Blue")).toBe("Cotton shirt (L / Blue)");
    expect(variantDisplayName("Cotton shirt", null)).toBe("Cotton shirt");
  });

  it("matches sizes and colours whatever the case and spacing", () => {
    expect(comboKey(" l ", "BLUE")).toBe(comboKey("L", "blue"));
    expect(comboKey("L", null)).toBe("l|");
  });

  it("splits sizes typed or pasted together", () => {
    expect(splitTyped("S, M ,L;XL\nXXL,,")).toEqual(["S", "M", "L", "XL", "XXL"]);
  });
});

describe("adding sizes and colours", () => {
  it("keeps the first spelling and skips repeats", () => {
    const result = addOptions(["S", "M"], ["m", "L", " l ", "XL"], 20);
    expect(result.list).toEqual(["S", "M", "L", "XL"]);
    expect(result.repeated).toEqual(["m", "l"]);
  });

  it("stops at the limit", () => {
    const result = addOptions(["S", "M"], ["L", "XL"], 3);
    expect(result.list).toEqual(["S", "M", "L"]);
    expect(result.overLimit).toEqual(["XL"]);
  });

  it("finds a value typed twice", () => {
    expect(firstRepeat(["Blue", "Black", "blue "])).toBe("blue");
    expect(firstRepeat(["S", "M"])).toBeNull();
  });
});

describe("size order", () => {
  it("puts letter sizes in shop order, then numbers, then the rest", () => {
    expect(["XL", "S", "Free size", "M", "XXL", "L"].sort(compareSizes)).toEqual(["S", "M", "L", "XL", "XXL", "Free size"]);
    expect(["10", "8", "11", "9", "6", "7"].sort(compareSizes)).toEqual(["6", "7", "8", "9", "10", "11"]);
    expect(["36", "28", "32"].sort(compareSizes)).toEqual(["28", "32", "36"]);
    expect(["Kids", "2XL", "M", "8.5", "8"].sort(compareSizes)).toEqual(["M", "2XL", "8", "8.5", "Kids"]);
  });

  it("drops repeats while sorting", () => {
    expect(sortSizes(["l", "S", "L"])).toEqual(["S", "l"]);
  });
});

describe("combinations", () => {
  it("makes every size × colour, sizes first", () => {
    const combos = styleCombos(["S", "M", "L", "XL"], ["Blue", "Black"]);
    expect(combos).toHaveLength(8);
    expect(combos.slice(0, 3).map((c) => c.label)).toEqual(["S / Blue", "S / Black", "M / Blue"]);
  });

  it("makes sizes only when there are no colours", () => {
    const combos = styleCombos(["6", "7"], []);
    expect(combos.map((c) => [c.label, c.colour])).toEqual([
      ["6", null],
      ["7", null],
    ]);
  });

  it("plans a new style: all sizes (in shop order) × all colours", () => {
    const plan = planNewVariants([], ["L", "S", "M"], ["Blue"]);
    expect(plan.sizes).toEqual(["S", "M", "L"]);
    expect(plan.colours).toEqual(["Blue"]);
    expect(plan.combos.map((c) => c.label)).toEqual(["S / Blue", "M / Blue", "L / Blue"]);
  });

  it("adding a size makes it in every colour the style has", () => {
    const existing = [
      { variant_size: "S", variant_colour: "Blue" },
      { variant_size: "S", variant_colour: "Black" },
      { variant_size: "M", variant_colour: "Blue" },
      { variant_size: "M", variant_colour: "Black" },
    ];
    const plan = planNewVariants(existing, ["L"], []);
    expect(plan.combos.map((c) => c.label)).toEqual(["L / Blue", "L / Black"]);
    expect(plan.sizes).toEqual(["S", "M", "L"]);
  });

  it("adding a colour makes it in every size; a size typed again in another case is not repeated", () => {
    const existing = [
      { variant_size: "S", variant_colour: "Blue" },
      { variant_size: "M", variant_colour: "Blue" },
    ];
    const plan = planNewVariants(existing, ["s"], ["Red", "blue"]);
    expect(plan.combos.map((c) => c.label)).toEqual(["S / Red", "M / Red"]);
    expect(plan.colours).toEqual(["Blue", "Red"]);
  });

  it("fills a combination that is missing, and keeps the no-colour column of a sizes-only style", () => {
    const existing = [
      { variant_size: "7", variant_colour: null },
      { variant_size: "8", variant_colour: null },
    ];
    const plan = planNewVariants(existing, [], ["Brown"]);
    expect(plan.colours).toEqual([null, "Brown"]);
    expect(plan.combos.map((c) => c.label)).toEqual(["7 / Brown", "8 / Brown"]);
  });

  it("plans nothing when everything exists", () => {
    const plan = planNewVariants([{ variant_size: "L", variant_colour: "Blue" }], ["l"], ["BLUE"]);
    expect(plan.combos).toEqual([]);
  });
});

describe("default SKUs", () => {
  it("cleans the parts", () => {
    expect(skuPart("Sky blue")).toBe("SKYBLUE");
    expect(skuPart("8.5")).toBe("8.5");
    expect(skuPart("नीला")).toBe("");
  });

  it("starts from the style's code, else a short form of its name", () => {
    expect(styleSkuBase({ sku: "kt-1042", name: "Kurta" })).toBe("KT-1042");
    expect(styleSkuBase({ sku: " KT / 1042 ", name: "Kurta" })).toBe("KT1042");
    expect(styleSkuBase({ sku: null, name: "Cotton shirt, slim" })).toBe("COTTONSHIR");
    expect(styleSkuBase({ sku: "---", name: "कुर्ता" })).toBe("STYLE");
    expect(styleSkuBase({ sku: "ABCDEFGHIJKLMNOPQRS-TUVWXYZ", name: "x" })).toBe("ABCDEFGHIJKLMNOPQRS");
  });

  it("is <code>-<SIZE>-<COLOUR>, uppercased", () => {
    expect(defaultVariantSku("P0042", "l", "Navy blue", { size: "S1", colour: "C1" })).toBe("P0042-L-NAVYBLUE");
    expect(defaultVariantSku("P0042", "8", null, { size: "S1", colour: "C1" })).toBe("P0042-8");
  });

  it("adds -2, -3 when a SKU is taken", () => {
    expect(uniqueSku("A-L", new Set())).toBe("A-L");
    expect(uniqueSku("A-L", new Set(["A-L", "A-L-2"]))).toBe("A-L-3");
  });

  it("gives every new size its own SKU, unique among the business and among themselves", () => {
    const combos = styleCombos(["L", "XL", "X L"], ["Blue"]);
    expect(assignVariantSkus("KT", combos, ["KT-L-BLUE"])).toEqual(["KT-L-BLUE-2", "KT-XL-BLUE", "KT-XL-BLUE-2"]);
  });

  it("numbers sizes and colours that have no letters or digits", () => {
    const combos = styleCombos(["बड़ा", "छोटा"], ["नीला", "Red"]);
    expect(assignVariantSkus("KT", combos, [])).toEqual(["KT-S1-C1", "KT-S1-RED", "KT-S2-C1", "KT-S2-RED"]);
  });
});

describe("grid", () => {
  const v = (id: string, size: string | null, colour: string | null, sort: number) => ({ id, variant_size: size, variant_colour: colour, menu_sort: sort });

  it("lays sizes out as rows in shop order and colours as columns in the order added", () => {
    const grid = buildStyleGrid([v("1", "M", "Black", 20), v("2", "S", "Blue", 30), v("3", "S", "Black", 10), v("4", "M", "Blue", 40)]);
    expect(grid.sizes).toEqual(["S", "M"]);
    expect(grid.colours).toEqual(["Black", "Blue"]);
    expect(grid.rows.map((r) => r.cells.map((c) => c?.id ?? null))).toEqual([
      ["3", "2"],
      ["1", "4"],
    ]);
  });

  it("leaves a gap for a missing combination and lists repeats separately", () => {
    const grid = buildStyleGrid([v("1", "S", "Blue", 10), v("2", "M", "Red", 20), v("3", "s", "blue", 30)]);
    expect(grid.rows.map((r) => r.cells.map((c) => c?.id ?? null))).toEqual([
      ["1", null],
      [null, "2"],
    ]);
    expect(grid.repeats.map((r) => r.id)).toEqual(["3"]);
  });

  it("has one no-colour column for a sizes-only style", () => {
    const grid = buildStyleGrid([v("1", "8", null, 10), v("2", "7", null, 20)]);
    expect(grid.colours).toEqual([null]);
    expect(grid.sizes).toEqual(["7", "8"]);
  });
});

describe("details shared with the style", () => {
  const style = {
    name: "Kurta",
    hsn_code: "6203",
    unit_code: "PCS",
    gst_rate: 5,
    cess_rate: 0,
    gst_slab: "apparel",
    category_id: null,
    price_includes_tax: true,
  };

  it("copies the tax details and normalises numbers", () => {
    expect(sharedDetails({ ...style, gst_rate: "5.00", cess_rate: "0" })).toEqual(style);
  });

  it("counts sizes that no longer match the style", () => {
    expect(variantsOutOfStep(style, [style, { ...style, gst_rate: "5.00" }])).toBe(0);
    expect(variantsOutOfStep(style, [style, { ...style, hsn_code: "6205" }, { ...style, name: "Old kurta" }])).toBe(2);
  });
});

describe("why a product stays as it is", () => {
  it("says nothing when it can become the style", () => {
    expect(blockerSentence([])).toBeNull();
  });

  it("names every reason in plain words", () => {
    expect(blockerSentence(["sales"])).toBe("This product is on bills, so it stays as it is.");
    expect(blockerSentence(["sales", "stock", "packs"])).toBe("This product is on bills, has stock records and has box sizes, so it stays as it is.");
  });

  it("explains when it cannot be checked", () => {
    expect(blockerSentence(["unknown", "packs"])).toMatch(/see every bill and all stock/);
  });
});

describe("validation", () => {
  const base = { product_id: PRODUCT, mode: "convert", sizes: ["S", "M"], colours: ["Blue"], price: "799", mrp: "", stock: [] };

  it("parses rupees to paise and trims sizes", () => {
    const parsed = makeStyleSchema.parse({ ...base, sizes: [" S ", "M"], mrp: "999" });
    expect(parsed.price).toBe(79900);
    expect(parsed.mrp).toBe(99900);
    expect(parsed.sizes).toEqual(["S", "M"]);
  });

  it("needs a size, refuses repeats and an MRP under the price", () => {
    expect(makeStyleSchema.safeParse({ ...base, sizes: [] }).success).toBe(false);
    const repeat = makeStyleSchema.safeParse({ ...base, sizes: ["S", "s"] });
    expect(repeat.success).toBe(false);
    expect(repeat.error?.issues[0].message).toBe("Size s is there twice");
    expect(makeStyleSchema.safeParse({ ...base, mrp: "500" }).success).toBe(false);
  });

  it("keeps labels within 40 letters", () => {
    expect(makeStyleSchema.safeParse({ ...base, sizes: ["Thirteen chars"] }).success).toBe(false);
    expect(makeStyleSchema.safeParse({ ...base, colours: ["A colour name that is too long"] }).success).toBe(false);
  });

  it("caps the number of items", () => {
    const sizes = Array.from({ length: 20 }, (_, i) => `S${i}`);
    const colours = Array.from({ length: 8 }, (_, i) => `C${i}`);
    expect(20 * 8).toBeGreaterThan(MAX_STYLE_VARIANTS);
    expect(makeStyleSchema.safeParse({ ...base, sizes, colours }).success).toBe(false);
  });

  it("adding needs at least one size or colour", () => {
    const add = { style_id: PRODUCT, sizes: [], colours: [], price: "799" };
    expect(addStyleVariantsSchema.safeParse(add).success).toBe(false);
    expect(addStyleVariantsSchema.safeParse({ ...add, colours: ["Red"] }).success).toBe(true);
  });

  it("a grid change sends only what changed", () => {
    expect(updateStyleVariantSchema.parse({ id: PRODUCT, sale_price: "849.50" })).toEqual({ id: PRODUCT, sale_price: 84950 });
    expect(updateStyleVariantSchema.parse({ id: PRODUCT, barcode: " " })).toEqual({ id: PRODUCT, barcode: null });
    expect(updateStyleVariantSchema.safeParse({ id: PRODUCT }).success).toBe(false);
  });
});
