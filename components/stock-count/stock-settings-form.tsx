"use client";

import { useState } from "react";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { saveStockSettingsAction } from "@/lib/stock-count/extras-actions";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/** Recount threshold, who approves big write-offs, and the default transfer price (cost + %). */
export function StockSettingsForm({ initial }: { initial: { recountPercent: number; approvalRupees: string; markupPercent: number } }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [recount, setRecount] = useState(String(initial.recountPercent));
  const [approval, setApproval] = useState(initial.approvalRupees);
  const [markup, setMarkup] = useState(String(initial.markupPercent));
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  return (
    <form
      className="grid max-w-xl gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => saveStockSettingsAction({ recount_percent: recount, count_approval_rupees: approval, transfer_markup_percent: markup }), {
          success: "Saved",
          onSuccess: () => router.refresh(),
          onError: (_e, fe) => setErrors(fe ?? {}),
        });
      }}
    >
      <Field label="Ask to count again when a row is more than" htmlFor="ss-recount" error={errors.recount_percent?.[0]} hint="% off the stock. 5 is usual.">
        <Input id="ss-recount" inputMode="decimal" className="h-11 w-32" value={recount} onChange={(e) => setRecount(e.target.value)} />
      </Field>
      <Field
        label="A count line writing off more than this needs the owner or a manager's PIN"
        htmlFor="ss-approval"
        error={errors.count_approval_rupees?.[0]}
        hint="At cost, per item. Leave empty to never ask."
      >
        <MoneyInput id="ss-approval" className="h-11 w-40" value={approval} onChange={(e) => setApproval(e.target.value)} />
      </Field>
      <Field
        label="Transfer price to an outlet with another GSTIN: cost +"
        htmlFor="ss-markup"
        error={errors.transfer_markup_percent?.[0]}
        hint="% added to the cost on the tax invoice (10 is the usual rule when the outlet cannot take GST credit). You can change any price on the transfer."
      >
        <Input id="ss-markup" inputMode="decimal" className="h-11 w-32" value={markup} onChange={(e) => setMarkup(e.target.value)} />
      </Field>
      <div>
        <Button type="submit" className="h-11" disabled={pending}>
          Save
        </Button>
      </div>
    </form>
  );
}
