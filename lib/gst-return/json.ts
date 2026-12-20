import { amendmentsJson, type AmendmentsJson } from "@/lib/corrections/gst";
import type { Gstr1, RateLine, Tax } from "./gstr1";
import { portalDate, type ReturnPeriod } from "./period";

/**
 * GSTR-1 in the JSON structure of the GST portal's offline tool / returns API
 * (keys b2b, b2cl, b2cs, cdnr, cdnur, at, txpd, nil, hsn.hsn_b2b / hsn.hsn_b2c,
 * doc_issue.doc_det, supeco). Amounts in rupees with 2 decimals, dates DD-MM-YYYY,
 * period MMYYYY. Empty sections are left out, as the offline tool does, except
 * hsn and doc_issue which the portal always expects.
 */

/** Offline tool version the structure follows. */
export const GSTR1_JSON_VERSION = "GST3.2.2";

type Num = number;

interface ItmDet {
  rt: Num;
  txval: Num;
  iamt?: Num;
  camt?: Num;
  samt?: Num;
  csamt: Num;
}

export interface Gstr1Json extends AmendmentsJson {
  gstin: string;
  fp: string;
  version: string;
  hash: string;
  b2b?: Array<{
    ctin: string;
    inv: Array<{ inum: string; idt: string; val: Num; pos: string; rchrg: "Y" | "N"; inv_typ: "R"; itms: Array<{ num: number; itm_det: ItmDet }> }>;
  }>;
  b2cl?: Array<{ pos: string; inv: Array<{ inum: string; idt: string; val: Num; itms: Array<{ num: number; itm_det: ItmDet }> }> }>;
  b2cs?: Array<{ sply_ty: "INTER" | "INTRA"; rt: Num; typ: "OE"; pos: string; txval: Num; iamt?: Num; camt?: Num; samt?: Num; csamt: Num }>;
  cdnr?: Array<{
    ctin: string;
    nt: Array<{ ntty: "C"; nt_num: string; nt_dt: string; pos: string; rchrg: "N"; inv_typ: "R"; val: Num; itms: Array<{ num: number; itm_det: ItmDet }> }>;
  }>;
  cdnur?: Array<{ ntty: "C"; nt_num: string; nt_dt: string; typ: "B2CL"; pos: string; val: Num; itms: Array<{ num: number; itm_det: ItmDet }> }>;
  at?: Array<{ pos: string; sply_ty: "INTER" | "INTRA"; itms: Array<{ rt: Num; ad_amt: Num; iamt?: Num; camt?: Num; samt?: Num; csamt: Num }> }>;
  txpd?: Array<{ pos: string; sply_ty: "INTER" | "INTRA"; itms: Array<{ rt: Num; ad_amt: Num; iamt?: Num; camt?: Num; samt?: Num; csamt: Num }> }>;
  nil?: { inv: Array<{ sply_ty: string; expt_amt: Num; nil_amt: Num; ngsup_amt: Num }> };
  supeco?: {
    /** 14(a): the operator collects TCS u/s 52. */
    clttx?: Array<{ etin: string; suppval: Num; igst: Num; cgst: Num; sgst: Num; cess: Num; flag: "N" }>;
    /** 14(b): the operator pays the tax u/s 9(5). */
    paytx?: Array<{ etin: string; suppval: Num; igst: Num; cgst: Num; sgst: Num; cess: Num; flag: "N" }>;
  };
  hsn: { hsn_b2b: HsnJson[]; hsn_b2c: HsnJson[] };
  doc_issue: { doc_det: Array<{ doc_num: number; docs: Array<{ num: number; from: string; to: string; totnum: number; cancel: number; net_issue: number }> }> };
}

interface HsnJson {
  num: number;
  hsn_sc: string;
  desc: string;
  user_desc: string;
  uqc: string;
  qty: Num;
  rt: Num;
  txval: Num;
  iamt: Num;
  camt: Num;
  samt: Num;
  csamt: Num;
}

/** Paise → rupees with at most 2 decimals, as a JSON number. */
export function rupees(paise: number): number {
  return Math.round(paise) / 100;
}

function taxFields(t: Tax, interState: boolean): Pick<ItmDet, "iamt" | "camt" | "samt" | "csamt"> {
  return interState
    ? { iamt: rupees(t.igstPaise), csamt: rupees(t.cessPaise) }
    : { camt: rupees(t.cgstPaise), samt: rupees(t.sgstPaise), csamt: rupees(t.cessPaise) };
}

function itms(rates: RateLine[], interState: boolean) {
  return rates.map((r, i) => ({ num: i + 1, itm_det: { rt: r.rate, txval: rupees(r.taxablePaise), ...taxFields(r, interState) } }));
}

function groupBy<T, K>(items: readonly T[], key: (item: T) => K): Map<K, T[]> {
  const map = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const list = map.get(k);
    if (list) list.push(item);
    else map.set(k, [item]);
  }
  return map;
}

