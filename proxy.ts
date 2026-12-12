import type { NextRequest } from "next/server";
import { updateSession } from "@/lib/supabase/proxy";

export async function proxy(request: NextRequest) {
  return updateSession(request);
}

export const config = {
  matcher: [
    // Everything except static assets, the service worker, API routes that
    // authenticate themselves, and the public pages nobody signs in to: the bill
    // (/i), the restaurant menu (/m), guest order status (/o) and unsubscribe (/u).
    "/((?!_next/static|_next/image|favicon.ico|icons/|fonts/|manifest.webmanifest|sw.js|serwist/|api/jobs|i/|m/|o/|u/|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|txt|xml)$).*)",
  ],
};
