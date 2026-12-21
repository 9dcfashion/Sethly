import { describe, expect, it } from "vitest";
import { addManualItem, computeCart, emptyCart, setQuantity, approvalCapError } from "@/lib/pos/cart";
import type { CartResult, CartState, PosContext } from "@/lib/pos/types";
import { fixtureContext, fixtureDevice, fixtureSale, fixtureSeller, OUTLET_ID, uuidOf } from "@/lib/offline/fixtures";
import { createMemoryRepo } from "@/lib/offline/memory";
import { approveBackdatedBill, ownerAcceptBackdatedBill } from "@/lib/offline/queue";
import { submitSale } from "@/lib/offline/sale";
import { META_LAST_SYNC } from "@/lib/offline/types";
import { deviceLabel } from "./device";
import { applyLineScopedDiscount, approvalLinesOf, lineBasePaise } from "./line-approval";
import {
  approvalCapPaise,
  approvedDiscount,
  attemptNextSteps,
  DAY_END_CHOICES,
  dayEndLabel,
  eventLine,
  grantedFromState,
  normaliseLineKeys,
  requestHeadline,
} from "./types";

const inr = (p: number) => `₹${(p / 100).toFixed(2)}`;

const ctx: PosContext = {
  outletId: "5d0c6a51-9a59-4c0e-8f65-0e9a4d1d2b22",
  sellerStateCode: "07",
  gstScheme: "regular",
  roundOff: true,
  bosForExemptOnly: true,
  allowNegativeStock: false,
  canDiscount: false,
  maxDiscountPercent: 0,
  canOverridePrice: false,
};

function must(r: CartResult): CartState {
  if (!r.ok) throw new Error(r.error);
  return r.cart;
}

/** D23: 1 cake ₹900, 24 veg patties ₹30, 2 Coke 2 L ₹100 (Delhi bakery). */
function bhallaCart(): CartState {
  let cart = emptyCart("0b9f4c2e-6f1d-4a57-9d55-2f0d3c7a1e11");
  const item = (key: string, name: string, unitPricePaise: number, gstRate: number, quantity: string, hsnCode: string) =>
    ({ key, name, unitPricePaise, gstRate, quantity, hsnCode, unitCode: "PCS", priceIncludesTax: true, allowDecimal: false });
  cart = must(addManualItem(cart, item("manual-cake", "Black forest cake", 900_00, 5, "1", "190590"), ctx));
  cart = must(addManualItem(cart, item("manual-patty", "Veg patty", 30_00, 5, "24", "190590"), ctx));
  cart = must(addManualItem(cart, item("manual-coke", "Coke 2 L", 100_00, 40, "2", "220210"), ctx));
  return cart;
}

