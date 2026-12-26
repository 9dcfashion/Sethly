"use client";

import { useState } from "react";
import { Send } from "lucide-react";
import { Field } from "@/components/shared/field";
import { PhoneInput } from "@/components/shared/phone-input";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { useAction } from "@/lib/use-action";
import { saveReportWhatsappAction, sendDailyReportNowAction } from "@/app/app/(shell)/settings/actions";

/**
 * Settings → Notifications: the owner's WhatsApp for the daily sales report (and the night report),
 * with "Send yesterday's report now" to check that it arrives.
 */
export function DailyReportForm({
  initial,
  hasShop,
  whatsappOn,
}: {
  /** +91XXXXXXXXXX or null. */
  initial: string | null;
  /** The business has an active shop outlet (the daily sales report covers shops). */
  hasShop: boolean;
  whatsappOn: boolean;
}) {
  const save = useAction();
  const send = useAction();
  const [value, setValue] = useState(initial ?? "");
  const [saved, setSaved] = useState(initial ?? "");
  const [error, setError] = useState<string | null>(null);
  const dirty = value !== saved;

  return (
    <form
      className="rounded-xl border bg-card p-3.5"
      onSubmit={(e) => {
        e.preventDefault();
        setError(null);
        save.run(() => saveReportWhatsappAction({ report_whatsapp: value || null }), {
          success: (d) => (d.report_whatsapp ? "Number for reports saved" : "Daily sales report switched off"),
          onSuccess: (d) => {
            setValue(d.report_whatsapp ?? "");
            setSaved(d.report_whatsapp ?? "");
          },
          onError: (message, fieldErrors) => setError(fieldErrors?.report_whatsapp?.[0] ?? message),
        });
      }}
    >
      <p className="text-sm font-medium">Daily sales report on WhatsApp</p>
      <p className="text-sm text-muted-foreground">
        {hasShop
          ? "Every night at 11 pm the day's shop sales go to this number: the total, B2B and B2C, cash, UPI and card, sales on credit, returns, discounts and the top items. A day without any bill is skipped."
          : "The night report after Day close goes to this number."}{" "}
        {hasShop ? "The night report after Day close goes here too. " : ""}Leave it empty to stop.
      </p>
      <div className="mt-3 flex flex-wrap items-start gap-3">
        <Field
          htmlFor="report_whatsapp"
          error={error}
          hint="B2B is a bill with the buyer's GSTIN; every other bill is B2C."
          className="min-w-64 flex-1"
        >
          <PhoneInput
            id="report_whatsapp"
            name="report_whatsapp"
            value={value}
            onChange={(v) => {
              setValue(v);
              setError(null);
            }}
            invalid={!!error}
            placeholder="Owner's WhatsApp number"
          />
        </Field>
        <SubmitButton pending={save.pending} disabled={save.pending || !dirty}>
          Save number
        </SubmitButton>
      </div>
      {!whatsappOn && saved ? (
        <p className="mt-2 text-xs text-amber-700">WhatsApp is switched off above, so no report is sent.</p>
      ) : null}
      {hasShop && saved && !dirty && whatsappOn ? (
        <div className="mt-3 flex flex-wrap items-center gap-2 border-t pt-3">
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={send.pending}
            onClick={() => send.run(() => sendDailyReportNowAction({ date: null }), { success: "Yesterday's report is on its way" })}
          >
            <Send className="size-4" aria-hidden />
            Send yesterday&apos;s report now
          </Button>
          <span className="text-xs text-muted-foreground">To check that it arrives.</span>
        </div>
      ) : null}
    </form>
  );
}
