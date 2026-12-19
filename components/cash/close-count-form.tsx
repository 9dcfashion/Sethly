"use client";

import { useState } from "react";
import { CircleAlert, Lock } from "lucide-react";
import { runConfirm } from "@/components/settings/run-confirm";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Field, MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { closeDayCountedAction } from "@/lib/cash/actions";
import { needsReason, suggestedClosingFloat, variance } from "@/lib/cash/drawer";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { VarianceBadge } from "./drawer-panel";
import { NoteCount, type CountValue } from "./note-count";

/**
 * Close the day with the drawer count (the Z report): count by notes or type the
 * total, short / over shown live, a reason when it is more than the business allows,
 * what stays in the drawer for tomorrow. Closing also closes the open shift, locks the
 * day's bills and sends the night report and the exceptions to the owner.
 */
export function CloseCountForm({
  outletId,
  outletName,
  date,
  dateLabel,
  isToday,
  expectedPaise,
  openingFloatPaise,
  thresholdPaise,
  runningOrders,
  recipients,
  hasOpenShift,
  children,
}: {
  outletId: string;
  outletName: string;
  date: string;
  dateLabel: string;
  isToday: boolean;
  expectedPaise: number;
  openingFloatPaise: number;
  thresholdPaise: number;
  runningOrders: number;
  recipients: string | null;
  hasOpenShift: boolean;
  children?: React.ReactNode;
}) {
  const router = useRouter();
  const [count, setCount] = useState<CountValue>({ totalPaise: null, counts: null });
  const [reason, setReason] = useState("");
  const [note, setNote] = useState("");
  const [keep, setKeep] = useState<string | null>(null);
  const counted = count.totalPaise;
  const v = counted === null ? null : variance(expectedPaise, counted, formatINR);
  const reasonNeeded = v !== null && needsReason(v.differencePaise, thresholdPaise);
  const keepPaise = keep === null ? suggestedClosingFloat(openingFloatPaise, counted) : rupeesToPaise(keep);
  const keepError = keepPaise === null || keepPaise < 0 ? "Enter an amount" : counted !== null && keepPaise > counted ? "More than you counted" : null;
  const ready = counted !== null && !keepError && (!reasonNeeded || reason.trim().length >= 3);

  async function close(): Promise<boolean> {
    if (counted === null) return false;
    const done = await runConfirm(
      () =>
        closeDayCountedAction({
          outlet_id: outletId,
          date,
          counted_cash_paise: counted,
          denominations: count.counts,
          variance_reason: reason.trim() || null,
          note: note.trim() || null,
          closing_float_paise: keepPaise,
          expected_cash_paise: expectedPaise,
        }),
      recipients ? "Day closed. The night report is on its way." : "Day closed.",
    );
    router.refresh();
    return done;
  }

  return (
    <section aria-labelledby="count-cash-title" className="rounded-2xl border bg-card p-4 shadow-xs sm:p-5">
      <h2 id="count-cash-title" className="font-semibold">
        Count the drawer and close the day
      </h2>
      <p className="mb-4 text-xs text-muted-foreground">
        {isToday ? "Today" : dateLabel} at {outletName}
        {hasOpenShift ? " · closes the open shift too" : ""}
      </p>

      {children}

      <div className="mt-5 grid gap-4" id="cash-counted">
        <NoteCount id="day-count" value={count} onChange={setCount} />
        {v ? <VarianceBadge status={v.status} text={v.text} /> : null}
        {reasonNeeded ? (
          <Field label="Why does it not match?" htmlFor="day-reason" required hint="The owner sees this in the night report.">
            <Textarea id="day-reason" rows={2} maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="For example: ₹150 not found, Ravi to explain" />
          </Field>
        ) : null}
        <Field
          label="Leave in the drawer for tomorrow"
          htmlFor="day-keep"
          error={keepError && counted !== null ? keepError : null}
          hint={counted !== null && keepPaise !== null && !keepError ? `${formatINR(counted - keepPaise)} goes with the owner or to the bank.` : "Change for tomorrow's first customers."}
        >
          <MoneyInput
            id="day-keep"
            value={keep ?? paiseToRupees(suggestedClosingFloat(openingFloatPaise, counted))}
            onChange={(e) => setKeep(e.target.value)}
            className="h-11"
          />
        </Field>
        <Field label="Note for the owner" htmlFor="close-note" hint="Optional.">
          <Textarea id="close-note" value={note} maxLength={500} rows={2} onChange={(e) => setNote(e.target.value)} />
        </Field>

        <ConfirmDialog
          title={`Close ${isToday ? "today" : dateLabel}?`}
          confirmLabel="Close day & send report"
          onConfirm={close}
          description={
            counted !== null && v ? (
              <>
                Counted {formatINR(counted)} against {formatINR(expectedPaise)} expected: {v.text.toLowerCase()}. The count cannot be changed
                after closing, and the day&apos;s bills can then be cancelled only with a manager&apos;s PIN.
              </>
            ) : undefined
          }
          trigger={
            <Button variant="brand" size="lg" className="w-full" disabled={!ready}>
              <Lock aria-hidden /> Close day &amp; send report
            </Button>
          }
        >
          <div className="grid gap-2 text-sm">
            {runningOrders > 0 ? (
              <p className="flex items-start gap-2 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-amber-950">
                <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" aria-hidden />
                {runningOrders === 1 ? "1 order is still open." : `${runningOrders} orders are still open.`} It will not be in this report.
              </p>
            ) : null}
            {!isToday ? <p className="rounded-lg bg-muted px-3 py-2">You are closing a past day, {dateLabel}.</p> : null}
            <p className="text-muted-foreground">
              {recipients
                ? `The night report and any exceptions go to ${recipients}.`
                : "No night report will be sent: there is no business email or mobile number to send it to."}
            </p>
          </div>
        </ConfirmDialog>
        {!ready ? (
          <p className="-mt-2 text-center text-xs text-muted-foreground">
            {counted === null ? "Count the cash to close the day." : reasonNeeded ? "Say why the cash does not match." : ""}
          </p>
        ) : null}
      </div>
    </section>
  );
}
