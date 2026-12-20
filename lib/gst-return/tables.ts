import { AMENDMENT_TABLES } from "@/lib/corrections/gst-tables";
import { stateLabel } from "@/lib/gst/states";
import { buildCsv, buildTableRows, computeTotals, formatTotalsRow, formatValue, hasTotals, isNumericColumn, type ReportColumn, type ReportRow } from "@/lib/reports/format";
import { taxTotal, type Gstr1, type RateLine } from "./gstr1";
import type { Gstr3b } from "./gstr3b";
import type { ColumnKind, SheetData } from "./xlsx";

/**
 * Every table of the pack, defined once. The page, the CSV per table and the
 * Excel workbook are all built from these columns, so they always agree.
 * Sheet names follow the GST offline tool's Excel template (b2b, b2cl, b2cs …).
 */
export interface GstTable {
  key: string;
  /** "4A", "7", "12" … */
  table: string;
  title: string;
  description: string;
  /** Sheet name in the Excel workbook. */
  sheet: string;
  columns: readonly ReportColumn[];
  rows: (g: Gstr1, b: Gstr3b) => ReportRow[];
}

const money = (key: string, header: string, total = true): ReportColumn => ({ key, header, type: "money", total });
const TAX_COLUMNS: ReportColumn[] = [
  money("taxable_paise", "Taxable value"),
  money("igst_paise", "IGST"),
  money("cgst_paise", "CGST"),
  money("sgst_paise", "SGST"),
  money("cess_paise", "Cess"),
];

function taxCells(t: { taxablePaise: number; igstPaise: number; cgstPaise: number; sgstPaise: number; cessPaise: number }) {
  return {
    taxable_paise: t.taxablePaise,
    igst_paise: t.igstPaise,
    cgst_paise: t.cgstPaise,
    sgst_paise: t.sgstPaise,
    cess_paise: t.cessPaise,
  };
}

function rateRows<T>(items: readonly T[], rates: (item: T) => RateLine[], base: (item: T) => ReportRow): ReportRow[] {
  return items.flatMap((item) => rates(item).map((r) => ({ ...base(item), rate: r.rate, ...taxCells(r) })));
}

const posLabel = (pos: string) => stateLabel(pos) || pos;

