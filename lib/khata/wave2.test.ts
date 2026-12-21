import { describe, expect, it } from "vitest";
import { mergeGroupStatements, previewSettlement, remindablePaise } from "./logic";
import { billMovedMessage, describeRow, receiptMessage, statementHighlights } from "./messages";
import type { OpenItem, Statement, StatementRow } from "./types";

const item = (id: string, date: string, due: number, extra: Partial<OpenItem> = {}): OpenItem => ({
  kind: "invoice",
  id,
  date,
  label: id,
  amount_paise: due,
  due_paise: due,
  ...extra,
});

const row = (r: Partial<StatementRow> & Pick<StatementRow, "kind" | "date">): StatementRow => ({
  id: Math.random().toString(36).slice(2),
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
  ...r,
});

describe("previewSettlement (wave 2)", () => {
  it("skips a disputed bill in 'oldest first'; the money stays as advance", () => {
    const p = previewSettlement([item("B", "2026-10-30", 500_00, { disputed_paise: 500_00 })], 1000_00);
    expect(p.lines).toEqual([]);
    expect(p.advancePaise).toBe(1000_00);
    expect(p.dueAfterPaise).toBe(500_00);
  });

  it("still settles a disputed bill the shop picks", () => {
    const b = item("B", "2026-10-30", 500_00, { disputed_paise: 500_00 });
    const p = previewSettlement([b], 500_00, [{ kind: "invoice", id: "B" }]);
    expect(p.lines.map((l) => [l.item.id, l.amountPaise])).toEqual([["B", 500_00]]);
  });

  it("D07: head office's ₹1,67,880 clears its own bill, then the branch's oldest", () => {
    const own = [item("A", "2026-10-28", 82700_00)];
    const branch = [item("B", "2026-10-30", 85680_00)];
    const p = previewSettlement(own, 167880_00, [], { groupItems: branch, group: true });
    expect(p.lines.map((l) => [l.item.id, l.amountPaise, l.dueAfterPaise])).toEqual([
      ["A", 82700_00, 0],
      ["B", 85180_00, 500_00],
    ]);
    expect(p.advancePaise).toBe(0);
    // Without the group option the rest stays as the payer's advance.
    expect(previewSettlement(own, 167880_00, [], { groupItems: branch }).advancePaise).toBe(85180_00);
  });
});

describe("mergeGroupStatements", () => {
  it("one running balance for the group; payments between members show once", () => {
    const hq: Statement = {
      customer: { id: "hq", name: "HQ", phone: null, gstin: null, address: null },
      from: "2026-10-01",
      to: "2026-11-30",
      opening_paise: 0,
      debit_paise: 0,
      credit_paise: 0,
      closing_paise: 0,
      balance_now_paise: 0,
      rows: [
        row({ kind: "bill", date: "2026-10-28", debit_paise: 182700_00, credit_paise: 100000_00 }),
        row({ kind: "receipt", date: "2026-11-20", credit_paise: 167880_00 }),
        row({ kind: "paid_for_member", date: "2026-11-20", debit_paise: 85180_00, member_id: "br" }),
      ],
    };
    const br: Statement = {
      ...hq,
      customer: { id: "br", name: "Branch", phone: null, gstin: null, address: null },
      rows: [
        row({ kind: "bill", date: "2026-10-30", debit_paise: 85680_00 }),
        row({ kind: "paid_by_member", date: "2026-11-20", credit_paise: 85180_00, member_id: "hq" }),
      ],
    };
    const g = mergeGroupStatements([
      { id: "hq", name: "HQ", statement: hq },
      { id: "br", name: "Branch", statement: br },
    ]);
    expect(g.rows.map((r) => [r.kind, r.member_name, r.balance_paise])).toEqual([
      ["bill", "HQ", 82700_00],
      ["bill", "Branch", 168380_00],
      ["receipt", "HQ", 500_00],
    ]);
    expect(g.closing_paise).toBe(500_00);
  });
});

