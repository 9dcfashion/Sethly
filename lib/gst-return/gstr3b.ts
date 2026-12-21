import { addTax, isRestaurantService, sumTax, taxTotal, zeroTax, type Gstr1, type Tax } from "./gstr1";
import { summariseItcSplit, shareLabel } from "./itc-split";
import type { GstReturnData, PurchaseSummary, TaxAmounts } from "./types";

/**
 * GSTR-3B summary for the month, from the same data as GSTR-1 so the two always agree.
 * - 3.1(a) taxable outward supplies: every taxed line of every bill, minus credit notes,
 *   plus advances received and minus advances adjusted (services only).
 * - 3.1(c) nil rated / exempt: Table 8 totals.
 * - 3.2 inter-state supplies to unregistered persons, by place of supply (B2CL + inter-state B2CS).
 * - 4 ITC from posted purchase bills (by the vendor's bill date), less suppliers' credit
 *   notes for goods returned (dated in the month, as GSTR-2B nets them). Ineligible ITC
 *   (where purchase lines carry the flag) is shown in 4(A)(5) and reversed in 4(B)(1), as
 *   the current 3B instructions say.
 * - 5 inward supplies with no GST (composition, nil, exempt, unregistered vendors).
 * - 3.1.1(ii) restaurant service through an app that pays the GST u/s 9(5) (Table 14).
 * Supplies the app does not record yet (exports, reverse charge, non-GST supplies) are 0
 * and say so.
 */

export interface Row3b extends Tax {
  key: string;
  label: string;
  /** When the app cannot know this line, a short note for the accountant. */
  note?: string;
}

export interface InterStateRow {
  pos: string;
  taxablePaise: number;
  igstPaise: number;
}

export interface Gstr3b {
  outward: Row3b[];
  eco: Row3b[];
  interStateUnregistered: InterStateRow[];
  itc: {
    available: Row3b[];
    reversed: Row3b[];
    net: Tax;
    ineligible: Row3b[];
    /** Null when the user's role cannot see purchases. */
    hidden: boolean;
    flagPresent: boolean;
    taxWithoutGstinBills: number;
  };
  inwardNoTax: { interPaise: number; intraPaise: number; hidden: boolean };
  /** Turnover split for apportioning common ITC (Rule 42): restaurant service vs goods. */
  turnover: { restaurantPaise: number; goodsAndOtherPaise: number };
  /**
   * Tax on outward supplies (3.1(a)) less net ITC (4(C)), head by head: roughly the cash to
   * pay (D30). Null when purchases are hidden. The portal's set-off order can move amounts
   * between heads; the total is the same.
   */
  payable: Tax | null;
}

function row(key: string, label: string, tax: Tax = zeroTax(), note?: string): Row3b {
  return { key, label, ...tax, ...(note ? { note } : {}) };
}

function fromAmounts(t: TaxAmounts): Tax {
  return { taxablePaise: 0, igstPaise: t.igst_paise, cgstPaise: t.cgst_paise, sgstPaise: t.sgst_paise, cessPaise: t.cess_paise };
}

function negate(t: Tax): Tax {
  return { taxablePaise: -t.taxablePaise, igstPaise: -t.igstPaise, cgstPaise: -t.cgstPaise, sgstPaise: -t.sgstPaise, cessPaise: -t.cessPaise };
}

function minus(a: Tax, b: Tax): Tax {
  return addTax({ ...a }, negate(b));
}

