import Link from "next/link";
import { redirect } from "next/navigation";
import { AlertTriangle, ChevronDown, Download, FileJson, FileSpreadsheet, Info, ReceiptText, UserPlus } from "lucide-react";
import { CorrectionsCard } from "@/components/corrections/corrections-card";
import { EinvoiceSwitch } from "@/components/gst-return/einvoice-switch";
import { CompositionMeter } from "@/components/gst/composition-meter";
import { GstLockControl } from "@/components/gst-return/lock-card";
import { GstPeriodPicker } from "@/components/gst-return/period-picker";
import { ReportTable } from "@/components/reports/report-table";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDate, formatDateTime } from "@/lib/dates";
import { buildGstr1, taxTotal, type GstWarning } from "@/lib/gst-return/gstr1";
import { buildGstr3b } from "@/lib/gst-return/gstr3b";
import { gstinParam, loadGstReturn, loadGstSettings } from "@/lib/gst-return/load";
import type { CompositionStatus } from "@/lib/gst/composition";
import { hasEnded, recentPeriods, resolvePeriod, type ReturnPeriod } from "@/lib/gst-return/period";
import { GST_TABLES, headline, tableView } from "@/lib/gst-return/tables";
import type { GstReturnData, PeriodSnapshot } from "@/lib/gst-return/types";
import { param, type SearchParams } from "@/lib/list";
import { stateTaxName } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";

