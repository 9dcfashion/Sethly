import { describe, expect, it } from "vitest";
import { gstinCheckChar } from "@/lib/gst/gstin";
import {
  MAX_STARTER_TABLES,
  businessDetailsSchema,
  businessTypeFromParam,
  firstOutletKind,
  firstOutletSchema,
  fssaiNumberOptional,
  outletSchema,
  quickDishSchema,
  runsRestaurant,
} from "./onboarding";
import { packProductsSchema } from "./onboarding";

const business = {
  legal_name: "Brew and Bun LLP",
  trade_name: "Brew & Bun",
  gst_scheme: "unregistered",
  gstin: "",
  pan: "",
  state_code: "27",
  address_line1: "",
  address_line2: "",
  city: "Pune",
  pincode: "411001",
  phone: "",
  email: "",
};

describe("business type", () => {
  it("reads the sign-up link", () => {
    expect(businessTypeFromParam("restaurant")).toBe("restaurant");
    expect(businessTypeFromParam(" Cafe ")).toBe("restaurant");
    expect(businessTypeFromParam("both")).toBe("both");
    expect(businessTypeFromParam("shop")).toBe("retail");
    expect(businessTypeFromParam("retail")).toBe("retail");
    expect(businessTypeFromParam("<script>")).toBeNull();
    expect(businessTypeFromParam("")).toBeNull();
    expect(businessTypeFromParam(undefined)).toBeNull();
  });

  it("knows which businesses serve food", () => {
    expect(runsRestaurant("restaurant")).toBe(true);
    expect(runsRestaurant("both")).toBe(true);
    expect(runsRestaurant("retail")).toBe(false);
    expect(runsRestaurant(undefined)).toBe(false);
  });

  it("picks the kind of the first outlet", () => {
    expect(firstOutletKind("retail", "restaurant")).toBe("shop");
    expect(firstOutletKind("restaurant", "shop")).toBe("restaurant");
    expect(firstOutletKind("both", "shop")).toBe("shop");
    expect(firstOutletKind("both", null)).toBe("restaurant");
  });
});

describe("business details", () => {
  it("keeps business_type and fssai_number out of the update when they are not sent (Settings must not reset them)", () => {
    const out = businessDetailsSchema.parse(business);
    expect(out).not.toHaveProperty("business_type");
    expect(out).not.toHaveProperty("fssai_number");
    expect(out.gstin).toBeNull();
  });

  it("passes a business type and a cleaned FSSAI number through", () => {
    const out = businessDetailsSchema.parse({ ...business, business_type: "restaurant", fssai_number: "1152 1999 0000-12" });
    expect(out.business_type).toBe("restaurant");
    expect(out.fssai_number).toBe("11521999000012");
  });

  it("turns a blank FSSAI number into null (clearing it)", () => {
    expect(businessDetailsSchema.parse({ ...business, business_type: "both", fssai_number: "" }).fssai_number).toBeNull();
  });

  it("rejects an unknown business type and a short FSSAI number", () => {
    const badType = businessDetailsSchema.safeParse({ ...business, business_type: "hotel" });
    expect(badType.success).toBe(false);
    expect(badType.error?.issues[0]?.path).toEqual(["business_type"]);

    const badFssai = businessDetailsSchema.safeParse({ ...business, business_type: "restaurant", fssai_number: "12345" });
    expect(badFssai.success).toBe(false);
    expect(badFssai.error?.issues[0]?.path).toEqual(["fssai_number"]);
    expect(badFssai.error?.issues[0]?.message).toMatch(/14 digits/);
  });

  it("still checks the GSTIN for a registered café", () => {
    const result = businessDetailsSchema.safeParse({ ...business, business_type: "restaurant", gst_scheme: "regular", gstin: "27AAPFU0939F1ZV" });
    expect(result.success).toBe(true);
    if (result.success) {
      expect(result.data.business_type).toBe("restaurant");
      expect(result.data.pan).toBe("AAPFU0939F");
    }
    expect(businessDetailsSchema.safeParse({ ...business, gst_scheme: "regular", gstin: "27AAPFU0939F1ZX" }).success).toBe(false);
  });

  it("validates the FSSAI number on its own", () => {
    expect(fssaiNumberOptional.parse(null)).toBeNull();
    expect(fssaiNumberOptional.parse("10012345678901")).toBe("10012345678901");
    expect(fssaiNumberOptional.safeParse("1001234567890A").success).toBe(false);
    expect(fssaiNumberOptional.safeParse("100123456789012").success).toBe(false);
  });
});

