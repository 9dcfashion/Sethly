"use server";

import { redirect } from "next/navigation";
import { cookies } from "next/headers";
import type { z } from "zod";
import { fail, ok, type ActionResult } from "@/lib/actions";
import { BUSINESS_COOKIE, OUTLET_COOKIE } from "@/lib/auth/context";
import {
  cancelSignIn,
  confirmLink,
  continueOnThisDevice,
  findUserIdByEmail,
  pollSignIn,
  safeNext,
  signInVerifiedEmail,
  startSignIn,
  verifySignInCode,
  type PollResult,
} from "@/lib/auth/sign-in";
import { isSupabaseConfigured } from "@/lib/env";
import { rateLimit, rateLimitByIp } from "@/lib/rate-limit";
import { hashInviteToken, loadInvite } from "@/lib/staff/invites";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import {
  acceptInviteSchema,
  emailSignInSchema,
  signInCodeSchema,
  signUpSchema,
} from "@/lib/validation/auth";

const NOT_CONFIGURED =
  "The app is not connected to Supabase yet. Add the keys to .env.local and restart.";
const TOO_MANY = "Too many attempts. Please wait a few minutes and try again.";

function firstIssue(error: z.ZodError): ActionResult<never> {
  const fieldErrors: Record<string, string[]> = {};
  for (const issue of error.issues)
    (fieldErrors[issue.path.join(".") || "_form"] ??= []).push(issue.message);
  return fail(error.issues[0]?.message ?? "Please check the form", fieldErrors);
}

/** Per IP and per address, so nobody can flood an inbox or hammer one account from many IPs. */
async function emailAllowed(email: string): Promise<boolean> {
  return (
    (await rateLimitByIp("auth:email:ip", 15, 600)) &&
    (await rateLimit(`auth:email:${email}`, 5, 600))
  );
}

export type SendLinkResult =
  { status: "sent"; existingAccount: boolean } | { status: "no_account" };

/** Sign in: email a link + code. Tells the person when there is no account for that email yet. */
export async function requestSignInAction(input: unknown): Promise<ActionResult<SendLinkResult>> {
  if (!isSupabaseConfigured()) return fail(NOT_CONFIGURED);
  const parsed = emailSignInSchema.safeParse(input);
  if (!parsed.success) return firstIssue(parsed.error);
  const { email } = parsed.data;
  if (!(await emailAllowed(email))) return fail(TOO_MANY);

  const userId = await findUserIdByEmail(email);
  if (!userId) return ok({ status: "no_account" as const });

  const started = await startSignIn({ email, next: safeNext(parsed.data.next), signup: null });
  if (!started.ok) return fail(started.error);
  return ok({ status: "sent" as const, existingAccount: true });
}

/** Sign up: name, email, optional mobile. If the email already has an account, it simply signs in. */
export async function requestSignUpAction(input: unknown): Promise<ActionResult<SendLinkResult>> {
  if (!isSupabaseConfigured()) return fail(NOT_CONFIGURED);
  const parsed = signUpSchema.safeParse(input);
  if (!parsed.success) return firstIssue(parsed.error);
  const { email, full_name, phone } = parsed.data;
  if (!(await emailAllowed(email))) return fail(TOO_MANY);

  const existing = !!(await findUserIdByEmail(email));
  const started = await startSignIn({
    email,
    next: safeNext(parsed.data.next, "/onboarding"),
    // The account is created only when the email is confirmed, so a typo leaves nothing behind.
    signup: existing ? null : { full_name, phone },
    name: full_name,
  });
  if (!started.ok) return fail(started.error);
  return ok({ status: "sent" as const, existingAccount: existing });
}

/** The waiting screen asks every few seconds whether the email was confirmed. */
export async function pollSignInAction(): Promise<PollResult> {
  if (!isSupabaseConfigured()) return { status: "none" };
  return pollSignIn();
}

export async function verifySignInCodeAction(
  input: unknown,
): Promise<ActionResult<{ redirectTo: string; expired?: boolean }>> {
  if (!isSupabaseConfigured()) return fail(NOT_CONFIGURED);
  const parsed = signInCodeSchema.safeParse(input);
  if (!parsed.success) return firstIssue(parsed.error);
  if (!(await rateLimitByIp("auth:code:ip", 30, 600))) return fail(TOO_MANY);
  const result = await verifySignInCode(parsed.data.code);
  if (!result.ok) return fail(result.error, result.expired ? { _expired: ["1"] } : undefined);
  return ok({ redirectTo: result.redirectTo });
}