describe("words for the new statement rows", () => {
  it("cheques waiting, returned, and a bill taken off as posted by mistake", () => {
    expect(describeRow(row({ kind: "cheque_pending", date: "2026-12-13", pending_paise: 5000_00, cheque: { status: "pending", reference: "118822", amount_paise: 5000_00 } })).title).toBe(
      "Cheque ₹5,000 received, not cleared yet",
    );
    // The cheque's own row, once it came back: "received", not a second "returned unpaid".
    const given = describeRow(row({ kind: "cheque_pending", date: "2026-12-13", pending_paise: 0, cheque: { status: "bounced", reference: "118822", amount_paise: 5000_00, bounced_on: "2026-12-16" } }));
    expect(given.title).toBe("Cheque ₹5,000 received");
    expect(given.detail).toBe("cheque 118822 · never counted: it came back unpaid on 16/12/2026");
    const bounced = describeRow(row({ kind: "cheque_bounced", date: "2026-12-16", cheque: { status: "bounced", reference: "118822", amount_paise: 5000_00, received_on: "2026-12-13" } }));
    expect(bounced.title).toBe("Cheque ₹5,000 returned unpaid");
    expect(bounced.detail).toContain("cheque 118822");
    const moved = describeRow(row({ kind: "bill_moved", date: "2026-12-13", ref: "A/2627/00013", credit_paise: 2340_00, against: "Ramesh Kumar" }));
    expect(moved.title).toBe("Bill A/2627/00013 taken off");
    // The other customer's name is never shown to this one.
    expect(JSON.stringify(moved)).not.toContain("Ramesh Kumar");
    expect(describeRow(row({ kind: "bill", date: "2026-12-03", ref: "A/7", debit_paise: 1240_00, bought_by: "Rekha" })).detail).toBe("On khata · bought by Rekha");
    expect(describeRow(row({ kind: "bill", date: "2026-10-30", ref: "B", debit_paise: 85680_00, dispute: { amount_paise: 500_00, reason: "Late delivery" } })).detail).toContain(
      "₹500 disputed: Late delivery",
    );
  });

  it("the WhatsApp statement says the cheque came back, the charge and who bought what", () => {
    const rows = [
      row({ kind: "bill", date: "2026-12-03", debit_paise: 1240_00, bought_by: "Rekha" }),
      row({ kind: "bill", date: "2026-12-08", debit_paise: 1780_00, bought_by: "Rohit" }),
      row({ kind: "cheque_pending", date: "2026-12-13", pending_paise: 0, cheque: { status: "bounced", amount_paise: 5000_00 } }),
      row({ kind: "cheque_bounced", date: "2026-12-16", cheque: { status: "bounced", amount_paise: 5000_00 } }),
      row({ kind: "debit", date: "2026-12-16", debit_paise: 250_00, note: "Cheque bounce charge (cheque 118822)" }),
    ];
    expect(statementHighlights(rows)).toEqual([
      "Cheque ₹5,000 returned unpaid on 16/12/2026",
      "Cheque bounce charge ₹250",
      "Bought by: Rekha ₹1,240, Rohit ₹1,780",
    ]);
  });

  it("the corrected statement for the wrong Ramesh, and the cheque receipt message", () => {
    expect(billMovedMessage({ shop: "Mahalakshmi Stores", customerName: "Ramesh K", invoiceNumber: "A/13", invoiceDate: "2026-12-12", amountPaise: 2340_00, balancePaise: 0 })).toBe(
      [
        "Hello Ramesh K,",
        "Mahalakshmi Stores: the ₹2,340 entry of 12/12/2026 (bill A/13) was posted to your khata by mistake and has been removed. Sorry for the trouble.",
        "Nothing due now",
      ].join("\n"),
    );
    const text = receiptMessage({
      shop: "Gupta Store",
      customerName: "Ajay",
      receiptNumber: "RCPT/2627/00009",
      date: "2026-12-13",
      amountPaise: 5000_00,
      mode: "cheque",
      settled: [],
      balanceAfterPaise: 8850_00,
      chequePending: true,
    });
    expect(text).toContain("received your cheque of ₹5,000");
    expect(text).toContain("taken off your khata when it clears");
  });

  it("a reminder never asks for the disputed part", () => {
    expect(remindablePaise(10150_00, 500_00)).toBe(9650_00);
    expect(remindablePaise(300_00, 500_00)).toBe(0);
    expect(remindablePaise(300_00, null)).toBe(300_00);
  });
});
