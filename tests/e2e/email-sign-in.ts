import { expect, type Page } from "@playwright/test";

/**
 * Sign-in is by email only (a link and a 6-digit code), so the journeys read the
 * real email the app sent, through Resend's API, and then click or type like a
 * person would. Use Resend's test inboxes (delivered+anything@resend.dev): they
 * accept mail without a mailbox behind them and never hurt deliverability.
 *
 * Needs RESEND_API_KEY: the same key the app sends with (EMAIL_PROVIDER=resend).
 */
const RESEND_API = "https://api.resend.com";

export const testInbox = (label: string) => `delivered+${label}@resend.dev`;

interface ResendEmail {
  id: string;
  to: string[];
  subject: string;
  created_at: string; // "2026-12-13 08:20:22.837+00"
}

const resendTime = (s: string) =>
  Date.parse(s.replace(" ", "T").replace(/(\.\d{3})\d+/, "$1").replace(/\+00(:00)?$/, "Z"));

async function resend<T>(path: string): Promise<T> {
  const key = process.env.RESEND_API_KEY;
  if (!key) throw new Error("Set RESEND_API_KEY (the key the app sends email with) to read sign-in emails");
  const res = await fetch(`${RESEND_API}${path}`, { headers: { Authorization: `Bearer ${key}` } });
  if (!res.ok) throw new Error(`Resend ${path}: ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

/** The newest sign-in email sent to `to` after `since` (ms): its link and code. */
export async function waitForSignInEmail(to: string, since: number, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const { data } = await resend<{ data: ResendEmail[] }>("/emails?limit=20");
    const hit = data.find((e) => e.to.includes(to) && resendTime(e.created_at) >= since - 2_000);
    if (hit) {
      const full = await resend<{ text?: string; from: string; subject: string }>(`/emails/${hit.id}`);
      const text = full.text ?? "";
      const link = text.match(/https?:\/\/\S+\/auth\/link\?\S+/)?.[0];
      const code = text.match(/code on the sign-in screen: (\d{3}) ?(\d{3})/);
      if (link && code) return { link, code: code[1] + code[2], from: full.from, subject: full.subject };
    }
    await new Promise((r) => setTimeout(r, 2_500));
  }
  throw new Error(`No sign-in email for ${to} within ${timeoutMs / 1000} s`);
}

/** Signs an existing account in on `page` by typing the code from the email. */
export async function signInWithCode(page: Page, email: string) {
  await page.goto("/login");
  await page.getByLabel("Email").fill(email);
  const sentAt = Date.now();
  await page.getByRole("button", { name: "Email me a sign-in link" }).click();
  await expect(page.getByText("Check your email")).toBeVisible();
  const mail = await waitForSignInEmail(email, sentAt);
  await page.locator("#sign-in-code").fill(mail.code); // submits itself at 6 digits
  await expect(page).toHaveURL(/\/(app|onboarding)/, { timeout: 20_000 });
  return mail;
}
