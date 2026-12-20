"use client";

import { useState } from "react";
import { ChoiceChips } from "@/components/exchange/choice-chips";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { saveNoReturnAction } from "@/lib/exchange/actions";
import { useAction } from "@/lib/use-action";

const REASONS = ["Made to order", "Cut to length", "Tinted / mixed", "Hygiene", "Opened"] as const;

/**
 * On a product: "Cannot be returned" (made to order, tinted paint, cut wire). The
 * return screens then refuse it; a manager can still allow one with their PIN.
 */
export function ProductReturnCard({
  productId,
  noReturn,
  reason,
  canManage,
}: {
  productId: string;
  noReturn: boolean;
  reason: string | null;
  canManage: boolean;
}) {
  const [on, setOn] = useState(noReturn);
  const [why, setWhy] = useState(reason ?? "");
  const { run, pending } = useAction();
  const preset = (REASONS as readonly string[]).includes(why) ? why : null;
  const dirty = on !== noReturn || (on && why.trim() !== (reason ?? ""));

  function save(nextOn = on, nextWhy = why) {
    run(() => saveNoReturnAction({ product_id: productId, no_return: nextOn, reason: nextOn ? nextWhy.trim() || null : null }), {
      success: nextOn ? "Returns of this item now need a manager" : "This item can be returned again",
    });
  }

  return (
    <section aria-labelledby="returns-title" className="mt-4 grid gap-3 rounded-xl border bg-card p-3 sm:p-4">
      <div className="flex items-start justify-between gap-3">
        <label htmlFor="product-no-return" className="text-sm">
          <span id="returns-title" className="font-semibold">
            Cannot be returned
          </span>
          <span className="block text-xs text-muted-foreground">
            For made-to-order, tinted or cut-to-length items. Returns and exchanges refuse it; a manager can allow one with their PIN.
          </span>
        </label>
        <Switch
          id="product-no-return"
          checked={on}
          disabled={!canManage || pending}
          onCheckedChange={(next) => {
            setOn(next);
            // Saved at once both ways: a switch that shows "on" but was never saved left the item returnable.
            save(next, why);
          }}
          className="mt-0.5"
        />
      </div>
      {on ? (
        <div className="grid gap-2">
          <ChoiceChips
            size="sm"
            label="Why it cannot be returned"
            value={preset}
            onChange={(v) => {
              if (!v) return;
              setWhy(v);
              save(true, v);
            }}
            options={REASONS.map((r) => ({ value: r, label: r, disabled: !canManage }))}
          />
          <div className="flex flex-wrap items-center gap-2">
            <Input
              aria-label="Reason shown at return"
              placeholder="Or type the reason"
              value={why}
              maxLength={60}
              disabled={!canManage}
              onChange={(e) => setWhy(e.target.value)}
              className="h-9 max-w-xs"
            />
            {canManage && dirty ? (
              <Button type="button" size="sm" onClick={() => save()} disabled={pending}>
                Save
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  );
}