export const metadata = { title: "GST returns" };

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 rounded-xl border bg-card p-3">
      <p className="truncate text-xs text-muted-foreground">{label}</p>
      <p className="tabular mt-0.5 truncate text-lg font-semibold">{value}</p>
      {hint ? <p className="truncate text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

const WARNING_STYLE: Record<GstWarning["level"], string> = {
  error: "border-red-200 bg-red-50 text-red-800",
  warning: "border-amber-200 bg-amber-50 text-amber-900",
  info: "border-sky-200 bg-sky-50 text-sky-900",
};

/** What changed in the month since it was last locked (after an unlock), in plain words. */
function changesSinceLock(lock: GstReturnData["lock"]): string | null {
  const before: PeriodSnapshot | null = lock.last_snapshot;
  if (lock.locked || !before || !lock.last_locked_at) return null;
  const now = lock.current_snapshot;
  const parts: string[] = [];
  const diff = (n: number, one: string, many: string) => {
    if (n !== 0) parts.push(`${n > 0 ? "+" : ""}${n} ${Math.abs(n) === 1 ? one : many}`);
  };
  diff(now.invoices - before.invoices, "bill", "bills");
  diff(now.cancelled - before.cancelled, "cancelled bill", "cancelled bills");
  diff(now.credit_notes - before.credit_notes, "credit note", "credit notes");
  const taxable = now.taxable_paise - before.taxable_paise;
  const tax = now.tax_paise - before.tax_paise;
  if (taxable !== 0 || tax !== 0) parts.push(`taxable value ${taxable >= 0 ? "+" : "−"}${formatINR(Math.abs(taxable))}, tax ${tax >= 0 ? "+" : "−"}${formatINR(Math.abs(tax))}`);
  if (parts.length === 0) return null;
  return `Changed since it was locked on ${formatDate(lock.last_locked_at)}: ${parts.join(", ")}. If that return was already filed, report the change as an amendment in the next one.`;
}

function exportHref(period: ReturnPeriod, gstin: string | null, file: string, extra: Record<string, string> = {}): string {
  const q = new URLSearchParams({ month: period.key, ...(gstin ? { gstin } : {}), file, ...extra });
  return `/app/reports/gst/export?${q.toString()}`;
}

export default async function GstReturnsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("reports.view");
  const sp = await searchParams;
  const period = resolvePeriod(param(sp, "month"));
  const months = recentPeriods().map((p) => ({ key: p.key, label: p.label }));
  const business = ctx.business;
  const header = (
    <PageHeader
      title="GST returns"
      description="Your monthly GSTR-1 and GSTR-3B, built from your bills. Check it, download it for the GST portal or your accountant, then lock the month."
      backHref="/app/reports"
    />
  );

  if (business.gst_scheme === "unregistered") {
    return (
      <>
        {header}
        <EmptyState
          icon={ReceiptText}
          title="No GST returns to file"
          description="Your business is not registered for GST. If you register, add your GSTIN in Settings and the monthly pack appears here."
        />
      </>
    );
  }

  const knownGstins = [...new Set([business.gstin, ...ctx.outlets.map((o) => o.gstin)].filter((g): g is string => !!g))];
  const gstin = gstinParam(param(sp, "gstin"), knownGstins);
  const [result, settings, cmpResult] = await Promise.all([
    loadGstReturn(ctx.supabase, business.id, period, gstin),
    loadGstSettings(ctx.supabase, business.id),
    // D28: composition meter, and the month split at a switch to regular.
    ctx.supabase.rpc("composition_status", { p_business_id: business.id, p_period: period.from }),
  ]);
  const cmp = cmpResult.error ? null : (cmpResult.data as CompositionStatus | null);
  if (!result.ok) {
    if (result.forbidden) redirect("/app/no-access");
    throw new Error(`Could not load the GST pack: ${result.message}`);
  }
  const data = result.data;
  const g = buildGstr1(data);
  const b = buildGstr3b(data, g);
  const h = headline(g, b);
  const canExport = ctx.can("reports.export");
  const canLock = ctx.can("settings.manage");
  const composition = business.gst_scheme === "composition";
  const lock = data.lock;
  const lockedText = lock.locked
    ? `Locked on ${formatDateTime(lock.locked_at)}${lock.locked_by ? ` by ${lock.locked_by}` : ""}${lock.note ? ` · ${lock.note}` : ""}`
    : null;
  const changed = changesSinceLock(lock);
  const einvoiceCount = g.b2b.length + g.cdnr.length;
  const taxableOf = (rows: ReadonlyArray<{ taxable_paise: number }>) => rows.reduce((s, r) => s + Number(r.taxable_paise), 0);
  const compositionTurnover = taxableOf(data.small) + taxableOf(data.big.flatMap((i) => i.rates)) - taxableOf(data.notes);
  const tables = composition ? GST_TABLES.filter((t) => t.key === "docs") : GST_TABLES;

  return (
    <>
      {header}
      <GstPeriodPicker months={months} month={period.key} gstins={data.gstins} gstin={data.gstin} />
      {composition && cmp ? <CompositionMeter status={cmp} canManage={ctx.can("settings.manage")} /> : null}
      {!composition && cmp?.switch && cmp.period_part ? (
        <section aria-label="Composition part of the month" className="mb-4 rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-950">
          <h2 className="mb-1 font-semibold">
            {formatDate(cmp.period_part.from)} to {formatDate(cmp.period_part.until)}: composition (CMP-08), not in GSTR-1
          </h2>
          <p>
            {cmp.period_part.invoices} {cmp.period_part.invoices === 1 ? "bill of supply" : "bills of supply"}: taxable goods {formatINR(Number(cmp.period_part.taxable_paise))}, nil-rated{" "}
            {formatINR(Number(cmp.period_part.nil_paise))}. Composition tax at {cmp.rate}%: {formatINR(Number(cmp.period_part.tax_paise))}. Regular GST from{" "}
            {formatDate(cmp.switch.effective_from)}: everything below.
          </p>
          <ul className="mt-2 list-disc pl-5">
            <li>Tell the GST office you left composition (form GST CMP-04) by {formatDate(cmp.switch.intimation_by)}.</li>
            {cmp.quarter ? (
              <li>
                CMP-08 for {formatDate(cmp.quarter.from)} to {formatDate(cmp.quarter.until)}: {formatINR(Number(cmp.quarter.tax_paise))} (half CGST, half SGST) on taxable sales of{" "}
                {formatINR(Number(cmp.quarter.taxable_paise))}, then the yearly GSTR-4 for the composition months.
              </li>
            ) : null}
            <li>
              Claim the GST paid on stock you held on {formatDate(cmp.quarter?.until ?? cmp.switch.effective_from)} (form ITC-01) by {formatDate(cmp.switch.itc_on_stock_by)}. Leave out purchase
              bills more than one year old.
            </li>
          </ul>
        </section>
      ) : null}

      {/* The month at a glance + lock */}
      <section aria-label={`${period.label} at a glance`} className="mb-4 rounded-xl border bg-card p-4">
        <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-base font-semibold">
            {period.label}
            {data.gstin ? <span className="tabular ml-2 text-sm font-normal text-muted-foreground">GSTIN {data.gstin}</span> : null}
          </h2>
          <span className="text-xs text-muted-foreground">
            {data.counts.invoices} {data.counts.invoices === 1 ? "bill" : "bills"} · {data.counts.cancelled} cancelled · {data.counts.credit_notes}{" "}
            {data.counts.credit_notes === 1 ? "credit note" : "credit notes"}
          </span>
        </div>
        {composition ? (
          <div className="grid gap-2 sm:grid-cols-2">
            <Stat label="Turnover for CMP-08 (after returns)" value={formatINR(compositionTurnover)} />
            <div className="rounded-xl border bg-muted/40 p-3 text-sm text-muted-foreground">
              Composition scheme: there is no GSTR-1. You pay tax on this turnover every quarter in CMP-08 and file GSTR-4 once a year.
            </div>
          </div>
        ) : (
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Stat label="Taxable sales (after returns)" value={formatINR(h.taxablePaise)} />
            <Stat label="GST on sales" value={formatINR(h.taxPaise)} hint={`IGST ${formatINR(b.outward[0].igstPaise)} · CGST+${stateTaxName((gstin ?? business.gstin ?? "").slice(0, 2) || business.state_code)} ${formatINR(b.outward[0].cgstPaise + b.outward[0].sgstPaise)}`} />
            <Stat label="Nil-rated sales" value={formatINR(h.nilPaise)} />
            <Stat
              label="ITC on purchases (net)"
              value={b.itc.hidden ? "Hidden" : formatINR(taxTotal(b.itc.net))}
              hint={b.itc.hidden ? "Your role cannot see purchases" : undefined}
            />
          </div>
        )}
        {!composition && !b.itc.hidden ? (
          <Link
            href={`/app/reports/gst/itc?month=${period.key}${gstin ? `&gstin=${gstin}` : ""}`}
            className="mt-2 inline-flex items-center gap-1.5 text-sm text-primary underline-offset-4 hover:underline"
          >
            ITC split: credit kept, given back for food at 5 % and stock thrown away →
          </Link>
        ) : null}
        <div className="mt-4 border-t pt-3">
          <GstLockControl month={period.key} label={period.label} locked={lock.locked} lockedText={lockedText} canLock={canLock} ended={hasEnded(period)} />
          {changed ? (
            <p className="mt-2 flex items-start gap-1.5 text-sm text-amber-800">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden /> {changed}
            </p>
          ) : null}
        </div>
      </section>

      {/* Downloads */}
      {canExport ? (
        <section aria-label="Downloads" className="mb-4 flex flex-wrap gap-2">
          {!composition && data.gstin ? (
            <Button asChild size="lg">
              <a href={exportHref(period, gstin, "json")} download>
                <FileJson /> GSTR-1 JSON for the GST portal
              </a>
            </Button>
          ) : null}
          <Button asChild size="lg" variant="outline">
            <a href={exportHref(period, gstin, "xlsx")} download>
              <FileSpreadsheet /> Excel for your accountant
            </a>
          </Button>
          {!composition && settings.einvoice_enabled && einvoiceCount > 0 ? (
            <Button asChild size="lg" variant="outline">
              <a href={exportHref(period, gstin, "einvoice")} download>
                <Download /> E-invoice JSON ({einvoiceCount})
              </a>
            </Button>
          ) : null}
          {ctx.can("staff.manage") ? (
            <Button asChild size="lg" variant="ghost">
              <Link href="/app/staff">
                <UserPlus /> Give your accountant a login
              </Link>
            </Button>
          ) : null}
        </section>
      ) : null}

      {/* Amendments, credit notes for an amount, discounts outside GST (lib/corrections) */}
      {!composition ? <CorrectionsCard corrections={data.corrections} monthLabel={period.label} /> : null}

      {/* Checks before filing */}
      {g.warnings.length > 0 && !composition ? (
        <section aria-label="Check before filing" className="mb-4 grid gap-2">
          {g.warnings.map((w) => (
            <p key={w.code + w.message} className={cn("flex items-start gap-2 rounded-lg border px-3 py-2 text-sm", WARNING_STYLE[w.level])}>
              {w.level === "info" ? <Info className="mt-0.5 size-4 shrink-0" aria-hidden /> : <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />}
              <span>{w.message}</span>
            </p>
          ))}
        </section>
      ) : null}

      {/* Every table */}
      <div className="grid gap-2">
        {tables.map((t) => {
          const view = tableView(t, g, b);
          const empty = view.count === 0;
          return (
            <details key={t.key} className="group rounded-xl border bg-card">
              <summary className="flex cursor-pointer list-none items-center gap-3 px-4 py-3 outline-none focus-visible:ring-3 focus-visible:ring-ring/50 [&::-webkit-details-marker]:hidden">
                <span className="w-9 shrink-0 rounded-md bg-muted px-1.5 py-0.5 text-center text-xs font-semibold text-muted-foreground">{t.table}</span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium">{t.title}</span>
                  <span className="block truncate text-xs text-muted-foreground">{empty ? "Nothing this month" : t.description}</span>
                </span>
                <span className={cn("tabular shrink-0 text-sm", empty && "text-muted-foreground")}>
                  {empty ? "0" : `${view.count} ${view.count === 1 ? "row" : "rows"}`}
                </span>
                <ChevronDown className="size-4 shrink-0 text-muted-foreground transition-transform group-open:rotate-180" aria-hidden />
              </summary>
              <div className="border-t p-3">
                {empty ? (
                  <p className="text-sm text-muted-foreground">{t.key === "eco" ? t.description : "No entries for this table this month."}</p>
                ) : (
                  <ReportTable title={`${t.table} ${t.title}`} columns={view.columns} rows={view.rows} totals={view.totals} />
                )}
                {canExport && !empty ? (
                  <a
                    href={exportHref(period, gstin, "csv", { table: t.key })}
                    download
                    className="mt-2 inline-flex items-center gap-1.5 text-sm text-primary underline-offset-4 hover:underline"
                  >
                    <Download className="size-3.5" aria-hidden /> CSV
                  </a>
                ) : null}
              </div>
            </details>
          );
        })}
      </div>

      {canLock ? (
        <section aria-label="GST settings" className="mt-4 rounded-xl border bg-card p-4">
          <EinvoiceSwitch enabled={settings.einvoice_enabled} />
        </section>
      ) : null}

      <p className="mt-4 text-xs text-muted-foreground">
        Bills count in the month of their bill date (IST), under the GSTIN they were issued with. Cancelled bills are left out of every table but keep their
        numbers in Table 13. B2C bills to another state above ₹1,00,000 are B2C large. Sales at 0 % are reported as nil rated. Check the pack before you file:
        it is prepared from your bills, and your accountant is responsible for the return.
      </p>
    </>
  );
}
