import { describe, expect, it } from "vitest";
import {
  cashSuggestions,
  chooseMethod,
  describePayments,
  emptyDraft,
  fillBalance,
  planPayments,
  restFor,
  rupeesInput,
  startSplit,
  typeSplitAmount,
  type PaymentDraft,
} from "./payments";

const TAB_OK = { tabAllowed: true };

function split(amounts: Partial<PaymentDraft["amounts"]>, over: Partial<PaymentDraft> = {}): PaymentDraft {
  const draft = emptyDraft("split");
  return { ...draft, ...over, amounts: { ...draft.amounts, ...amounts } };
}

describe("planPayments: one mode", () => {
  it("puts the whole bill on the chosen mode", () => {
    const plan = planPayments(41200, emptyDraft("upi"), TAB_OK);
    expect(plan.ok).toBe(true);
    expect(plan.payments).toEqual([{ mode: "upi", amount_paise: 41200, reference: null }]);
    expect(plan.remainingPaise).toBe(0);
    expect(plan.changePaise).toBe(0);
  });

  it("keeps the card or UPI reference, trimmed; cash and tab never carry one", () => {
    const card = { ...emptyDraft("card"), references: { cash: "x", upi: "", card: "  4242 ", credit: "y", store_credit: "" } };
    expect(planPayments(10000, card, TAB_OK).payments).toEqual([{ mode: "card", amount_paise: 10000, reference: "4242" }]);
    const cash = { ...card, method: "cash" as const };
    expect(planPayments(10000, cash, TAB_OK).payments[0].reference).toBeNull();
  });

  it("gives change for the cash handed over, and refuses short cash", () => {
    const paid = planPayments(41200, { ...emptyDraft("cash"), tendered: "500" }, TAB_OK);
    expect(paid.ok).toBe(true);
    expect(paid.cashPaise).toBe(41200);
    expect(paid.changePaise).toBe(8800);

    const short = planPayments(41200, { ...emptyDraft("cash"), tendered: "400" }, TAB_OK);
    expect(short.ok).toBe(false);
    expect(short.shortPaise).toBe(1200);
    expect(short.error).toBe("Cash received is short by ₹12.00");
  });

  it("treats blank cash received as the exact amount, and rejects nonsense", () => {
    expect(planPayments(41200, emptyDraft("cash"), TAB_OK)).toMatchObject({ ok: true, changePaise: 0, shortPaise: 0 });
    expect(planPayments(41200, { ...emptyDraft("cash"), tendered: "abc" }, TAB_OK)).toMatchObject({
      ok: false,
      error: "Enter the cash received",
    });
  });

  it("needs the guest for a tab", () => {
    const tab = planPayments(95000, emptyDraft("credit"), { tabAllowed: false });
    expect(tab.ok).toBe(false);
    expect(tab.error).toMatch(/name and mobile number/);
    expect(planPayments(95000, emptyDraft("credit"), TAB_OK)).toMatchObject({
      ok: true,
      payments: [{ mode: "credit", amount_paise: 95000, reference: null }],
    });
  });

  it("asks for nothing on a ₹0 bill (everything given free)", () => {
    expect(planPayments(0, emptyDraft("credit"), { tabAllowed: false })).toMatchObject({ ok: true, payments: [], error: null });
  });
});

describe("planPayments: split across modes", () => {
  it("adds up the modes and reports what is left or extra", () => {
    const left = planPayments(128400, split({ upi: "600" }), TAB_OK);
    expect(left).toMatchObject({ ok: false, remainingPaise: 68400, error: "₹684.00 still to collect" });

    const extra = planPayments(128400, split({ upi: "600", cash: "700" }), TAB_OK);
    expect(extra).toMatchObject({ ok: false, remainingPaise: -1600, error: "₹16.00 more than the bill" });

    const exact = planPayments(128400, split({ upi: "600", cash: "684" }, { tendered: "700" }), TAB_OK);
    expect(exact.ok).toBe(true);
    expect(exact.payments).toEqual([
      { mode: "cash", amount_paise: 68400, reference: null },
      { mode: "upi", amount_paise: 60000, reference: null },
    ]);
    expect(exact.changePaise).toBe(1600);
  });

  it("rejects amounts that are not money", () => {
    expect(planPayments(10000, split({ upi: "1O0" }), TAB_OK)).toMatchObject({ ok: false, error: "Enter valid amounts" });
    expect(planPayments(10000, split({ upi: "-5", cash: "105" }), TAB_OK).ok).toBe(false);
  });

  it("refuses a tab part without the guest", () => {
    const plan = planPayments(10000, split({ cash: "40", credit: "60" }), { tabAllowed: false });
    expect(plan.ok).toBe(false);
    expect(plan.error).toMatch(/tab/);
  });

  it("starts a split with the whole amount on the mode that was chosen", () => {
    const draft = startSplit(emptyDraft("upi"), 128450);
    expect(draft.method).toBe("split");
    expect(draft.amounts).toEqual({ cash: "", upi: "1284.50", card: "", credit: "", store_credit: "" });
    expect(startSplit(draft, 1)).toBe(draft);
  });

  it("fills the balance on a mode", () => {
    const filled = fillBalance(split({ upi: "600" }), "cash", 128400);
    expect(filled.amounts.cash).toBe("684");
    expect(planPayments(128400, filled, TAB_OK).ok).toBe(true);
    // Nothing left: unchanged.
    expect(fillBalance(filled, "card", 128400)).toBe(filled);
    // Not split: unchanged.
    const single = emptyDraft("cash");
    expect(fillBalance(single, "upi", 100)).toBe(single);
  });

  it("goes back to one mode, keeping the cash received", () => {
    const back = chooseMethod({ ...split({ upi: "1" }), tendered: "500" }, "cash", 41200);
    expect(back).toMatchObject({ method: "cash", tendered: "500", amounts: { cash: "", upi: "", card: "", credit: "", store_credit: "" } });
  });
});