describe("D23: approval for bakery items only, with a rupee cap", () => {
  it("lists the bill's lines with what each comes to", () => {
    const lines = approvalLinesOf(bhallaCart());
    expect(lines.map((l) => [l.label, l.amountPaise])).toEqual([
      ["Black forest cake", 900_00],
      ["Veg patty × 24", 720_00],
      ["Coke 2 L × 2", 200_00],
    ]);
  });

  it("works out the cap from the ticked lines (10% of cake + patties = ₹162), line by line", () => {
    const lines = approvalLinesOf(bhallaCart());
    const bakery = lines.filter((l) => !l.label.startsWith("Coke")).map((l) => l.key);
    expect(approvalCapPaise(lines, bakery, 10)).toBe(162_00);
    expect(approvalCapPaise(lines, null, 10)).toBe(182_00);
    expect(approvalCapPaise(lines, bakery, 0)).toBe(0);
    // Every line ticked is the whole bill.
    expect(normaliseLineKeys(lines, lines.map((l) => l.key))).toBeNull();
    expect(normaliseLineKeys(lines, bakery)).toEqual(bakery);
  });

  it("puts 10% on the bakery lines only; the Coke keeps its price", () => {
    const cart = bhallaCart();
    const keys = approvalLinesOf(cart).filter((l) => !l.label.startsWith("Coke")).map((l) => l.key);
    const next = must(applyLineScopedDiscount(cart, keys, 10, { id: "a1", percent: 10, approverName: "Mrs Kapoor", amountPaise: 162_00 }, ctx));
    const summary = computeCart(next, ctx);
    expect(summary.totals.discountPaise).toBe(162_00);
    expect(summary.totals.totalPaise).toBe(1658_00);
    expect(next.billDiscount).toEqual({ kind: "amount", paise: 0 });
    expect(approvalCapError(next, summary, ctx)).toBeNull();
  });

  it("asks again when twelve more patties push the discount past ₹162, and the new ₹198 approval gives ₹1,982", () => {
    const cart = bhallaCart();
    const keys = approvalLinesOf(cart).filter((l) => !l.label.startsWith("Coke")).map((l) => l.key);
    let next = must(applyLineScopedDiscount(cart, keys, 10, { id: "a1", percent: 10, approverName: "Mrs Kapoor", amountPaise: 162_00 }, ctx));
    const patty = next.lines.find((l) => l.name === "Veg patty")!;
    // The patties can be added; Pay is then blocked until the manager approves again.
    next = must(setQuantity(next, patty.key, "36", ctx));
    const grown = computeCart(next, ctx);
    expect(grown.limitDiscountPaise).toBe(198_00);
    expect(approvalCapError(next, grown, ctx)).toMatch(/more than the ₹162\.00 the manager approved/);
    const again = must(applyLineScopedDiscount(next, keys, 10, { id: "a2", percent: 10, approverName: "Mrs Kapoor", amountPaise: 198_00 }, ctx));
    const final = computeCart(again, ctx);
    expect(final.totals.totalPaise).toBe(1982_00);
    expect(approvalCapError(again, final, ctx)).toBeNull();
  });

  it("refuses an approval whose items are gone", () => {
    expect(applyLineScopedDiscount(bhallaCart(), ["nope"], 10, { id: "a", percent: 10, approverName: "X" }, ctx)).toMatchObject({ ok: false });
    expect(applyLineScopedDiscount(bhallaCart(), [], 10, { id: "a", percent: 10, approverName: "X" }, ctx)).toMatchObject({ ok: false });
  });

  it("takes the % from what a line comes to after offers", () => {
    expect(lineBasePaise({ quantity: "2", unitPricePaise: 100_00, offerDiscountPaise: 50_00 })).toBe(150_00);
    expect(lineBasePaise({ quantity: "1", unitPricePaise: 100_00, offerDiscountPaise: 500_00 })).toBe(0);
  });
});

describe("what the owner approved from her phone", () => {
  it("turns the polled state into the approval the feature continues with", () => {
    expect(grantedFromState({ status: "pending", decidedByName: null, note: null, approval: null }, "discount")).toBeNull();
    const g = grantedFromState(
      { status: "approved", decidedByName: "Mrs Kapoor", note: null, approval: { id: "x", approverName: "Mrs Kapoor", percent: 10, amountPaise: 162_00, lineKeys: ["a", "b"] } },
      "discount",
    );
    expect(g).toMatchObject({ id: "x", approverName: "Mrs Kapoor", percent: 10, amountPaise: 162_00, lineKeys: ["a", "b"], via: "remote" });
  });

  it("saves less when she approved a lower %", () => {
    expect(approvedDiscount({ kind: "percent", percent: 15 }, 15, { percent: 10, amountPaise: 182_00 })).toEqual({ kind: "percent", percent: 10 });
    expect(approvedDiscount({ kind: "amount", paise: 300_00 }, 15, { percent: 10, amountPaise: 200_00 })).toEqual({ kind: "amount", paise: 200_00 });
    expect(approvedDiscount({ kind: "amount", paise: 300_00 }, 15, { percent: 15, amountPaise: 300_00 })).toEqual({ kind: "amount", paise: 300_00 });
    expect(approvedDiscount({ kind: "percent", percent: 15 }, 15, { percent: null, amountPaise: null })).toEqual({ kind: "percent", percent: 15 });
  });

  it("words a request for the inbox", () => {
    expect(requestHeadline({ kind: "discount", percent: 15, amountPaise: 273_00 }, inr)).toBe("15% off · ₹273.00");
    expect(requestHeadline({ kind: "cash_pickup", percent: null, amountPaise: 10000_00 }, inr)).toBe("₹10000.00");
  });
});

