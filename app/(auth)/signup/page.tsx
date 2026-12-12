import type { Metadata } from "next";
import Link from "next/link";
import { businessTypeFromParam } from "@/lib/validation/onboarding";
import { SignupForm } from "./signup-form";

export const metadata: Metadata = { title: "Create your account" };

const HEADINGS = {
  retail: { title: "Start your shop on Sethly", lead: "Free to set up. Your first bill is about five minutes away." },
  restaurant: { title: "Start your café on Sethly", lead: "Free to set up. Your first order is a few minutes away." },
  both: { title: "Start your shop and café on Sethly", lead: "Free to set up. Your first bill is a few minutes away." },
} as const;

/** `/signup?type=restaurant` (or `both`) comes from the café pages and preselects that setup in onboarding. */
export default async function SignupPage({
  searchParams,
}: {
  searchParams: Promise<{ type?: string | string[]; email?: string | string[] }>;
}) {
  const sp = await searchParams;
  const businessType = businessTypeFromParam(typeof sp.type === "string" ? sp.type : undefined);
  const heading = HEADINGS[businessType ?? "retail"];
  return (
    <>
      <h1 className="text-2xl font-extrabold tracking-tight">{heading.title}</h1>
      <p className="text-muted-foreground mt-1 text-sm">{heading.lead}</p>
      <SignupForm
        businessType={businessType}
        defaultEmail={typeof sp.email === "string" ? sp.email.slice(0, 320) : ""}
      />
      <p className="text-muted-foreground mt-6 text-center text-sm">
        Already have an account?{" "}
        <Link href="/login" className="font-medium text-primary hover:underline">
          Sign in
        </Link>
      </p>
      <p className="mt-3 text-center text-xs text-muted-foreground">
        By creating an account you agree to our{" "}
        <Link href="/terms" className="underline">
          Terms
        </Link>{" "}
        and{" "}
        <Link href="/privacy" className="underline">
          Privacy Policy
        </Link>
        .
      </p>
    </>
  );
}
