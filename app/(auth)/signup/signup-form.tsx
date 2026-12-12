"use client";

import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import { Controller, useForm } from "react-hook-form";
import { toast } from "sonner";
import { Field } from "@/components/shared/field";
import { PhoneInput } from "@/components/shared/phone-input";
import { SubmitButton } from "@/components/shared/submit-button";
import { Input } from "@/components/ui/input";
import type { BusinessType } from "@/lib/types/db";
import { useAction } from "@/lib/use-action";
import { signUpSchema, type SignUpInput } from "@/lib/validation/auth";
import { SIGNUP_TYPE_COOKIE } from "@/lib/validation/onboarding";
import { requestSignUpAction } from "../actions";
import { CheckEmail } from "../check-email";

/**
 * Remember what the visitor said they run until onboarding asks. The link in
 * the email also carries it (?type=), so it survives opening the email on
 * another device; the cookie covers this browser. It only preselects a choice.
 */
function rememberBusinessType(type: BusinessType) {
  const secure = window.location.protocol === "https:" ? "; secure" : "";
  document.cookie = `${SIGNUP_TYPE_COOKIE}=${type}; path=/; max-age=${60 * 60 * 24 * 7}; samesite=lax${secure}`;
}

export function SignupForm({
  businessType = null,
  defaultEmail = "",
}: {
  businessType?: BusinessType | null;
  defaultEmail?: string;
}) {
  const { run, pending } = useAction();
  const [sent, setSent] = useState<{
    email: string;
    existing: boolean;
    values: SignUpInput;
  } | null>(null);
  const next = businessType ? `/onboarding?type=${businessType}` : "/onboarding";
  const form = useForm<SignUpInput>({
    resolver: zodResolver(signUpSchema),
    defaultValues: { full_name: "", email: defaultEmail, phone: "", next },
  });
  const errors = form.formState.errors;

  if (sent) {
    return (
      <CheckEmail
        email={sent.email}
        isNewAccount={!sent.existing}
        note={
          sent.existing
            ? "You already have an account with this email, so this link signs you in."
            : null
        }
        onResend={async () => {
          const r = await requestSignUpAction(sent.values);
          if (!r.ok) toast.error(r.error);
          return r.ok;
        }}
        onChangeEmail={() => setSent(null)}
      />
    );
  }

  return (
    <form
      className="mt-6 grid gap-4"
      noValidate
      onSubmit={form.handleSubmit((values) =>
        run(() => requestSignUpAction(values), {
          onSuccess: (r) => {
            if (businessType) rememberBusinessType(businessType);
            setSent({
              email: values.email.trim().toLowerCase(),
              existing: r.status === "sent" && r.existingAccount,
              values,
            });
          },
        }),
      )}
    >
      <Field label="Your name" htmlFor="full_name" error={errors.full_name?.message}>
        <Input
          id="full_name"
          autoComplete="name"
          autoFocus
          aria-invalid={!!errors.full_name}
          {...form.register("full_name")}
        />
      </Field>
      <Field label="Email" htmlFor="email" error={errors.email?.message}>
        <Input
          id="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          placeholder="you@example.com"
          aria-invalid={!!errors.email}
          {...form.register("email")}
        />
      </Field>
      <Field
        label="Mobile number"
        htmlFor="phone"
        error={errors.phone?.message}
        hint="Optional. Pick your country if you are outside India."
      >
        <Controller
          control={form.control}
          name="phone"
          render={({ field }) => (
            <PhoneInput
              id="phone"
              name={field.name}
              value={field.value}
              onChange={field.onChange}
              onBlur={field.onBlur}
              invalid={!!errors.phone}
            />
          )}
        />
      </Field>
      <SubmitButton pending={pending} size="lg" pendingText="Sending link…">
        Create account
      </SubmitButton>
      <p className="text-muted-foreground text-center text-xs">
        No password. We email you a link to confirm, and you are in.
      </p>
    </form>
  );
}
