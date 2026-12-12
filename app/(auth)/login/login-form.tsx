"use client";

import { useState } from "react";
import Link from "next/link";
import { zodResolver } from "@hookform/resolvers/zod";
import { useForm } from "react-hook-form";
import { toast } from "sonner";
import { Field } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Input } from "@/components/ui/input";
import { useAction } from "@/lib/use-action";
import { emailSignInSchema, type EmailSignInInput } from "@/lib/validation/auth";
import { requestSignInAction } from "../actions";
import { CheckEmail } from "../check-email";

export function LoginForm({ next, defaultEmail = "" }: { next?: string; defaultEmail?: string }) {
  const { run, pending } = useAction();
  const [sentTo, setSentTo] = useState<string | null>(null);
  const [noAccount, setNoAccount] = useState<string | null>(null);
  const form = useForm<EmailSignInInput>({
    resolver: zodResolver(emailSignInSchema),
    defaultValues: { email: defaultEmail, next },
  });
  const errors = form.formState.errors;

  if (sentTo) {
    return (
      <CheckEmail
        email={sentTo}
        isNewAccount={false}
        onResend={async () => {
          const r = await requestSignInAction({ email: sentTo, next });
          if (!r.ok) toast.error(r.error);
          return r.ok && r.data.status === "sent";
        }}
        onChangeEmail={() => setSentTo(null)}
      />
    );
  }

  return (
    <form
      className="mt-6 grid gap-4"
      noValidate
      onSubmit={form.handleSubmit((values) =>
        run(() => requestSignInAction(values), {
          onSuccess: (r) => {
            const email = values.email.trim().toLowerCase();
            if (r.status === "no_account") setNoAccount(email);
            else setSentTo(email);
          },
        }),
      )}
    >
      <Field label="Email" htmlFor="email" error={errors.email?.message}>
        <Input
          id="email"
          type="email"
          inputMode="email"
          autoComplete="email"
          autoFocus
          placeholder="you@example.com"
          aria-invalid={!!errors.email}
          {...form.register("email", { onChange: () => setNoAccount(null) })}
        />
      </Field>

      {noAccount ? (
        <Alert>
          <AlertDescription>
            There is no Sethly account for{" "}
            <span className="text-foreground font-medium">{noAccount}</span> yet.{" "}
            <Link
              href={`/signup?email=${encodeURIComponent(noAccount)}`}
              className="text-primary font-medium underline"
            >
              Create one in a minute
            </Link>
            , or check the spelling.
          </AlertDescription>
        </Alert>
      ) : null}

      <SubmitButton pending={pending} size="lg" pendingText="Sending link…">
        Email me a sign-in link
      </SubmitButton>
      <p className="text-muted-foreground text-center text-xs">
        No password needed. We email you a link and a 6-digit code.
      </p>
    </form>
  );
}
