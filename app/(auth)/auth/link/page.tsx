import type { Metadata } from "next";
import Link from "next/link";
import { TimerOff } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { viewLink } from "@/lib/auth/sign-in";
import { isSupabaseConfigured } from "@/lib/env";
import { LinkConfirm } from "./link-confirm";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Confirm sign-in", robots: { index: false } };

/**
 * Opened from the sign-in email. Shows who asked and from where; nothing
 * happens until Confirm is tapped (mail scanners open links on their own).
 */
export default async function LinkPage({
  searchParams,
}: {
  searchParams: Promise<{ t?: string | string[] }>;
}) {
  const sp = await searchParams;
  const token = typeof sp.t === "string" ? sp.t : "";
  const view = token && isSupabaseConfigured() ? await viewLink(token) : null;

  if (!view || view.state === "expired") {
    return (
      <div className="text-center">
        <TimerOff className="text-muted-foreground mx-auto size-9" aria-hidden />
        <h1 className="mt-3 text-2xl font-extrabold tracking-tight">This link has expired</h1>
        <p className="text-muted-foreground mt-2 text-sm">
          Sign-in links work once, for 15 minutes, and only the newest email works. Ask for a new
          one.
        </p>
        <Link
          href={view ? `/login?email=${encodeURIComponent(view.email)}` : "/login"}
          className={buttonVariants({ size: "lg", className: "mt-6 w-full" })}
        >
          Get a new link
        </Link>
      </div>
    );
  }

  return (
    <LinkConfirm
      token={token}
      email={view.email}
      isNewAccount={view.isNewAccount}
      device={view.device}
      requestedAt={view.requestedAt}
      sameBrowser={view.sameBrowser}
      alreadyApproved={view.state === "approved"}
    />
  );
}
