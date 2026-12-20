"use client";

import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { saveOutletRestaurantGstAction } from "@/lib/gst-settings/actions";
import { useAction } from "@/lib/use-action";

export interface OutletGstRow {
  id: string;
  name: string;
  /** null = each dish's own rate. */
  rate: 5 | 18 | null;
}

const CHOICES: Array<{ value: "dish" | "5" | "18"; title: string; detail: string }> = [
  { value: "5", title: "5%, no input credit", detail: "A standalone restaurant or café, or a counter inside someone else's hotel." },
  { value: "18", title: "18% with input credit", detail: "Your own hotel's restaurant, when last year's room rate was above ₹7,500 a night." },
  { value: "dish", title: "As set on each dish", detail: "Keep the rate typed on every dish." },
];

/**
 * Settings → Restaurant: GST on food served at each outlet (D19). One tap saves it; the
 * cashier never chooses a rate. Catering (SAC 996334), rooms and packed shelf goods keep theirs.
 */
export function OutletGstSettings({ outlets }: { outlets: OutletGstRow[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">GST on food served here</CardTitle>
        <p className="text-sm text-muted-foreground">
          Food and drinks served (dine-in, takeaway, room service, delivery) are taxed by the place, not by the dish.
        </p>
      </CardHeader>
      <CardContent className="grid gap-5">
        {outlets.map((o) => (
          <OutletGstChoice key={o.id} outlet={o} showName={outlets.length > 1} />
        ))}
      </CardContent>
    </Card>
  );
}

function OutletGstChoice({ outlet, showName }: { outlet: OutletGstRow; showName: boolean }) {
  const [value, setValue] = useState<"dish" | "5" | "18">(outlet.rate === null ? "dish" : outlet.rate === 18 ? "18" : "5");
  const { run, pending } = useAction();

  function choose(next: string) {
    const previous = value;
    const choice = next as "dish" | "5" | "18";
    setValue(choice);
    run(() => saveOutletRestaurantGstAction({ outlet_id: outlet.id, rate: choice === "dish" ? null : Number(choice) }), {
      success: choice === "dish" ? "Each dish keeps its own GST rate" : `Food at ${outlet.name} is now billed at ${choice}% GST`,
      onError: () => setValue(previous),
    });
  }

  return (
    <fieldset className="grid gap-2" disabled={pending}>
      {showName ? <legend className="mb-1 text-sm font-medium">{outlet.name}</legend> : null}
      <RadioGroup value={value} onValueChange={choose} className="grid gap-2 sm:grid-cols-3">
        {CHOICES.map((c) => {
          const id = `gst-${outlet.id}-${c.value}`;
          return (
            <Label
              key={c.value}
              htmlFor={id}
              className="flex cursor-pointer items-start gap-3 rounded-lg border p-3 font-normal has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/5"
            >
              <RadioGroupItem id={id} value={c.value} className="mt-0.5" />
              <span className="grid gap-0.5">
                <span className="text-sm font-medium">{c.title}</span>
                <span className="text-xs text-muted-foreground">{c.detail}</span>
              </span>
            </Label>
          );
        })}
      </RadioGroup>
    </fieldset>
  );
}
