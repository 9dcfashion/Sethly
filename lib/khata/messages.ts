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

function withDispute(text: string | null, row: StatementRow): string | null {
  if (!row.dispute) return text;
  return [text, `${rupees(row.dispute.amount_paise)} disputed: ${row.dispute.reason}`].filter(Boolean).join(" · ");
}

/** What a statement row says, in plain words. */
export function describeRow(row: StatementRow): RowWords {
  switch (row.kind) {
    case "opening":
      return { title: "Opening balance", detail: withDispute(row.note || "From the old khata", row) };
    case "debit":
      return { title: "Added to khata", detail: withDispute(row.note, row) };
    case "credit":
      return { title: "Taken off khata", detail: row.note };
    case "bill": {
      // Paid only by an advance taken before (an NEFT weeks ago is not "at the counter").
      const fromAdvance = !!row.modes && row.modes.split(",").every((m) => m.trim() === "advance");
      const paidHow = fromAdvance ? "from the advance taken earlier" : `paid at the counter${row.modes ? ` (${modeWords(row.modes)})` : ""}`;
      const paidWords = row.credit_paise > 0
        ? row.credit_paise >= row.debit_paise
          ? fromAdvance ? "Paid from the advance taken earlier" : `Paid at the counter${row.modes ? ` (${modeWords(row.modes)})` : ""}`
          : `${rupees(row.credit_paise)} ${paidHow}, ${rupees(row.debit_paise - row.credit_paise)} on khata`
        : "On khata";
      return {
        title: `Bill ${row.ref ?? ""}`.trim(),
        detail: [
          paidWords,
          row.bought_by ? `bought by ${row.bought_by}` : null,
          row.moved ? "posted here by mistake, taken off below" : null,
          row.moved_from ? `replaces bill ${row.moved_from}` : null,
          row.dispute ? `${rupees(row.dispute.amount_paise)} disputed: ${row.dispute.reason}` : null,
        ]
          .filter(Boolean)
          .join(" · "),
      };
    }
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
      const cheque = row.cheque;
      return {
        title: `Payment ${row.ref ?? ""}`.trim(),
        detail:
          [
            modeWords(row.modes),
            cheque?.reference ? `cheque ${cheque.reference}` : null,
            cheque?.cleared_on && cheque.received_on && cheque.cleared_on !== cheque.received_on
              ? `received ${formatDate(cheque.received_on)}, cleared ${formatDate(cheque.cleared_on)}`
              : null,
            row.against ? `paid by ${row.against}` : null,
            settled ? `settled ${settled}` : null,
            row.note,
          ]
            .filter(Boolean)
            .join(" · ") || null,
      };
    }
    case "cheque_pending": {
      const amount = row.cheque?.amount_paise ?? row.pending_paise ?? 0;
      const back = row.cheque?.status === "bounced";
      return {
        // The day it came back has its own "returned unpaid" row: this one, on the day it was given, says so once.
        title: back ? `Cheque ${rupees(amount)} received` : `Cheque ${rupees(amount)} received, not cleared yet`,
        detail:
          [
            row.cheque?.reference ? `cheque ${row.cheque.reference}` : null,
            row.ref,
            back ? `never counted: it came back unpaid${row.cheque?.bounced_on ? ` on ${formatDate(row.cheque.bounced_on)}` : ""}` : "taken off the khata when it clears",
            row.against ? `given by ${row.against}` : null,
          ]
            .filter(Boolean)
            .join(" · ") || null,
      };
    }
    case "cheque_bounced": {
      const amount = row.cheque?.amount_paise ?? row.debit_paise;
      return {
        title: `Cheque ${rupees(amount)} returned unpaid`,
        detail:
          [
            row.cheque?.reference ? `cheque ${row.cheque.reference}` : null,
            row.cheque?.received_on ? `received ${formatDate(row.cheque.received_on)}` : null,
            row.debit_paise > 0 ? "the bills it had paid are due again" : null,
          ]
            .filter(Boolean)
            .join(" · ") || null,
      };
    }
    case "paid_for_member":
      return {
        title: `Paid for ${row.against ?? "a group member"}`,
        detail: [row.ref ? `bill ${row.ref}` : null, row.receipt ? `from payment ${row.receipt}` : null].filter(Boolean).join(" · ") || null,
      };
    case "paid_by_member":
      return {
        title: `Paid by ${row.against ?? "a group member"}`,
        detail: [row.note ? `for ${row.note}` : null, modeWords(row.modes), row.ref].filter(Boolean).join(" · ") || null,
      };
    case "bill_moved":
      return {
        title: `Bill ${row.ref ?? ""} taken off`.replace("  ", " "),
        detail: "It was posted to this khata by mistake",
      };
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
  /** A cheque kept "not cleared": thanks for it, nothing settled yet. */
  chequePending?: boolean;
}

