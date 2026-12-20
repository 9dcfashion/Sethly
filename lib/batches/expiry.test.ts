import { describe, expect, it } from "vitest";
import { daysLeft, expiryLabel, expiryState, mixedMrpProducts, purchaseExpiryWarning, sellFirst, type BatchLeft } from "./expiry";

const batch = (over: Partial<BatchLeft>): BatchLeft => ({
  batch_id: "b",
  product_id: "p",
  batch_no: null,
  expiry_date: null,
  mrp_paise: null,
  received_on: "2026-12-01",
  remaining_qty: "1",
  ...over,
});

describe("expiry", () => {
  const today = "2026-12-19";

  it("C21: plum cakes with best before 18 Dec are expired on 19 Dec", () => {
    expect(daysLeft("2026-12-18", today)).toBe(-1);
    expect(expiryState("2026-12-18", today, 30)).toBe("expired");
    expect(expiryLabel("2026-12-18", today)).toBe("Expired 1 day ago");
  });

  it("C03: cream biscuits expiring in 4 days are near expiry", () => {
    expect(expiryState("2026-12-23", today, 15)).toBe("soon");
    expect(expiryLabel("2026-12-23", today)).toBe("In 4 days");
    expect(expiryState("2027-06-01", today, 30)).toBe("later");
    expect(expiryState(null, today, 30)).toBe("none");
    expect(expiryLabel(today, today)).toBe("Expires today");
  });

  it("sells first the batch that expires first, among those with stock", () => {
    const first = sellFirst([
      batch({ batch_id: "old-empty", product_id: "det", expiry_date: "2026-12-20", remaining_qty: "0" }),
      batch({ batch_id: "new", product_id: "det", expiry_date: "2027-06-01" }),
      batch({ batch_id: "mid", product_id: "det", expiry_date: "2027-01-15" }),
      batch({ batch_id: "nodate", product_id: "tea", received_on: "2026-11-01" }),
      batch({ batch_id: "dated", product_id: "tea", expiry_date: "2027-09-01" }),
    ]);
    expect(first.get("det")).toBe("mid");
    expect(first.get("tea")).toBe("dated");
  });

  it("flags two MRPs on the shelf for one product", () => {
    const mixed = mixedMrpProducts([
      batch({ batch_id: "1", product_id: "det", mrp_paise: 135_00 }),
      batch({ batch_id: "2", product_id: "det", mrp_paise: 140_00 }),
      batch({ batch_id: "3", product_id: "tea", mrp_paise: 50_00 }),
      batch({ batch_id: "4", product_id: "tea", mrp_paise: 55_00, remaining_qty: "0" }),
    ]);
    expect([...mixed]).toEqual(["det"]);
  });

  it("D09: an expired batch is never the one to sell first", () => {
    const first = sellFirst(
      [
        batch({ batch_id: "P0", product_id: "pcm", expiry_date: "2025-11-30", remaining_qty: "30" }),
        batch({ batch_id: "P1", product_id: "pcm", expiry_date: "2027-08-31", remaining_qty: "300" }),
        batch({ batch_id: "X", product_id: "old", expiry_date: "2025-01-01", remaining_qty: "2" }),
      ],
      "2025-12-05",
    );
    expect(first.get("pcm")).toBe("P1");
    expect(first.has("old")).toBe(false);
  });

  it("D27: warns on a batch bought with under 6 months left, and on an expired one", () => {
    // Calcium S331 expiring 03-2026, received 5 Dec 2025: about 4 months left.
    expect(purchaseExpiryWarning("2026-03-31", "2025-12-05")).toBe("Short expiry: only 116 days left (under 6 months).");
    expect(purchaseExpiryWarning("2025-11-30", "2025-12-05")).toMatch(/^Already expired/);
    expect(purchaseExpiryWarning("2027-08-31", "2025-12-05")).toBeNull();
    expect(purchaseExpiryWarning("", "2025-12-05")).toBeNull();
    expect(purchaseExpiryWarning("2026-03", "2025-12-05")).toBeNull();
  });
});
