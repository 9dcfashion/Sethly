import { describe, expect, it } from "vitest";
import {
  cleanPhoneText,
  formatPhoneForDisplay,
  normalisePhone,
  parsePhoneInput,
  partsFromValue,
  toE164,
} from "./phone";

describe("parsePhoneInput (what people type or paste)", () => {
  const india = (raw: string) => parsePhoneInput(raw, "IN");

  it.each([
    "9876543210",
    "98765 43210",
    "98765-43210",
    "09876543210",
    "+919876543210",
    "+91 98765 43210",
    "+91-98765-43210",
    "(+91) 98765 43210",
    "+91 (987) 654-3210",
    "919876543210",
    "91 98765 43210",
    "0091 98765 43210",
    "0919876543210",
    " tel:+91 98765 43210 ",
    "९८७६५ ४३२१०",
    "+９１ ９８７６５ ４３２１０",
    "98765 43210",
    "98765​43210",
    "+91 98765 43210, 98765 12345",
    "+91 98765 43210 / 022 2345 6789",
  ])("%j → IN 9876543210", (raw) => {
    expect(india(raw)).toEqual({ country: "IN", national: "9876543210" });
  });

  it("switches country for a pasted international number", () => {
    expect(india("+44 7911 123456")).toEqual({ country: "GB", national: "7911123456" });
    expect(india("+1 (415) 555-2671")).toEqual({ country: "US", national: "4155552671" });
    expect(india("00971 50 123 4567")).toEqual({ country: "AE", national: "501234567" });
    expect(india("+65 8123 4567")).toEqual({ country: "SG", national: "81234567" });
  });

  it("keeps the picked country when it shares the calling code", () => {
    expect(parsePhoneInput("+1 416 555 0123", "CA").country).toBe("CA");
    expect(parsePhoneInput("+44 7911 123456", "GB").country).toBe("GB");
  });

  it("reads national numbers in the picked country", () => {
    expect(parsePhoneInput("07911 123456", "GB")).toEqual({
      country: "GB",
      national: "7911123456",
    });
    expect(parsePhoneInput("415 555 2671", "US")).toEqual({
      country: "US",
      national: "4155552671",
    });
  });

  it("keeps a landline with its area code", () => {
    expect(india("022 2345 6789")).toEqual({ country: "IN", national: "2223456789" });
    expect(india("022-23456789")).toEqual({ country: "IN", national: "2223456789" });
  });

  it("returns empty national digits for empty input", () => {
    expect(india("  ")).toEqual({ country: "IN", national: "" });
    expect(india("abc")).toEqual({ country: "IN", national: "" });
  });
});

describe("normalisePhone", () => {
  it("gives E.164 for valid numbers", () => {
    expect(normalisePhone("98765 43210")).toBe("+919876543210");
    expect(normalisePhone("+44 7911 123456")).toBe("+447911123456");
    expect(normalisePhone("022 2345 6789")).toBe("+912223456789");
  });

  it("rejects invalid or short numbers", () => {
    expect(normalisePhone("12345")).toBeNull();
    expect(normalisePhone("98765 4321")).toBeNull();
    expect(normalisePhone("+91 98765 432100")).toBeNull();
    expect(normalisePhone("")).toBeNull();
  });

  it("mobile kind rejects Indian landlines but allows mobiles abroad", () => {
    expect(normalisePhone("022 2345 6789", "mobile")).toBeNull();
    expect(normalisePhone("98765 43210", "mobile")).toBe("+919876543210");
    expect(normalisePhone("+1 415 555 2671", "mobile")).toBe("+14155552671");
  });
});

describe("helpers", () => {
  it("cleanPhoneText strips extensions and odd characters", () => {
    expect(cleanPhoneText("+91 22 2345 6789 ext. 12")).toBe("+91 22 2345 6789");
    expect(cleanPhoneText("tel:+919876543210")).toBe("+919876543210");
  });

  it("toE164 handles the trunk prefix", () => {
    expect(toE164("IN", "09876543210")).toBe("+919876543210");
    expect(toE164("GB", "07911123456")).toBe("+447911123456");
    expect(toE164("IN", "")).toBe("");
  });

  it("partsFromValue reads old stored values", () => {
    expect(partsFromValue("9876543210")).toEqual({ country: "IN", national: "9876543210" });
    expect(partsFromValue("+91 98765 43210")).toEqual({ country: "IN", national: "9876543210" });
    expect(partsFromValue(null)).toEqual({ country: "IN", national: "" });
  });

  it("formatPhoneForDisplay", () => {
    expect(formatPhoneForDisplay("+919876543210")).toBe("+91 98765 43210");
    expect(formatPhoneForDisplay("9876543210")).toBe("+91 98765 43210");
    expect(formatPhoneForDisplay("1800-ABC")).toBe("1800-ABC");
  });
});
