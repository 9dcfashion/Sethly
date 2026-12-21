import { describe, expect, it } from "vitest";
import type { SaleInput } from "@/lib/validation/sales";
import { afterPrint, nextReprintNo } from "./prints";

const input = { client_uuid: "x", meta: { offline: { made_at: "2026-12-21T07:50:00.000Z" } } } as unknown as SaleInput;

describe("prints of a bill made offline (D20: a printer jam, 3 presses)", () => {
  it("the original, then DUPLICATE reprint 1 and 2", () => {
    let row = { prints: undefined as number | undefined, status: "pending" as const, input };
    const slips: number[] = [];
    for (let i = 0; i < 3; i++) {
      slips.push(nextReprintNo(row));
      row = { ...row, ...afterPrint(row) } as typeof row;
    }
    expect(slips).toEqual([0, 1, 2]);
    expect(row.prints).toBe(3);
  });

  it("an unsynced bill carries the count to the server; the other meta stays", () => {
    expect(afterPrint({ prints: 1, status: "pending", input }).input?.meta).toEqual({ offline: { made_at: "2026-12-21T07:50:00.000Z" }, offline_prints: 2 });
  });

  it("a synced bill only counts on the device", () => {
    expect(afterPrint({ prints: 2, status: "synced", input })).toEqual({ prints: 3 });
  });
});
