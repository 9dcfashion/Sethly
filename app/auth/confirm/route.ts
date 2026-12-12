import { type EmailOtpType } from "@supabase/supabase-js";
import { NextResponse, type NextRequest } from "next/server";
import { safeNext } from "@/lib/auth/sign-in";
import { absoluteUrl } from "@/lib/env";
import { createClient } from "@/lib/supabase/server";

/**
 * Old Supabase Auth email links (sent before email sign-in moved to Sethly's
 * own emails). Kept so links already in inboxes still work.
 *
 * Redirects are built from NEXT_PUBLIC_APP_URL, never from the request: behind
 * nginx/Docker the request origin is the container's own address
 * (http://0.0.0.0:3000), which sent people to a dead page.
 */
export async function GET(request: NextRequest) {
  const { searchParams } = request.nextUrl;
  const code = searchParams.get("code");
  const tokenHash = searchParams.get("token_hash");
  const type = searchParams.get("type") as EmailOtpType | null;
  const next = safeNext(searchParams.get("next"));

  const supabase = await createClient();
  let failed = true;
  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    failed = !!error;
  } else if (tokenHash && type) {
    const { error } = await supabase.auth.verifyOtp({ type, token_hash: tokenHash });
    failed = !!error;
  }

  if (failed) return NextResponse.redirect(absoluteUrl("/login?error=link"));
  return NextResponse.redirect(absoluteUrl(type === "recovery" ? "/app" : next));
}
