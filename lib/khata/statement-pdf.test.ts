import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { billsSummary, renderStatementPdf, statementPdfFilename, type StatementBusiness } from "./statement-pdf";
import type { Statement, StatementRow } from "./types";

/** Set PDF_TEST_OUTPUT_DIR to keep the rendered files for a visual check. */
function keep(name: string, pdf: Buffer) {
  const dir = process.env.PDF_TEST_OUTPUT_DIR;
  if (!dir) return;
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, name), pdf);
}

/** All drawn text, one string (see lib/pdf/invoice-pdf.test.ts). */
function drawnText(pdf: Buffer): string {
  const raw = pdf.toString("latin1");
  const runs: string[] = [];
  for (const match of raw.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)) {
    let content: string;
    try {
      content = inflateSync(Buffer.from(match[1], "latin1")).toString("latin1");
    } catch {
      continue;
    }
    for (const op of content.matchAll(/\[([^\]]*)\]\s*TJ/g)) {
      const hex = [...op[1].matchAll(/<([0-9a-fA-F]*)>/g)].map((m) => m[1]).join("");
      runs.push(Buffer.from(hex, "hex").toString("latin1"));
    }
  }
  return runs.join(" ").replace(/\s+/g, " ");
}

const shop: StatementBusiness = {
  name: "Patil Kirana",
  legal_name: "Patil Traders",
  gstin: "27AAPFU0939F1ZV",
  phone: "+919876543210",
  address: "12 Main Road, Nagpur 440001",
  upi_id: "patil@okaxis",
  logo_path: null,
};

const row = (over: Partial<StatementRow>): StatementRow => ({
  date: "2026-12-02",
  kind: "bill",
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
  ...over,
});

// The brief: opening ₹2,350, bills ₹540, ₹1,210, ₹800, ₹3,000 by UPI → ₹1,900 due.
const sharma: Statement = {
  customer: { id: "c1", name: "Mrs Sharma ₹", phone: "+919876500001", gstin: null, address: "Flat 4, Dharampeth" },
  from: "2026-12-01",
  to: "2026-12-19",
  opening_paise: 0,
  debit_paise: 4900_00,
  credit_paise: 3000_00,
  closing_paise: 1900_00,
  balance_now_paise: 1900_00,
  rows: [
    row({ date: "2026-12-01", kind: "opening", debit_paise: 2350_00, balance_paise: 2350_00, note: "Old bahi" }),
    row({ ref: "K/2627/00001", debit_paise: 540_00, balance_paise: 2890_00, taxable_paise: 514_29, tax_paise: 25_71 }),
    row({ date: "2026-12-09", ref: "K/2627/00002", debit_paise: 1210_00, balance_paise: 4100_00 }),
    row({ date: "2026-12-15", ref: "K/2627/00003", debit_paise: 800_00, balance_paise: 4900_00 }),
    row({
      date: "2026-12-16",
      kind: "receipt",
      ref: "RCPT/2627/00001",
      credit_paise: 3000_00,
      balance_paise: 1900_00,
      modes: "upi",
      settles: [
        { label: "Opening balance", amount_paise: 2350_00 },
        { label: "K/2627/00001", amount_paise: 540_00 },
        { label: "K/2627/00002", amount_paise: 110_00 },
      ],
    }),
  ],
};

describe("renderStatementPdf", () => {
  it("renders the statement with every entry and the closing balance", async () => {
    const pdf = await renderStatementPdf(sharma, shop);
    keep("statement.pdf", pdf);
    expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
    const text = drawnText(pdf);
    expect(text).toContain("KHATA STATEMENT");
    expect(text).toContain("Patil Kirana");
    expect(text).toContain("Mrs Sharma Rs.");
    expect(text).toContain("Payment RCPT/2627/00001");
    expect(text).toContain("settled Opening balance Rs. 2,350");
    expect(text).toContain("1,900.00");
    expect(text).toContain("Balance due on 19/12/2026");
    expect(text).toContain("Pay by UPI to patil@okaxis");
    expect(text).not.toContain("Bills in this period");
  });

  it("renders a period with no entries", async () => {
    const pdf = await renderStatementPdf({ ...sharma, rows: [], debit_paise: 0, credit_paise: 0, opening_paise: 1900_00, closing_paise: 1900_00 }, { ...shop, gstin: null, upi_id: null });
    expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
    expect(drawnText(pdf)).toContain("No entries in this period.");
  });

  it("shows an advance when the customer has paid more", async () => {
    const pdf = await renderStatementPdf(
      {
        ...sharma,
        rows: [row({ kind: "receipt", ref: "RCPT/2627/00009", credit_paise: 500_00, balance_paise: -500_00, modes: "cash" })],
        debit_paise: 0,
        credit_paise: 500_00,
        closing_paise: -500_00,
        balance_now_paise: -500_00,
      },
      shop,
    );
    const text = drawnText(pdf);
    expect(text).toContain("500.00 Adv");
    expect(text).toContain("Advance with us on 19/12/2026");
    expect(text).not.toContain("Pay by UPI");
  });

  it("adds the bills summary for an office account with a GSTIN, over several pages", async () => {
    const bills = Array.from({ length: 45 }, (_, i) =>
      row({ date: "2026-11-01", ref: `K/2627/${String(i + 1).padStart(5, "0")}`, debit_paise: 1890_00, balance_paise: 1890_00 * (i + 1), taxable_paise: 1800_00, tax_paise: 90_00 }),
    );
    const statement: Statement = {
      ...sharma,
      customer: { id: "c2", name: "Infotech Pvt Ltd", phone: null, gstin: "27AABCI1234K1Z5", address: "Hinjewadi, Pune" },
      from: "2026-11-01",
      to: "2026-11-30",
      rows: [...bills, row({ date: "2026-11-30", kind: "return", ref: "KCN/2627/00001", against: "K/2627/00010", credit_paise: 183_75, balance_paise: 1890_00 * 45 - 183_75, taxable_paise: -175_00, tax_paise: -8_75 })],
      debit_paise: 1890_00 * 45,
      credit_paise: 183_75,
      closing_paise: 1890_00 * 45 - 183_75,
      balance_now_paise: 1890_00 * 45 - 183_75,
    };
    const pdf = await renderStatementPdf(statement, shop);
    keep("statement-office.pdf", pdf);
    const text = drawnText(pdf);
    expect(text).toContain("Bills in this period");
    expect(text).toContain("45 (1 returns)");
    expect(text).toContain("80,825.00"); // taxable 45 × 1,800 - 175
    expect(text).toContain("4,041.25"); // GST 45 × 90 - 8.75
    expect(text).toContain("Page 2 of");
  });
});

describe("helpers", () => {
  it("adds up bills and returns", () => {
    expect(billsSummary(sharma.rows)).toEqual({ bills: 3, returns: 0, taxablePaise: 514_29, taxPaise: 25_71, totalPaise: 2550_00 });
  });

  it("makes a safe file name", () => {
    expect(statementPdfFilename("Mrs Sharma", "2026-12-01", "2026-12-19")).toBe("Khata-Mrs-Sharma-2026-12-01-to-2026-12-19.pdf");
    expect(statementPdfFilename("  /../ ", "2026-12-01", "2026-12-19")).toBe("Khata-..-2026-12-01-to-2026-12-19.pdf");
    expect(statementPdfFilename("शर्मा", "2026-12-01", "2026-12-19")).toBe("Khata-customer-2026-12-01-to-2026-12-19.pdf");
  });
});
