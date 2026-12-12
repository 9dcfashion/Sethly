import "server-only";
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { render } from "@react-email/components";
import { cookies, headers } from "next/headers";
import { SignInEmail, signInEmailSubject, signInEmailText } from "@/emails/sign-in";
import { describeDevice } from "@/lib/auth/device";
import { absoluteUrl } from "@/lib/env";
import { getEmailProvider } from "@/lib/providers";
import { clientIp } from "@/lib/rate-limit";
import { createAdminClient } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";

/**
 * Passwordless sign-in that works across devices.
 *
 *  1. The browser that asks (say, a laptop) gets a secret poll token in an
 *     httpOnly cookie, and the email gets a link token and a 6-digit code.
 *  2. Opening the link on any device and tapping Confirm approves the request.
 *     (Opening alone does nothing, so mail scanners that prefetch links cannot.)
 *  3. The waiting browser polls; once approved it signs itself in. Typing the
 *     code there does the same without the link.
 *
 * Sessions come from Supabase Auth: the server mints a one-time magic-link token
 * with the admin API and verifies it with the cookie-bound client, so Supabase
 * never sends its own email and never redirects anywhere.
 */

export const SIGN_IN_COOKIE = "sethly_sign_in";
export const SIGN_IN_TTL_MINUTES = 15;
export const MAX_CODE_ATTEMPTS = 5;

const TABLE = "sign_in_requests";

export interface SignupDetails {
  full_name: string;
  phone: string | null;
}

interface RequestRow {
  id: string;
  email: string;
  status: "pending" | "approved" | "consumed" | "cancelled";
  next_path: string;
  signup: SignupDetails | null;
  requested_agent: string | null;
  poll_token_hash: string;
  code_hash: string;
  code_attempts: number;
  created_at: string;
  expires_at: string;
  link_signed_in_at: string | null;
}

const COLUMNS =
  "id, email, status, next_path, signup, requested_agent, poll_token_hash, code_hash, code_attempts, created_at, expires_at, link_signed_in_at";

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
const newToken = () => randomBytes(32).toString("base64url");
const isExpired = (row: Pick<RequestRow, "expires_at">) =>
  new Date(row.expires_at).getTime() <= Date.now();

function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Only paths inside this app (no open redirects). */
export function safeNext(next: string | null | undefined, fallback = "/app"): string {
  if (!next || !next.startsWith("/") || next.startsWith("//") || next.includes("\\"))
    return fallback;
  return next.slice(0, 500);
}

async function readPollToken(): Promise<string | null> {
  return (await cookies()).get(SIGN_IN_COOKIE)?.value ?? null;
}

async function clearPollToken() {
  (await cookies()).delete(SIGN_IN_COOKIE);
}

async function findByPollToken(pollToken: string): Promise<RequestRow | null> {
  const { data } = await createAdminClient()
    .from(TABLE)
    .select(COLUMNS)
    .eq("poll_token_hash", sha256(pollToken))
    .maybeSingle();
  return (data as RequestRow | null) ?? null;
}

async function findByLinkToken(linkToken: string): Promise<RequestRow | null> {
  if (!linkToken || linkToken.length < 20 || linkToken.length > 100) return null;
  const { data } = await createAdminClient()
    .from(TABLE)
    .select(COLUMNS)
    .eq("link_token_hash", sha256(linkToken))
    .maybeSingle();
  return (data as RequestRow | null) ?? null;
}

/** The account id for an email, or null when there is no account yet. */
export async function findUserIdByEmail(email: string): Promise<string | null> {
  const { data, error } = await createAdminClient()
    .from("profiles")
    .select("id")
    .eq("email", email.toLowerCase())
    .limit(1)
    .maybeSingle();
  if (error) throw new Error(`profiles lookup failed: ${error.message}`);
  return (data?.id as string | undefined) ?? null;
}

// ── Step 1: ask ────────────────────────────────────────────────────────────

export type StartResult = { ok: true } | { ok: false; error: string };