export const GST_TABLES: readonly GstTable[] = [
  {
    key: "b2b",
    table: "4A",
    title: "B2B invoices",
    description: "Bills to buyers with a GSTIN, one row per GST rate.",
    sheet: "b2b",
    columns: [
      { key: "ctin", header: "GSTIN of buyer", type: "text" },
      { key: "receiver", header: "Buyer name", type: "text" },
      { key: "number", header: "Invoice no.", type: "text" },
      { key: "date", header: "Invoice date", type: "date" },
      money("value_paise", "Invoice value", false),
      { key: "pos", header: "Place of supply", type: "state" },
      { key: "reverse_charge", header: "Reverse charge", type: "boolean" },
      { key: "rate", header: "Rate %", type: "number" },
      ...TAX_COLUMNS,
    ],
    rows: (g) =>
      rateRows(
        g.b2b,
        (i) => i.rates,
        (i) => ({ ctin: i.ctin, receiver: i.receiverName, number: i.number, date: i.date, value_paise: i.valuePaise, pos: i.pos, reverse_charge: i.reverseCharge }),
      ),
  },
  {
    key: "b2cl",
    table: "5",
    title: "B2C large invoices",
    description: "Bills to unregistered buyers in another state above ₹1,00,000.",
    sheet: "b2cl",
    columns: [
      { key: "number", header: "Invoice no.", type: "text" },
      { key: "date", header: "Invoice date", type: "date" },
      money("value_paise", "Invoice value", false),
      { key: "pos", header: "Place of supply", type: "state" },
      { key: "rate", header: "Rate %", type: "number" },
      money("taxable_paise", "Taxable value"),
      money("igst_paise", "IGST"),
      money("cess_paise", "Cess"),
    ],
    rows: (g) => rateRows(g.b2cl, (i) => i.rates, (i) => ({ number: i.number, date: i.date, value_paise: i.valuePaise, pos: i.pos })),
  },
  {
    key: "b2cs",
    table: "7",
    title: "B2C small (other B2C sales)",
    description: "All other sales to unregistered buyers, by state and rate, after returns.",
    sheet: "b2cs",
    columns: [
      { key: "type", header: "Type", type: "text" },
      { key: "pos", header: "Place of supply", type: "state" },
      { key: "supply", header: "Supply", type: "text" },
      { key: "rate", header: "Rate %", type: "number" },
      ...TAX_COLUMNS,
    ],
    rows: (g) => g.b2cs.map((r) => ({ type: "OE", pos: r.pos, supply: r.interState ? "Inter-state" : "Intra-state", rate: r.rate, ...taxCells(r) })),
  },
  {
    key: "nil",
    table: "8",
    title: "Nil rated, exempted and non-GST",
    description: "Sales at 0 % (bread, milk, loose grain …), after returns.",
    sheet: "exemp",
    columns: [
      { key: "label", header: "Description", type: "text" },
      money("nil_paise", "Nil rated"),
      money("exempt_paise", "Exempted"),
      money("non_gst_paise", "Non-GST"),
    ],
    rows: (g) => g.nil.map((r) => ({ label: r.label, nil_paise: r.nilPaise, exempt_paise: r.exemptPaise, non_gst_paise: r.nonGstPaise })),
  },
  {
    key: "cdnr",
    table: "9B",
    title: "Credit notes to registered buyers",
    description: "Returns from buyers with a GSTIN.",
    sheet: "cdnr",
    columns: [
      { key: "ctin", header: "GSTIN of buyer", type: "text" },
      { key: "receiver", header: "Buyer name", type: "text" },
      { key: "number", header: "Note no.", type: "text" },
      { key: "date", header: "Note date", type: "date" },
      { key: "note_type", header: "Note type", type: "text" },
      { key: "invoice_number", header: "Against bill", type: "text" },
      { key: "invoice_date", header: "Bill date", type: "date" },
      { key: "pos", header: "Place of supply", type: "state" },
      money("value_paise", "Note value", false),
      { key: "rate", header: "Rate %", type: "number" },
      ...TAX_COLUMNS,
      { key: "reason", header: "Reason", type: "text" },
    ],
    rows: (g) =>
      rateRows(
        g.cdnr,
        (n) => n.rates,
        (n) => ({
          ctin: n.ctin,
          receiver: n.receiverName,
          number: n.number,
          date: n.date,
          note_type: "Credit note",
          invoice_number: n.invoiceNumber,
          invoice_date: n.invoiceDate,
          pos: n.pos,
          value_paise: n.valuePaise,
          reason: n.reason,
        }),
      ),
  },
  {
    key: "cdnur",
    table: "9B",
    title: "Credit notes on B2C large bills",
    description: "Returns against bills reported in Table 5.",
    sheet: "cdnur",
    columns: [
      { key: "ur_type", header: "Type", type: "text" },
      { key: "number", header: "Note no.", type: "text" },
      { key: "date", header: "Note date", type: "date" },
      { key: "invoice_number", header: "Against bill", type: "text" },
      { key: "pos", header: "Place of supply", type: "state" },
      money("value_paise", "Note value", false),
      { key: "rate", header: "Rate %", type: "number" },
      money("taxable_paise", "Taxable value"),
      money("igst_paise", "IGST"),
      money("cess_paise", "Cess"),
    ],
    rows: (g) =>
      rateRows(
        g.cdnur,
        (n) => n.rates,
        (n) => ({ ur_type: "B2CL", number: n.number, date: n.date, invoice_number: n.invoiceNumber, pos: n.pos, value_paise: n.valuePaise }),
      ),
  },
  // Tables 9A and 10: corrections of filed months (lib/corrections/gst-tables).
  ...AMENDMENT_TABLES,
  {
    key: "at",
    table: "11A",
    title: "Advances received",
    description: "Advances for services with no bill yet (bookings, catering).",
    sheet: "at",
    columns: [
      { key: "pos", header: "Place of supply", type: "state" },
      { key: "rate", header: "Rate %", type: "number" },
      money("taxable_paise", "Advance (before tax)"),
      money("igst_paise", "IGST"),
      money("cgst_paise", "CGST"),
      money("sgst_paise", "SGST"),
      money("cess_paise", "Cess"),
    ],
    rows: (g) => g.advancesReceived.flatMap((a) => a.rates.map((r) => ({ pos: a.pos, rate: r.rate, ...taxCells(r) }))),
  },
  {
    key: "atadj",
    table: "11B",
    title: "Advances adjusted",
    description: "Earlier advances set off against this month's bills.",
    sheet: "atadj",
    columns: [
      { key: "pos", header: "Place of supply", type: "state" },
      { key: "rate", header: "Rate %", type: "number" },
      money("taxable_paise", "Advance adjusted (before tax)"),
      money("igst_paise", "IGST"),
      money("cgst_paise", "CGST"),
      money("sgst_paise", "SGST"),
      money("cess_paise", "Cess"),
    ],
    rows: (g) => g.advancesAdjusted.flatMap((a) => a.rates.map((r) => ({ pos: a.pos, rate: r.rate, ...taxCells(r) }))),
  },
  ...(["b2b", "b2c"] as const).map(
    (section): GstTable => ({
      key: `hsn_${section}`,
      table: "12",
      title: section === "b2b" ? "HSN summary: B2B" : "HSN summary: B2C",
      description: section === "b2b" ? "Goods and services sold to registered buyers, by HSN/SAC and rate." : "Goods and services sold to everyone else, by HSN/SAC and rate.",
      sheet: section === "b2b" ? "hsn(b2b)" : "hsn(b2c)",
      columns: [
        { key: "num", header: "No.", type: "number" },
        { key: "hsn", header: "HSN / SAC", type: "text" },
        { key: "description", header: "Description", type: "text" },
        { key: "uqc", header: "UQC", type: "text" },
        { key: "quantity", header: "Total quantity", type: "qty" },
        money("value_paise", "Total value"),
        { key: "rate", header: "Rate %", type: "number" },
        ...TAX_COLUMNS,
      ],
      rows: (g) =>
        (section === "b2b" ? g.hsnB2b : g.hsnB2c).map((h) => ({
          num: h.num,
          hsn: h.hsn,
          description: h.description,
          uqc: h.uqc,
          quantity: h.quantity,
          value_paise: h.valuePaise,
          rate: h.rate,
          ...taxCells(h),
        })),
    }),
  ),
  {
    key: "docs",
    table: "13",
    title: "Documents issued",
    description: "Number ranges of bills and credit notes; cancelled bills keep their numbers.",
    sheet: "docs",
    columns: [
      { key: "doc_type", header: "Nature of document", type: "text" },
      { key: "series", header: "Series", type: "text" },
      { key: "from", header: "Sr. no. from", type: "text" },
      { key: "to", header: "Sr. no. to", type: "text" },
      { key: "total", header: "Total number", type: "number", total: true },
      { key: "cancelled", header: "Cancelled", type: "number", total: true },
      { key: "net", header: "Net issued", type: "number", total: true },
    ],
    rows: (g) => g.docs.map((d) => ({ doc_type: d.docType, series: d.series, from: d.from, to: d.to, total: d.total, cancelled: d.cancelled, net: d.netIssued })),
  },
  {
    key: "eco",
    table: "14",
    title: "Sales through e-commerce operators",
    description:
      "14(a): your sales through Amazon, Flipkart, ONDC and other operators that collect TCS (section 52), with their GST (also in the tables above). 14(b): food sold through Swiggy, Zomato and other apps that pay the GST on it (section 9(5)). By the operator's GSTIN.",
    sheet: "eco",
    columns: [
      { key: "nature", header: "Nature of supply", type: "text" },
      { key: "etin", header: "GSTIN of operator", type: "text" },
      money("value_paise", "Net value of supplies"),
      money("igst_paise", "IGST"),
      money("cgst_paise", "CGST"),
      money("sgst_paise", "SGST"),
      money("cess_paise", "Cess"),
    ],
    rows: (g) => [
      ...(g.ecoTcs ?? []).map((e) => ({ nature: "14(a) TCS u/s 52", etin: e.etin, value_paise: e.valuePaise, ...taxCells(e) })),
      ...g.eco.map((e) => ({ nature: "14(b) Tax paid by operator u/s 9(5)", etin: e.etin, value_paise: e.valuePaise, ...taxCells(e) })),
    ],
  },
  {
    key: "gstr3b",
    table: "3B",
    title: "GSTR-3B summary",
    description: "Tables 3.1, 3.1.1, 3.2, 4 and 5, from the same bills and purchase bills.",
    sheet: "GSTR-3B",
    columns: [
      { key: "section", header: "Table", type: "text" },
      { key: "label", header: "Nature of supplies", type: "text" },
      { key: "pos", header: "Place of supply", type: "text" },
      money("taxable_paise", "Taxable value", false),
      money("igst_paise", "IGST", false),
      money("cgst_paise", "CGST", false),
      money("sgst_paise", "SGST", false),
      money("cess_paise", "Cess", false),
      { key: "note", header: "Note", type: "text" },
    ],
    rows: (_g, b) => [
      ...b.outward.map((r) => ({ section: "3.1", label: r.label, ...taxCells(r), note: r.note })),
      ...b.eco.map((r) => ({ section: "3.1.1", label: r.label, ...taxCells(r), note: r.note })),
      ...b.interStateUnregistered.map((r) => ({
        section: "3.2",
        label: "Supplies made to unregistered persons",
        pos: posLabel(r.pos),
        taxable_paise: r.taxablePaise,
        igst_paise: r.igstPaise,
      })),
      ...(b.itc.hidden
        ? [{ section: "4", label: "Your role cannot see purchases, so ITC is not shown." }]
        : [
            ...b.itc.available.map((r) => ({ section: "4(A)", label: r.label, ...taxCells(r), taxable_paise: null, note: r.note })),
            ...b.itc.reversed.map((r) => ({ section: "4(B)", label: r.label, ...taxCells(r), taxable_paise: null, note: r.note })),
            { section: "4(C)", label: "Net ITC available (A) - (B)", ...taxCells(b.itc.net), taxable_paise: null },
            ...b.itc.ineligible.map((r) => ({ section: "4(D)", label: r.label, ...taxCells(r), taxable_paise: null })),
            { section: "5", label: "Inward supplies with no GST, inter-state (composition, nil, exempt, unregistered)", taxable_paise: b.inwardNoTax.interPaise },
            { section: "5", label: "Inward supplies with no GST, intra-state (composition, nil, exempt, unregistered)", taxable_paise: b.inwardNoTax.intraPaise },
          ]),
      { section: "Rule 42", label: "Turnover: restaurant service (SAC 9963, 5 % without ITC)", taxable_paise: b.turnover.restaurantPaise },
      { section: "Rule 42", label: "Turnover: goods and other services", taxable_paise: b.turnover.goodsAndOtherPaise },
    ],
  },
];

