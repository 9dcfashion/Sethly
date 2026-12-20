import { describe, expect, it } from "vitest";
import { creditNoteDeadline, defaultPeriod, hasEnded, irpDate, periodFromKey, portalDate, previousPeriod, recentPeriods, resolvePeriod } from "./period";

// 19 Dec 2026, 10:00 IST
const NOW = new Date("2026-12-19T04:30:00Z");

describe("return periods", () => {
  it("reads a month key with its first and last day, label and portal period", () => {
    expect(periodFromKey("2026-11")).toEqual({
      key: "2026-11",
      from: "2026-11-01",
      to: "2026-11-30",
      label: "November 2026",
      shortLabel: "Nov 2026",
      fp: "112026",
    });
    expect(periodFromKey("2028-02")!.to).toBe("2028-02-29");
    expect(periodFromKey("2026-13")).toBeNull();
    expect(periodFromKey("nonsense")).toBeNull();
  });

  it("opens on the month that has just ended and never on a future month", () => {
    expect(defaultPeriod(NOW).key).toBe("2026-11");
    expect(resolvePeriod("2026-12", NOW).key).toBe("2026-12");
    expect(resolvePeriod("2027-01", NOW).key).toBe("2026-11");
    expect(resolvePeriod(null, NOW).key).toBe("2026-11");
    // 31 Dec 23:30 IST is still December; 1 Jan 00:30 IST is January.
    expect(defaultPeriod(new Date("2026-12-31T18:00:00Z")).key).toBe("2026-11");
    expect(defaultPeriod(new Date("2026-12-31T19:00:00Z")).key).toBe("2026-12");
  });

  it("steps back across the year and lists recent months newest first", () => {
    expect(previousPeriod("2027-01").key).toBe("2026-12");
    const list = recentPeriods(NOW, 3).map((p) => p.key);
    expect(list).toEqual(["2026-12", "2026-11", "2026-10"]);
  });

  it("lets a month be locked only after it ends", () => {
    expect(hasEnded(periodFromKey("2026-11")!, NOW)).toBe(true);
    expect(hasEnded(periodFromKey("2026-12")!, NOW)).toBe(false);
  });

  it("formats dates for the portal JSON and the e-invoice", () => {
    expect(portalDate("2026-11-05")).toBe("05-11-2026");
    expect(irpDate("2026-11-05")).toBe("05/11/2026");
  });
});

describe("creditNoteDeadline", () => {
  it("is 30 November after the bill's financial year (D26)", () => {
    expect(creditNoteDeadline("2025-03-15")).toBe("2025-11-30"); // FY 2024-25
    expect(creditNoteDeadline("2025-04-01")).toBe("2026-11-30"); // FY 2025-26
    expect(creditNoteDeadline("2026-11-18")).toBe("2027-11-30");
  });
});