/** Store a request, email the link and code, and give this browser its poll cookie. */
export async function startSignIn(input: {
  email: string;
  next: string;
  signup: SignupDetails | null;
  name?: string | null;
}): Promise<StartResult> {
  const admin = createAdminClient();
  const jar = await cookies();
  const h = await headers();
  const agent = h.get("user-agent")?.slice(0, 400) ?? null;

  // A newer request from this browser replaces the older one, so only the latest email works.
  const previous = jar.get(SIGN_IN_COOKIE)?.value;
  if (previous) {
    await admin
      .from(TABLE)
      .update({ status: "cancelled" })
      .eq("poll_token_hash", sha256(previous))
      .in("status", ["pending", "approved"]);
  }

  const linkToken = newToken();
  const pollToken = newToken();
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const expiresAt = new Date(Date.now() + SIGN_IN_TTL_MINUTES * 60_000);

  const { data, error } = await admin
    .from(TABLE)
    .insert({
      email: input.email,
      link_token_hash: sha256(linkToken),
      poll_token_hash: sha256(pollToken),
      code_hash: sha256(`${pollToken}:${code}`),
      next_path: safeNext(input.next),
      signup: input.signup,
      requested_ip: (await clientIp()).slice(0, 100),
      requested_agent: agent,
      expires_at: expiresAt.toISOString(),
    })
    .select("id")
    .single();
  if (error || !data) {
    console.error("[sign-in] could not store the request:", error?.message);
    return { ok: false, error: "Could not start sign-in. Please try again." };
  }

  // Housekeeping, now and then, so the table stays small.
  if (Math.random() < 0.05) {
    await admin
      .from(TABLE)
      .delete()
      .lt("expires_at", new Date(Date.now() - 24 * 3600_000).toISOString());
  }

  const props = {
    isNewAccount: !!input.signup,
    name: input.name ?? input.signup?.full_name ?? null,
    confirmUrl: absoluteUrl(`/auth/link?t=${linkToken}`),
    code,
    expiresInMinutes: SIGN_IN_TTL_MINUTES,
    device: describeDevice(agent),
  };
  const sent = await getEmailProvider().send({
    to: input.email,
    subject: signInEmailSubject(props),
    html: await render(SignInEmail(props)),
    text: signInEmailText(props),
  });
  if (!sent.ok) {
    console.error("[sign-in] email failed:", sent.error);
    await admin.from(TABLE).update({ status: "cancelled" }).eq("id", data.id);
    return { ok: false, error: "We could not send the email. Check the address and try again." };
  }

  jar.set(SIGN_IN_COOKIE, pollToken, {
    httpOnly: true,
    sameSite: "lax",
    secure: absoluteUrl("/").startsWith("https:"),
    path: "/",
    maxAge: SIGN_IN_TTL_MINUTES * 60,
  });
  return { ok: true };
}

// ── The session ────────────────────────────────────────────────────────────

/**
 * Sign this browser in as `email`: create the account on first sign-up, mark
 * the email verified (the link or code just proved it), then mint and verify a
 * one-time token so Supabase sets the session cookies on this response.
 */
async function establishSession(
  email: string,
  signup: SignupDetails | null,
): Promise<string | null> {
  const admin = createAdminClient();
  let userId = await findUserIdByEmail(email);

  if (!userId) {
    const { data, error } = await admin.auth.admin.createUser({
      email,
      email_confirm: true,
      user_metadata: { full_name: signup?.full_name ?? "", phone: signup?.phone ?? "" },
    });
    if (data?.user) userId = data.user.id;
    else if (!/already|exists|registered/i.test(error?.message ?? "")) {
      console.error("[sign-in] createUser failed:", error?.message);
      return "Could not create your account. Please try again.";
    }
  }

  if (userId) {
    const { data } = await admin.auth.admin.getUserById(userId);
    if (data?.user && !data.user.email_confirmed_at) {
      await admin.auth.admin.updateUserById(userId, { email_confirm: true });
    }
  }

  const { data: link, error: linkError } = await admin.auth.admin.generateLink({
    type: "magiclink",
    email,
  });
  if (linkError || !link?.properties?.hashed_token) {
    console.error("[sign-in] generateLink failed:", linkError?.message);
    return "Could not sign you in. Please try again.";
  }
  const supabase = await createClient();
  const { error } = await supabase.auth.verifyOtp({
    type: "magiclink",
    token_hash: link.properties.hashed_token,
  });
  if (error) {
    console.error("[sign-in] verifyOtp failed:", error.message);
    return /banned/i.test(error.message)
      ? "This account has been suspended."
      : "Could not sign you in. Please try again.";
  }
  return null;
}