describe("payment attempts", () => {
  it("offers the next steps a shopkeeper needs", () => {
    expect(attemptNextSteps("pending", { approver: false, onPaidBill: false })).toEqual(["success", "failed"]);
    expect(attemptNextSteps("pending", { approver: false, onPaidBill: true })).toEqual(["failed", "late_success"]);
    expect(attemptNextSteps("failed", { approver: false, onPaidBill: true })).toEqual(["late_success"]);
    expect(attemptNextSteps("late_success", { approver: false, onPaidBill: true })).toEqual(["refunded"]);
    expect(attemptNextSteps("late_success", { approver: true, onPaidBill: true })).toEqual(["refunded", "kept_as_credit"]);
    // Only the owner or a manager checks offline UPI.
    expect(attemptNextSteps("to_verify", { approver: false, onPaidBill: true })).toEqual([]);
    expect(attemptNextSteps("to_verify", { approver: true, onPaidBill: true })).toEqual(["verified", "not_received"]);
    expect(attemptNextSteps("refunded", { approver: true, onPaidBill: true })).toEqual([]);
  });
});

describe("business day", () => {
  it("names the day's end in shop words and offers midnight to 8 am", () => {
    expect(dayEndLabel("00:00")).toBe("midnight");
    expect(dayEndLabel("05:00")).toBe("5:00 am");
    expect(dayEndLabel("04:30")).toBe("4:30 am");
    expect(DAY_END_CHOICES[0]).toBe("00:00");
    expect(DAY_END_CHOICES.at(-1)).toBe("08:00");
    expect(DAY_END_CHOICES).toHaveLength(17);
  });
});

