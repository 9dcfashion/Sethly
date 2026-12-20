import { describe, expect, it } from "vitest";
import { clockLabel, daysLabel, happyHourPrice, istClock, lineOfferLabel, ruleActiveAt, ruleFor, ruleSummary, timeToMinutes, type HappyHourRule } from "./happy-hour";

/** A moment at India time `hh:mm` on a given ISO weekday (Mon 2026-12-21 = day 1). */
function ist(day: number, hhmm: string): number {
  const [h, m] = hhmm.split(":").map(Number);
  return Date.UTC(2026, 11, 20 + day, h, m) - 330 * 60_000;
}

const rule = (over: Partial<HappyHourRule> = {}): HappyHourRule => ({
  id: "r1",
  name: "Happy hour",
  outlet_id: null,
  percent_off: 25,
  starts_at: "16:00",
  ends_at: "19:00",
  days: [1, 2, 3, 4, 5, 6, 7],
  product_ids: ["mojito"],
  category_ids: ["starters"],
  is_active: true,
  ...over,
});

describe("happy hour window (D03: 16:00–19:00)", () => {
  it("reads India time and the ISO weekday", () => {
    expect(istClock(ist(1, "18:20"))).toEqual({ minutes: 18 * 60 + 20, day: 1 });
    expect(istClock(ist(7, "00:05"))).toEqual({ minutes: 5, day: 7 });
    expect(timeToMinutes("16:00:00")).toBe(960);
    expect(timeToMinutes("25:00")).toBeNull();
  });

  it("is on from the start and off at the end minute", () => {
    expect(ruleActiveAt(rule(), ist(1, "15:59"))).toBe(false);
    expect(ruleActiveAt(rule(), ist(1, "16:00"))).toBe(true);
    expect(ruleActiveAt(rule(), ist(1, "18:55"))).toBe(true);
    expect(ruleActiveAt(rule(), ist(1, "19:00"))).toBe(false);
    expect(ruleActiveAt(rule({ is_active: false }), ist(1, "17:00"))).toBe(false);
  });

  it("keeps to its days, and a window past midnight belongs to the day it started", () => {
    const weekdays = rule({ days: [1, 2, 3, 4, 5] });
    expect(ruleActiveAt(weekdays, ist(5, "17:00"))).toBe(true);
    expect(ruleActiveAt(weekdays, ist(6, "17:00"))).toBe(false);
    const late = rule({ starts_at: "22:00", ends_at: "01:00", days: [5] });
    expect(ruleActiveAt(late, ist(5, "23:30"))).toBe(true);
    expect(ruleActiveAt(late, ist(6, "00:30"))).toBe(true);
    expect(ruleActiveAt(late, ist(6, "01:00"))).toBe(false);
    expect(ruleActiveAt(late, ist(6, "23:30"))).toBe(false);
  });

  it("prices to the paisa and picks the biggest rule that covers the dish", () => {
    expect(happyHourPrice(280_00, 25)).toBe(210_00);
    expect(happyHourPrice(300_00, 25)).toBe(225_00);
    expect(happyHourPrice(160_00, 25)).toBe(120_00);
    expect(happyHourPrice(99_99, 10)).toBe(89_99);
    const at = ist(1, "18:20");
    const rules = [rule(), rule({ id: "r2", percent_off: 40, product_ids: ["mojito"], category_ids: [] })];
    expect(ruleFor(rules, { id: "mojito" }, at)?.id).toBe("r2");
    expect(ruleFor(rules, { id: "paneer", category_id: "starters" }, at)?.id).toBe("r1");
    expect(ruleFor(rules, { id: "large", variant_of: "mojito" }, at)?.id).toBe("r2");
    expect(ruleFor(rules, { id: "biryani", category_id: "mains" }, at)).toBeNull();
    expect(ruleFor(rules, { id: "mojito" }, ist(1, "19:10"))).toBeNull();
    expect(ruleFor([rule({ outlet_id: "o2" })], { id: "mojito" }, at, "o1")).toBeNull();
  });

  it("reads in plain words", () => {
    expect(clockLabel("16:00")).toBe("4 pm");
    expect(clockLabel("09:30")).toBe("9:30 am");
    expect(clockLabel("12:00")).toBe("12 noon");
    expect(clockLabel("00:00")).toBe("12 midnight");
    expect(daysLabel([1, 2, 3, 4, 5])).toBe("Mon–Fri");
    expect(daysLabel([6, 7])).toBe("Sat, Sun");
    expect(daysLabel([1, 3, 5])).toBe("Mon, Wed, Fri");
    expect(daysLabel([7, 1, 2, 3, 4, 5, 6])).toBe("Every day");
    expect(ruleSummary(rule())).toBe("25% off · 4 pm – 7 pm · Every day");
    expect(lineOfferLabel({ list_price_paise: 280_00, unit_price_paise: 210_00 })).toBe("Happy hour −25%");
    expect(lineOfferLabel({ list_price_paise: null, unit_price_paise: 210_00 })).toBeNull();
  });
});