// ── Step 2a: the waiting browser polls ─────────────────────────────────────

export type PollResult =
  | { status: "pending" }
  | { status: "signed_in"; redirectTo: string }
  | { status: "expired" }
  | { status: "none" }
  | { status: "error"; error: string };

export async function pollSignIn(): Promise<PollResult> {
  const pollToken = await readPollToken();
  if (!pollToken) return { status: "none" };
  const row = await findByPollToken(pollToken);
  if (!row) return { status: "none" };

  if (row.status === "pending")
    return isExpired(row) ? { status: "expired" } : { status: "pending" };
  if (row.status === "cancelled") return { status: "expired" };
  if (row.status === "consumed") {
    // Another tab of this browser finished first; the session cookie is shared.
    const { data } = await (await createClient()).auth.getClaims();
    await clearPollToken();
    return data?.claims?.sub
      ? { status: "signed_in", redirectTo: row.next_path }
      : { status: "expired" };
  }

  // approved: claim it, so only one tab signs in.
  if (isExpired(row)) return { status: "expired" };
  const { data: claimed } = await createAdminClient()
    .from(TABLE)
    .update({ status: "consumed", consumed_at: new Date().toISOString() })
    .eq("id", row.id)
    .eq("status", "approved")
    .select("id");
  if (!claimed?.length) return { status: "pending" };

  const error = await establishSession(row.email, row.signup);
  if (error) return { status: "error", error };
  await clearPollToken();
  return { status: "signed_in", redirectTo: row.next_path };
}

// ── Step 2b: the waiting browser types the code ────────────────────────────

export type CodeResult =
  { ok: true; redirectTo: string } | { ok: false; error: string; expired?: boolean };

export async function verifySignInCode(code: string): Promise<CodeResult> {
  const pollToken = await readPollToken();
  const row = pollToken ? await findByPollToken(pollToken) : null;
  if (
    !pollToken ||
    !row ||
    row.status === "cancelled" ||
    row.status === "consumed" ||
    isExpired(row)
  ) {
    return { ok: false, error: "This code has expired. Send a new email.", expired: true };
  }
  if (row.code_attempts >= MAX_CODE_ATTEMPTS) {
    return { ok: false, error: "Too many wrong codes. Send a new email.", expired: true };
  }

  const admin = createAdminClient();
  // Count the attempt first (compare-and-set), so parallel guesses cannot skip the limit.
  const { data: counted } = await admin
    .from(TABLE)
    .update({ code_attempts: row.code_attempts + 1 })
    .eq("id", row.id)
    .eq("code_attempts", row.code_attempts)
    .select("id");
  if (!counted?.length) return { ok: false, error: "Please try again." };

  if (!sameHash(sha256(`${pollToken}:${code}`), row.code_hash)) {
    const left = MAX_CODE_ATTEMPTS - row.code_attempts - 1;
    return left > 0
      ? {
          ok: false,
          error: `That code is not right. ${left} ${left === 1 ? "try" : "tries"} left.`,
        }
      : { ok: false, error: "Too many wrong codes. Send a new email.", expired: true };
  }

  const now = new Date().toISOString();
  const { data: claimed } = await admin
    .from(TABLE)
    .update({ status: "consumed", consumed_at: now, approved_at: now })
    .eq("id", row.id)
    .in("status", ["pending", "approved"])
    .select("id");
  if (!claimed?.length)
    return { ok: false, error: "This code has expired. Send a new email.", expired: true };

  const error = await establishSession(row.email, row.signup);
  if (error) return { ok: false, error };
  await clearPollToken();
  return { ok: true, redirectTo: row.next_path };
}