function balanceLine(paise: number, lang: MessageLanguage): string {
  if (lang === "hi") return paise > 0 ? `अब बकाया: ${rupees(paise)}` : paise < 0 ? `आपका एडवांस: ${rupees(-paise)}` : "कोई बकाया नहीं";
  if (lang === "mr") return paise > 0 ? `आताची बाकी: ${rupees(paise)}` : paise < 0 ? `तुमचा ॲडव्हान्स: ${rupees(-paise)}` : "कोणतीही बाकी नाही";
  return paise > 0 ? `Balance now: ${rupees(paise)}` : paise < 0 ? `Advance with us: ${rupees(-paise)}` : "Nothing due now";
}

/** Sent after "Receive payment". */
export function receiptMessage(input: ReceiptMessageInput, lang: MessageLanguage = "en"): string {
  if (input.chequePending) return chequeReceivedMessage(input, lang);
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
  /** Lines worth saying in the message itself (statementHighlights): a returned cheque, a charge, who bought what. */
  highlights?: string[];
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
          ...(input.highlights ?? []),
          balanceLine(input.closingPaise, lang),
          input.link ? `पूरा विवरण: ${input.link}` : null,
        ]
      : lang === "mr"
        ? [
            `नमस्कार ${input.customerName},`,
            `${input.shop} चा खाते उतारा (${period})`,
            `मागील बाकी: ${rupees(input.openingPaise)}`,
            ...(input.highlights ?? []),
            balanceLine(input.closingPaise, lang),
            input.link ? `पूर्ण तपशील: ${input.link}` : null,
          ]
        : [
            `Hello ${input.customerName},`,
            `Your khata statement from ${input.shop} (${period})`,
            `Opening balance: ${rupees(input.openingPaise)}`,
            ...(input.highlights ?? []),
            balanceLine(input.closingPaise, lang),
            input.link ? `Full statement: ${input.link}` : null,
          ];
  return lines.filter(Boolean).join("\n");
}

