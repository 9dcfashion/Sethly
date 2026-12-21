"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { Cmp08Inputs } from "@/lib/gst/cmp08";
import { saveCmp08InputsAction } from "@/lib/gst/composition-actions";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";

const shown = (p: number | null | undefined) => (p ? paiseToRupees(Number(p)) : "");

/**
 * D28: what CMP-08 needs that the bills do not show. Sales made this quarter before the shop
 * used Sethly, purchases on reverse charge, the day the tax was paid and, only if the office
 * says otherwise, the interest. One form, one Save.
 */
export function Cmp08Form({
  quarter,
  label,
  inputs,
  workedInterestPaise,
}: {
  /** First day of the quarter, "YYYY-MM-DD". */
  quarter: string;
  label: string;
  inputs: Cmp08Inputs | null;
  /** Interest Sethly works out (18 % a year after the due date), to show in the empty field. */
  workedInterestPaise: number;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const rcmIgst = Number(inputs?.rcm_igst_paise ?? 0);
  const rcmLocal = Number(inputs?.rcm_cgst_paise ?? 0) + Number(inputs?.rcm_sgst_paise ?? 0);
  const [beforeTaxable, setBeforeTaxable] = useState(shown(inputs?.before_taxable_paise));
  const [beforeExempt, setBeforeExempt] = useState(shown(inputs?.before_exempt_paise));
  const [rcmValue, setRcmValue] = useState(shown(inputs?.rcm_value_paise));
  const [rcmTax, setRcmTax] = useState(shown(rcmIgst || rcmLocal));
  const [rcmOtherState, setRcmOtherState] = useState(rcmIgst > 0);
  const [paidOn, setPaidOn] = useState(inputs?.paid_on ?? "");
  const [interest, setInterest] = useState(inputs?.interest_paise === null || inputs?.interest_paise === undefined ? "" : paiseToRupees(Number(inputs.interest_paise)));
  const [error, setError] = useState<string | null>(null);

  function amount(text: string): number | null {
    const p = rupeesToPaise(text || "0");
    return p === null || p < 0 ? null : p;
  }

  function save(e: React.FormEvent) {
    e.preventDefault();
    const values = [beforeTaxable, beforeExempt, rcmValue, rcmTax].map(amount);
    const interestPaise = interest.trim() === "" ? null : amount(interest);
    if (values.some((v) => v === null) || (interest.trim() !== "" && interestPaise === null)) return setError("Enter amounts in rupees");
    const [bt, be, rv, rt] = values as number[];
    const cgst = rcmOtherState ? 0 : Math.round(rt / 2);
    setError(null);
    run(
      () =>
        saveCmp08InputsAction({
          quarter,
          before_taxable_paise: bt,
          before_exempt_paise: be,
          rcm_value_paise: rv,
          rcm_igst_paise: rcmOtherState ? rt : 0,
          rcm_cgst_paise: cgst,
          rcm_sgst_paise: rcmOtherState ? 0 : rt - cgst,
          rcm_cess_paise: 0,
          paid_on: paidOn || null,
          interest_paise: interestPaise,
        }),
      { success: "Saved. CMP-08 worked out again.", onSuccess: () => router.refresh(), onError: setError },
    );
  }

  return (
    <form onSubmit={save} className="grid gap-4 rounded-xl border bg-card p-4">
      <h3 className="text-sm font-semibold">What the bills in Sethly do not show ({label})</h3>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Taxable sales this quarter before Sethly" htmlFor="cmp-bt" hint="Before tax. Leave 0 if every sale of the quarter is billed in Sethly.">
          <MoneyInput id="cmp-bt" value={beforeTaxable} onChange={(e) => setBeforeTaxable(e.target.value)} placeholder="0.00" />
        </Field>
        <Field label="Nil-rated or exempt sales before Sethly" htmlFor="cmp-be" hint="Books, loose grain and the like.">
          <MoneyInput id="cmp-be" value={beforeExempt} onChange={(e) => setBeforeExempt(e.target.value)} placeholder="0.00" />
        </Field>
        <Field label="Purchases on reverse charge (value)" htmlFor="cmp-rv" hint="Transport (GTA), a lawyer's fees and other services where you pay the GST.">
          <MoneyInput id="cmp-rv" value={rcmValue} onChange={(e) => setRcmValue(e.target.value)} placeholder="0.00" />
        </Field>
        <Field label="GST you pay on them" htmlFor="cmp-rt">
          <MoneyInput id="cmp-rt" value={rcmTax} onChange={(e) => setRcmTax(e.target.value)} placeholder="0.00" />
          <label className="mt-1 flex items-center gap-2 text-sm">
            <input type="checkbox" className="size-4 accent-[var(--primary)]" checked={rcmOtherState} onChange={(e) => setRcmOtherState(e.target.checked)} />
            Supplier in another state (IGST)
          </label>
        </Field>
        <Field label="CMP-08 paid on" htmlFor="cmp-paid" hint="Leave empty until you pay. Interest stops on this day.">
          <Input id="cmp-paid" type="date" value={paidOn} onChange={(e) => setPaidOn(e.target.value)} />
        </Field>
        <Field
          label="Interest"
          htmlFor="cmp-int"
          hint={workedInterestPaise > 0 ? `Leave empty to use the worked-out ${formatINR(workedInterestPaise)} (18 % a year after the due date).` : "Leave empty: Sethly works it out if you pay late."}
        >
          <MoneyInput id="cmp-int" value={interest} onChange={(e) => setInterest(e.target.value)} placeholder={workedInterestPaise > 0 ? paiseToRupees(workedInterestPaise) : "Worked out"} />
        </Field>
      </div>
      {error ? <p className="text-sm text-destructive">{error}</p> : null}
      <div>
        <Button type="submit" disabled={pending}>
          Save
        </Button>
      </div>
    </form>
  );
}
