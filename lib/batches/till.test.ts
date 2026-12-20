import { describe, expect, it } from "vitest";
import { batchLabel, batchLinePrice, batchPricePaise, batchShortHint, fefoOrder, isExpired, onlyExpiredLeft, pickBatch, toLineBatch, type PosBatch } from "./till";

const today = "2026-12-20";
const b = (over: Partial<PosBatch> & { id: string }): PosBatch => ({
  batchNo: over.id,
  expiry: null,
  mrpPaise: null,
  saleMrpPaise: null,
  unitFactor: 1,
  remaining: 10,
  ...over,
});

// D09 Azithromycin and Paracetamol.
const B1 = b({ id: "B1", expiry: "2027-03-31", mrpPaise: 119_00, saleMrpPaise: 111_56, remaining: 6 });
const B2 = b({ id: "B2", expiry: "2028-01-31", mrpPaise: 112_00, remaining: 10 });
const P0 = b({ id: "P0", expiry: "2025-11-30", mrpPaise: 33_00, unitFactor: 15, remaining: 30 });
const P1 = b({ id: "P1", expiry: "2027-08-31", mrpPaise: 33_00, saleMrpPaise: 30_94, unitFactor: 15, remaining: 300 });

describe("batch till (D09)", () => {
  it("picks the first expiry that is not expired: B1 before B2, P1 over the expired P0", () => {
    expect(pickBatch([B2, B1], today)?.id).toBe("B1");
    expect(pickBatch([P0, P1], today)?.id).toBe("P1");
    expect(fefoOrder([P1, P0], today).map((x) => x.id)).toEqual(["P1", "P0"]);
    expect(pickBatch([b({ id: "X", expiry: "2027-01-01", remaining: 0 }), B2], today)?.id).toBe("B2");
    expect(pickBatch(undefined, today)).toBeNull();
  });

  it("never picks an expired batch by itself, but says when only expired stock is left", () => {
    expect(pickBatch([P0], today)).toBeNull();
    expect(onlyExpiredLeft([P0], today)?.id).toBe("P0");
    expect(onlyExpiredLeft([P0, P1], today)).toBeNull();
    expect(isExpired("2026-12-19", today)).toBe(true);
    expect(isExpired("2026-12-20", today)).toBe(false);
    expect(isExpired(null, today)).toBe(false);
  });

  it("prices at the revised MRP of the batch, per tablet or per strip", () => {
    expect(batchPricePaise(B1)).toBe(111_56);
    expect(batchLinePrice(112_00, B1)).toBe(111_56); // not ₹119, not ₹112
    expect(batchLinePrice(112_00, B2)).toBe(112_00);
    expect(batchLinePrice(100_00, B2)).toBe(100_00); // the shop's own lower price stays
    expect(batchPricePaise(P1, 1)).toBe(2_06);
    expect(batchPricePaise(P1, 15)).toBe(30_94);
    expect(batchLinePrice(50_00, b({ id: "N" }))).toBe(50_00); // no MRP on the batch
  });

  it("keeps an exact tablet price (₹2.0627) within the batch's revised MRP, not ₹2.06 (re-run D09)", () => {
    // ₹30.94 a strip of 15 = 206.2667 paise a tablet: the product's ₹2.0627 is within it to the 1/100 paisa.
    expect(batchLinePrice(206.27, P1, 1)).toBe(206.27);
    expect(Math.round(batchLinePrice(206.27, P1, 1) * 10)).toBe(2063); // 10 tablets = ₹20.63
    expect(toLineBatch(P1, today, 1).mrpPaise).toBe(206.27); // no "Above MRP ₹2.06" on the line
    // Above the batch's MRP the line still drops to the whole-paisa batch price the database checks.
    expect(batchLinePrice(2_20, P1, 1)).toBe(2_06);
    expect(batchLinePrice(206.3, P1, 1)).toBe(2_06);
    expect(batchLinePrice(30_94, P1, 15)).toBe(30_94);
  });

  it("shows the batch on the line and warns when it runs out", () => {
    const line = toLineBatch(B1, today);
    expect(line).toMatchObject({ id: "B1", mrpPaise: 111_56, expired: false, remaining: 6 });
    expect(toLineBatch(P0, today, 1, "appr-1")).toMatchObject({ expired: true, approvalId: "appr-1" });
    expect(batchLabel(line)).toBe("Batch B1 · exp 03/2027");
    expect(batchShortHint(line, 6)).toBeNull();
    expect(batchShortHint(line, 7)).toMatch(/Only 6 left in B1/);
  });
});
