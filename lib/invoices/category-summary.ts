import { quantitySummary, type InvoiceViewLine } from "./view";

/**
 * The category page of the A4 bill, for tallying stock: how many necklaces, how many finger rings,
 * with their quantity and amount. A line groups by its product's category; a typed line (no
 * product, or a product with no category) groups by its own name, so "NECKLACE" lines at three
 * different rates make one NECKLACE row. Names match whatever their case or spacing.
 *
 * Counted like the end of page 1: an add-on is part of the dish above it (its amount joins that
 * row, it is not an item), and service / packing charges are one "Other charges" row with an
 * amount only. So the amounts add up to the bill's taxable total (the Amount column of page 1).
 */
export interface CategoryRow {
  name: string;
  /** Lines in this category. */
  items: number;
  /** "7", or "7 PCS + 2.5 KGS" (see quantitySummary). */
  quantity: string;
  amountPaise: number;
  /** Every line in it is free (a complimentary dish). */
  free: boolean;
}

export interface CategorySummary {
  rows: CategoryRow[];
  /** Service, packing and delivery charges together, or null when the bill has none. */
  chargesPaise: number | null;
  total: { items: number; quantity: string; amountPaise: number };
}

/** The bill's lines by category, in the order each category first appears. Null when no line is an item. */
export function categorySummary(lines: readonly InvoiceViewLine[]): CategorySummary | null {
  const groups = new Map<string, { name: string; lines: InvoiceViewLine[]; amountPaise: number }>();
  let last: { amountPaise: number } | null = null;
  let chargesPaise: number | null = null;
  for (const line of lines) {
    const kind = line.kind ?? "item";
    if (kind === "charge") {
      chargesPaise = (chargesPaise ?? 0) + line.taxablePaise;
      continue;
    }
    if (kind === "addon" && last) {
      last.amountPaise += line.taxablePaise;
      continue;
    }
    const name = (line.category?.trim() || line.description.trim()).replace(/\s+/g, " ");
    const key = name.toUpperCase();
    const group = groups.get(key) ?? { name, lines: [], amountPaise: 0 };
    // An add-on with no dish above it (a bill made only of extras) counts as an item of its own.
    group.lines.push(kind === "addon" ? { ...line, kind: "item" } : line);
    group.amountPaise += line.taxablePaise;
    groups.set(key, group);
    last = group;
  }
  if (groups.size === 0) return null;

  const rows: CategoryRow[] = [...groups.values()].map((g) => {
    const q = quantitySummary(g.lines);
    return {
      name: g.name,
      items: q?.items ?? g.lines.length,
      quantity: q?.quantity ?? "",
      amountPaise: g.amountPaise,
      free: g.lines.every((l) => l.kind === "free"),
    };
  });
  const all = quantitySummary([...groups.values()].flatMap((g) => g.lines));
  return {
    rows,
    chargesPaise,
    total: {
      items: all?.items ?? 0,
      quantity: all?.quantity ?? "",
      amountPaise: rows.reduce((sum, r) => sum + r.amountPaise, 0) + (chargesPaise ?? 0),
    },
  };
}