export function buildGstr1Json(gstr1: Gstr1, period: ReturnPeriod): Gstr1Json {
  if (!gstr1.gstin) throw new Error("GSTR-1 needs the GSTIN of the seller");
  const json: Gstr1Json = {
    gstin: gstr1.gstin,
    fp: period.fp,
    version: GSTR1_JSON_VERSION,
    hash: "hash",
    hsn: { hsn_b2b: [], hsn_b2c: [] },
    doc_issue: { doc_det: [] },
  };

  if (gstr1.b2b.length > 0) {
    json.b2b = [...groupBy(gstr1.b2b, (i) => i.ctin)].map(([ctin, invoices]) => ({
      ctin,
      inv: invoices.map((i) => ({
        inum: i.number,
        idt: portalDate(i.date),
        val: rupees(i.valuePaise),
        pos: i.pos,
        rchrg: i.reverseCharge ? ("Y" as const) : ("N" as const),
        inv_typ: "R" as const,
        itms: itms(i.rates, i.interState),
      })),
    }));
  }

  if (gstr1.b2cl.length > 0) {
    json.b2cl = [...groupBy(gstr1.b2cl, (i) => i.pos)].map(([pos, invoices]) => ({
      pos,
      inv: invoices.map((i) => ({ inum: i.number, idt: portalDate(i.date), val: rupees(i.valuePaise), itms: itms(i.rates, true) })),
    }));
  }

  if (gstr1.b2cs.length > 0) {
    json.b2cs = gstr1.b2cs.map((r) => ({
      sply_ty: r.interState ? ("INTER" as const) : ("INTRA" as const),
      rt: r.rate,
      typ: "OE" as const,
      pos: r.pos,
      txval: rupees(r.taxablePaise),
      ...taxFields(r, r.interState),
    }));
  }

  if (gstr1.cdnr.length > 0) {
    json.cdnr = [...groupBy(gstr1.cdnr, (n) => n.ctin ?? "")].map(([ctin, notes]) => ({
      ctin,
      nt: notes.map((n) => ({
        ntty: "C" as const,
        nt_num: n.number,
        nt_dt: portalDate(n.date),
        pos: n.pos,
        rchrg: "N" as const,
        inv_typ: "R" as const,
        val: rupees(n.valuePaise),
        itms: itms(n.rates, n.interState),
      })),
    }));
  }

  if (gstr1.cdnur.length > 0) {
    json.cdnur = gstr1.cdnur.map((n) => ({
      ntty: "C" as const,
      nt_num: n.number,
      nt_dt: portalDate(n.date),
      typ: "B2CL" as const,
      pos: n.pos,
      val: rupees(n.valuePaise),
      itms: itms(n.rates, true),
    }));
  }

  const advances = (groups: Gstr1["advancesReceived"]) =>
    groups.map((g) => ({
      pos: g.pos,
      sply_ty: g.interState ? ("INTER" as const) : ("INTRA" as const),
      itms: g.rates.map((r) => ({ rt: r.rate, ad_amt: rupees(r.taxablePaise), ...taxFields(r, g.interState) })),
    }));
  if (gstr1.advancesReceived.length > 0) json.at = advances(gstr1.advancesReceived);
  if (gstr1.advancesAdjusted.length > 0) json.txpd = advances(gstr1.advancesAdjusted);

  if (gstr1.nil.some((r) => r.nilPaise !== 0 || r.exemptPaise !== 0 || r.nonGstPaise !== 0)) {
    json.nil = {
      inv: gstr1.nil.map((r) => ({
        sply_ty: r.supplyType,
        expt_amt: rupees(r.exemptPaise),
        nil_amt: rupees(r.nilPaise),
        ngsup_amt: rupees(r.nonGstPaise),
      })),
    };
  }

  const hsn = (rows: Gstr1["hsnB2b"]): HsnJson[] =>
    rows.map((h) => ({
      num: h.num,
      hsn_sc: h.hsn,
      desc: h.description,
      user_desc: h.description,
      uqc: h.uqc,
      qty: h.uqc === "NA" ? 0 : h.quantity,
      rt: h.rate,
      txval: rupees(h.taxablePaise),
      iamt: rupees(h.igstPaise),
      camt: rupees(h.cgstPaise),
      samt: rupees(h.sgstPaise),
      csamt: rupees(h.cessPaise),
    }));
  json.hsn = { hsn_b2b: hsn(gstr1.hsnB2b), hsn_b2c: hsn(gstr1.hsnB2c) };

  // Table 14(a): supplies through an operator who collects TCS u/s 52 (Amazon, ONDC);
  // 14(b): through an operator who pays the tax u/s 9(5) (Swiggy, Zomato).
  const ecoTcs = gstr1.ecoTcs ?? [];
  if (gstr1.eco.length > 0 || ecoTcs.length > 0) {
    json.supeco = {
      ...(ecoTcs.length > 0
        ? {
            clttx: ecoTcs.map((e) => ({
              etin: e.etin,
              suppval: rupees(e.valuePaise),
              igst: rupees(e.igstPaise),
              cgst: rupees(e.cgstPaise),
              sgst: rupees(e.sgstPaise),
              cess: rupees(e.cessPaise),
              flag: "N" as const,
            })),
          }
        : {}),
      ...(gstr1.eco.length > 0
        ? { paytx: gstr1.eco.map((e) => ({ etin: e.etin, suppval: rupees(e.valuePaise), igst: 0, cgst: 0, sgst: 0, cess: 0, flag: "N" as const })) }
        : {}),
    };
  }

  // Tables 9A / 10: corrections of filed months (lib/corrections).
  Object.assign(json, amendmentsJson(gstr1.amendments));

  json.doc_issue = {
    doc_det: [...groupBy(gstr1.docs, (d) => d.docNum)].map(([docNum, docs]) => ({
      doc_num: docNum,
      docs: docs.map((d, i) => ({ num: i + 1, from: d.from, to: d.to, totnum: d.total, cancel: d.cancelled, net_issue: d.netIssued })),
    })),
  };

  return json;
}

/** "GSTR1_27AAPFU0939F1ZV_112026.json" */
export function gstr1Filename(gstin: string, period: ReturnPeriod): string {
  return `GSTR1_${gstin}_${period.fp}.json`;
}