export function buildGstr3b(data: GstReturnData, gstr1: Gstr1): Gstr3b {
  // 3.1(a)
  const taxable = zeroTax();
  addTax(taxable, sumTax(gstr1.b2b.flatMap((i) => i.rates)));
  addTax(taxable, sumTax(gstr1.b2cl.flatMap((i) => i.rates)));
  addTax(taxable, sumTax(gstr1.b2cs));
  addTax(taxable, negate(sumTax(gstr1.cdnr.flatMap((n) => n.rates))));
  addTax(taxable, negate(sumTax(gstr1.cdnur.flatMap((n) => n.rates))));
  addTax(taxable, sumTax(gstr1.advancesReceived.flatMap((g) => g.rates)));
  addTax(taxable, negate(sumTax(gstr1.advancesAdjusted.flatMap((g) => g.rates))));
  // Amendments of filed months (Table 9A): the change of tax by head, e.g. IGST to CGST + SGST.
  if (gstr1.amendments) addTax(taxable, gstr1.amendments.taxDelta);

  const nilPaise = gstr1.nil.reduce((s, r) => s + r.nilPaise + r.exemptPaise, 0);
  const nonGstPaise = gstr1.nil.reduce((s, r) => s + r.nonGstPaise, 0);

  // CGST = SGST: the portal fills State tax equal to Central tax. Bills made before the equal split
  // may carry an odd paisa on SGST; 3B shows the halves of their total (half-up), with a note.
  const intraTax = taxable.cgstPaise + taxable.sgstPaise;
  const uneven = taxable.cgstPaise !== taxable.sgstPaise;
  const half = Math.round(intraTax / 2);
  const documentSplit = { cgst: taxable.cgstPaise, sgst: taxable.sgstPaise };
  if (uneven) {
    taxable.cgstPaise = half;
    taxable.sgstPaise = half;
  }
  const outward: Row3b[] = [
    row("3.1a", "(a) Outward taxable supplies (other than zero rated, nil rated and exempted)", taxable,
      uneven
        ? `Your bills show CGST ${(documentSplit.cgst / 100).toFixed(2)} and SGST ${(documentSplit.sgst / 100).toFixed(2)}: bills made before CGST and SGST were always equal put an odd paisa on SGST. The portal fills State tax equal to Central tax, so both are shown as ${(half / 100).toFixed(2)}.`
        : undefined),
    row("3.1b", "(b) Outward taxable supplies (zero rated)", zeroTax(), "No exports or SEZ supplies are recorded in the app."),
    row("3.1c", "(c) Other outward supplies (nil rated, exempted)", { ...zeroTax(), taxablePaise: nilPaise }),
    row("3.1d", "(d) Inward supplies (liable to reverse charge)", zeroTax(), "Reverse-charge purchases are not recorded in the app. Add them if you have any."),
    row("3.1e", "(e) Non-GST outward supplies", { ...zeroTax(), taxablePaise: nonGstPaise }),
  ];
  const eco: Row3b[] = [
    row("3.1.1i", "(i) Taxable supplies on which the e-commerce operator pays tax u/s 9(5) (filed by the operator)", zeroTax()),
    row(
      "3.1.1ii",
      "(ii) Taxable supplies made through an e-commerce operator who pays tax u/s 9(5)",
      { ...zeroTax(), taxablePaise: gstr1.eco.reduce((s, e) => s + e.valuePaise, 0) },
      gstr1.eco.length > 0
        ? "Food sold through Swiggy / Zomato: the app pays the GST on it. Value only, no tax from you."
        : "No sales through an app that pays the GST were recorded this month.",
    ),
  ];

  // 3.2: unregistered buyers in other states, by place of supply.
  const inter = new Map<string, InterStateRow>();
  const addInter = (pos: string, t: Tax, sign = 1) => {
    const r = inter.get(pos) ?? { pos, taxablePaise: 0, igstPaise: 0 };
    r.taxablePaise += sign * t.taxablePaise;
    r.igstPaise += sign * t.igstPaise;
    inter.set(pos, r);
  };
  for (const inv of gstr1.b2cl) addInter(inv.pos, sumTax(inv.rates));
  for (const r of gstr1.b2cs.filter((x) => x.interState)) addInter(r.pos, r);
  for (const n of gstr1.cdnur) addInter(n.pos, sumTax(n.rates), -1);
  const interStateUnregistered = [...inter.values()]
    .filter((r) => r.taxablePaise !== 0 || r.igstPaise !== 0)
    .sort((a, b) => a.pos.localeCompare(b.pos));

  // 4: ITC.
  const p: PurchaseSummary | null = data.purchases;
  const returned = p?.supplier_credit_notes ?? null;
  const all = minus(p ? fromAmounts(p.itc) : zeroTax(), returned ? fromAmounts(returned.credit_notes) : zeroTax());
  const ineligible = minus(p ? fromAmounts(p.ineligible) : zeroTax(), returned ? fromAmounts(returned.credit_notes_ineligible) : zeroTax());
  const returnNote = returned && returned.count > 0
    ? ` Less ${returned.count === 1 ? "1 supplier credit note" : `${returned.count} supplier credit notes`} for goods returned.`
    : "";
  const waitingNote = returned && returned.waiting_count > 0
    ? ` ${returned.waiting_count === 1 ? "1 return is" : `${returned.waiting_count} returns are`} still waiting for the supplier's credit note: that GST comes off when it arrives.`
    : "";
  const available: Row3b[] = [
    row("4A1", "(1) Import of goods"),
    row("4A2", "(2) Import of services"),
    row("4A3", "(3) Inward supplies liable to reverse charge (other than 1 & 2)"),
    row("4A4", "(4) Inward supplies from ISD"),
    row("4A5", "(5) All other ITC", all,
      p ? `From purchase bills dated in this month.${returnNote} Claim only what also shows in your GSTR-2B.${waitingNote}` : undefined),
  ];
  // Month-end ITC split (lib/gst-return/itc-split.ts): inputs used for 5 % restaurant service or
  // exempt sales, write-offs and staff meals, and the no-ITC share of common credit (Rule 42).
  const split = data.itc_split ? summariseItcSplit(data.itc_split) : null;
  const splitTax: Tax = split
    ? { taxablePaise: 0, igstPaise: split.reverse.igst_paise, cgstPaise: split.reverse.cgst_paise, sgstPaise: split.reverse.sgst_paise, cessPaise: split.reverse.cess_paise }
    : zeroTax();
  const reversal = addTax({ ...ineligible }, splitTax);
  const splitNote = split && taxTotal(splitTax) > 0
    ? `Includes the month-end ITC split: ${split.itemsReversed} ${split.itemsReversed === 1 ? "item" : "items"} used at tables, sold exempt, written off or eaten by staff, and ${shareLabel(split.reverseShare)} of common credit (turnover with no ITC)${split.outletReversePaise > 0 ? ", and credit tagged to outlets whose sales earn none" : ""}. See "ITC split".`
    : undefined;
  const reversed: Row3b[] = [
    row("4B1", "(1) As per Rules 38, 42 & 43 of CGST Rules and section 17(5)", reversal,
      splitNote ??
        (p && !p.itc_flag_present
          ? "Purchase lines have no ITC-eligible flag yet, so all ITC is treated as eligible. Your accountant must reverse ineligible and common credit here."
          : undefined)),
    row("4B2", "(2) Others"),
  ];
  const net = minus(all, reversal);
  const ineligibleRows: Row3b[] = [
    row("4D1", "(1) ITC reclaimed which was reversed under 4(B)(2) in an earlier period"),
    row("4D2", "(2) Ineligible ITC under section 16(4) and ITC restricted due to place of supply rules"),
  ];

  // Rule 42 split: restaurant service (SAC 9963, 5 % without ITC) against everything else.
  let restaurantPaise = 0;
  let goodsAndOtherPaise = 0;
  for (const h of data.hsn) {
    const value = Number(h.taxable_paise) || 0;
    if (isRestaurantService((h.hsn_code ?? "").trim())) restaurantPaise += value;
    else goodsAndOtherPaise += value;
  }

  return {
    outward,
    eco,
    interStateUnregistered,
    itc: {
      available,
      reversed,
      net,
      ineligible: ineligibleRows,
      hidden: p === null,
      flagPresent: !!p?.itc_flag_present,
      taxWithoutGstinBills: p?.tax_without_gstin_bills ?? 0,
    },
    inwardNoTax: { interPaise: p?.zero_tax_inter_paise ?? 0, intraPaise: p?.zero_tax_intra_paise ?? 0, hidden: p === null },
    turnover: { restaurantPaise, goodsAndOtherPaise },
    payable: p === null ? null : { ...minus(taxable, net), taxablePaise: 0 },
  };
}

/** Total tax of a 3B row. */
export function rowTax(r: Tax): number {
  return taxTotal(r);
}
