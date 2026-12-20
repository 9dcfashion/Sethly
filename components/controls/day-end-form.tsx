"use client";

import { useState } from "react";
import { MoonStar } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { setDayEndAction } from "@/lib/controls/actions";
import { DAY_END_CHOICES, dayEndLabel } from "@/lib/controls/types";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/**
 * "The day ends at": for an outlet open past midnight, the night shift is one business day
 * for the drawer, shifts and Day close (bills keep their calendar date for GST).
 */
export function DayEndForm({ outletId, dayEndsAt }: { outletId: string; dayEndsAt: string }) {
  const router = useRouter();
  const [value, setValue] = useState(dayEndsAt);
  const [busy, setBusy] = useState(false);
  const changed = value !== dayEndsAt;
  return (
    <form
      className="flex flex-wrap items-center gap-2 text-sm"
      onSubmit={async (e) => {
        e.preventDefault();
        setBusy(true);
        try {
          const r = await setDayEndAction({ outlet_id: outletId, day_ends_at: value });
          if (!r.ok) return void toast.error(r.error);
          toast.success(value === "00:00" ? "The day ends at midnight" : `The day now ends at ${dayEndLabel(value)}`);
          router.refresh();
        } catch {
          toast.error("Could not reach the server.");
        } finally {
          setBusy(false);
        }
      }}
    >
      <MoonStar className="size-4 text-muted-foreground" aria-hidden />
      <label htmlFor="day-ends-at" className="text-muted-foreground">
        The business day ends at
      </label>
      <select
        id="day-ends-at"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        className="h-9 rounded-md border bg-background px-2 text-sm"
      >
        {DAY_END_CHOICES.map((c) => (
          <option key={c} value={c}>
            {dayEndLabel(c)}
          </option>
        ))}
      </select>
      {changed ? (
        <Button type="submit" size="sm" className="h-9" disabled={busy}>
          Save
        </Button>
      ) : null}
    </form>
  );
}