export interface ReminderMessageInput {
  shop: string;
  customerName: string;
  /** What to ask for (the balance less anything disputed: remindablePaise). */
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

// ── Wave 2: cheques, statement highlights, an entry posted by mistake ───────

/** After a cheque is taken: thanks, and it counts when it clears. */
export function chequeReceivedMessage(input: ReceiptMessageInput, lang: MessageLanguage = "en"): string {
  const lines =
    lang === "hi"
      ? [
          `नमस्ते ${input.customerName} जी,`,
          `${input.shop} में आपका ${rupees(input.amountPaise)} का चेक मिल गया। धन्यवाद!`,
          `रसीद ${input.receiptNumber}, ${formatDate(input.date)}`,
          "चेक क्लियर होने पर यह आपके खाते में जमा होगा।",
          input.link ? `पूरा खाता: ${input.link}` : null,
        ]
      : lang === "mr"
        ? [
            `नमस्कार ${input.customerName},`,
            `${input.shop} येथे तुमचा ${rupees(input.amountPaise)} चा चेक मिळाला. धन्यवाद!`,
            `पावती ${input.receiptNumber}, ${formatDate(input.date)}`,
            "चेक क्लिअर झाल्यावर खात्यात जमा होईल.",
            input.link ? `पूर्ण खाते: ${input.link}` : null,
          ]
        : [
            `Hello ${input.customerName},`,
            `${input.shop} received your cheque of ${rupees(input.amountPaise)}. Thank you!`,
            `Receipt ${input.receiptNumber}, ${formatDate(input.date)}`,
            "It is taken off your khata when it clears.",
            input.link ? `Your khata: ${input.link}` : null,
          ];
  return lines.filter(Boolean).join("\n");
}

/**
 * The few things a customer must see in the WhatsApp text itself, not only
 * behind the link: a cheque returned or waiting, charges, bills taken off as
 * posted by mistake, and who on the account bought how much.
 */
export function statementHighlights(rows: readonly StatementRow[], lang: MessageLanguage = "en"): string[] {
  const out: string[] = [];
  for (const row of rows) {
    if (row.kind === "cheque_bounced") {
      const amount = rupees(row.cheque?.amount_paise ?? row.debit_paise);
      out.push(
        lang === "hi"
          ? `चेक ${amount} बिना भुगतान लौटा (${formatDate(row.date)})`
          : lang === "mr"
            ? `चेक ${amount} न वटता परत आला (${formatDate(row.date)})`
            : `Cheque ${amount} returned unpaid on ${formatDate(row.date)}`,
      );
    } else if (row.kind === "cheque_pending" && (row.pending_paise ?? 0) > 0) {
      const amount = rupees(row.pending_paise ?? 0);
      out.push(
        lang === "hi"
          ? `चेक ${amount} अभी क्लियर नहीं हुआ (बकाया में नहीं घटाया)`
          : lang === "mr"
            ? `चेक ${amount} अजून क्लिअर नाही (बाकीतून वजा नाही)`
            : `Cheque ${amount} not cleared yet (not taken off the balance)`,
      );
    } else if (row.kind === "debit" && row.note && /bounce charge/i.test(row.note)) {
      out.push(lang === "hi" ? `चेक बाउंस शुल्क ${rupees(row.debit_paise)}` : lang === "mr" ? `चेक बाउन्स शुल्क ${rupees(row.debit_paise)}` : `Cheque bounce charge ${rupees(row.debit_paise)}`);
    } else if (row.kind === "bill_moved") {
      const amount = rupees(row.credit_paise);
      out.push(
        lang === "hi"
          ? `बिल ${row.ref ?? ""} (${amount}) गलती से आपके खाते में लिखा गया था, हटा दिया गया`
          : lang === "mr"
            ? `बिल ${row.ref ?? ""} (${amount}) चुकून तुमच्या खात्यात लिहिले होते, काढले`
            : `Bill ${row.ref ?? ""} (${amount}) was posted to your khata by mistake and has been removed`,
      );
    }
  }
  const buyers = new Map<string, number>();
  for (const row of rows) {
    if (row.kind === "bill" && row.bought_by && !row.moved) buyers.set(row.bought_by, (buyers.get(row.bought_by) ?? 0) + row.debit_paise - row.credit_paise);
  }
  if (buyers.size > 1 || (buyers.size === 1 && rows.some((r) => r.kind === "bill" && !r.bought_by))) {
    const list = [...buyers.entries()].map(([name, paise]) => `${name} ${rupees(paise)}`).join(", ");
    out.push(lang === "hi" ? `किसने लिया: ${list}` : lang === "mr" ? `कोणी घेतले: ${list}` : `Bought by: ${list}`);
  }
  return out;
}

export interface BillMovedMessageInput {
  shop: string;
  customerName: string;
  invoiceNumber: string;
  invoiceDate: string;
  /** What the bill had put on the khata. */
  amountPaise: number;
  balancePaise: number;
  link?: string | null;
}

/** "Corrected statement" for the customer a bill was posted to by mistake. */
export function billMovedMessage(input: BillMovedMessageInput, lang: MessageLanguage = "en"): string {
  const amount = rupees(input.amountPaise);
  const date = formatDate(input.invoiceDate);
  const lines =
    lang === "hi"
      ? [
          `नमस्ते ${input.customerName} जी,`,
          `${input.shop}: ${date} की ${amount} की एंट्री (बिल ${input.invoiceNumber}) गलती से आपके खाते में लिखी गई थी। इसे हटा दिया गया है। असुविधा के लिए खेद है।`,
          balanceLine(input.balancePaise, lang),
          input.link ? `सही खाता: ${input.link}` : null,
        ]
      : lang === "mr"
        ? [
            `नमस्कार ${input.customerName},`,
            `${input.shop}: ${date} ची ${amount} ची नोंद (बिल ${input.invoiceNumber}) चुकून तुमच्या खात्यात लिहिली होती. ती काढली आहे. गैरसोयीबद्दल क्षमस्व.`,
            balanceLine(input.balancePaise, lang),
            input.link ? `बरोबर खाते: ${input.link}` : null,
          ]
        : [
            `Hello ${input.customerName},`,
            `${input.shop}: the ${amount} entry of ${date} (bill ${input.invoiceNumber}) was posted to your khata by mistake and has been removed. Sorry for the trouble.`,
            balanceLine(input.balancePaise, lang),
            input.link ? `Corrected khata: ${input.link}` : null,
          ];
  return lines.filter(Boolean).join("\n");
}
