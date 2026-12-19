import { describe, expect, it } from "vitest";
import { approvalCoversDiscount } from "./server";
import { hashPin, verifyPin } from "./pin";
import { grantErrorMessage, isValidPin, isWeakPin } from "./types";

describe("PINs", () => {
  it("are 4 to 6 digits", () => {
    expect(isValidPin("4821")).toBe(true);
    expect(isValidPin("482193")).toBe(true);
    expect(isValidPin("482")).toBe(false);
    expect(isValidPin("4821934")).toBe(false);
    expect(isValidPin("48a1")).toBe(false);
  });

  it("refuses the ones anybody would guess", () => {
    for (const pin of ["0000", "1111", "1234", "12345", "123456", "9876", "6543", "7890", "0987"]) expect(isWeakPin(pin)).toBe(true);
    for (const pin of ["4821", "1357", "2580", "1122"]) expect(isWeakPin(pin)).toBe(false);
  });

  it("are stored as a salted scrypt hash that only the right PIN matches", async () => {
    const hash = await hashPin("4821");
    expect(hash).toMatch(/^scrypt\$[0-9a-f]{32}\$[0-9a-f]{64}$/);
    expect(hash).not.toContain("4821");
    expect(await verifyPin("4821", hash)).toBe(true);
    expect(await verifyPin("4822", hash)).toBe(false);
    // The same PIN hashes differently each time (salt).
    expect(await hashPin("4821")).not.toBe(hash);
    expect(await verifyPin("4821", null)).toBe(false);
    expect(await verifyPin("4821", "plain$text")).toBe(false);
    expect(await verifyPin("4821", "scrypt$zz$zz")).toBe(false);
  });
});

describe("what the PIN pad says", () => {
  it("warns before the lock, and says how long a lock lasts", () => {
    expect(grantErrorMessage("wrong_pin", { attemptsLeft: 4 })).toBe("Wrong PIN. Try again.");
    expect(grantErrorMessage("wrong_pin", { attemptsLeft: 1 })).toMatch(/1 try left/);
    expect(grantErrorMessage("locked", { lockedUntil: new Date(Date.now() + 9.5 * 60000).toISOString() })).toMatch(/10 more minutes/);
    expect(grantErrorMessage("no_pin")).toMatch(/has not set a PIN/);
    expect(grantErrorMessage("not_allowed")).toMatch(/cannot approve/);
  });
});

describe("an order discount approval", () => {
  it("covers the order's discount only while it is no more than what was approved", () => {
    const tenPercent = { percent: 10, amountPaise: 316_00 };
    expect(approvalCoversDiscount(tenPercent, { kind: "percent", percent: 10 })).toBe(true);
    expect(approvalCoversDiscount(tenPercent, { kind: "percent", percent: 12 })).toBe(false);
    expect(approvalCoversDiscount(tenPercent, { kind: "amount", paise: 300_00 })).toBe(true);
    expect(approvalCoversDiscount({ percent: 10, amountPaise: null }, { kind: "amount", paise: 1 })).toBe(false);
    expect(approvalCoversDiscount(tenPercent, null)).toBe(true);
  });
});