describe("control events in words", () => {
  it("says what happened to a back-dated bill, a bill after close, an alert and a borrowed PIN", () => {
    expect(
      eventLine({ kind: "backdated", action: "offline_bill", by_name: "Priya", document_label: "T1/2627/00002", detail: { accepted: "approved", approved_by: "Sahil", flags: ["dated_before_last_bill"], invoice_date: "2026-12-19" } }, inr),
    ).toBe("Offline bill T1/2627/00002 dated 19/12/2026: accepted with Sahil's OK (dated before a bill this tablet made earlier)");
    expect(eventLine({ kind: "after_close", action: "bill", by_name: "Gurleen", document_label: "A/2627/00005", detail: { closed_date: "2026-12-31", business_date: "2027-01-01", total_paise: 260_00 } }, inr)).toBe(
      "Bill A/2627/00005 ₹260.00 made after 31/12/2026 was closed: counted on 01/01/2027",
    );
    expect(eventLine({ kind: "alert", action: "page", by_name: "Pinky", document_label: "Credit note page", detail: { count: 2, name: "Pinky" } }, inr)).toBe(
      "Pinky was refused 2 times in 10 minutes (last: Credit note page)",
    );
    expect(eventLine({ kind: "pin_borrowed", action: "discount", by_name: "Vicky", document_label: null, detail: { approver: "Mr Sethi", typed_on: "T1", requested_by: "Vicky", approver_on: "Back-office tablet" } }, inr)).toBe(
      "Mr Sethi's PIN typed on T1 for Vicky while Mr Sethi had the app open on Back-office tablet",
    );
  });

  it("names a device for the log", () => {
    expect(deviceLabel("Mozilla/5.0 (Linux; Android 13; SM-T220) AppleWebKit Safari")).toBe("Android tablet");
    expect(deviceLabel("Mozilla/5.0 (Linux; Android 13; Pixel 7) Mobile Safari")).toBe("Android phone");
    expect(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome")).toBe("Windows computer");
    expect(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X)")).toBe("Apple phone");
  });
});

describe("offline bills carry when they were made (back-dating guard)", () => {
  function setup() {
    const repo = createMemoryRepo(() => 1_000);
    repo.devices.set(OUTLET_ID, fixtureDevice());
    const deps = {
      repo,
      outletId: OUTLET_ID,
      context: fixtureContext(),
      seller: fixtureSeller(),
      printFormat: "thermal_80" as const,
      postOnline: async () => ({ ok: false as const, code: "network", message: "no network" }),
      isOnline: () => false,
      now: () => new Date("2026-12-20T07:30:00Z"),
    };
    return { repo, deps };
  }

  it("stamps the queued bill with the moment it was made and the tablet's last sync", async () => {
    const t = setup();
    await t.repo.setMeta(META_LAST_SYNC, Date.parse("2026-12-20T05:00:00Z"));
    await submitSale(t.deps, fixtureSale(1));
    const row = t.repo.queue.get(uuidOf(1))!;
    expect(row.input.meta).toMatchObject({ offline: { made_at: "2026-12-20T07:30:00.000Z", last_sync_at: "2026-12-20T05:00:00.000Z" } });
  });

  it("sends a bill again with the manager's OK, dated today when its day was closed", async () => {
    const t = setup();
    await submitSale(t.deps, fixtureSale(1));
    await t.repo.patchQueueRows([{ clientUuid: uuidOf(1), patch: { status: "conflict", lastCode: "backdated_closed", lastError: "closed" } }]);
    await approveBackdatedBill(t.repo, uuidOf(1), "11111111-1111-4111-8111-111111111111", { redateToday: "2026-12-21" });
    const row = t.repo.queue.get(uuidOf(1))!;
    expect(row.status).toBe("pending");
    expect(row.lastCode).toBeNull();
    expect(row.input.invoice_date).toBe("2026-12-21");
    expect(row.input.meta).toMatchObject({
      backdate_approval_id: "11111111-1111-4111-8111-111111111111",
      offline: { redated_from: "2026-12-20", made_at: "2026-12-20T07:30:00.000Z" },
    });
    // The printed number stays.
    expect(row.input.invoice_number).toBe(row.number);
  });

  it("the owner's own bill goes again with no OK: dated today when its day was closed, as printed otherwise", async () => {
    const t = setup();
    await submitSale(t.deps, fixtureSale(1));
    await submitSale(t.deps, fixtureSale(2));
    await submitSale(t.deps, fixtureSale(3));
    await t.repo.patchQueueRows([
      { clientUuid: uuidOf(1), patch: { status: "conflict", lastCode: "backdated_closed", lastError: "closed" } },
      { clientUuid: uuidOf(2), patch: { status: "conflict", lastCode: "backdated", lastError: "older than 24 hours" } },
      { clientUuid: uuidOf(3), patch: { status: "conflict", lastCode: "number_conflict", lastError: "taken" } },
    ]);
    // Wave 3: the bills say who made them (meta.offline.billed_by); here the owner herself.
    const me = fixtureSeller().userId;
    expect(await ownerAcceptBackdatedBill(t.repo, uuidOf(1), "2026-12-21", me)).toBe(true);
    expect(await ownerAcceptBackdatedBill(t.repo, uuidOf(2), "2026-12-21", me)).toBe(true);
    expect(await ownerAcceptBackdatedBill(t.repo, uuidOf(3), "2026-12-21", me)).toBe(false);
    const closed = t.repo.queue.get(uuidOf(1))!;
    expect(closed).toMatchObject({ status: "pending", lastCode: null });
    expect(closed.input.invoice_date).toBe("2026-12-21");
    expect(closed.input.meta).toMatchObject({ offline: { redated_from: "2026-12-20" } });
    expect(closed.input.meta).not.toHaveProperty("backdate_approval_id");
    const late = t.repo.queue.get(uuidOf(2))!;
    expect(late).toMatchObject({ status: "pending", lastCode: null });
    expect(late.input.invoice_date).toBe("2026-12-20");
    expect(late.input.meta).not.toHaveProperty("backdate_approval_id");
    expect(t.repo.queue.get(uuidOf(3))!.status).toBe("conflict");
    // Already sent again: a second call does nothing.
    expect(await ownerAcceptBackdatedBill(t.repo, uuidOf(1), "2026-12-21", me)).toBe(false);
  });
});
