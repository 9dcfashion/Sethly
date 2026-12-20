"use client";

import { useState } from "react";
import { setRequiresPrescriptionAction } from "@/lib/batches/actions";
import { useAction } from "@/lib/use-action";

/** On a product: "Needs a prescription (Schedule H)". The till then asks for the doctor and the patient. */
export function PrescriptionToggle({ productId, initial, disabled }: { productId: string; initial: boolean; disabled: boolean }) {
  const { run, pending } = useAction();
  const [on, setOn] = useState(initial);
  return (
    <label className="mt-4 flex min-h-11 items-center gap-3 rounded-xl border bg-card px-4 py-3 text-sm">
      <input
        type="checkbox"
        className="size-5"
        checked={on}
        disabled={disabled || pending}
        onChange={(e) => {
          const next = e.target.checked;
          setOn(next);
          run(() => setRequiresPrescriptionAction({ product_id: productId, value: next }), {
            success: next ? "The till will ask for the prescription" : "No prescription needed",
            onError: () => setOn(!next),
          });
        }}
      />
      <span>
        <span className="font-medium">Needs a prescription (Schedule H / H1)</span>
        <span className="block text-muted-foreground">The till asks for the doctor, registration number and patient, kept in the prescription register.</span>
      </span>
    </label>
  );
}
