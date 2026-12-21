import type { NextRequest } from "next/server";
import { loadContext } from "@/lib/auth/context";
import { refusalSchema } from "@/lib/controls/schema";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Wave 3 controls (D23): a refused attempt sent with navigator.sendBeacon when the cashier
 * closes a page that was waiting for a manager (the reprint gate) without the approval. The
 * same as logRefusalAction; the database decides what counts (log_control_event).
 */
export async function POST(request: NextRequest) {
  const ctx = await loadContext();
  if (!ctx || !ctx.business) return new Response(null, { status: 204 });
  let body: unknown;
  try {
    const text = await request.text();
    if (text.length > 4000) return new Response(null, { status: 204 });
    body = JSON.parse(text);
  } catch {
    return new Response(null, { status: 204 });
  }
  const parsed = refusalSchema.safeParse(body);
  if (!parsed.success || !ctx.outlets.some((o) => o.id === parsed.data.outlet_id)) return new Response(null, { status: 204 });
  const { error } = await ctx.supabase.rpc("log_control_event", { p: { ...parsed.data, detail: parsed.data.detail ?? {} } });
  if (error) console.error("[controls] refusal not logged", error.message);
  return new Response(null, { status: 204 });
}