// ── Step 2c: the device that opened the link ───────────────────────────────

export interface LinkView {
  state: "ready" | "approved" | "expired";
  email: string;
  isNewAccount: boolean;
  device: string | null;
  requestedAt: string;
  /** This browser is the one that asked, so confirming signs it in directly. */
  sameBrowser: boolean;
}

/** Read-only view for the confirm page. Opening the link changes nothing. */
export async function viewLink(linkToken: string): Promise<LinkView | null> {
  const row = await findByLinkToken(linkToken);
  if (!row) return null;
  const pollToken = await readPollToken();
  const sameBrowser = !!pollToken && sameHash(sha256(pollToken), row.poll_token_hash);
  const state =
    row.status === "cancelled" || isExpired(row)
      ? "expired"
      : row.status === "pending"
        ? "ready"
        : "approved";
  return {
    state,
    email: row.email,
    isNewAccount: !!row.signup,
    device: describeDevice(row.requested_agent),
    requestedAt: row.created_at,
    sameBrowser,
  };
}

export type ConfirmResult =
  | { ok: true; signedIn: true; redirectTo: string }
  | { ok: true; signedIn: false }
  | { ok: false; error: string };

/**
 * Tap on Confirm. Approves the request; the browser that asked signs in by
 * itself. If this is that same browser, sign it in right here.
 */
export async function confirmLink(linkToken: string): Promise<ConfirmResult> {
  const row = await findByLinkToken(linkToken);
  if (!row || row.status === "cancelled" || isExpired(row)) {
    return { ok: false, error: "This link has expired. Request a new one." };
  }
  const admin = createAdminClient();
  if (row.status === "pending") {
    await admin
      .from(TABLE)
      .update({ status: "approved", approved_at: new Date().toISOString() })
      .eq("id", row.id)
      .eq("status", "pending");
  }

  const pollToken = await readPollToken();
  const sameBrowser = !!pollToken && sameHash(sha256(pollToken), row.poll_token_hash);
  if (!sameBrowser) return { ok: true, signedIn: false };
  return signInHere(row, { viaPoll: true });
}

/** "Sign in on this device too", from the confirm page on another device. Once per link. */
export async function continueOnThisDevice(linkToken: string): Promise<ConfirmResult> {
  const row = await findByLinkToken(linkToken);
  if (!row || row.status === "cancelled" || row.status === "pending" || isExpired(row)) {
    return { ok: false, error: "This link has expired. Request a new one." };
  }
  return signInHere(row, { viaPoll: false });
}

async function signInHere(
  row: RequestRow,
  { viaPoll }: { viaPoll: boolean },
): Promise<ConfirmResult> {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const claim = viaPoll
    ? admin
        .from(TABLE)
        .update({ status: "consumed", consumed_at: now, link_signed_in_at: now })
        .eq("id", row.id)
        .eq("status", "approved")
    : admin
        .from(TABLE)
        .update({ link_signed_in_at: now })
        .eq("id", row.id)
        .is("link_signed_in_at", null);
  const { data: claimed } = await claim.select("id");
  if (!claimed?.length)
    return { ok: false, error: "This link was already used. Request a new one if you need to." };

  const error = await establishSession(row.email, row.signup);
  if (error) return { ok: false, error };
  if (viaPoll) await clearPollToken();
  return { ok: true, signedIn: true, redirectTo: row.next_path };
}

/** "Use a different email": forget this browser's pending request. */
export async function cancelSignIn(): Promise<void> {
  const pollToken = await readPollToken();
  if (pollToken) {
    await createAdminClient()
      .from(TABLE)
      .update({ status: "cancelled" })
      .eq("poll_token_hash", sha256(pollToken))
      .in("status", ["pending", "approved"]);
  }
  await clearPollToken();
}

/**
 * Sign in a person whose email is already proven another way (a staff invite
 * link sent to that address). No email round trip.
 */
export async function signInVerifiedEmail(
  email: string,
  signup: SignupDetails | null,
): Promise<string | null> {
  return establishSession(email.toLowerCase(), signup);
}
