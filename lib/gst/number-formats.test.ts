import { describe, expect, it } from "vitest";
import {
  continueFromLastNumber,
  formatSeriesNumber,
  maxSequenceForFormat,
  prefixForFormat,
  validateNumberFormat,
} from "./numbering";

const ok = (last: string, counter?: number) => {
  const r = continueFromLastNumber(last, "2627", counter);
  if (!r.ok) throw new Error(r.error);
  return r.value;
};

describe("continueFromLastNumber", () => {
  it("bill book style B/1312/01: the last digits go up", () => {
    const v = ok("B/1312/01");
    expect(v.format).toBe("B/1312/{N:2}");
    expect(v.nextNumber).toBe(2);
    expect(formatSeriesNumber(v.format, "B", "2627", v.nextNumber)).toBe("B/1312/02");
  });

  it("the middle part can be the running number instead", () => {
    const v = ok("B/1312/01", 0);
    expect(v.format).toBe("B/{N:4}/01");
    expect(formatSeriesNumber(v.format, "B", "2627", v.nextNumber)).toBe("B/1313/01");
  });

  it("plain running numbers like A657583", () => {
    const v = ok("a657583");
    expect(v.format).toBe("A{N:6}");
    expect(formatSeriesNumber(v.format, "A", "2627", v.nextNumber)).toBe("A657584");
  });

  it("recognises the financial year", () => {
    const v = ok("INV-2627-0042");
    expect(v.format).toBe("INV-{FY}-{N:4}");
    expect(v.yearGroup).toBe(0);
    expect(formatSeriesNumber(v.format, "I", "2728", 1)).toBe("INV-2728-0001");
  });

  it("keeps growing past the padding", () => {
    const v = ok("B/1312/99");
    expect(formatSeriesNumber(v.format, "B", "2627", v.nextNumber)).toBe("B/1312/100");
  });

  it("refuses what GST does not allow", () => {
    expect(continueFromLastNumber("", "2627").ok).toBe(false);
    expect(continueFromLastNumber("ABC", "2627").ok).toBe(false);
    expect(continueFromLastNumber("B#12", "2627").ok).toBe(false);
    expect(continueFromLastNumber("ABCDEFGHIJKLMN123", "2627").ok).toBe(false);
    expect(continueFromLastNumber("ABCDEFGHIJKLM999", "2627").ok).toBe(false); // the next would be 17 characters
  });
});

describe("formats", () => {
  it("validates", () => {
    expect(validateNumberFormat("B/1312/{N:2}")).toBeNull();
    expect(validateNumberFormat("{P}/{FY}/{N:5}")).toBeNull();
    expect(validateNumberFormat("B/1312")).not.toBeNull();
    expect(validateNumberFormat("B{N}1")).not.toBeNull();
    expect(validateNumberFormat("b{N}")).not.toBeNull();
  });

  it("default format when null", () => {
    expect(formatSeriesNumber(null, "A", "2627", 42)).toBe("A/2627/00042");
    expect(maxSequenceForFormat("A{N:6}", "A", "2627")).toBe(999_999_999_999_999);
    expect(maxSequenceForFormat("B/1312/{N:2}", "B", "2627")).toBe(999_999_999);
  });

  it("picks a free prefix from the format's letters", () => {
    expect(prefixForFormat("B/1312/{N:2}", [])).toBe("B");
    expect(prefixForFormat("A{N:6}", ["A"])).toBe("B");
    expect(prefixForFormat("INV-{FY}-{N:4}", [])).toBe("INV");
  });
});
