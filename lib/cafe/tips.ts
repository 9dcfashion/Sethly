/**
 * A tip is shared between the waiters of a bill in proportion to the value of
 * the lines each one served (D03: Karthik ₹1,125, Divya ₹930 of a ₹150 tip →
 * ₹82.12 / ₹67.88). The database does it when the tip is saved (split_bill_tip,
 * 20261221050000); this is the same maths for the settle screen's preview.
 * Largest remainder, so the shares add up to the tip to the paisa. Pure, tested.
 */

export interface TipShare {
  staffId: string | null;
  valuePaise: number;
  amountPaise: number;
}

/** Value served per waiter (lines without a waiter are left out). */
export function servedValues(lines: ReadonlyArray<{ servedBy: string | null | undefined; valuePaise: number }>): Map<string, number> {
  const out = new Map<string, number>();
  for (const line of lines) {
    if (!line.servedBy || !(line.valuePaise > 0)) continue;
    out.set(line.servedBy, (out.get(line.servedBy) ?? 0) + Math.round(line.valuePaise));
  }
  return out;
}

/** Split `tipPaise` by the values. No values: one share for `fallback`. */
export function splitTip(tipPaise: number, values: ReadonlyMap<string, number>, fallback: string | null = null): TipShare[] {
  const tip = Math.max(Math.round(tipPaise), 0);
  const entries = [...values.entries()].filter(([, v]) => v > 0);
  const total = entries.reduce((s, [, v]) => s + v, 0);
  if (tip === 0) return [];
  if (total <= 0) return [{ staffId: fallback, valuePaise: 0, amountPaise: tip }];
  const parts = entries.map(([staffId, valuePaise]) => {
    const exact = (tip * valuePaise) / total;
    const base = Math.floor(exact);
    return { staffId, valuePaise, amountPaise: base, frac: exact - base };
  });
  let left = tip - parts.reduce((s, p) => s + p.amountPaise, 0);
  const order = [...parts].sort((a, b) => b.frac - a.frac || b.valuePaise - a.valuePaise || (a.staffId < b.staffId ? -1 : 1));
  for (const p of order) {
    if (left <= 0) break;
    p.amountPaise += 1;
    left -= 1;
  }
  return parts.map(({ staffId, valuePaise, amountPaise }) => ({ staffId, valuePaise, amountPaise }));
}
