/** Wave 3 controls (D23): what counts as a refused attempt on the till, and counting it once. */
import { describe, expect, it } from "vitest";
import { ATTEMPT_WINDOW_MS, AttemptLog, isSensitiveAction, SENSITIVE_ACTIONS } from "./refusal";
import { eventLine, refusedLine } from "./types";

const inr = (p: number) => `₹${(p / 100).toFixed(2)}`;

describe("sensitive actions (backing out of these is a refused attempt)", () => {
  it("cancel / void, reprint, payment mode, dish or order after KOT, refund, edit, delete", () => {
    for (const a of ["cancel_bill", "reprint", "payment_mode", "void_item", "cancel_order", "return_override", "refund", "edit", "delete"]) {
      expect(isSensitiveAction(a), a).toBe(true);
    }
    expect(SENSITIVE_ACTIONS).toHaveLength(9);
  });

  it("not a discount, a free dish, cash out, khata or anything else", () => {
    for (const a of ["discount", "comp_item", "cash_pickup", "cash_variance", "day_unlock", "credit_limit", "backdated_bill", "other", "page", "", null, undefined]) {
      expect(isSensitiveAction(a), String(a)).toBe(false);
    }
  });
});

describe("one attempt is logged once", () => {
  it("the cancel box and the PIN pad inside it are one attempt; trying again later is another", () => {
    let now = 0;
    const log = new AttemptLog(() => now);
    const key = { action: "cancel_bill", document: "bill-1" };
    expect(log.claim(key)).toBe(true);
    now += 5_000;
    expect(log.claim(key)).toBe(false);
    expect(log.claim({ action: "reprint", document: "bill-1" })).toBe(true);
    now += ATTEMPT_WINDOW_MS;
    expect(log.claim(key)).toBe(true);
  });

  it("an attempt the server logged (wrong PIN, the owner's no) is not logged again when the box closes", () => {
    const log = new AttemptLog(() => 1000);
    log.mark({ action: "cancel_bill", document: "bill-2" });
    expect(log.claim({ action: "cancel_bill", document: "bill-2" })).toBe(false);
  });
});

describe("in words", () => {
  it("says why it was refused", () => {
    expect(refusedLine({ kind: "refused", action: "cancel_bill", detail: { why: "backed_out" } }, "Pinky")).toBe(
      "Pinky tried cancelling (voiding) a bill without a manager (backed out)",
    );
    expect(refusedLine({ kind: "refused", action: "reprint", detail: { why: "expired" } }, "Vicky")).toBe("Vicky tried a reprint without a manager (no answer in 10 minutes)");
    expect(refusedLine({ kind: "denied", action: "discount", detail: { by: "Mrs Kapoor", note: "Not today" } }, "Raju")).toBe(
      "Mrs Kapoor said no to Raju (a discount over the limit): Not today",
    );
    expect(refusedLine({ kind: "pin_wrong", action: "cancel_bill", detail: { approver: "Mr Sethi" } }, "Raju")).toBe("Raju typed a wrong PIN for Mr Sethi");
  });

  it("the owner's alert lists who, what and when", () => {
    expect(
      eventLine(
        { kind: "alert", action: "edit", by_name: "Pinky", document_label: "A/2627/00002", detail: { count: 2, name: "Pinky", summary: "3:31 pm cancelling a bill (A/2627/00002), backed out; 3:32 pm editing a paid bill (A/2627/00002), backed out" } },
        inr,
      ),
    ).toBe("Pinky was refused 2 times in 10 minutes: 3:31 pm cancelling a bill (A/2627/00002), backed out; 3:32 pm editing a paid bill (A/2627/00002), backed out");
  });

  it("a late offline bill names who made it and who synced it", () => {
    expect(
      eventLine(
        {
          kind: "backdated",
          action: "offline_bill",
          by_name: "Vicky",
          document_label: "T2/2627/00004",
          detail: { accepted: "manager_ok", approved_by: "Mrs Kapoor", billed_by_name: "Vicky", synced_by_name: "Mrs Kapoor", flags: ["too_old"], invoice_date: "2026-12-19" },
        },
        inr,
      ),
    ).toBe("Offline bill T2/2627/00004 dated 19/12/2026, billed offline by Vicky · synced by Mrs Kapoor: accepted by Mrs Kapoor on the till (older than the hours allowed)");
  });
});

describe("a pre-order cancelled after it went for making (D23 16:05)", () => {
  it("names the items, who cancelled and who approved", () => {
    expect(
      eventLine(
        { kind: "order_cancelled", action: "cancel_order", by_name: "Pinky", document_label: "Order #12", detail: { items: "1 PCS Message cake 1 kg (Happy birthday Riya)", approved_by: "Mr Sethi", approved_via: "pin" } },
        inr,
      ),
    ).toBe("Order #12 cancelled after it went for making (1 PCS Message cake 1 kg (Happy birthday Riya)) by Pinky, approved by Mr Sethi");
    expect(eventLine({ kind: "order_cancelled", action: "cancel_order", by_name: "Mr Sethi", document_label: "Order #13", detail: { approved_by: "Mr Sethi", approved_via: "own" } }, inr)).toBe(
      "Order #13 cancelled after it went for making by Mr Sethi",
    );
  });
});
