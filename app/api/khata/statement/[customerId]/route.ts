import type { NextRequest } from "next/server";
import { loadContext } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { isUuid } from "@/lib/invoices/token";
import { toCsv } from "@/lib/list";
import { resolvePeriod } from "@/lib/khata/logic";
import { statementCsvRows } from "@/lib/khata/messages";
import { renderStatementPdf, statementPdfFilename } from "@/lib/khata/statement-pdf";
import type { Statement } from "@/lib/khata/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 30;

const BASE_HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
} as const;

function plain(message: string, status: number) {
  return new Response(message, { status, headers: { ...BASE_HEADERS, "Content-Type": "text/plain; charset=utf-8" } });
}

/**
 * GET /api/khata/statement/{customerId}?from=YYYY-MM-DD&to=YYYY-MM-DD[&p=this_month|last_month|3m|fy|all][&download=1][&format=csv]
 * The A4 khata statement of one customer. khata_statement checks customers.view.
 */
export async function GET(request: NextRequest, { params }: { params: Promise<{ customerId: string }> }) {
  const { customerId } = await params;
  const search = request.nextUrl.searchParams;
  const download = search.get("download") === "1";

  const ctx = await loadContext();
  if (!ctx) return plain("Sign in to see this statement.", 401);
  if (!ctx.business) return plain("Not found", 404);
  if (!isUuid(customerId)) return plain("Not found", 404);

  const from = search.get("from");
  const to = search.get("to");
  const period = resolvePeriod(from || to ? "custom" : search.get("p"), istDateString(), { from, to });

  const { data, error } = await ctx.supabase.rpc("khata_statement", { p_customer_id: customerId, p_from: period.from, p_to: period.to });
  if (error) {
    if (error.code === "42501") return plain("Not found", 404);
    console.error("[khata-statement] could not load:", error.message);
    return plain("Could not load this statement. Please try again.", 500);
  }
  if (!data) return plain("Not found", 404);
  const statement = data as Statement;

  // ?format=csv: the same statement for Excel (office accounts teams ask for it).
  if (search.get("format") === "csv") {
    const { headers, rows } = statementCsvRows(statement);
    const csv = toCsv(headers, rows);
    const name = statementPdfFilename(statement.customer.name, statement.from, statement.to).replace(/\.pdf$/i, ".csv");
    return new Response(csv, {
      status: 200,
      headers: { ...BASE_HEADERS, "Content-Type": "text/csv; charset=utf-8", "Content-Disposition": `attachment; filename="${name}"` },
    });
  }

  const b = ctx.business;
  let pdf: Buffer;
  try {
    pdf = await renderStatementPdf(statement, {
      name: b.trade_name?.trim() || b.legal_name,
      legal_name: b.legal_name,
      gstin: b.gstin,
      phone: b.phone,
      address: [b.address_line1, b.address_line2, b.city, b.pincode].filter(Boolean).join(", ") || null,
      upi_id: b.upi_id,
      logo_path: b.logo_path,
    });
  } catch (renderError) {
    console.error("[khata-statement] render failed:", renderError instanceof Error ? renderError.message : "unknown error");
    return plain("Could not create the PDF. Please try again.", 500);
  }

  const filename = statementPdfFilename(statement.customer.name, statement.from, statement.to);
  return new Response(new Uint8Array(pdf), {
    status: 200,
    headers: {
      ...BASE_HEADERS,
      "Content-Type": "application/pdf",
      "Content-Length": String(pdf.length),
      "Content-Disposition": `${download ? "attachment" : "inline"}; filename="${filename}"`,
    },
  });
}
