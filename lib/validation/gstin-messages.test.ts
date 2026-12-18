import { describe, expect, it } from "vitest";
import { gstinOptional, gstinRequired } from "./common";

describe("GSTIN fields say what is wrong", () => {
  it("names a check-digit typo instead of asking for 15 characters", () => {
    const result = gstinRequired.safeParse("27AAACG1234F1Z5");
    expect(result.success).toBe(false);
    expect(result.error?.issues[0].message).toMatch(/check digit/);
  });

  it("asks for 15 characters only when the length is wrong", () => {
    expect(gstinOptional.safeParse("27AAACG").error?.issues[0].message).toMatch(/15 characters/);
  });

  it("accepts a valid GSTIN and an empty optional one", () => {
    expect(gstinRequired.safeParse("27AAACG1234F1Z4").success).toBe(true);
    expect(gstinOptional.safeParse("").data).toBeNull();
  });
});
