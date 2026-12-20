"use client";

import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { SlidersHorizontal } from "lucide-react";
import { useForm, useWatch } from "react-hook-form";
import { applyFieldErrors } from "@/components/parties/form-utils";
import { Field } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { adjustPointsAction } from "@/lib/loyalty/actions";
import { pointsLabel } from "@/lib/loyalty/format";
import { ADJUST_POINTS_MAX, adjustPointsSchema, type AdjustPointsData, type AdjustPointsInput } from "@/lib/loyalty/schema";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

/** Owner-only: add or take away a guest's points, with a reason (kept in the activity log). */
export function AdjustPointsDialog({ customerId, guestName, points }: { customerId: string; guestName: string; points: number }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();
  const { run, pending } = useAction();
  const form = useForm<AdjustPointsInput, unknown, AdjustPointsData>({
    resolver: zodResolver(adjustPointsSchema),
    defaultValues: { customer_id: customerId, direction: "add", points: "", note: "" },
  });
  const { errors } = form.formState;
  const direction = useWatch({ control: form.control, name: "direction" });

  const onSubmit = form.handleSubmit((values) =>
    run(() => adjustPointsAction(values), {
      success: (data) => `${guestName} now has ${pointsLabel(data.points)}`,
      onSuccess: () => {
        setOpen(false);
        form.reset({ customer_id: customerId, direction: "add", points: "", note: "" }, { keepFieldsRef: true });
        router.refresh();
      },
      onError: (_e, fieldErrors) => applyFieldErrors(form.setError, fieldErrors),
    }),
  );

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <DialogTrigger asChild>
        <Button type="button" variant="outline" size="sm" className="h-11 sm:h-9">
          <SlidersHorizontal aria-hidden /> Change points
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Change {guestName}&apos;s points</DialogTitle>
          <DialogDescription>They have {pointsLabel(points)} now. The reason is kept in the activity log.</DialogDescription>
        </DialogHeader>
        <form noValidate onSubmit={onSubmit} className="grid gap-4">
          <div className="grid grid-cols-2 gap-2" role="radiogroup" aria-label="Add or take away">
            {(["add", "remove"] as const).map((d) => (
              <label
                key={d}
                className={cn(
                  "flex h-11 cursor-pointer items-center justify-center rounded-lg border text-sm font-medium",
                  direction === d ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted",
                )}
              >
                <input type="radio" value={d} className="sr-only" {...form.register("direction")} />
                {d === "add" ? "Add points" : "Take away"}
              </label>
            ))}
          </div>
          <Field label="Points" htmlFor="adjust-points" required error={errors.points?.message}>
            <Input
              id="adjust-points"
              type="number"
              inputMode="numeric"
              min={1}
              max={ADJUST_POINTS_MAX}
              className="tabular h-11 max-w-40"
              aria-invalid={!!errors.points}
              {...form.register("points")}
            />
          </Field>
          <Field label="Reason" htmlFor="adjust-note" required error={errors.note?.message} hint="For example: welcome points, or a bill typed twice.">
            <Textarea id="adjust-note" rows={2} maxLength={200} aria-invalid={!!errors.note} {...form.register("note")} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" className="h-11" onClick={() => setOpen(false)} disabled={pending}>
              Cancel
            </Button>
            <SubmitButton pending={pending} pendingText="Saving…" className="h-11">
              Save
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
