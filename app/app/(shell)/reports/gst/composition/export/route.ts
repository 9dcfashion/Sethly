import type { NextRequest } from "next/server";
import { loadContext } from "@/lib/auth/context";
import { stateTaxName } from "@/lib/gst";
import { buildCmp08, cmp08Csv, cmp08Json, quarterOf } from "@/lib/gst/cmp08";
import { loadCompositionReturns } from "@/lib/gst/composition-load";
import { buildItc01, itc01Csv, itc01Json } from "@/lib/gst/itc01";
import { periodFromKey } from "@/lib/gst-return/period";
import { toCsv } from "@/lib/list";

export const dynamic = "force-dynamic";

function plain(message: string, status: number) {
  return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

function download(body: string, type: string, filename: string) {
  return new Response(body, {
    status: 200,
    headers: {
      "Content-Type": type,
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

/**
 * D28 downloads: ?month=YYYY-MM&file=cmp08-csv|cmp08-json|itc01-csv|itc01-json. CMP-08 is for the
 * month's quarter; ITC-01 is the claim on leaving composition. Permissions are checked again here.
 */
export async function GET(request: NextRequest) {
  const ctx = await loadContext();
  if (!ctx) return plain("Please sign in again", 401);
  if (!ctx.business || !ctx.business.onboarding_completed_at) return plain("You are not allowed to download this", 403);
  if (!ctx.can("reports.view") || !ctx.can("reports.export")) return plain("You are not allowed to download GST returns", 403);
  const business = ctx.business;
  if (business.gst_scheme === "unregistered") return plain("Your business is not registered for GST", 400);

  const sp = request.nextUrl.searchParams;
  const file = sp.get("file") ?? "";
  const period = periodFromKey(sp.get("month") ?? "");
  if (!period) return plain("Choose a month", 400);
  const q = quarterOf(period.from);
  const state = stateTaxName(business.state_code);
  const gstin = business.gstin ?? "GST";

  if (file === "cmp08-csv" || file === "cmp08-json") {
    const { cmp08 } = await loadCompositionReturns(ctx.supabase, business.id, { period: q.from, status: false });
    if (!cmp08) return plain("The business was not under the composition scheme in this quarter", 404);
    const c = buildCmp08(cmp08);
    const tag = `${gstin}_${c.retPeriod}`;
    if (file === "cmp08-csv") {
      const { headers, rows } = cmp08Csv(c, state);
      return download(toCsv(headers, rows), "text/csv; charset=utf-8", `CMP-08_${tag}.csv`);
    }
    return download(JSON.stringify(cmp08Json(c, cmp08), null, 2), "application/json; charset=utf-8", `CMP-08_${tag}.json`);
  }

  if (file === "itc01-csv" || file === "itc01-json") {
    if (!ctx.can("settings.manage") && !ctx.can("purchases.view")) return plain("You are not allowed to see purchases", 403);
    const { itc01 } = await loadCompositionReturns(ctx.supabase, business.id, { period: q.from, status: false, cmp08: false, itc01: true });
    if (!itc01) return plain("There is no ITC-01 claim: the business was never under the composition scheme", 404);
    const itc = buildItc01(itc01);
    const tag = `${gstin}_${itc.effectiveFrom.replace(/-/g, "")}`;
    if (file === "itc01-csv") {
      const { headers, rows } = itc01Csv(itc, state);
      return download(toCsv(headers, rows), "text/csv; charset=utf-8", `ITC-01_${tag}.csv`);
    }
    return download(JSON.stringify(itc01Json(itc, itc01, state), null, 2), "application/json; charset=utf-8", `ITC-01_${tag}.json`);
  }

  return plain("Unknown download", 400);
}
