import { describe, expect, it } from "vitest";
import {
  autoPackHint,
  ownUnitShort,
  ownUnitWords,
  packDetails,
  packTitle,
  packWord,
  perUnitPrice,
  typedFactor,
  type OwnUnit,
} from "@/components/retail/pack-sizes-text";
import { packFactorError, packSizeSchema, type PackSizeInput } from "./packs";
import { retailSettingsSchema } from "./retail-settings";

const PRODUCT = "6f1c2a8e-3b4d-4c5e-8f9a-0b1c2d3e4f50";
const base: PackSizeInput = {
  product_id: PRODUCT,
  unit_code: "box",
  factor: "12",
  price: "340",
  mrp: "",
  barcode: " 8901063000120 ",
  auto_pack: true,
};

const PIECES: OwnUnit = { code: "PCS", name: "Pieces", allowDecimal: false };
const METRES: OwnUnit = { code: "MTR", name: "Metres", allowDecimal: true };

describe("pack size form", () => {
  it("parses a box of 12 pieces", () => {
    expect(packSizeSchema.parse(base)).toEqual({
      id: null,
      product_id: PRODUCT,
      unit_code: "BOX",
      factor: 12,
      price: 34000,
      mrp: null,
      barcode: "8901063000120",
      auto_pack: true,
    });
  });

  it("takes up to 3 decimals for cut lengths", () => {
    expect(packSizeSchema.parse({ ...base, unit_code: "ROL", factor: "90.5" }).factor).toBe(90.5);
    expect(packSizeSchema.parse({ ...base, factor: "1,000" }).factor).toBe(1000);
    expect(packSizeSchema.safeParse({ ...base, factor: "1.2345" }).success).toBe(false);
  });

  it("needs more than 1 in a pack, and not absurdly many", () => {
    for (const bad of ["1", "0.5", "0", "", "abc", "100001"]) {
      const res = packSizeSchema.safeParse({ ...base, factor: bad });
      expect(res.success, bad).toBe(false);
      expect(res.error?.issues[0]?.path).toEqual(["factor"]);
    }
  });

  it("needs a price above zero and an MRP not below it", () => {
    expect(packSizeSchema.safeParse({ ...base, price: "0" }).error?.issues[0]?.path).toEqual(["price"]);
    expect(packSizeSchema.safeParse({ ...base, price: "" }).success).toBe(false);
    expect(packSizeSchema.safeParse({ ...base, mrp: "300" }).error?.issues[0]?.path).toEqual(["mrp"]);
    expect(packSizeSchema.parse({ ...base, mrp: "360" }).mrp).toBe(36000);
  });

  it("blank barcode means none", () => {
    expect(packSizeSchema.parse({ ...base, barcode: "  " }).barcode).toBeNull();
  });

  it("pieces come in whole numbers, metres need not", () => {
    expect(packFactorError(12.5, false, "pieces")).toBe("Enter a whole number of pieces");
    expect(packFactorError(12, false, "pieces")).toBeNull();
    expect(packFactorError(90.5, true, "metres")).toBeNull();
  });
});

describe("pack words", () => {
  it("names packs like the bill does", () => {
    expect(packWord("BOX")).toBe("Box");
    expect(packWord("ROL", "Rolls")).toBe("Coil");
    expect(packWord("BAL", "Bale")).toBe("Bale");
    expect(packWord("TBS", "Tablets")).toBe("Tablet");
    expect(packWord("BUN", "Bunches")).toBe("Bunch");
    expect(ownUnitWords("Pieces")).toBe("pieces");
    expect(ownUnitWords("Box")).toBe("boxes");
    expect(ownUnitShort("MTR", "Metres")).toBe("m");
    expect(ownUnitShort("PCS", "Pieces")).toBe("pieces");
  });

  it("lists a box of biscuits and a coil of wire", () => {
    const box = { unitCode: "BOX", factor: 12, pricePaise: 34000, mrpPaise: null, barcode: "8901063000120", autoPack: true };
    expect(packTitle(box, PIECES)).toBe("Box of 12 pieces");
    expect(packDetails(box, PIECES)).toBe("₹340 (₹28.33 each) · barcode 8901063000120 · Full boxes first");

    const coil = { unitCode: "ROL", factor: 90, pricePaise: 270000, mrpPaise: 300000, barcode: null, autoPack: false };
    expect(packTitle(coil, METRES, "Rolls")).toBe("Coil of 90 m");
    expect(packDetails(coil, METRES, "Rolls")).toBe("₹2,700 (₹30/m) · MRP ₹3,000");
  });

  it("only promises full packs first when one holds a whole number", () => {
    const cut = { unitCode: "ROL", factor: 90.5, pricePaise: 271500, mrpPaise: null, barcode: null, autoPack: true };
    expect(packDetails(cut, METRES)).toBe("₹2,715 (₹30/m)");
    expect(autoPackHint(90.5, "Coil", METRES)).toBe("Works only when one coil holds a whole number of metres.");
  });

  it("explains full boxes first with the pack's own numbers", () => {
    expect(autoPackHint(12, "Box", PIECES)).toBe("Typing 15 pieces bills 1 box + 3 pieces at the box price.");
    expect(autoPackHint(null, "Box", PIECES)).toBe("Typing 15 pieces bills 1 box + 3 pieces at the box price.");
    expect(autoPackHint(2, "Pair", PIECES)).toBe("Typing 4 pieces bills 2 pairs at the pair price.");
    expect(autoPackHint(90, "Coil", METRES)).toBe("Typing 93 metres bills 1 coil + 3 metres at the coil price.");
  });

  it("works out the price inside the pack", () => {
    expect(perUnitPrice(34000, 12, PIECES)).toBe("₹28.33 each");
    expect(perUnitPrice(3000, 1, METRES)).toBe("₹30/m");
    expect(typedFactor("12")).toBe(12);
    expect(typedFactor("1")).toBeNull();
    expect(typedFactor("abc")).toBeNull();
  });
});

describe("shop extras settings", () => {
  const settings = {
    scale_enabled: true,
    scale_prefixes: ["22", "21", "21"],
    scale_code_digits: "5",
    scale_value: "weight",
    scale_weight_decimals: 3,
    scale_label_is_net: true,
  };

  it("produces database columns, prefixes sorted without repeats", () => {
    expect(retailSettingsSchema.parse(settings)).toEqual({
      scale_enabled: true,
      scale_prefixes: ["21", "22"],
      scale_code_digits: 5,
      scale_value: "weight",
      scale_weight_decimals: 3,
      scale_label_is_net: true,
    });
  });

  it("refuses layouts the scale cannot print", () => {
    expect(retailSettingsSchema.safeParse({ ...settings, scale_prefixes: [] }).success).toBe(false);
    expect(retailSettingsSchema.safeParse({ ...settings, scale_prefixes: ["30"] }).success).toBe(false);
    expect(retailSettingsSchema.safeParse({ ...settings, scale_code_digits: 7 }).success).toBe(false);
    expect(retailSettingsSchema.safeParse({ ...settings, scale_weight_decimals: 4 }).success).toBe(false);
    expect(retailSettingsSchema.safeParse({ ...settings, scale_value: "count" }).success).toBe(false);
  });
});
