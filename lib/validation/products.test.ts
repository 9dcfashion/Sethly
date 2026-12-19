import { describe, expect, it } from "vitest";
import { productSchema, type ProductFormInput } from "./products";

const base: ProductFormInput = {
  name: "Kaju katli",
  sku: "",
  barcode: "",
  category_id: "",
  hsn_code: "",
  unit_code: "KGS",
  gst_rate: "5",
  cess_rate: "0",
  sale_price: "900",
  price_includes_tax: true,
  mrp: "",
  purchase_price: "",
  track_inventory: true,
  low_stock_threshold: "",
  is_active: true,
  image_path: "",
};

const parse = (patch: Partial<ProductFormInput>) => productSchema.safeParse({ ...base, ...patch });

describe("product form", () => {
  it("keeps the old fields working and defaults the retail fields to none", () => {
    const out = productSchema.parse(base);
    expect(out).toMatchObject({ name: "Kaju katli", gst_rate: 5, sale_price: 90000, mrp: null });
    expect(out.gst_slab).toBeNull();
    expect(out.tare_grams).toBeNull();
    expect(out.scale_code).toBeNull();
  });

  it("still refuses an MRP below the selling price", () => {
    const res = parse({ mrp: "800" });
    expect(res.success).toBe(false);
    expect(res.error?.issues[0]?.path).toEqual(["mrp"]);
  });
});

describe("clothing or footwear (₹2,500 rule)", () => {
  it("stores 5% as the default rate whatever the select said", () => {
    const out = productSchema.parse({ ...base, unit_code: "PCS", gst_slab: "apparel", gst_rate: "18" });
    expect(out.gst_slab).toBe("apparel");
    expect(out.gst_rate).toBe(5);
  });

  it("blank or off is an ordinary item with its own rate", () => {
    expect(productSchema.parse({ ...base, gst_slab: "", gst_rate: "18" })).toMatchObject({ gst_slab: null, gst_rate: 18 });
    expect(productSchema.parse({ ...base, gst_slab: null, gst_rate: "18" })).toMatchObject({ gst_slab: null, gst_rate: 18 });
  });

  it("refuses anything else", () => {
    expect(parse({ gst_slab: "shoes" as never }).success).toBe(false);
  });
});

describe("container weight", () => {
  it("takes whole grams; blank and 0 mean none", () => {
    expect(productSchema.parse({ ...base, tare_grams: "80" }).tare_grams).toBe(80);
    expect(productSchema.parse({ ...base, tare_grams: 120 }).tare_grams).toBe(120);
    expect(productSchema.parse({ ...base, tare_grams: " " }).tare_grams).toBeNull();
    expect(productSchema.parse({ ...base, tare_grams: "0" }).tare_grams).toBeNull();
  });

  it("refuses part grams, words and more than 100 kg", () => {
    for (const bad of ["80.5", "eighty", "-5", "100001"]) {
      const res = parse({ tare_grams: bad });
      expect(res.success, bad).toBe(false);
      expect(res.error?.issues[0]?.path).toEqual(["tare_grams"]);
    }
  });

  it("is dropped for items not sold by weight", () => {
    expect(productSchema.parse({ ...base, unit_code: "PCS", tare_grams: "80" }).tare_grams).toBeNull();
    expect(productSchema.parse({ ...base, unit_code: "GMS", tare_grams: "80" }).tare_grams).toBe(80);
  });
});

describe("scale item code", () => {
  it("drops leading zeros and spaces", () => {
    expect(productSchema.parse({ ...base, scale_code: "00123" }).scale_code).toBe("123");
    expect(productSchema.parse({ ...base, scale_code: " 12 3 " }).scale_code).toBe("123");
    expect(productSchema.parse({ ...base, scale_code: 456 }).scale_code).toBe("456");
    expect(productSchema.parse({ ...base, scale_code: "999999" }).scale_code).toBe("999999");
    expect(productSchema.parse({ ...base, scale_code: "" }).scale_code).toBeNull();
  });

  it("refuses letters, zero and more than 6 digits", () => {
    for (const bad of ["12a", "0000", "1234567", "1.5"]) {
      const res = parse({ scale_code: bad });
      expect(res.success, bad).toBe(false);
      expect(res.error?.issues[0]?.path).toEqual(["scale_code"]);
    }
  });

  it("is dropped for items not sold by weight", () => {
    expect(productSchema.parse({ ...base, unit_code: "MTR", scale_code: "123" }).scale_code).toBeNull();
  });
});
