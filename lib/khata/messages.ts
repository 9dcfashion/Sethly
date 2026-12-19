/**
 * Words for the khata: one line per statement row (screen, PDF) and the
 * WhatsApp messages (receipt, statement, reminder) in English, Hindi and
 * Marathi. Pure functions, unit tested.
 */
import { formatDate } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { RECEIPT_MODE_LABELS, type ReceiptMode, type StatementRow } from "./types";

const MODE_WORDS: Record<string, string> = { ...RECEIPT_MODE_LABELS, credit: "Khata", advance: "Advance paid earlier", store_credit: "Store credit" };

/** "cash,upi" → "Cash + UPI". */
export function modeWords(modes: string | null | undefined): string {
  if (!modes) return "";
  return modes
    .split(",")
    .map((m) => MODE_WORDS[m.trim()] ?? m.trim())
    .filter(Boolean)
    .join(" + ");
}

/** "₹1,900" for whole rupees, "₹1,900.50" otherwise: messages read better without ".00". */
export function rupees(paise: number): string {
  const text = formatINR(paise);
  return text.endsWith(".00") ? text.slice(0, -3) : text;
}

export interface RowWords {
  title: string;
  detail: string | null;
}

/** What a statement row says, in plain words. */
export function describeRow(row: StatementRow): RowWords {
  switch (row.kind) {
    case "opening":
      return { title: "Opening balance", detail: row.note || "From the old khata" };
    case "debit":
      return { title: "Added to khata", detail: row.note };
    case "credit":
      return { title: "Taken off khata", detail: row.note };
    case "bill":
      return {
        title: `Bill ${row.ref ?? ""}`.trim(),
        detail: row.credit_paise > 0
          ? row.credit_paise >= row.debit_paise
            ? `Paid at the counter${row.modes ? ` (${modeWords(row.modes)})` : ""}`
            : `${rupees(row.credit_paise)} paid at the counter${row.modes ? ` (${modeWords(row.modes)})` : ""}, ${rupees(row.debit_paise - row.credit_paise)} on khata`
          : "On khata",
      };
    case "return":
      return {
        title: `Return ${row.ref ?? ""}`.trim(),
        detail: [
          row.against ? `On bill ${row.against}` : null,
          row.note,
          row.debit_paise > 0 ? `${rupees(row.debit_paise)} given back${row.modes ? ` (${modeWords(row.modes)})` : ""}` : null,
        ]
          .filter(Boolean)
          .join(" · ") || null,
      };
    case "store_credit":
      return {
        title: `Store credit ${row.ref ?? ""}`.trim(),
        detail: [row.against ? `From the return on bill ${row.against}` : null, row.note].filter(Boolean).join(" · ") || null,
      };
    case "store_credit_used":
      return {
        title: `Paid with store credit${row.against ? ` on bill ${row.against}` : ""}`,
        detail: row.ref,
      };
    case "bill_payment":
      return {
        title: `Paid on bill ${row.against ?? ""}`.trim(),
        detail: [modeWords(row.modes), row.ref].filter(Boolean).join(" · ") || null,
      };
    case "receipt": {
      const settled = (row.settles ?? []).map((s) => `${s.label} ${rupees(s.amount_paise)}`).join(", ");
      return {
        title: `Payment ${row.ref ?? ""}`.trim(),
        detail:
          [
            modeWords(row.modes),
            row.against ? `paid by ${row.against}` : null,
            settled ? `settled ${settled}` : null,
            row.note,
          ]
            .filter(Boolean)
            .join(" · ") || null,
      };
    }
    default:
      return { title: "Entry", detail: null };
  }
}

// ── WhatsApp messages ───────────────────────────────────────────────────────

export const MESSAGE_LANGUAGES = [
  { key: "en", label: "English" },
  { key: "hi", label: "हिन्दी" },
  { key: "mr", label: "मराठी" },
] as const;

export type MessageLanguage = (typeof MESSAGE_LANGUAGES)[number]["key"];

export function isMessageLanguage(value: unknown): value is MessageLanguage {
  return value === "en" || value === "hi" || value === "mr";
}

export interface ReceiptMessageInput {
  shop: string;
  customerName: string;
  receiptNumber: string;
  date: string;
  amountPaise: number;
  mode: ReceiptMode;
  /** What it settled: bill numbers / "Opening balance" with amounts. */
  settled: Array<{ label: string; amountPaise: number }>;
  balanceAfterPaise: number;
  link?: string | null;
}

function balanceLine(paise: number, lang: MessageLanguage): string {
  if (lang === "hi") return paise > 0 ? `अब बकाया: ${rupees(paise)}` : paise < 0 ? `आपका एडवांस: ${rupees(-paise)}` : "कोई बकाया नहीं";
  if (lang === "mr") return paise > 0 ? `आताची बाकी: ${rupees(paise)}` : paise < 0 ? `तुमचा ॲडव्हान्स: ${rupees(-paise)}` : "कोणतीही बाकी नाही";
  return paise > 0 ? `Balance now: ${rupees(paise)}` : paise < 0 ? `Advance with us: ${rupees(-paise)}` : "Nothing due now";
}

