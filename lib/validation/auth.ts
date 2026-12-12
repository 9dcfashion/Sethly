import { z } from "zod";
import { emailRequired, requiredText } from "./common";
import { mobileIntlOptional } from "./phone";

/** Sign in: just the email. A link and a 6-digit code are emailed. */
export const emailSignInSchema = z.object({
  email: emailRequired,
  next: z.string().optional(),
});

/** New account: name, email and (optionally) a mobile number from any country. No password. */
export const signUpSchema = z.object({
  full_name: requiredText("Your name", 100),
  email: emailRequired,
  phone: mobileIntlOptional,
  next: z.string().optional(),
});

export const signInCodeSchema = z.object({
  code: z
    .string()
    .transform((v) => v.replace(/\D/g, ""))
    .pipe(z.string().length(6, "Enter the 6-digit code from the email")),
});

export const acceptInviteSchema = z.object({
  token: z.string().min(20),
  full_name: requiredText("Your name", 100),
});

export type EmailSignInInput = z.input<typeof emailSignInSchema>;
export type SignUpInput = z.input<typeof signUpSchema>;
export type AcceptInviteInput = z.input<typeof acceptInviteSchema>;
