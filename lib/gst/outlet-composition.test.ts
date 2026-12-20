import { describe, expect, it } from "vitest";
import { crossesCompositionLimit, meterLevel } from "./composition";
import { DEFAULT_RESTAURANT_GST_RATE, expectedLineRate, isRestaurantServiceCode, isServedLine, outletRestaurantRate, restaurantServiceHasItc } from "./outlet";

describe("GST per outlet (D19, D01)", () => {
  it("reads the outlet's restaurant rate (null = each dish's own)", () => {
    expect(outletRestaurantRate({ restaurant_gst_rate: "18.00" })).toBe(18);
    expect(outletRestaurantRate({ restaurant_gst_rate: 5 })).toBe(5);
    expect(outletRestaurantRate({ restaurant_gst_rate: null })).toBeNull();
    expect(outletRestaurantRate({})).toBeNull();
    expect(outletRestaurantRate({ restaurant_gst_rate: 12 })).toBeNull();
    expect(restaurantServiceHasItc(18)).toBe(true);
    expect(restaurantServiceHasItc(5)).toBe(false);
  });

  it("D19: the same cappuccino is 5 % at the standalone café and 18 % at the hotel café", () => {
    const cappuccino = { ownRate: 5, hsn: "996331", served: false };
    expect(expectedLineRate({ ...cappuccino, outletRate: 5 })).toBe(5);
    expect(expectedLineRate({ ...cappuccino, outletRate: 18 })).toBe(18);
    // Outlets that never set it keep each dish's own rate (how every outlet worked before).
    expect(expectedLineRate({ ...cappuccino, ownRate: 18, outletRate: null })).toBe(18);
  });

  it("catering (996334), rooms (996311) and packed goods keep their own rate at a specified premises", () => {
    expect(expectedLineRate({ ownRate: 5, hsn: "996334", served: false, outletRate: 18 })).toBe(5);
    expect(expectedLineRate({ ownRate: 18, hsn: "996311", served: false, outletRate: 5 })).toBe(18);
    expect(expectedLineRate({ ownRate: 40, hsn: "22021010", served: false, outletRate: 18 })).toBe(40);
  });

  it("D01: the same Coke served at the table is restaurant service, off the shelf it is goods at 40 %", () => {
    expect(isServedLine({ restaurant_service: true })).toBe(true);
    expect(isServedLine({ restaurant_service: "yes" })).toBe(false);
    expect(isServedLine(null)).toBe(false);
    expect(expectedLineRate({ ownRate: 40, hsn: "22021010", served: true, outletRate: null })).toBe(DEFAULT_RESTAURANT_GST_RATE);
    expect(expectedLineRate({ ownRate: 40, hsn: "22021010", served: true, outletRate: 18 })).toBe(18);
    expect(expectedLineRate({ ownRate: 40, hsn: "22021010", served: false, outletRate: null })).toBe(40);
    expect(isRestaurantServiceCode(" 996331 ")).toBe(true);
    expect(isRestaurantServiceCode("9963")).toBe(false);
  });
});

describe("composition meter (D28)", () => {
  const limit = 1_50_00_000_00;
  it("warns from 90 % and turns red past ₹1.5 crore", () => {
    expect(meterLevel(1_00_00_000_00, limit)).toBe("ok");
    expect(meterLevel(1_35_00_000_00, limit)).toBe("warn");
    expect(meterLevel(1_49_99_200_00, limit)).toBe("warn");
    expect(meterLevel(1_50_00_700_00, limit)).toBe("crossed");
  });

  it("the ₹1,500 bill at ₹1,49,99,200 crosses the limit; exactly the limit does not", () => {
    expect(crossesCompositionLimit(1_49_99_200_00, limit, 1500_00)).toBe(true);
    expect(crossesCompositionLimit(1_49_99_200_00, limit, 800_00)).toBe(false);
    expect(crossesCompositionLimit(0, 0, 1500_00)).toBe(false);
  });
});