/** Sent after "Receive payment". */
export function receiptMessage(input: ReceiptMessageInput, lang: MessageLanguage = "en"): string {
  const settled = input.settled.map((s) => `${s.label} ${rupees(s.amountPaise)}`).join(", ");
  const mode = RECEIPT_MODE_LABELS[input.mode];
  const lines =
    lang === "hi"
      ? [
          `नमस्ते ${input.customerName} जी,`,
          `${input.shop} में आपका ${rupees(input.amountPaise)} (${mode}) का भुगतान मिल गया। धन्यवाद!`,
          `रसीद ${input.receiptNumber}, ${formatDate(input.date)}`,
          settled ? `इनमें लगा: ${settled}` : null,
          balanceLine(input.balanceAfterPaise, lang),
          input.link ? `पूरा खाता: ${input.link}` : null,
        ]
      : lang === "mr"
        ? [
            `नमस्कार ${input.customerName},`,
            `${input.shop} येथे तुमचे ${rupees(input.amountPaise)} (${mode}) मिळाले. धन्यवाद!`,
            `पावती ${input.receiptNumber}, ${formatDate(input.date)}`,
            settled ? `यात जमा: ${settled}` : null,
            balanceLine(input.balanceAfterPaise, lang),
            input.link ? `पूर्ण खाते: ${input.link}` : null,
          ]
        : [
            `Hello ${input.customerName},`,
            `${input.shop} received ${rupees(input.amountPaise)} by ${mode}. Thank you!`,
            `Receipt ${input.receiptNumber}, ${formatDate(input.date)}`,
            settled ? `Settled: ${settled}` : null,
            balanceLine(input.balanceAfterPaise, lang),
            input.link ? `Your khata: ${input.link}` : null,
          ];
  return lines.filter(Boolean).join("\n");
}

export interface StatementMessageInput {
  shop: string;
  customerName: string;
  from: string;
  to: string;
  openingPaise: number;
  closingPaise: number;
  link?: string | null;
}

/** Sent with "Share statement". */
export function statementMessage(input: StatementMessageInput, lang: MessageLanguage = "en"): string {
  const period = `${formatDate(input.from)} - ${formatDate(input.to)}`;
  const lines =
    lang === "hi"
      ? [
          `नमस्ते ${input.customerName} जी,`,
          `${input.shop} का खाता विवरण (${period})`,
          `पिछला बकाया: ${rupees(input.openingPaise)}`,
          balanceLine(input.closingPaise, lang),
          input.link ? `पूरा विवरण: ${input.link}` : null,
        ]
      : lang === "mr"
        ? [
            `नमस्कार ${input.customerName},`,
            `${input.shop} चा खाते उतारा (${period})`,
            `मागील बाकी: ${rupees(input.openingPaise)}`,
            balanceLine(input.closingPaise, lang),
            input.link ? `पूर्ण तपशील: ${input.link}` : null,
          ]
        : [
            `Hello ${input.customerName},`,
            `Your khata statement from ${input.shop} (${period})`,
            `Opening balance: ${rupees(input.openingPaise)}`,
            balanceLine(input.closingPaise, lang),
            input.link ? `Full statement: ${input.link}` : null,
          ];
  return lines.filter(Boolean).join("\n");
}

export interface ReminderMessageInput {
  shop: string;
  customerName: string;
  balancePaise: number;
  /** Date of the oldest unpaid bill, to say "since". */
  sinceDate?: string | null;
  upiId?: string | null;
  link?: string | null;
}

/** The one-tap reminder from "Who owes me". */
export function reminderMessage(input: ReminderMessageInput, lang: MessageLanguage = "en"): string {
  const amount = rupees(input.balancePaise);
  const lines =
    lang === "hi"
      ? [
          `नमस्ते ${input.customerName} जी,`,
          `${input.shop} में आपका ${amount} बकाया है${input.sinceDate ? ` (${formatDate(input.sinceDate)} से)` : ""}।`,
          input.upiId ? `UPI से भुगतान करें: ${input.upiId}` : null,
          input.link ? `खाता देखें और भुगतान करें: ${input.link}` : null,
          "धन्यवाद",
        ]
      : lang === "mr"
        ? [
            `नमस्कार ${input.customerName},`,
            `${input.shop} येथे तुमची ${amount} बाकी आहे${input.sinceDate ? ` (${formatDate(input.sinceDate)} पासून)` : ""}.`,
            input.upiId ? `UPI ने पैसे भरा: ${input.upiId}` : null,
            input.link ? `खाते पाहा आणि पैसे भरा: ${input.link}` : null,
            "धन्यवाद",
          ]
        : [
            `Hello ${input.customerName},`,
            `A friendly reminder: ${amount} is due on your khata at ${input.shop}${input.sinceDate ? ` (since ${formatDate(input.sinceDate)})` : ""}.`,
            input.upiId ? `Pay by UPI to ${input.upiId}` : null,
            input.link ? `See your khata and pay: ${input.link}` : null,
            "Thank you",
          ];
  return lines.filter(Boolean).join("\n");
}

/** The public statement page of a customer: `${origin}/k/${token}`. */
export function khataLink(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, "")}/k/${encodeURIComponent(token)}`;
}

/** The statement as CSV rows for Excel (the office accounts team): amounts in rupees, one row per entry. */
export function statementCsvRows(statement: {
  from: string;
  to: string;
  opening_paise: number;
  closing_paise: number;
  rows: StatementRow[];
}): { headers: string[]; rows: Array<Array<string | number | null>> } {
  const r = (paise: number | null | undefined) => (paise === null || paise === undefined ? null : Number((Number(paise) / 100).toFixed(2)));
  return {
    headers: ["Date", "Entry", "Details", "Owes more (+)", "Paid / less (-)", "Balance", "Taxable value", "GST"],
    rows: [
      [statement.from, "Opening balance", null, null, null, r(statement.opening_paise), null, null],
      ...statement.rows.map((row) => {
        const words = describeRow(row);
        return [
          row.date,
          words.title,
          words.detail,
          row.debit_paise ? r(row.debit_paise) : null,
          row.credit_paise ? r(row.credit_paise) : null,
          r(row.balance_paise),
          r(row.taxable_paise),
          r(row.tax_paise),
        ];
      }),
      [statement.to, "Closing balance", null, null, null, r(statement.closing_paise), null, null],
    ],
  };
}
