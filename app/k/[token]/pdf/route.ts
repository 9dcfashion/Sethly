import type { NextRequest } from "next/server";
import { isKhataTokenShape, loadPublicStatement, publicPeriod } from "@/lib/khata/public";
import { renderStatementPdf, statementPdfFilename } from "@/lib/khata/statement-pdf";
import type { PublicStatement } from "@/lib/khata/types";
import { rateLimitByIp } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const BASE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "Referrer-Policy": "no-referrer",
} as const;

function plain(message: string, status: number, extra: Record<string, string> = {}) {
  return new Response(message, { status, headers: { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8", ...extra } });
}

/** One answer for "no such link" and "link turned off". */
const notFound = () => plain("Not found", 404);

/**
 * GET /k/{token}/pdf[?p=this_month|last_month|3m|fy|all][&download=1]
 * The customer's khata statement from the link the shop shared on WhatsApp.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  if (!isKhataTokenShape(token)) return notFound();
  if (!(await rateLimitByIp("khata:public", 30, 60))) {
    return plain("Too many requests. Please try again in a minute.", 429, { "Retry-After": "60" });
  }
  const search = request.nextUrl.searchParams;
  const period = publicPeriod(search.get("p"));

  let statement: PublicStatement | null;
  try {
    statement = await loadPublicStatement(token, period);
  } catch (error) {
    console.error("[khata-public-pdf] could not load:", error instanceof Error ? error.message : "unknown error");
    return plain("Could not load this statement. Please try again.", 500);
  }
  if (!statement) return notFound();

  let pdf: Buffer;
  try {
    pdf = await renderStatementPdf(statement, statement.business);
  } catch (error) {
    console.error("[khata-public-pdf] render failed:", error instanceof Error ? error.message : "unknown error");
    return plain("Could not create the PDF. Please try again.", 500);
  }

  const filename = statementPdfFilename(statement.customer.name, statement.from, statement.to);
  return new Response(new Uint8Array(pdf), {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      "Content-Type": "application/pdf",
      "Content-Length": String(pdf.length),
      "Content-Disposition": `${search.get("download") === "1" ? "attachment" : "inline"}; filename="${filename}"`,
    },
  });
}
