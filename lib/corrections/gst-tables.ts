import type { ReportColumn } from "@/lib/reports/format";
import type { GstTable } from "@/lib/gst-return/tables";
import { AMENDMENT_LABELS } from "./gst";

/**
 * GSTR-1 Tables 9A and 10 for the pack's page, CSV and Excel (sheets "b2ba" and "b2csa",
 * as in the offline tool's template). Rows come from gstr1.amendments (lib/corrections/gst).
 */

const money = (key: string, header: string, total = true): ReportColumn => ({ key, header, type: "money", total });
const TAX_COLUMNS: ReportColumn[] = [
  money("taxable_paise", "Taxable value"),
  money("igst_paise", "IGST"),
  money("cgst_paise", "CGST"),
  money("sgst_paise", "SGST"),
  money("cess_paise", "Cess"),
];

function taxCells(t: { taxablePaise: number; igstPaise: number; cgstPaise: number; sgstPaise: number; cessPaise: number }) {
  return { taxable_paise: t.taxablePaise, igst_paise: t.igstPaise, cgst_paise: t.cgstPaise, sgst_paise: t.sgstPaise, cess_paise: t.cessPaise };
}

export const AMENDMENT_TABLES: readonly GstTable[] = [
  {
    key: "b2ba",
    table: "9A",
    title: "Amended B2B invoices",
    description: "Bills of filed months corrected this month: buyer GSTIN, B2C made B2B, place of supply. Same number and date as the original.",
    sheet: "b2ba",
    columns: [
      { key: "original_ctin", header: "Original GSTIN", type: "text" },
      { key: "original_number", header: "Original invoice no.", type: "text" },
      { key: "original_date", header: "Original invoice date", type: "date" },
      { key: "ctin", header: "Revised GSTIN of buyer", type: "text" },
      { key: "receiver", header: "Buyer name", type: "text" },
      { key: "what", header: "Correction", type: "text" },
      money("value_paise", "Invoice value", false),
      { key: "pos", header: "Place of supply", type: "state" },
      { key: "rate", header: "Rate %", type: "number" },
      ...TAX_COLUMNS,
    ],
    rows: (g) =>
      (g.amendments?.b2ba ?? []).flatMap((i) =>
        i.rates.map((r) => ({
          original_ctin: i.originalCtin ?? "B2C",
          original_number: i.originalNumber,
          original_date: i.originalDate,
          ctin: i.ctin,
          receiver: i.receiverName,
          what: AMENDMENT_LABELS[i.kind],
          value_paise: i.valuePaise,
          pos: i.pos,
          rate: r.rate,
          ...taxCells(r),
        })),
      ),
  },
  {
    key: "b2csa",
    table: "10",
    title: "Amended B2C small totals",
    description: "Revised B2C totals of a filed month after a B2C bill was reported as B2B (Table 9A).",
    sheet: "b2csa",
    columns: [
      { key: "omon", header: "Original month", type: "text" },
      { key: "pos", header: "Place of supply", type: "state" },
      { key: "supply", header: "Supply", type: "text" },
      { key: "rate", header: "Rate %", type: "number" },
      money("moved_paise", "Moved to B2B", false),
      ...TAX_COLUMNS,
    ],
    rows: (g) =>
      (g.amendments?.b2csa ?? []).map((r) => ({
        omon: `${r.omon.slice(0, 2)}/${r.omon.slice(2)}`,
        pos: r.pos,
        supply: r.interState ? "Inter-state" : "Intra-state",
        rate: r.rate,
        moved_paise: r.movedPaise,
        ...taxCells(r),
      })),
  },
];
