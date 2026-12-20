/**
 * GSTR-1 table 14 and the 9(5) edge (gst_eco_details, migration 20261221080100).
 * Pure: it adjusts the month's pack (gst_return_data) before the tables are built.
 *
 * - Table 14(a): supplies through an e-commerce operator that collects TCS u/s 52
 *   (a shop's marketplace orders), by the operator's GSTIN, with their tax. They stay
 *   in B2B / B2CL / B2CS as well: table 14 is extra detail, not a second supply.
 * - A bill with food on which the app pays the GST u/s 9(5) is only partly the shop's
 *   own supply. Its invoice value in B2B / B2CL is the shop's part (the total less the
 *   app's part), and the ₹1,00,000 B2CL limit is checked on that part: an inter-state
 *   B2C bill whose own part is ₹1,00,000 or less is B2C small (its credit notes follow).
 */
import type { BigInvoice, EcoTcsRow, GstReturnData, NoteRow, SmallRow } from "./types";

export interface EcoDetails {
  tcs: EcoTcsRow[];
  /** Per bill of the month with 9(5) food: the value of that food (no GST on it). */
  operator_parts: Array<{ invoice_id: string; operator_paise: number }>;
}

const n = (v: unknown): number => {
  const x = Number(v ?? 0);
  return Number.isFinite(x) ? x : 0;
};

/** The B2CS row a moved bill's rate joins (or a new one). */
function addToSmall(small: SmallRow[], inv: BigInvoice): SmallRow[] {
  const out = small.map((r) => ({ ...r }));
  for (const rate of inv.rates) {
    const key = (r: SmallRow) => r.place_of_supply_state === inv.place_of_supply_state && r.is_inter_state === inv.is_inter_state && n(r.gst_rate) === n(rate.gst_rate);
    const row = out.find(key);
    if (row) {
      row.taxable_paise = n(row.taxable_paise) + n(rate.taxable_paise);
      row.igst_paise = n(row.igst_paise) + n(rate.igst_paise);
      row.cgst_paise = n(row.cgst_paise) + n(rate.cgst_paise);
      row.sgst_paise = n(row.sgst_paise) + n(rate.sgst_paise);
      row.cess_paise = n(row.cess_paise) + n(rate.cess_paise);
      row.invoice_count = n(row.invoice_count) + 1;
    } else {
      out.push({
        place_of_supply_state: inv.place_of_supply_state,
        is_inter_state: inv.is_inter_state,
        gst_rate: rate.gst_rate,
        taxable_paise: n(rate.taxable_paise),
        igst_paise: n(rate.igst_paise),
        cgst_paise: n(rate.cgst_paise),
        sgst_paise: n(rate.sgst_paise),
        cess_paise: n(rate.cess_paise),
        invoice_count: 1,
      });
    }
  }
  return out;
}

export function applyEcoDetails(data: GstReturnData, details: EcoDetails | null | undefined): GstReturnData {
  if (!details) return data;
  const parts = new Map((details.operator_parts ?? []).map((p) => [p.invoice_id, n(p.operator_paise)]));
  const threshold = n(data.b2cl_threshold_paise) || 1_00_000_00;
  let small = data.small;
  const moved = new Set<string>();
  const big: BigInvoice[] = [];
  for (const inv of data.big) {
    const part = parts.get(inv.id) ?? 0;
    if (part <= 0) {
      big.push(inv);
      continue;
    }
    const own = n(inv.total_paise) - part;
    if (inv.section === "b2cl" && own <= threshold) {
      small = addToSmall(small, inv);
      moved.add(inv.id);
      continue;
    }
    big.push({ ...inv, total_paise: own });
  }
  const notes: NoteRow[] = moved.size
    ? data.notes.map((note) => (moved.has(note.invoice_id) ? { ...note, invoice_section: "b2cs" as const } : note))
    : data.notes;
  const tcs = (details.tcs ?? [])
    .map((r) => ({
      ...r,
      value_paise: n(r.value_paise),
      igst_paise: n(r.igst_paise),
      cgst_paise: n(r.cgst_paise),
      sgst_paise: n(r.sgst_paise),
      cess_paise: n(r.cess_paise),
      returned_paise: n(r.returned_paise),
    }))
    .filter((r) => r.value_paise !== 0 || r.returned_paise !== 0);
  return { ...data, big, small, notes, eco_tcs: tcs };
}
