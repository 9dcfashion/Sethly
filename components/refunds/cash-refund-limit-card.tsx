"use client";

import { useState } from "react";
import { MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { saveCashRefundLimitAction } from "@/lib/exchange/actions";
import { paiseToRupees, rupeesToPaise } from "@/lib/money";
import { useAction } from "@/lib/use-action";

/**
 * On a role: the most cash one return may give back without a manager. Empty = no
 * limit. Above it, the return screen asks a manager for their PIN (approved amount).
 */
export function CashRefundLimitCard({ roleId, limitPaise }: { roleId: string; limitPaise: number | null }) {
  const [text, setText] = useState(limitPaise === null ? "" : paiseToRupees(limitPaise));
  const [error, setError] = useState<string | null>(null);
  const { run, pending } = useAction();
  const parsed = text.trim() === "" ? null : rupeesToPaise(text.trim());
  const invalid = text.trim() !== "" && (parsed === null || parsed < 0);
  const dirty = !invalid && parsed !== limitPaise;

  return (
    <section aria-labelledby="cash-refund-title" className="mt-4 grid gap-2 rounded-xl border bg-card p-3 sm:p-4">
      <div>
        <h2 id="cash-refund-title" className="text-sm font-semibold">
          Cash refunds
        </h2>
        <p className="text-xs text-muted-foreground">
          Most cash this role may give back on one return. Above it, a manager approves with their PIN. Leave empty for no limit.
        </p>
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (invalid) return setError("Enter an amount in rupees, or leave it empty");
          setError(null);
          run(() => saveCashRefundLimitAction({ role_id: roleId, limit_paise: parsed }), {
            success: parsed === null ? "No limit on cash refunds" : "Cash refund limit saved",
          });
        }}
      >
        <label htmlFor="cash-refund-limit" className="text-sm">
          Up to
        </label>
        <div className="w-36">
          <MoneyInput
            id="cash-refund-limit"
            inputMode="decimal"
            placeholder="No limit"
            value={text}
            aria-invalid={invalid ? true : undefined}
            onChange={(e) => {
              setText(e.target.value);
              setError(null);
            }}
            className="h-9 text-right"
          />
        </div>
        <Button type="submit" size="sm" disabled={pending || !dirty}>
          Save
        </Button>
      </form>
      {error ? <p className="text-xs text-destructive">{error}</p> : null}
    </section>
  );
}
