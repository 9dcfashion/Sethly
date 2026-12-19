"use client";

import { useState } from "react";
import { Loader2, Lock, LockOpen } from "lucide-react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { lockMonthAction, unlockMonthAction } from "@/lib/gst-return/actions";
import { useAction } from "@/lib/use-action";

/**
 * Lock the month after filing: one tap, with Undo in the toast (a lock is easy to
 * reverse, so no second "are you sure"). Unlocking asks for a reason, which is audited.
 */
export function GstLockControl({
  month,
  label,
  locked,
  lockedText,
  canLock,
  ended,
}: {
  month: string;
  label: string;
  locked: boolean;
  /** "Locked on 11/12/2026 by Priya · GSTR-1 filed" */
  lockedText: string | null;
  canLock: boolean;
  ended: boolean;
}) {
  const { run, pending } = useAction();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);

  function lock() {
    run(() => lockMonthAction({ month }), {
      onSuccess: () =>
        toast.success(`${label} is locked`, {
          description: "Bills and credit notes dated in it can no longer be added or cancelled.",
          action: {
            label: "Undo",
            onClick: () => run(() => unlockMonthAction({ month, reason: "Locked by mistake (undo)" }), { success: `${label} is open again` }),
          },
        }),
    });
  }

  if (locked) {
    return (
      <div className="flex flex-wrap items-center gap-3">
        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-200 bg-emerald-50 px-3 py-1 text-sm font-medium text-emerald-800">
          <Lock className="size-3.5" aria-hidden /> {lockedText ?? "Locked"}
        </span>
        {canLock ? (
          <ConfirmDialog
            trigger={
              <Button variant="outline" size="sm">
                <LockOpen /> Unlock
              </Button>
            }
            title={`Unlock ${label}?`}
            description="Bills dated in this month can be added and cancelled again. Say why: it is kept in the activity log. If the return is already filed, the change goes in next month's return as an amendment."
            confirmLabel="Unlock"
            onConfirm={async () => {
              if (reason.trim().length < 3) {
                setError("Say why the month is being unlocked");
                return false;
              }
              const result = await unlockMonthAction({ month, reason });
              if (!result.ok) {
                setError(result.error);
                return false;
              }
              toast.success(`${label} is open again`);
              setReason("");
              setError(null);
            }}
          >
            <div className="grid gap-1.5">
              <label htmlFor="unlock-reason" className="text-sm font-medium">
                Reason
              </label>
              <Textarea
                id="unlock-reason"
                value={reason}
                onChange={(e) => setReason(e.target.value)}
                maxLength={200}
                placeholder="e.g. Wrong GSTIN on a bill, correcting before filing"
                aria-invalid={!!error}
              />
              {error ? (
                <p className="text-xs text-destructive" role="alert">
                  {error}
                </p>
              ) : null}
            </div>
          </ConfirmDialog>
        ) : null}
      </div>
    );
  }

  if (!ended) {
    return <p className="text-sm text-muted-foreground">You can lock {label} once it has ended and its return is filed.</p>;
  }
  if (!canLock) {
    return <p className="text-sm text-muted-foreground">Not locked yet. The owner locks the month after the return is filed.</p>;
  }
  return (
    <div className="flex flex-wrap items-center gap-3">
      <Button onClick={lock} disabled={pending}>
        {pending ? <Loader2 className="animate-spin" aria-hidden /> : <Lock />} Lock {label}
      </Button>
      <p className="text-sm text-muted-foreground">After filing, lock the month so no one adds or cancels a bill in it.</p>
    </div>
  );
}
