"use client";

import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { applyFieldErrors } from "@/components/parties/form-utils";
import { Field, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Textarea } from "@/components/ui/textarea";
import { dateParts, MONTHS } from "@/lib/guests/format";
import { saveGuestDetailsAction } from "@/lib/guests/actions";
import { guestDetailsSchema, type GuestDetailsData, type GuestDetailsInput } from "@/lib/guests/schema";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

const DAYS = Array.from({ length: 31 }, (_, i) => i + 1);

/** Birthday, anniversary (day and month only) and a note: allergies, likes, usual table. */
export function GuestDetailsForm({
  customerId,
  birthday,
  anniversary,
  notes,
  canManage,
}: {
  customerId: string;
  birthday: string | null;
  anniversary: string | null;
  notes: string | null;
  canManage: boolean;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const b = dateParts(birthday);
  const a = dateParts(anniversary);
  const form = useForm<GuestDetailsInput, unknown, GuestDetailsData>({
    resolver: zodResolver(guestDetailsSchema),
    defaultValues: {
      customer_id: customerId,
      birthday_day: b ? String(b.day) : "",
      birthday_month: b ? String(b.month) : "",
      birthday_year: b?.year ?? null,
      anniversary_day: a ? String(a.day) : "",
      anniversary_month: a ? String(a.month) : "",
      anniversary_year: a?.year ?? null,
      notes: notes ?? "",
    },
  });
  const { errors, isDirty } = form.formState;

  const onSubmit = form.handleSubmit((values) =>
    run(() => saveGuestDetailsAction(values), {
      success: "Guest details saved",
      onSuccess: () => {
        form.reset(form.getValues(), { keepFieldsRef: true });
        router.refresh();
      },
      onError: (_error, fieldErrors) => applyFieldErrors(form.setError, fieldErrors),
    }),
  );

  const birthdayError = errors.birthday_day?.message ?? errors.birthday_month?.message;
  const anniversaryError = errors.anniversary_day?.message ?? errors.anniversary_month?.message;

  return (
    <form noValidate onSubmit={onSubmit} aria-labelledby="guest-details-title" className="rounded-xl border bg-card p-4 sm:p-5">
      <h2 id="guest-details-title" className="text-sm font-semibold">
        About this guest
      </h2>
      <p className="mt-0.5 mb-4 text-xs text-muted-foreground">
        Birthdays show up in &quot;Birthdays this week&quot;. Staff see the note when they open the guest.
      </p>
      <fieldset disabled={!canManage || pending} className="grid gap-4">
        <Field label="Birthday" error={birthdayError ?? null} hint="Day and month are enough">
          <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-2">
            <NativeSelect aria-label="Birthday day" aria-invalid={!!errors.birthday_day} {...form.register("birthday_day")}>
              <option value="">Day</option>
              {DAYS.map((d) => (
                <option key={d} value={String(d)}>
                  {d}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect aria-label="Birthday month" aria-invalid={!!errors.birthday_month} {...form.register("birthday_month")}>
              <option value="">Month</option>
              {MONTHS.map((m, i) => (
                <option key={m} value={String(i + 1)}>
                  {m}
                </option>
              ))}
            </NativeSelect>
          </div>
        </Field>

        <Field label="Anniversary" error={anniversaryError ?? null}>
          <div className="grid grid-cols-[5.5rem_minmax(0,1fr)] gap-2">
            <NativeSelect aria-label="Anniversary day" aria-invalid={!!errors.anniversary_day} {...form.register("anniversary_day")}>
              <option value="">Day</option>
              {DAYS.map((d) => (
                <option key={d} value={String(d)}>
                  {d}
                </option>
              ))}
            </NativeSelect>
            <NativeSelect
              aria-label="Anniversary month"
              aria-invalid={!!errors.anniversary_month}
              {...form.register("anniversary_month")}
            >
              <option value="">Month</option>
              {MONTHS.map((m, i) => (
                <option key={m} value={String(i + 1)}>
                  {m}
                </option>
              ))}
            </NativeSelect>
          </div>
        </Field>

        <Field label="Note" htmlFor="guest-notes" error={errors.notes?.message ?? null}>
          <Textarea
            id="guest-notes"
            rows={3}
            maxLength={1000}
            placeholder="Allergies, likes, usual table…"
            aria-invalid={!!errors.notes}
            {...form.register("notes")}
          />
        </Field>
      </fieldset>

      {canManage ? (
        <div className="mt-4">
          <SubmitButton pending={pending} pendingText="Saving…" disabled={!isDirty} className="h-11 w-full sm:w-auto">
            Save details
          </SubmitButton>
        </div>
      ) : (
        <p className="mt-4 text-xs text-muted-foreground">You can see these details but not change them.</p>
      )}
    </form>
  );
}