describe("first outlet", () => {
  /** A valid GSTIN from Karnataka (29), while the outlet is in Maharashtra (27). */
  const otherStateGstin = `29AAPFU0939F1Z${gstinCheckChar("29AAPFU0939F1Z")}`;
  const outlet = { name: "Main Café", address_line1: "", address_line2: "", city: "", pincode: "", state_code: "27", phone: "", gstin: "" };

  it("is the plain outlet for a shop: no tables, counter service", () => {
    const out = firstOutletSchema.parse({ ...outlet, kind: "shop", service_mode: "counter", table_count: "6" });
    expect(out).toMatchObject({ name: "Main Café", gstin: null, kind: "shop", service_mode: "counter", table_count: null });
  });

  it("defaults to counter service and ignores the table count there", () => {
    expect(firstOutletSchema.parse(outlet)).toMatchObject({ kind: null, service_mode: "counter", table_count: null });
  });

  it("needs 1 to 50 tables for table service", () => {
    expect(firstOutletSchema.parse({ ...outlet, service_mode: "table", table_count: "8" }).table_count).toBe(8);
    expect(firstOutletSchema.parse({ ...outlet, service_mode: "both", table_count: 12 }).table_count).toBe(12);
    for (const bad of ["", "0", "2.5", "-1", "abc", String(MAX_STARTER_TABLES + 1)]) {
      const result = firstOutletSchema.safeParse({ ...outlet, service_mode: "table", table_count: bad });
      expect(result.success, bad).toBe(false);
      expect(result.error?.issues[0]?.path).toEqual(["table_count"]);
    }
  });

  it("ignores the table count of a shop counter, even when table service was picked before", () => {
    const out = firstOutletSchema.parse({ ...outlet, kind: "shop", service_mode: "table", table_count: "" });
    expect(out).toMatchObject({ kind: "shop", table_count: null });
  });

  it("reports a bad table count and a bad GSTIN together", () => {
    const result = firstOutletSchema.safeParse({ ...outlet, service_mode: "table", table_count: "", gstin: otherStateGstin });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path[0]).sort()).toEqual(["state_code", "table_count"]);
  });

  it("rejects an unknown service style", () => {
    expect(firstOutletSchema.safeParse({ ...outlet, service_mode: "drive_thru" }).success).toBe(false);
  });

  it("leaves the shared outlet schema as it was (Settings → Outlets)", () => {
    const out = outletSchema.parse({ ...outlet, gstin: "27AAPFU0939F1ZV" });
    expect(out.gstin).toBe("27AAPFU0939F1ZV");
    expect(out).not.toHaveProperty("kind");
    expect(out).not.toHaveProperty("table_count");
    expect(outletSchema.safeParse({ ...outlet, gstin: otherStateGstin }).success).toBe(false);
  });
});

describe("quick dish", () => {
  it("turns the price into paise and tidies the name", () => {
    expect(quickDishSchema.parse({ name: "  Masala   Dosa ", price: "120.50", food_type: "veg" })).toEqual({
      name: "Masala Dosa",
      price: 12050,
      food_type: "veg",
    });
  });

  it("needs a name, a price above zero and a food type", () => {
    expect(quickDishSchema.safeParse({ name: "", price: "100", food_type: "veg" }).success).toBe(false);
    expect(quickDishSchema.safeParse({ name: "Tea", price: "0", food_type: "veg" }).success).toBe(false);
    expect(quickDishSchema.safeParse({ name: "Tea", price: "abc", food_type: "veg" }).success).toBe(false);
    const noType = quickDishSchema.safeParse({ name: "Tea", price: "20" });
    expect(noType.success).toBe(false);
    expect(noType.error?.issues[0]?.message).toMatch(/veg, non-veg or egg/);
    expect(quickDishSchema.safeParse({ name: "Tea", price: "20", food_type: "vegan" }).success).toBe(false);
  });
});

describe("packProductsSchema (step 7: a set's items as products)", () => {
  const item = (sale_price: string, opening_stock = "") => ({ name: "Shirt", sale_price, opening_stock });

  it("turns prices into paise and keeps optional stock", () => {
    const r = packProductsSchema.parse({ pack: "clothing", gst_rate: "5", items: [item("799"), { ...item("1,299.50", "12"), name: "Jeans" }] });
    expect(r.gst_rate).toBe(5);
    expect(r.items.map((i) => [i.name, i.sale_price, i.opening_stock])).toEqual([
      ["Shirt", 79900, null],
      ["Jeans", 129950, "12"],
    ]);
  });

  it("needs a price above ₹0 for every ticked item, and at least one item", () => {
    expect(packProductsSchema.safeParse({ pack: "clothing", items: [item("0")] }).success).toBe(false);
    expect(packProductsSchema.safeParse({ pack: "clothing", items: [item("")] }).success).toBe(false);
    expect(packProductsSchema.safeParse({ pack: "clothing", items: [] }).success).toBe(false);
  });

  it("rejects stock that is not a number", () => {
    const r = packProductsSchema.safeParse({ pack: "clothing", items: [item("799", "ten")] });
    expect(r.success).toBe(false);
    expect(r.error?.issues[0].path).toEqual(["items", 0, "opening_stock"]);
  });
});