export async function cancelSignInAction(): Promise<void> {
  if (isSupabaseConfigured()) await cancelSignIn();
}

/** Confirm button on the page the email link opens. */
export async function confirmLinkAction(
  token: string,
): Promise<ActionResult<{ signedIn: boolean; redirectTo?: string }>> {
  if (!isSupabaseConfigured()) return fail(NOT_CONFIGURED);
  if (!(await rateLimitByIp("auth:link:ip", 30, 600))) return fail(TOO_MANY);
  const result = await confirmLink(String(token ?? ""));
  if (!result.ok) return fail(result.error);
  return ok(
    result.signedIn ? { signedIn: true, redirectTo: result.redirectTo } : { signedIn: false },
  );
}

export async function continueOnThisDeviceAction(
  token: string,
): Promise<ActionResult<{ redirectTo: string }>> {
  if (!isSupabaseConfigured()) return fail(NOT_CONFIGURED);
  if (!(await rateLimitByIp("auth:link:ip", 30, 600))) return fail(TOO_MANY);
  const result = await continueOnThisDevice(String(token ?? ""));
  if (!result.ok) return fail(result.error);
  return ok({ redirectTo: result.signedIn ? result.redirectTo : "/app" });
}

export async function signOutAction(): Promise<void> {
  if (isSupabaseConfigured()) {
    const supabase = await createClient();
    await supabase.auth.signOut();
  }
  const cookieStore = await cookies();
  cookieStore.delete(BUSINESS_COOKIE);
  cookieStore.delete(OUTLET_COOKIE);
  redirect("/login");
}

/**
 * New staff member: the invite link was sent to their email, which proves they
 * own it. Create the account, attach the membership and sign them in. No password.
 */
export async function acceptInviteNewUserAction(input: unknown): Promise<ActionResult> {
  if (!isSupabaseConfigured()) return fail(NOT_CONFIGURED);
  const parsed = acceptInviteSchema.safeParse(input);
  if (!parsed.success) return firstIssue(parsed.error);
  if (!(await rateLimitByIp("auth:invite:ip", 10, 3600))) return fail(TOO_MANY);

  const { invite, reason } = await loadInvite(parsed.data.token);
  if (!invite) return fail(reason ?? "This invite link is not valid.");
  if (await findUserIdByEmail(invite.email)) {
    return fail("An account with this email already exists. Sign in to accept the invite.");
  }

  const admin = createAdminClient();
  const { data: created, error: createError } = await admin.auth.admin.createUser({
    email: invite.email,
    email_confirm: true,
    user_metadata: { full_name: parsed.data.full_name },
  });
  if (createError || !created.user) {
    if (/already|exists|registered/i.test(createError?.message ?? "")) {
      return fail("An account with this email already exists. Sign in to accept the invite.");
    }
    return fail("Could not create your account. Please try again.");
  }

  const { error: acceptError } = await admin.rpc("accept_invitation", {
    p_token_hash: hashInviteToken(parsed.data.token),
    p_user: created.user.id,
  });
  if (acceptError) {
    // Do not leave an orphan account behind if the invite could not be attached.
    await admin.auth.admin.deleteUser(created.user.id);
    return fail(acceptError.message);
  }

  const error = await signInVerifiedEmail(invite.email, null);
  if (error) return fail(`You have joined. ${error} Sign in with your email to continue.`);
  return ok();
}

/** Existing user, already signed in with the invited email. */
export async function acceptInviteExistingUserAction(token: string): Promise<ActionResult> {
  if (!isSupabaseConfigured()) return fail(NOT_CONFIGURED);
  const supabase = await createClient();
  const { data: auth } = await supabase.auth.getUser();
  if (!auth.user) return fail("Please sign in first.");
  const { invite, reason } = await loadInvite(token);
  if (!invite) return fail(reason ?? "This invite link is not valid.");
  if (auth.user.email?.toLowerCase() !== invite.email) {
    return fail(`This invite was sent to ${invite.email}. Sign in with that email to accept it.`);
  }
  const admin = createAdminClient();
  const { error } = await admin.rpc("accept_invitation", {
    p_token_hash: hashInviteToken(token),
    p_user: auth.user.id,
  });
  if (error) return fail(error.message);
  return ok();
}
