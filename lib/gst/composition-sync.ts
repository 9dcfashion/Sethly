/**
 * D28 wave 3: bills that reach the server after the business left composition, from tills and
 * tablets that may not have heard of the switch yet. postInvoice asks `compositionSyncPlan`
 * what to do with a bill of a regular business that either came from a billing tablet or
 * charged no GST although its items carry a rate.
 *
 * The rule (GST: composition lapses from the moment the limit is crossed, every later supply is
 * taxable at the regular rates; D28: no bill of supply after the switch):
 *   - Printed offline BEFORE the switch, without GST → it is a composition bill of supply.
 *     Kept as printed (its number, no tax), dated to the moment it was made so CMP-08 counts it
 *     and GSTR-1 leaves it out (migration 20261223060100).
 *   - Printed offline AFTER the switch by a tablet still on composition (no GST on it) → saved as
 *     a tax invoice: the price the customer paid includes the GST, so the tax is worked out of it
 *     and the total does not change. If the tablet numbered it from its composition series, the
 *     server gives it the next number of the shop's regular series instead; the printed number is
 *     kept on the bill (meta.composition_switch) and the tablet is told (number_differs warning).
 *   - Any bill numbered from a tablet's composition series after the switch (the tablet has not
 *     picked up its new series yet) → re-numbered into the regular series the same way.
 *   - Online, a till still on composition (no GST) → refused with "tap Refresh catalog": the till
 *     picks up regular GST and the same bill is saved as a tax invoice.
 */
import type { SaleData } from "@/lib/validation/sales";

export type CompositionSyncPlan =
  | { kind: "none" }
  /** Online till still on composition: refuse, it refreshes. */
  | { kind: "refuse"; message: string }
  /** A composition bill of supply printed before the switch. */
  | { kind: "composition"; madeAt: string | null }
  /**
   * Save as a tax invoice. `carveOut`: the printed bill charged no GST, so prices are taken as
   * including it. `renumber`: drop the tablet's composition number, the server numbers it.
   */
  | { kind: "tax"; carveOut: boolean; renumber: boolean };

export interface SwitchFacts {
  /** The moment the business left composition. */
  switchAt: string;
  /** The IST date of the switch. */
  effectiveFrom: string;
}

export const STALE_TILL_MESSAGE =
  "This shop has switched to regular GST. Tap Refresh catalog to update the till, then save again: the bill becomes a tax invoice.";

/** The bill charged no GST although at least one item carries a rate: it was worked out under composition. */
export function chargedNoTax(data: Pick<SaleData, "lines" | "totals">, operatorTaxedLines?: readonly boolean[]): boolean {
  const t = data.totals;
  if (t.cgstPaise + t.sgstPaise + t.igstPaise + t.cessPaise !== 0) return false;
  return data.lines.some((l, i) => !operatorTaxedLines?.[i] && Number(l.gst_rate) > 0);
}

/** When the offline bill was made: the tablet's clock (meta.offline.made_at), if it sent one. */
export function madeAtOf(meta: SaleData["meta"]): string | null {
  const offline = meta && typeof meta === "object" ? (meta as Record<string, unknown>).offline : null;
  const made = offline && typeof offline === "object" ? (offline as Record<string, unknown>).made_at : null;
  return typeof made === "string" && !Number.isNaN(Date.parse(made)) ? made : null;
}

/** Made before the switch: by the tablet's clock, else by the bill date (the switch day counts as after). */
export function madeBefore(sw: SwitchFacts, madeAt: string | null, invoiceDate: string | null | undefined): boolean {
  if (madeAt) return Date.parse(madeAt) < Date.parse(sw.switchAt);
  return !!invoiceDate && invoiceDate < sw.effectiveFrom;
}

/**
 * The decision, without the database. `roll`: the tablet is one whose composition series was
 * rolled at the switch (its bills must not stay in that series). `sw`: the business's switch,
 * if it left composition.
 */
