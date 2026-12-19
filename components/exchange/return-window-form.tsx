"use client";

import { useState } from "react";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { Field } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Input } from "@/components/ui/input";
import { saveReturnWindowAction } from "@/lib/exchange/actions";
import { useAction } from "@/lib/use-action";

const RADIO = "mt-0.5 accent-[var(--primary)]";

/**
 * Settings → Invoice: how long after a sale a return or exchange is accepted.
 * Outside the window the cashier sees a warning, and only the owner or a manager
 * can take it (with a reason, kept in the log).
 */
export function ReturnWindowForm({ enabled, days, defaultText }: { enabled: boolean; days: number; defaultText: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [on, setOn] = useState(enabled);
  const [text, setText] = useState(String(days));
  const [error, setError] = useState<string | null>(null);

  return (
    <form
      noValidate
      className="grid gap-3 rounded-xl border bg-card p-4"
      onSubmit={(e) => {
        e.preventDefault();
        run(() => saveReturnWindowAction({ enabled: on, days: on ? text : days }), {
          success: "Return window saved",
          silentError: true,
          onError: (message) => setError(message),
          onSuccess: () => {
            setError(null);
            router.refresh();
          },
        });
      }}
    >
      <fieldset className="grid gap-2">
        <legend className="mb-1.5 text-sm font-medium">How long after a sale do you take returns and exchanges?</legend>
        <label className="flex items-start gap-2 text-sm">
          <input type="radio" name="return-window" className={RADIO} checked={on} onChange={() => setOn(true)} />
          <span>Within a number of days</span>
        </label>
        {on ? (
          <Field label="Days" htmlFor="return_window_days" error={error ?? undefined} className="ml-6 max-w-40" hint="0 = on the day of purchase only">
            <Input
              id="return_window_days"
              type="number"
              min={0}
              max={365}
              inputMode="numeric"
              className="tabular"
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                setError(null);
              }}
            />
          </Field>
        ) : null}
        <label className="flex items-start gap-2 text-sm">
          <input type="radio" name="return-window" className={RADIO} checked={!on} onChange={() => setOn(false)} />
          <span>
            Any time
            <span className="block text-xs text-muted-foreground">No warning at the counter.</span>
          </span>
        </label>
        <p className="text-xs text-muted-foreground">
          {defaultText} Older bills show a warning on the return screen; the owner or a manager can still accept them with a reason.
        </p>
      </fieldset>
      <div className="flex justify-end">
        <SubmitButton pending={pending} pendingText="Saving…">
          Save
        </SubmitButton>
      </div>
    </form>
  );
}
