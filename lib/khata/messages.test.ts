import { describe, expect, it } from "vitest";
import { describeRow, khataLink, modeWords, receiptMessage, reminderMessage, rupees, statementCsvRows, statementMessage } from "./messages";
import type { StatementRow } from "./types";

const base: StatementRow = {
  date: "2026-12-16",
  kind: "bill",
  id: "x",
  ref: null,
  note: null,
  debit_paise: 0,
  credit_paise: 0,
  balance_paise: 0,
  modes: null,
  against: null,
  taxable_paise: null,
  tax_paise: null,
  settles: null,
};

describe("statement rows in plain words", () => {
  it("bills on khata, part paid and fully paid", () => {
    expect(describeRow({ ...base, ref: "K/2627/00012", debit_paise: 540_00 })).toEqual({ title: "Bill K/2627/00012", detail: "On khata" });
    expect(describeRow({ ...base, ref: "K/2627/00013", debit_paise: 1171_00, credit_paise: 1000_00, modes: "upi" }).detail).toBe(
      "₹1,000 paid at the counter (UPI), ₹171 on khata",
    );
    expect(describeRow({ ...base, ref: "K/2627/00014", debit_paise: 300_00, credit_paise: 300_00, modes: "cash,upi" }).detail).toBe(
      "Paid at the counter (Cash + UPI)",
    );
    // D07: a bill part paid by the NEFT advance taken weeks before
    expect(describeRow({ ...base, ref: "A/2627/00004", debit_paise: 182700_00, credit_paise: 100000_00, modes: "advance" }).detail).toBe(
      "₹1,00,000 from the advance taken earlier, ₹82,700 on khata",
    );
    expect(describeRow({ ...base, ref: "A/2627/00006", debit_paise: 500_00, credit_paise: 500_00, modes: "advance" }).detail).toBe("Paid from the advance taken earlier");
  });

  it("receipts say what they settled and who paid", () => {
    const words = describeRow({
      ...base,
      kind: "receipt",
      ref: "RCPT/2627/00001",
      credit_paise: 3000_00,
      modes: "upi",
      against: "Mr Sharma",
      settles: [
        { label: "Opening balance", amount_paise: 2350_00 },
        { label: "K/2627/00001", amount_paise: 540_00 },
        { label: "K/2627/00002", amount_paise: 110_00 },
      ],
    });
    expect(words).toEqual({
      title: "Payment RCPT/2627/00001",
      detail: "UPI · paid by Mr Sharma · settled Opening balance ₹2,350, K/2627/00001 ₹540, K/2627/00002 ₹110",
    });
  });

  it("returns, payments on one bill, opening and corrections", () => {
    expect(describeRow({ ...base, kind: "return", ref: "KCN/2627/00001", against: "K/2627/00009", note: "Wrong brand", credit_paise: 620_00 }).detail).toBe(
      "On bill K/2627/00009 · Wrong brand",
    );
    expect(describeRow({ ...base, kind: "return", ref: "KCN/2627/00002", credit_paise: 620_00, debit_paise: 620_00, modes: "cash" }).detail).toBe(
      "₹620 given back (Cash)",
    );
    expect(describeRow({ ...base, kind: "bill_payment", against: "K/2627/00003", modes: "cash", credit_paise: 100_00 })).toEqual({
      title: "Paid on bill K/2627/00003",
      detail: "Cash",
    });
    expect(describeRow({ ...base, kind: "opening", debit_paise: 1850_00 })).toEqual({ title: "Opening balance", detail: "From the old khata" });
    expect(describeRow({ ...base, kind: "credit", note: "Discount on settling" }).title).toBe("Taken off khata");
  });

  it("money words", () => {
    expect(rupees(190000)).toBe("₹1,900");
    expect(rupees(190050)).toBe("₹1,900.50");
    expect(modeWords("bank_transfer,cheque")).toBe("Bank transfer + Cheque");
    expect(modeWords(null)).toBe("");
  });
});

describe("store credit on the khata", () => {
  it("names the store credit a return made and a bill it paid", () => {
    expect(
      describeRow({ ...base, kind: "store_credit", ref: "SCN/2627/00004", against: "S/2627/00031", note: "Used on bill S/2627/00040", debit_paise: 400_00 }),
    ).toEqual({ title: "Store credit SCN/2627/00004", detail: "From the return on bill S/2627/00031 · Used on bill S/2627/00040" });
    expect(describeRow({ ...base, kind: "store_credit_used", ref: "SCN/2627/00004", against: "S/2627/00040", credit_paise: 400_00 })).toEqual({
      title: "Paid with store credit on bill S/2627/00040",
      detail: "SCN/2627/00004",
    });
    expect(modeWords("cash,store_credit")).toBe("Cash + Store credit");
  });
});

