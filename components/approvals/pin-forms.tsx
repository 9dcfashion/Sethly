"use client";

import { useState } from "react";
import { KeyRound } from "lucide-react";
import { toast } from "sonner";
import { Field } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { saveControlSettingsAction, setMyPinAction, setStaffPinAction } from "@/lib/approvals/actions";
import { isValidPin, isWeakPin } from "@/lib/approvals/types";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

function pinProblem(pin: string): string | null {
  if (!isValidPin(pin)) return "The PIN is 4 to 6 digits";
  if (isWeakPin(pin)) return "Too easy to guess. Avoid 1111 or 1234.";
  return null;
}

function PinInput(props: { id: string; value: string; onChange: (v: string) => void; autoFocus?: boolean; label: string }) {
  return (
    <Input
      id={props.id}
      type="password"
      inputMode="numeric"
      autoComplete="new-password"
      maxLength={6}
      autoFocus={props.autoFocus}
      aria-label={props.label}
      value={props.value}
      onChange={(e) => props.onChange(e.target.value.replace(/\D/g, "").slice(0, 6))}
      className="tabular h-12 text-center text-2xl tracking-[0.5em]"
    />
  );
}

/** "My approval PIN": set or change it (typed twice). */
export function MyPinForm({ hasPin }: { hasPin: boolean }) {
  const router = useRouter();
  const [pin, setPin] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  return (
    <form
      className="grid gap-3 sm:max-w-xs"
      onSubmit={async (e) => {
        e.preventDefault();
        const problem = pinProblem(pin) ?? (pin !== confirm ? "The two PINs do not match" : null);
        if (problem) return setError(problem);
        setBusy(true);
        const result = await setMyPinAction({ pin, confirm }).catch(() => null);
        setBusy(false);
        if (!result) return setError("Could not reach the server. Try again.");
        if (!result.ok) return setError(result.error);
        toast.success(hasPin ? "PIN changed" : "PIN set. You can now approve on any cashier's screen.");
        setPin("");
        setConfirm("");
        router.refresh();
      }}
    >
      <Field label={hasPin ? "New PIN" : "Choose a PIN"} htmlFor="my-pin" hint="4 to 6 digits. Keep it to yourself.">
        <PinInput id="my-pin" label="PIN" value={pin} onChange={(v) => { setPin(v); setError(null); }} />
      </Field>
      <Field label="Type it again" htmlFor="my-pin-2" error={error}>
        <PinInput id="my-pin-2" label="PIN again" value={confirm} onChange={(v) => { setConfirm(v); setError(null); }} />
      </Field>
      <Button type="submit" disabled={busy || pin.length < 4}>
        <KeyRound aria-hidden /> {hasPin ? "Change PIN" : "Set PIN"}
      </Button>
    </form>
  );
}

/** On the staff screen: the owner sets (or resets and unlocks) an approver's PIN. */
export function StaffPinButton({ userId, name, hasPin, locked }: { userId: string; name: string; hasPin: boolean; locked: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [pin, setPin] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <KeyRound aria-hidden /> {locked ? "Unlock PIN" : hasPin ? "Reset PIN" : "Set PIN"}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(next) => {
          setOpen(next);
          if (!next) {
            setPin("");
            setError(null);
          }
        }}
      >
        <DialogContent className="sm:max-w-sm">
          <DialogHeader>
            <DialogTitle>Approval PIN for {name}</DialogTitle>
            <DialogDescription>
              They type it on a cashier&apos;s screen to approve discounts, cancellations and reprints. Tell them the PIN; they can change it
              under Approvals.
            </DialogDescription>
          </DialogHeader>
          <form
            className="grid gap-4"
            onSubmit={async (e) => {
              e.preventDefault();
              const problem = pinProblem(pin);
              if (problem) return setError(problem);
              setBusy(true);
              const result = await setStaffPinAction({ user_id: userId, pin }).catch(() => null);
              setBusy(false);
              if (!result) return setError("Could not reach the server. Try again.");
              if (!result.ok) return setError(result.error);
              toast.success(`PIN saved for ${name}`);
              setOpen(false);
              setPin("");
              router.refresh();
            }}
          >
            <Field label="PIN" htmlFor={`pin-${userId}`} error={error}>
              <PinInput id={`pin-${userId}`} label="PIN" autoFocus value={pin} onChange={(v) => { setPin(v); setError(null); }} />
            </Field>
            <DialogFooter>
              <Button type="submit" disabled={busy || pin.length < 4}>
                Save PIN
              </Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Free reprints, the cash difference that needs a reason, the closed-day lock. */
export function ControlRulesForm({
  freeReprints,
  varianceRupees,
  lockClosedDays,
  backdateHours,
}: {
  freeReprints: number;
  varianceRupees: number;
  lockClosedDays: boolean;
  /** Wave 2: an offline bill older than this needs the manager's OK. Undefined before the migration. */
  backdateHours?: number;
}) {
  const router = useRouter();
  const [hours, setHours] = useState(backdateHours === undefined ? "" : String(backdateHours));
  const [reprints, setReprints] = useState(String(freeReprints));
  const [threshold, setThreshold] = useState(String(varianceRupees));
  const [lock, setLock] = useState(lockClosedDays);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <form
      className="grid gap-4 sm:max-w-md"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        const result = await saveControlSettingsAction({
          free_reprints: reprints,
          variance_reason_rupees: threshold,
          lock_closed_days: lock,
          ...(backdateHours === undefined ? {} : { offline_backdate_hours: hours }),
        }).catch(() => null);
        setBusy(false);
        if (!result) return setError("Could not reach the server. Try again.");
        if (!result.ok) return setError(result.error);
        toast.success("Saved");
        router.refresh();
      }}
    >
      <Field label="Reprints of a bill without a PIN" htmlFor="rule-reprints" hint="After these, a manager approves each reprint.">
        <Input id="rule-reprints" inputMode="numeric" value={reprints} onChange={(e) => setReprints(e.target.value.replace(/\D/g, ""))} className="w-24" />
      </Field>
      <Field label="Cash difference that needs a reason (₹)" htmlFor="rule-variance" hint="When a shift or the day closes short or over by more than this.">
        <Input id="rule-variance" inputMode="decimal" value={threshold} onChange={(e) => setThreshold(e.target.value)} className="w-32" />
      </Field>
      {backdateHours === undefined ? null : (
        <Field
          label="Offline bills older than (hours) need a manager's OK"
          htmlFor="rule-backdate"
          hint="A bill made on a tablet without internet and sent later. A tablet whose clock was set back always needs the OK."
        >
          <Input id="rule-backdate" inputMode="numeric" value={hours} onChange={(e) => setHours(e.target.value.replace(/\D/g, ""))} className="w-24" />
        </Field>
      )}
      <label className="flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 text-sm">
        <span>
          <span className="block font-medium">Lock a day once it is closed</span>
          <span className="block text-xs text-muted-foreground">Cancelling its bills then needs a manager&apos;s PIN.</span>
        </span>
        <Switch checked={lock} onCheckedChange={setLock} />
      </label>
      {error ? (
        <p className="text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}
      <Button type="submit" disabled={busy} className="w-fit">
        Save rules
      </Button>
    </form>
  );
}