describe("cash helpers", () => {
  it("suggests the exact amount and the next round notes", () => {
    expect(cashSuggestions(41200)).toEqual([41200, 45000, 50000, 200000]);
    expect(cashSuggestions(128400)).toEqual([128400, 130000, 150000, 200000]);
    expect(cashSuggestions(50000)).toEqual([50000, 200000]);
    expect(cashSuggestions(0)).toEqual([]);
  });

  it("writes rupees for inputs without float noise", () => {
    expect(rupeesInput(12345)).toBe("123.45");
    expect(rupeesInput(12300)).toBe("123");
    expect(rupeesInput(10)).toBe("0.10");
    expect(rupeesInput(0)).toBe("");
  });

  it("describes the payments in words", () => {
    expect(describePayments([])).toBe("Nothing to pay");
    expect(describePayments([{ mode: "upi", amount_paise: 100, reference: null }])).toBe("UPI");
    expect(
      describePayments([
        { mode: "upi", amount_paise: 60000, reference: null },
        { mode: "cash", amount_paise: 68400, reference: null },
      ]),
    ).toBe("UPI ₹600.00 + Cash ₹684.00");
  });
});

describe("the amount filled in on a split follows what is typed", () => {
  it("shrinks to what the other modes leave, and Rest takes it over", () => {
    const start = startSplit(emptyDraft("cash"), 64000);
    expect(start).toMatchObject({ auto: "cash", amounts: { cash: "640" } });
    const card = typeSplitAmount(start, "card", "300", 64000);
    const upi = typeSplitAmount(card, "upi", "200", 64000);
    expect(upi.amounts).toMatchObject({ cash: "140", card: "300", upi: "200" });
    expect(planPayments(64000, upi, TAB_OK).ok).toBe(true);
    // "Rest" on the tab moves the ₹140 there instead of finding nothing left.
    expect(restFor(upi, "credit", 64000)).toBe(14000);
    const tab = fillBalance(upi, "credit", 64000);
    expect(tab.amounts).toMatchObject({ cash: "", credit: "140" });
    expect(tab.auto).toBeNull();
  });

  it("stops following once the cashier types on that mode themselves", () => {
    const typed = typeSplitAmount(startSplit(emptyDraft("cash"), 50000), "cash", "100", 50000);
    expect(typed.auto).toBeNull();
    const card = typeSplitAmount(typed, "card", "100", 50000);
    expect(card.amounts.cash).toBe("100");
  });

  it("empties when the other modes cover the bill", () => {
    const over = typeSplitAmount(startSplit(emptyDraft("cash"), 50000), "upi", "500", 50000);
    expect(over.amounts.cash).toBe("");
  });
});

describe("store credit (a credit note) on a split", () => {
  it("needs the credit note number, then goes as its own payment line", () => {
    const draft = typeSplitAmount(startSplit(emptyDraft("cash"), 50000), "store_credit", "300", 50000);
    expect(draft.amounts).toMatchObject({ cash: "200", store_credit: "300" });
    expect(planPayments(50000, draft, TAB_OK).error).toBe("Enter the credit note number");
    const withCode = { ...draft, references: { ...draft.references, store_credit: " ACN/2627/00004 " } };
    const plan = planPayments(50000, withCode, TAB_OK);
    expect(plan.ok).toBe(true);
    expect(plan.payments).toEqual([
      { mode: "cash", amount_paise: 20000, reference: null },
      { mode: "store_credit", amount_paise: 30000, reference: "ACN/2627/00004" },
    ]);
  });
});
