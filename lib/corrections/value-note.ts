/**
 * A credit note for an amount only (price drop, rate difference): the GST is worked back
 * from the amount the customer gets, at the bill line's rate. Same formula as the
 * database (corrections_value_tax), so the preview matches the note to the paisa:
 *   taxable = amount ÷ (1 + rate), to the paisa;
 *   CGST = SGST = taxable × half the rate (each rounded), or IGST = taxable × rate.
 * A paisa of rounding goes on the note's round-off, so the note is for exactly the amount.
 */

export interface ValueTax {
  taxablePaise: number;
  cgstPaise: number;
  sgstPaise: number;
  igstPaise: number;
  cessPaise: number;
  /** taxable + taxes (may differ from the amount by a paisa or two). */
  totalPaise: number;
}

/** Postgres round() on a positive numeric: half away from zero. */
function round(x: number): number {
  return Math.sign(x) * Math.round(Math.abs(x) + Number.EPSILON * Math.abs(x));
}

export function valueTax(amountPaise: number, gstRate: number, cessRate: number, interState: boolean, taxFree = false): ValueTax {
  if (taxFree || (gstRate === 0 && cessRate === 0)) {
    return { taxablePaise: amountPaise, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0, totalPaise: amountPaise };
  }
  const taxablePaise = round((amountPaise * 100) / (100 + gstRate + cessRate));
  const half = interState ? 0 : round((taxablePaise * gstRate) / 200);
  const igstPaise = interState ? round((taxablePaise * gstRate) / 100) : 0;
  const cessPaise = round((taxablePaise * cessRate) / 100);
  return {
    taxablePaise,
    cgstPaise: half,
    sgstPaise: half,
    igstPaise,
    cessPaise,
    totalPaise: taxablePaise + 2 * half + igstPaise + cessPaise,
  };
}

export interface ValueNoteLine {
  amountPaise: number;
  gstRate: number;
  cessRate: number;
  taxFree?: boolean;
}

export interface ValueNoteTotals extends ValueTax {
  roundOffPaise: number;
  /** Exactly the sum of the amounts entered. */
  notePaise: number;
}

export function valueNoteTotals(lines: readonly ValueNoteLine[], interState: boolean): ValueNoteTotals {
  const t: ValueNoteTotals = { taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0, totalPaise: 0, roundOffPaise: 0, notePaise: 0 };
  for (const l of lines) {
    if (!(l.amountPaise > 0)) continue;
    const x = valueTax(l.amountPaise, l.gstRate, l.cessRate, interState, l.taxFree);
    t.taxablePaise += x.taxablePaise;
    t.cgstPaise += x.cgstPaise;
    t.sgstPaise += x.sgstPaise;
    t.igstPaise += x.igstPaise;
    t.cessPaise += x.cessPaise;
    t.totalPaise += x.totalPaise;
    t.notePaise += l.amountPaise;
  }
  t.roundOffPaise = t.notePaise - t.totalPaise;
  return t;
}

/**
 * "Whole bill": spread an amount over the lines in proportion to what is left of each
 * (rounded down to the paisa, the remaining paise on the largest lines first), never more
 * than a line has left. Returns paise per line id; lines that get nothing are left out.
 */
export function spreadAmount(amountPaise: number, lines: ReadonlyArray<{ id: string; leftPaise: number }>): Map<string, number> {
  const usable = lines.filter((l) => l.leftPaise > 0);
  const totalLeft = usable.reduce((s, l) => s + l.leftPaise, 0);
  const out = new Map<string, number>();
  if (amountPaise <= 0 || totalLeft <= 0) return out;
  const amount = Math.min(amountPaise, totalLeft);
  let given = 0;
  for (const l of usable) {
    const share = Math.floor((amount * l.leftPaise) / totalLeft);
    out.set(l.id, share);
    given += share;
  }
  const byLargest = [...usable].sort((a, b) => b.leftPaise - a.leftPaise || a.id.localeCompare(b.id));
  let rest = amount - given;
  while (rest > 0) {
    let moved = false;
    for (const l of byLargest) {
      if (rest <= 0) break;
      const now = out.get(l.id) ?? 0;
      if (now < l.leftPaise) {
        out.set(l.id, now + 1);
        rest -= 1;
        moved = true;
      }
    }
    if (!moved) break;
  }
  for (const [id, paise] of out) if (paise <= 0) out.delete(id);
  return out;
}

/** The last day a GST credit note may reduce a bill's tax (s.34(2)): 30 November after its financial year. */
export function gstCreditDeadline(invoiceDate: string): string {
  const [y, m] = invoiceDate.slice(0, 7).split("-").map(Number);
  return `${m >= 4 ? y + 1 : y}-11-30`;
}