export function getGstTable(key: string): GstTable | undefined {
  return GST_TABLES.find((t) => t.key === key);
}

/** Table, formatted for the page: header cells, rows and a totals row. */
export function tableView(t: GstTable, g: Gstr1, b: Gstr3b) {
  const rows = t.rows(g, b);
  return {
    columns: t.columns.map((c) => ({ header: c.header, numeric: isNumericColumn(c) })),
    rows: buildTableRows(t.columns, rows),
    totals: hasTotals(t.columns) && rows.length > 1 ? formatTotalsRow(t.columns, computeTotals(t.columns, rows)) : null,
    count: rows.length,
  };
}

export function tableCsv(t: GstTable, g: Gstr1, b: Gstr3b) {
  return buildCsv(t.columns, t.rows(g, b));
}

/** A table as an Excel sheet: money as rupee numbers, quantities as numbers, the rest as printed. */
export function tableSheet(t: GstTable, g: Gstr1, b: Gstr3b): SheetData {
  const kinds: ColumnKind[] = t.columns.map((c) => (c.type === "money" ? "money" : c.type === "qty" || c.type === "number" ? "number" : "text"));
  const rows = t.rows(g, b).map((row) =>
    t.columns.map((c) => {
      const v = row[c.key];
      if (v === null || v === undefined || v === "") return null;
      if (c.type === "money") return Number(v) / 100;
      if (c.type === "qty" || c.type === "number") return Number(v);
      return formatValue(c, v);
    }),
  );
  return { name: t.sheet, headers: t.columns.map((c) => (c.type === "money" ? `${c.header} (Rs)` : c.header)), rows, kinds };
}

/** The page's headline numbers for the month. */
export function headline(g: Gstr1, b: Gstr3b) {
  const a = b.outward[0];
  return {
    taxablePaise: a.taxablePaise,
    taxPaise: taxTotal(a),
    nilPaise: b.outward.find((r) => r.key === "3.1c")?.taxablePaise ?? 0,
    b2bCount: g.b2b.length,
    creditNoteCount: g.cdnr.length + g.cdnur.length,
  };
}
