import { describe, expect, it } from "vitest";
import { chargedNoTax, decideCompositionSync, madeAtOf, madeBefore, planMeta, planWarning, STALE_TILL_MESSAGE, switchNoteOf, type SwitchFacts } from "./composition-sync";

// D28: the switch to regular GST at 16 Dec 2025 10:05 IST (04:35 UTC).
const SW: SwitchFacts = { switchAt: "2025-12-16T04:35:00.000Z", effectiveFrom: "2025-12-16" };
const BEFORE = "2025-12-16T03:00:00.000Z"; // 08:30 IST, before the switch
const AFTER = "2025-12-16T06:00:00.000Z"; // 11:30 IST, after it

const base = { offline: true, noTax: true, hasDevice: true, roll: null, sw: null, madeAt: null, invoiceDate: "2025-12-16" };

describe("bills that reach the server after the switch", () => {
  it("knows a bill worked out under composition: no GST although its items carry a rate", () => {
    const totals = { subtotalPaise: 1500_00, discountPaise: 0, taxablePaise: 1500_00, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0, roundOffPaise: 0, totalPaise: 1500_00 };
    const lines = [{ gst_rate: 18 }, { gst_rate: 0 }] as never;
    expect(chargedNoTax({ lines, totals })).toBe(true);
    expect(chargedNoTax({ lines, totals: { ...totals, cgstPaise: 64_07, sgstPaise: 64_07 } })).toBe(false);
    expect(chargedNoTax({ lines: [{ gst_rate: 0 }] as never, totals })).toBe(false);
    // Section 9(5) app-order lines carry no GST on purpose.
    expect(chargedNoTax({ lines: [{ gst_rate: 5 }] as never, totals }, [true])).toBe(false);
  });

  it("dates a bill by the tablet's clock, else by its date (the switch day counts as after)", () => {
    expect(madeAtOf({ offline: { made_at: BEFORE } })).toBe(BEFORE);
    expect(madeAtOf({ offline: { made_at: "nonsense" } })).toBeNull();
    expect(madeAtOf(undefined)).toBeNull();
    expect(madeBefore(SW, BEFORE, "2025-12-16")).toBe(true);
    expect(madeBefore(SW, AFTER, "2025-12-16")).toBe(false);
    expect(madeBefore(SW, null, "2025-12-15")).toBe(true);
    expect(madeBefore(SW, null, "2025-12-16")).toBe(false);
  });

  it("a bill of supply printed offline before the switch stays a composition bill", () => {
    expect(decideCompositionSync({ ...base, roll: SW, madeAt: BEFORE })).toEqual({ kind: "composition", madeAt: BEFORE });
    expect(decideCompositionSync({ ...base, roll: null, sw: SW, madeAt: null, invoiceDate: "2025-12-15" })).toEqual({ kind: "composition", madeAt: null });
  });

  it("a bill of supply printed after the switch by a tablet on its composition series becomes a tax invoice in the regular series", () => {
    expect(decideCompositionSync({ ...base, roll: SW, madeAt: AFTER })).toEqual({ kind: "tax", carveOut: true, renumber: true });
    // On the tablet's new series (its saved page was still on composition): GST worked out, number kept.
    expect(decideCompositionSync({ ...base, roll: null, sw: SW, madeAt: AFTER })).toEqual({ kind: "tax", carveOut: true, renumber: false });
  });

  it("a tax invoice numbered from a rolled composition series is re-numbered; other bills are left alone", () => {
    expect(decideCompositionSync({ ...base, noTax: false, roll: SW, madeAt: AFTER })).toEqual({ kind: "tax", carveOut: false, renumber: true });
    expect(decideCompositionSync({ ...base, offline: false, noTax: false, roll: SW })).toEqual({ kind: "tax", carveOut: false, renumber: true });
    expect(decideCompositionSync({ ...base, noTax: false, roll: null, sw: SW, madeAt: AFTER })).toEqual({ kind: "none" });
    expect(decideCompositionSync({ ...base, roll: null, sw: null })).toEqual({ kind: "none" });
  });

  it("online, a till still on composition is refused and told to refresh", () => {
    expect(decideCompositionSync({ ...base, offline: false, hasDevice: false, sw: SW })).toEqual({ kind: "refuse", message: STALE_TILL_MESSAGE });
  });

  it("only the server writes the switch facts on the bill", () => {
    const spoof = { composition_period: { made_at: BEFORE }, composition_switch: { x: 1 }, coupon_code: "DIWALI" };
    expect(planMeta(spoof, { kind: "none" }, { number: null, deviceId: null })).toEqual({ coupon_code: "DIWALI" });
    expect(planMeta(undefined, { kind: "none" }, { number: null, deviceId: null })).toBeUndefined();
    expect(planMeta({ offline: { made_at: BEFORE } }, { kind: "composition", madeAt: BEFORE }, { number: "C1/2526/00012", deviceId: "d1" })).toEqual({
      offline: { made_at: BEFORE },
      composition_period: { made_at: BEFORE },
    });
    const meta = planMeta({ offline: { made_at: AFTER } }, { kind: "tax", carveOut: true, renumber: true }, { number: "C1/2526/00013", deviceId: "d1" });
    expect(meta?.composition_switch).toEqual({ printed_number: "C1/2526/00013", printed_as: "bill_of_supply", device_id: "d1", renumbered: true });
    expect(switchNoteOf(meta)).toEqual({ printedNumber: "C1/2526/00013", printedAs: "bill_of_supply", renumbered: true });
    expect(switchNoteOf({})).toBeNull();
  });

  it("tells the tablet what happened to its printed bill", () => {
    expect(planWarning({ kind: "tax", carveOut: true, renumber: true }, "C1/2526/00013")?.message).toMatch(/printed as a bill of supply after the shop switched to regular GST/);
    expect(planWarning({ kind: "tax", carveOut: false, renumber: true }, "C1/2526/00014")?.message).toMatch(/composition series/);
    expect(planWarning({ kind: "composition", madeAt: null }, null)).toBeNull();
  });
});