describe("WhatsApp messages", () => {
  const receipt = {
    shop: "Patil Kirana",
    customerName: "Mrs Sharma",
    receiptNumber: "RCPT/2627/00001",
    date: "2026-12-16",
    amountPaise: 3000_00,
    mode: "upi" as const,
    settled: [
      { label: "Opening balance", amountPaise: 2350_00 },
      { label: "K/2627/00001", amountPaise: 540_00 },
      { label: "K/2627/00002", amountPaise: 110_00 },
    ],
    balanceAfterPaise: 1900_00,
    link: "https://sethly.in/k/abc",
  };

  it("receipt in English, Hindi and Marathi", () => {
    expect(receiptMessage(receipt)).toBe(
      [
        "Hello Mrs Sharma,",
        "Patil Kirana received ₹3,000 by UPI. Thank you!",
        "Receipt RCPT/2627/00001, 16/12/2026",
        "Settled: Opening balance ₹2,350, K/2627/00001 ₹540, K/2627/00002 ₹110",
        "Balance now: ₹1,900",
        "Your khata: https://sethly.in/k/abc",
      ].join("\n"),
    );
    expect(receiptMessage(receipt, "hi")).toContain("अब बकाया: ₹1,900");
    expect(receiptMessage(receipt, "mr")).toContain("आताची बाकी: ₹1,900");
    expect(receiptMessage({ ...receipt, balanceAfterPaise: -100_00, link: null })).toContain("Advance with us: ₹100");
    expect(receiptMessage({ ...receipt, balanceAfterPaise: 0, link: null })).not.toContain("Your khata");
  });

  it("statement and reminder", () => {
    const s = statementMessage({ shop: "Patil Kirana", customerName: "Mrs Sharma", from: "2026-12-01", to: "2026-12-20", openingPaise: 1850_00, closingPaise: 750_00 });
    expect(s).toBe(
      ["Hello Mrs Sharma,", "Your khata statement from Patil Kirana (01/12/2026 - 20/12/2026)", "Opening balance: ₹1,850", "Balance now: ₹750"].join("\n"),
    );
    expect(statementMessage({ shop: "S", customerName: "N", from: "2026-12-01", to: "2026-12-20", openingPaise: 0, closingPaise: 750_00 }, "mr")).toContain(
      "खाते उतारा",
    );
    const r = reminderMessage({ shop: "Patil Kirana", customerName: "Mrs Sharma", balancePaise: 1900_00, sinceDate: "2026-12-09", upiId: "patil@okaxis", link: "https://sethly.in/k/abc" });
    expect(r).toBe(
      [
        "Hello Mrs Sharma,",
        "A friendly reminder: ₹1,900 is due on your khata at Patil Kirana (since 09/12/2026).",
        "Pay by UPI to patil@okaxis",
        "See your khata and pay: https://sethly.in/k/abc",
        "Thank you",
      ].join("\n"),
    );
    expect(reminderMessage({ shop: "S", customerName: "N", balancePaise: 500_00 }, "hi")).toBe(["नमस्ते N जी,", "S में आपका ₹500 बकाया है।", "धन्यवाद"].join("\n"));
    expect(khataLink("https://sethly.in/", "t0k")).toBe("https://sethly.in/k/t0k");
  });
});

describe("statement for Excel", () => {
  it("has the opening, each entry with rupee amounts, and the closing", () => {
    const { headers, rows } = statementCsvRows({
      from: "2026-11-01",
      to: "2026-11-30",
      opening_paise: 0,
      closing_paise: 41947_50,
      rows: [{ ...base, date: "2026-11-30", ref: "K/2627/00040", debit_paise: 41947_50, balance_paise: 41947_50, taxable_paise: 39950_00, tax_paise: 1997_50 }],
    });
    expect(headers[0]).toBe("Date");
    expect(rows).toEqual([
      ["2026-11-01", "Opening balance", null, null, null, 0, null, null],
      ["2026-11-30", "Bill K/2627/00040", "On khata", 41947.5, null, 41947.5, 39950, 1997.5],
      ["2026-11-30", "Closing balance", null, null, null, 41947.5, null, null],
    ]);
  });
});
