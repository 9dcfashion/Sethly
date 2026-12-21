"use client";

import { useEffect, useEffectEvent, useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { Loader2, RefreshCw } from "lucide-react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatDate } from "@/lib/dates";
import { switchToRegularAction } from "@/lib/gst-settings/actions";
import { useAction } from "@/lib/use-action";

/**
 * D28: the bill that takes the year past the composition limit is refused as a bill of supply.
 * Right there on the pay screen the owner taps "Switch to regular GST", confirms once, and the
 * same bill is saved as the first tax invoice of the new series: 2 taps, nothing typed again.
 * Someone who cannot switch asks the owner (who can switch from their phone) and taps
 * "Check again".
 *
 * `taxOn` is the till's own view (the bill is worked out with GST); when it turns on after the
 * switch, `onReady` saves the bill with the payment already entered.
 */
export function CompositionSwitchInline({ canSwitch, taxOn, onReady }: { canSwitch: boolean; taxOn: boolean; onReady: () => void }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [refreshing, startRefresh] = useTransition();
  const [open, setOpen] = useState(false);
  const [prefix, setPrefix] = useState("INV");
  const [checked, setChecked] = useState(false);
  const [switched, setSwitched] = useState(false);
  const waiting = useRef(false);
  const fire = useEffectEvent(() => onReady());

  useEffect(() => {
    if (taxOn && waiting.current) {
      waiting.current = false;
      fire();
    }
  }, [taxOn]);

  function reload() {
    waiting.current = true;
    startRefresh(() => router.refresh());
  }

  if (taxOn) {
    return (
      <p className="mt-2 flex items-center gap-1.5 text-sm">
        <Loader2 className="size-4 animate-spin" aria-hidden /> Regular GST is on: saving this bill as a tax invoice. If it does not save by itself, tap Try again.
      </p>
    );
  }

  if (!canSwitch) {
    return (
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <p className="min-w-0 flex-1 text-sm">
          {checked && !refreshing && !taxOn ? "Not switched yet. " : ""}Ask the owner to tap Switch to regular GST (Home screen, also on their phone), then tap Check again.
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={refreshing}
          onClick={() => {
            setChecked(true);
            reload();
          }}
        >
          {refreshing ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />} Check again
        </Button>
      </div>
    );
  }

  const busy = pending || refreshing;
  return (
    <div className="mt-2">
      {switched && !busy && !taxOn ? (
        <p className="text-sm">Switched to regular GST. Tap Try again to save this bill as a tax invoice.</p>
      ) : (
        <Button type="button" size="sm" disabled={busy || switched} onClick={() => setOpen(true)}>
          {busy ? <Loader2 className="animate-spin" aria-hidden /> : null}
          {busy ? "Saving as a tax invoice…" : "Switch to regular GST"}
        </Button>
      )}
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Switch to regular GST from this bill?</AlertDialogTitle>
            <AlertDialogDescription>
              This bill and every later one is a tax invoice with GST, in a new bill series starting at 1. Sales to other states are allowed. Bills already made
              stay bills of supply. Then tell the GST office within 7 days: the GST returns page lists CMP-04, CMP-08 and ITC-01 with their amounts.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <div className="grid gap-1">
            <Label htmlFor="cmp-inline-prefix">New bill numbers start with</Label>
            <Input id="cmp-inline-prefix" value={prefix} maxLength={3} onChange={(e) => setPrefix(e.target.value.toUpperCase())} />
          </div>
          <AlertDialogFooter>
            <AlertDialogCancel>Not now</AlertDialogCancel>
            <AlertDialogAction
              disabled={pending || !prefix.trim()}
              onClick={() =>
                run(() => switchToRegularAction({ prefix }), {
                  success: (r) => `Regular GST from ${formatDate(r.effectiveFrom)}. Saving this bill as a tax invoice.`,
                  onSuccess: () => {
                    setSwitched(true);
                    reload();
                  },
                })
              }
            >
              Switch and save the bill
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
