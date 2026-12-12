import type { Metadata } from "next";
import Link from "next/link";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { isSupabaseConfigured } from "@/lib/env";
import { LoginForm } from "./login-form";

export const dynamic = "force-dynamic";

export const metadata: Metadata = { title: "Sign in" };

const MESSAGES: Record<string, string> = {
  link: "That link has expired or was already used. Enter your email to get a new one.",
  verified: "Email verified. Enter your email to sign in.",
  password:
    "Sethly no longer uses passwords. Enter your email and we will send you a sign-in link.",
};

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | undefined>>;
}) {
  const sp = await searchParams;
  const message = sp.error ? MESSAGES[sp.error] : sp.notice ? MESSAGES[sp.notice] : undefined;

  return (
    <>
      <h1 className="text-2xl font-extrabold tracking-tight">Welcome back</h1>
      <p className="text-muted-foreground mt-1 text-sm">
        Sign in with your email. No password to remember.
      </p>

      {!isSupabaseConfigured() ? (
        <Alert className="mt-5">
          <AlertDescription>
            The app is not connected to Supabase yet.{" "}
            <Link href="/setup" className="font-medium underline">
              See setup steps
            </Link>
          </AlertDescription>
        </Alert>
      ) : null}
      {message ? (
        <Alert className="mt-5">
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      ) : null}

      <LoginForm next={sp.next} defaultEmail={sp.email ?? ""} />

      <p className="text-muted-foreground mt-6 text-center text-sm">
        New to Sethly?{" "}
        <Link href="/signup" className="text-primary font-medium hover:underline">
          Create an account
        </Link>
      </p>
    </>
  );
}
