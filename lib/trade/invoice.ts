/**
 * What a bill prints for specialist trades, applied to the invoice view that every
 * renderer (A4, thermal slip, public page, PDF) draws:
 *   - the serial (IMEI) of each piece under its line, with the piece it replaced after a swap;
 *   - a kit's contents and why it is taxed at its rate (mixed supply);
 *   - a second-hand bill under the margin scheme: the purchase-value and margin lines print
 *     as one line and no tax is shown (Rule 32(5)), with the declaration.
 * Pure: the data comes from invoice_trade_extras() (lib/invoices/load.ts).
 */
import type { InvoiceView } from "@/lib/invoices/view";
import { kitTaxNote } from "./notes";

export interface InvoiceTradeExtras {
  serials: Array<{ item_id: string; serial: string; state: string; serial_id: string; replaced: string | null }>;
  margin: Array<{ cost_item_id: string; margin_item_id: string | null }>;
  kits: Array<{ item_id: string; highest_rate: number | string; highest_name: string; parts: string[] }>;
}

export const MARGIN_SCHEME_DECLARATION =
  "Second-hand goods sold under the margin scheme (Rule 32(5), CGST Rules): GST is paid on the margin and is not shown separately. Input tax credit cannot be claimed on this bill.";

export function hasTradeExtras(extras: InvoiceTradeExtras | null | undefined): extras is InvoiceTradeExtras {
  return !!extras && (extras.serials.length > 0 || extras.margin.length > 0 || extras.kits.length > 0);
}

/** Serial notes per bill line: "S/N: TV55-A1002 (replaced TV55-A1001)". */
export function serialNotesByItem(extras: InvoiceTradeExtras): Map<string, string> {
  const byItem = new Map<string, string[]>();
  for (const s of extras.serials) {
    const text = s.replaced ? `${s.serial} (replaced ${s.replaced})` : s.serial;
    byItem.set(s.item_id, [...(byItem.get(s.item_id) ?? []), text]);
  }
  return new Map([...byItem].map(([id, list]) => [id, `S/N: ${list.join(", ")}`]));
}

export function applyTradeExtras<V extends InvoiceView>(
  view: V,
  bundle: { items: Array<{ id: string; line_no: number }>; trade?: InvoiceTradeExtras | null },
): V {
  const extras = bundle.trade;
  if (!hasTradeExtras(extras)) return view;
  const lineOf = new Map(bundle.items.map((i) => [i.id, i.line_no]));
  const notes = serialNotesByItem(extras);
  const kits = new Map(extras.kits.map((k) => [k.item_id, k]));
  const marginByCost = new Map(extras.margin.map((m) => [lineOf.get(m.cost_item_id), m.margin_item_id ? lineOf.get(m.margin_item_id) : undefined]));
  const marginLineNos = new Set([...marginByCost.values()].filter((n): n is number => n !== undefined));
  const noteByLine = new Map<number, string[]>();
  for (const [itemId, note] of notes) {
    const n = lineOf.get(itemId);
    if (n !== undefined) noteByLine.set(n, [...(noteByLine.get(n) ?? []), note]);
  }
  for (const [itemId, k] of kits) {
    const n = lineOf.get(itemId);
    if (n === undefined) continue;
    const parts = k.parts.length ? `Contains ${k.parts.join(", ")}. ` : "";
    noteByLine.set(n, [...(noteByLine.get(n) ?? []), `${parts}${kitTaxNote(Number(k.highest_rate), k.highest_name)}`]);
  }

  const allMargin = extras.margin.length > 0 && view.lines.every((l) => marginByCost.has(l.lineNo) || marginLineNos.has(l.lineNo));
  const byNo = new Map(view.lines.map((l) => [l.lineNo, l]));
  const lines = view.lines
    .filter((l) => !marginLineNos.has(l.lineNo))
    .map((line) => {
      let next = line;
      if (marginByCost.has(line.lineNo)) {
        const marginNo = marginByCost.get(line.lineNo);
        const margin = marginNo !== undefined ? byNo.get(marginNo) : undefined;
        const total = line.totalPaise + (margin?.totalPaise ?? 0);
        next = {
          ...line,
          description: line.description.replace(/ \(second-hand, margin scheme\)$/, "") + " (second-hand, margin scheme)",
          unitPricePaise: total,
          ratePaise: total,
          discountPaise: 0,
          preTaxDiscountPaise: 0,
          taxablePaise: total,
          gstRate: "",
          cessRate: "",
          cgstPaise: 0,
          sgstPaise: 0,
          igstPaise: 0,
          cessPaise: 0,
          totalPaise: total,
        };
      }
      const extra = noteByLine.get(line.lineNo);
      return extra ? { ...next, description: `${next.description} · ${extra.join(" · ")}` } : next;
    });

  if (!allMargin) return { ...view, lines };
  const total = view.totals.totalPaise;
  return {
    ...view,
    lines,
    showTax: false,
    showCess: false,
    taxSummary: [],
    taxAmountInWords: null,
    totals: {
      ...view.totals,
      taxablePaise: total - view.totals.roundOffPaise,
      cgstPaise: 0,
      sgstPaise: 0,
      igstPaise: 0,
      cessPaise: 0,
      taxPaise: 0,
    },
    declaration: view.declaration ? `${view.declaration} ${MARGIN_SCHEME_DECLARATION}` : MARGIN_SCHEME_DECLARATION,
  };
}

/** Reads the jsonb from invoice_trade_extras() defensively (null when it is missing or empty). */
export function parseTradeExtras(raw: unknown): InvoiceTradeExtras | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Partial<InvoiceTradeExtras>;
  const extras: InvoiceTradeExtras = {
    serials: Array.isArray(r.serials) ? r.serials : [],
    margin: Array.isArray(r.margin) ? r.margin : [],
    kits: Array.isArray(r.kits) ? r.kits : [],
  };
  return hasTradeExtras(extras) ? extras : null;
}
