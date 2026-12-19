import type { NextRequest } from "next/server";
import { z } from "zod";
import { loadContext } from "@/lib/auth/context";
import { toCsv } from "@/lib/list";
import { buildEinvoice } from "@/lib/gst-return/einvoice";
import { loadInvoiceEinvoice, loadMonthEinvoices, type EinvoiceSource } from "@/lib/gst-return/einvoice-load";
import { buildGstr1 } from "@/lib/gst-return/gstr1";
import { buildGstr3b } from "@/lib/gst-return/gstr3b";
import { buildGstr1Json, gstr1Filename } from "@/lib/gst-return/json";
import { gstinParam, loadGstReturn } from "@/lib/gst-return/load";
import { resolvePeriod } from "@/lib/gst-return/period";
import { GST_TABLES, getGstTable, tableCsv, tableSheet } from "@/lib/gst-return/tables";
import { buildXlsx, type ColumnKind, type SheetData } from "@/lib/gst-return/xlsx";
import { getReport } from "@/lib/reports/definitions";
import { fetchReport } from "@/lib/reports/fetch";
import { buildCsv } from "@/lib/reports/format";

export const dynamic = "force-dynamic";

const REGISTER_LIMIT = 200_000;

function plain(message: string, status: number) {
  return new Response(message, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

function download(body: BodyInit, type: string, filename: string) {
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
 * Downloads of the GST pack: ?month=YYYY-MM&gstin=…&file=json|xlsx|csv|einvoice
 * (&table=<key> for a CSV, &invoice=<id> for one bill's e-invoice).
 * The user is checked again here: a link is never proof of permission.
 */
export async function GET(request: NextRequest) {
  const ctx = await loadContext();
  if (!ctx) return plain("Please sign in again", 401);
  if (!ctx.business || !ctx.business.onboarding_completed_at) return plain("You are not allowed to download GST returns", 403);
  const sp = request.nextUrl.searchParams;
  const file = sp.get("file") ?? "";
  const business = ctx.business;

  const src: EinvoiceSource = { business, outlets: ctx.outlets };

  // One bill's e-invoice: whoever can see and bill it, or download reports.
  const invoiceId = sp.get("invoice");
  if (file === "einvoice" && invoiceId) {
    if (!z.uuid().safeParse(invoiceId).success) return plain("Bill not found", 404);
    if (!ctx.can("sales.create") && !ctx.can("reports.export")) return plain("You are not allowed to download this", 403);
    const input = await loadInvoiceEinvoice(ctx.supabase, src, invoiceId);
    if (!input) return plain("E-invoices are made for posted B2B tax invoices only", 404);
    const { json } = buildEinvoice(input);
    return download(JSON.stringify([json], null, 2), "application/json; charset=utf-8", `einvoice_${input.number.replace(/\//g, "-")}.json`);
  }

  if (!ctx.can("reports.view") || !ctx.can("reports.export")) return plain("You are not allowed to download GST returns", 403);
  if (business.gst_scheme === "unregistered") return plain("Your business is not registered for GST", 400);

  const period = resolvePeriod(sp.get("month"));
  const knownGstins = [...new Set([business.gstin, ...ctx.outlets.map((o) => o.gstin)].filter((g): g is string => !!g))];
  const gstin = gstinParam(sp.get("gstin"), knownGstins);

  if (file === "einvoice") {
    const seller = gstin ?? business.gstin;
    if (!seller) return plain("Your GSTIN is missing", 400);
    const inputs = await loadMonthEinvoices(ctx.supabase, src, business.id, period, seller);
    if (inputs.length === 0) return plain("No B2B bills or credit notes in this month", 404);
    const json = inputs.map((i) => buildEinvoice(i).json);
    return download(JSON.stringify(json, null, 2), "application/json; charset=utf-8", `einvoices_${seller}_${period.fp}.json`);
  }

  const result = await loadGstReturn(ctx.supabase, business.id, period, gstin);
  if (!result.ok) return result.forbidden ? plain("You are not allowed to download GST returns", 403) : plain("Could not build the GST pack. Please try again.", 500);
  const data = result.data;
  const g = buildGstr1(data);
  const b = buildGstr3b(data, g);
  const tag = `${data.gstin ?? "GST"}_${period.fp}`;

  if (file === "json") {
    if (business.gst_scheme !== "regular" || !data.gstin) return plain("GSTR-1 is filed by regular GST businesses only", 400);
    return download(JSON.stringify(buildGstr1Json(g, period), null, 2), "application/json; charset=utf-8", gstr1Filename(data.gstin, period));
  }

  if (file === "csv") {
    const table = getGstTable(sp.get("table") ?? "");
    if (!table) return plain("Table not found", 404);
    const { headers, rows } = tableCsv(table, g, b);
    return download(toCsv(headers, rows), "text/csv; charset=utf-8", `${table.sheet.replace(/[()]/g, "_")}_${tag}.csv`);
  }

  if (file === "xlsx") {
    const sheets: SheetData[] = GST_TABLES.map((t) => tableSheet(t, g, b));
    // The registers the accountant asks for, for the same month (all outlets you can see).
    const filters = { from: period.from, to: period.to, outletId: null };
    const registers = ["sales-register", "credit-notes", ...(ctx.can("purchases.view") ? ["purchase-register"] : [])];
    for (const key of registers) {
      const def = getReport(key);
      if (!def) continue;
      const r = await fetchReport(ctx.supabase, def, business.id, filters, REGISTER_LIMIT);
      if (r.error) continue;
      const csv = buildCsv(def.columns, r.rows);
      const kinds: ColumnKind[] = def.columns.map((c) => (c.type === "money" ? "money" : c.type === "qty" || c.type === "number" ? "number" : "text"));
      sheets.push({ name: def.title, headers: csv.headers, rows: csv.rows, kinds });
    }
    const bytes = buildXlsx(sheets);
    return download(
      new Blob([bytes as Uint8Array<ArrayBuffer>]),
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      `GST_pack_${tag}.xlsx`,
    );
  }

  return plain("Unknown download", 400);
}