export function decideCompositionSync(input: {
  offline: boolean;
  noTax: boolean;
  hasDevice: boolean;
  roll: SwitchFacts | null;
  sw: SwitchFacts | null;
  madeAt: string | null;
  invoiceDate: string | null | undefined;
}): CompositionSyncPlan {
  const sw = input.roll ?? input.sw;
  if (!sw) return { kind: "none" };
  const before = input.offline && madeBefore(sw, input.madeAt, input.invoiceDate);
  if (input.noTax) {
    if (!input.offline) return { kind: "refuse", message: STALE_TILL_MESSAGE };
    if (before) return { kind: "composition", madeAt: input.madeAt };
    return { kind: "tax", carveOut: true, renumber: !!input.roll };
  }
  // A bill with GST on a tablet whose composition series was rolled: never in that series.
  if (input.roll && !before) return { kind: "tax", carveOut: false, renumber: true };
  return { kind: "none" };
}

/** Meta keys only the server sets: a client cannot claim a bill was made under composition. */
export const SERVER_META_KEYS = ["composition_period", "composition_switch"] as const;

/** The bill's meta with the plan's facts (and without any client copy of them). */
export function planMeta(
  meta: SaleData["meta"],
  plan: CompositionSyncPlan,
  printed: { number: string | null; deviceId: string | null },
): Record<string, unknown> | undefined {
  const base: Record<string, unknown> = meta && typeof meta === "object" ? { ...(meta as Record<string, unknown>) } : {};
  for (const k of SERVER_META_KEYS) delete base[k];
  if (plan.kind === "composition") base.composition_period = { made_at: plan.madeAt };
  if (plan.kind === "tax" && (plan.carveOut || plan.renumber)) {
    base.composition_switch = {
      printed_number: printed.number,
      printed_as: plan.carveOut ? "bill_of_supply" : "tax_invoice",
      device_id: printed.deviceId,
      renumbered: plan.renumber,
    };
  }
  return Object.keys(base).length > 0 || meta ? base : undefined;
}

/** What the tablet is told when its printed bill was saved differently. */
export function planWarning(plan: CompositionSyncPlan, printedNumber: string | null): { code: string; message: string } | null {
  if (plan.kind !== "tax") return null;
  if (plan.carveOut) {
    return {
      code: "composition_switched",
      message: `${printedNumber ?? "This bill"} was printed as a bill of supply after the shop switched to regular GST. It is saved as a tax invoice, with the GST worked out of the same price. Give the customer the tax invoice if they ask.`,
    };
  }
  return plan.renumber
    ? {
        code: "composition_switched",
        message: `${printedNumber ?? "This bill"} was numbered from this tablet's composition series. It is saved in the regular GST series instead.`,
      }
    : null;
}

/** Facts from the database for one bill (a tablet's roll, else the business's switch). */
export async function loadSwitchFacts(
  admin: { from: (table: string) => any }, // eslint-disable-line @typescript-eslint/no-explicit-any
  businessId: string,
  deviceId: string | null,
  /** Only a bill that charged no GST needs the business's own switch. */
  needSwitch: boolean,
): Promise<{ roll: SwitchFacts | null; sw: SwitchFacts | null }> {
  if (deviceId) {
    const { data } = await admin.from("device_series_rolls").select("switch_at, effective_from, business_id").eq("old_device_id", deviceId).maybeSingle();
    const r = data as { switch_at: string; effective_from: string; business_id: string } | null;
    if (r && r.business_id === businessId) return { roll: { switchAt: r.switch_at, effectiveFrom: r.effective_from }, sw: null };
  }
  if (!needSwitch) return { roll: null, sw: null };
  const { data } = await admin
    .from("gst_scheme_changes")
    .select("effective_at, effective_from")
    .eq("business_id", businessId)
    .eq("from_scheme", "composition")
    .eq("to_scheme", "regular")
    .order("effective_at", { ascending: false })
    .limit(1);
  const c = ((data ?? []) as Array<{ effective_at: string; effective_from: string }>)[0];
  return { roll: null, sw: c ? { switchAt: c.effective_at, effectiveFrom: c.effective_from } : null };
}

/** The note on a bill that a tablet printed differently (meta.composition_switch), for the bill's page. */
export function switchNoteOf(meta: unknown): { printedNumber: string | null; printedAs: "bill_of_supply" | "tax_invoice"; renumbered: boolean } | null {
  const m = meta && typeof meta === "object" ? (meta as Record<string, unknown>).composition_switch : null;
  if (!m || typeof m !== "object") return null;
  const x = m as Record<string, unknown>;
  return {
    printedNumber: typeof x.printed_number === "string" ? x.printed_number : null,
    printedAs: x.printed_as === "tax_invoice" ? "tax_invoice" : "bill_of_supply",
    renumbered: x.renumbered === true,
  };
}
