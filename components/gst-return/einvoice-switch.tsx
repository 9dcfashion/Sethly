"use client";

import { useState } from "react";
import { Switch } from "@/components/ui/switch";
import { saveGstSettingsAction } from "@/lib/gst-return/actions";
import { useAction } from "@/lib/use-action";

/** Owner setting: e-invoicing applies when turnover crossed ₹5 crore in any year since 2017-18. */
export function EinvoiceSwitch({ enabled }: { enabled: boolean }) {
  const [on, setOn] = useState(enabled);
  const { run, pending } = useAction();
  return (
    <label className="flex cursor-pointer items-start gap-3">
      <Switch
        checked={on}
        disabled={pending}
        className="mt-0.5"
        onCheckedChange={(next) => {
          setOn(next);
          run(() => saveGstSettingsAction({ einvoice_enabled: next }), {
            success: (r) => (next ? `E-invoicing is on${r.hsnDigits ? `. HSN codes now print with ${r.hsnDigits} digits.` : ""}` : "E-invoicing is off"),
            onError: () => setOn(!next),
          });
        }}
      />
      <span className="text-sm">
        <span className="block font-medium">E-invoicing (turnover above ₹5 crore)</span>
        <span className="block text-muted-foreground">
          Adds an e-invoice JSON download for B2B bills and credit notes, ready to upload on the IRP portal. Bills then print 6-digit HSN codes.
        </span>
      </span>
    </label>
  );
}
