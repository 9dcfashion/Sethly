import Link from "next/link";
import { Download, FileJson, Landmark, PackageCheck } from "lucide-react";
import { CompositionMeter } from "@/components/gst/composition-meter";
import { Button } from "@/components/ui/button";
import type { AppContext } from "@/lib/auth/context";
import { formatDate, IST_TIMEZONE } from "@/lib/dates";
import { stateTaxName } from "@/lib/gst";
import { buildCmp08, cmp08DueText, headsTotal, type Cmp08 } from "@/lib/gst/cmp08";
import { loadCompositionReturns } from "@/lib/gst/composition-load";
import { buildItc01, type Itc01 } from "@/lib/gst/itc01";
import type { ReturnPeriod } from "@/lib/gst-return/period";
import { formatINR } from "@/lib/money";

function timeOf(at: string): string {
  return new Intl.DateTimeFormat("en-IN", { timeZone: IST_TIMEZONE, hour: "numeric", minute: "2-digit", hour12: true }).format(new Date(at));
}

function nextMonthKey(date: string): string {
  const y = Number(date.slice(0, 4));
  const m = Number(date.slice(5, 7));
  return m === 12 ? `${y + 1}-01` : `${y}-${String(m + 1).padStart(2, "0")}`;
}

function Downloads({ month, prefix }: { month: string; prefix: "cmp08" | "itc01" }) {
  const href = (kind: string) => `/app/reports/gst/composition/export?month=${month}&file=${prefix}-${kind}`;
  return (
    <>
      <Button asChild size="sm" variant="outline">
        <a href={href("csv")} download>
          <Download /> CSV
        </a>
      </Button>
      <Button asChild size="sm" variant="outline">
        <a href={href("json")} download>
          <FileJson /> JSON
        </a>
      </Button>
    </>
  );
}

function Cmp08Card({
  c,
  month,
  today,
  canExport,
  state,
  askBefore,
}: {
  c: Cmp08;
  month: string;
  today: string;
  canExport: boolean;
  state: string;
  /** Sales before Sethly were entered for the year but not for this quarter. */
  askBefore: boolean;
}) {
  const o = c.outward;
  const interest = headsTotal(c.interest);
  return (
    <section aria-label="CMP-08" className="rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <Landmark className="size-4" aria-hidden /> CMP-08 for {c.label}
          <span className="font-normal text-muted-foreground">
            ({formatDate(c.from)} to {formatDate(c.until)})
          </span>
        </h2>
        <span className="text-xs text-muted-foreground">{c.running ? "So far this quarter" : cmp08DueText(c, today)}</span>
      </div>
      <p className="tabular mt-1 text-lg font-semibold">
        {formatINR(c.totalPaise)}{" "}
        <span className="text-sm font-normal text-muted-foreground">
          CGST {formatINR(c.tax.cgstPaise)} · {state} {formatINR(c.tax.sgstPaise)}
          {c.tax.igstPaise > 0 ? ` · IGST ${formatINR(c.tax.igstPaise)}` : ""}
          {interest > 0 ? ` · interest ${formatINR(interest)}` : ""}
        </span>
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        {c.rate}% of taxable sales {formatINR(o.taxablePaise)}
        {o.beforeTaxablePaise > 0 ? ` (bills in Sethly ${formatINR(o.billsTaxablePaise - o.returnsTaxablePaise)} + before Sethly ${formatINR(o.beforeTaxablePaise)})` : ""}
        {o.exemptPaise > 0 ? ` · nil-rated ${formatINR(o.exemptPaise)}` : ""}
        {headsTotal(c.rows[1]) > 0 ? ` · reverse charge ${formatINR(headsTotal(c.rows[1]))}` : ""}.
      </p>
      {askBefore ? (
        <p className="mt-1 text-sm text-amber-800">Sales of this quarter made before Sethly are not in it yet: open CMP-08 and add them.</p>
      ) : null}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button asChild size="sm">
          <Link href={`/app/reports/gst/composition?month=${month}`}>Open CMP-08</Link>
        </Button>
        {canExport ? <Downloads month={month} prefix="cmp08" /> : null}
      </div>
    </section>
  );
}

function Itc01Card({ itc, month, canExport, state }: { itc: Itc01; month: string; canExport: boolean; state: string }) {
  const claim = headsTotal(itc.claim);
  return (
    <section aria-label="ITC-01" className="rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="flex items-center gap-1.5 text-sm font-semibold">
          <PackageCheck className="size-4" aria-hidden /> ITC-01: GST on stock held on {formatDate(itc.stockDay)}
        </h2>
        <span className="text-xs text-muted-foreground">File by {formatDate(itc.claimBy)}</span>
      </div>
      <p className="tabular mt-1 text-lg font-semibold">
        {formatINR(claim)}{" "}
        <span className="text-sm font-normal text-muted-foreground">
          {itc.claim.igstPaise > 0 ? `IGST ${formatINR(itc.claim.igstPaise)} · ` : ""}CGST {formatINR(itc.claim.cgstPaise)} · {state} {formatINR(itc.claim.sgstPaise)}
        </span>
      </p>
      <p className="mt-1 text-sm text-muted-foreground">
        {itc.byRate.map((r) => `${r.rate}%: ${formatINR(headsTotal(r))} on ${formatINR(r.valuePaise)}`).join(" · ") || "No stock with GST found yet."}
        {headsTotal(itc.old) > 0 ? ` Left out: ${formatINR(headsTotal(itc.old))} on bills dated before ${formatDate(itc.oldBefore)} (more than a year old).` : ""}
        {itc.uncovered.length > 0 ? ` ${itc.uncovered.length} ${itc.uncovered.length === 1 ? "item" : "items"} in stock with no purchase bill yet.` : ""}
      </p>
      <div className="mt-3 flex flex-wrap gap-2">
        <Button asChild size="sm">
          <Link href={`/app/reports/gst/composition?month=${month}#itc-01`}>Open ITC-01</Link>
        </Button>
        {canExport && claim > 0 ? <Downloads month={month} prefix="itc01" /> : null}
      </div>
    </section>
  );
}

/**
 * D28 on the GST returns page: the composition meter (while under composition), the month
 * split at a switch with the to-do list, CMP-08 for the month's quarter and, in the month of
 * the switch and the next, the ITC-01 claim. Nothing for a business never under composition.
 */
export async function CompositionReturns({ ctx, period, canExport }: { ctx: AppContext; period: ReturnPeriod; canExport: boolean }) {
  const business = ctx.business;
  if (business.gst_scheme === "unregistered") return null;
  const first = await loadCompositionReturns(ctx.supabase, business.id, { period: period.from, cmp08: false });
  const status = first.status;
  const composition = business.gst_scheme === "composition";
  if (!status || (!composition && !status.switch)) return null;

  const sw = status.switch;
  const canSeeStock = ctx.can("settings.manage") || (ctx.can("reports.view") && ctx.can("purchases.view"));
  const stockMonth = !!sw && (period.key === sw.effective_from.slice(0, 7) || period.key === nextMonthKey(sw.effective_from));
  const more = await loadCompositionReturns(ctx.supabase, business.id, { period: period.from, status: false, itc01: canSeeStock && stockMonth });
  const today = status.today;
  const c = more.cmp08 ? buildCmp08(more.cmp08, today) : null;
  const itc = more.itc01 ? buildItc01(more.itc01) : null;
  const state = stateTaxName(business.state_code);
  const part = status.period_part;

  return (
    <div className="mb-4 grid gap-3">
      {composition ? <CompositionMeter status={status} canManage={ctx.can("settings.manage")} /> : null}
      {!composition && sw && part ? (
        <section aria-label="Composition part of the month" className="rounded-xl border border-sky-200 bg-sky-50 p-4 text-sm text-sky-950">
          <h2 className="mb-1 font-semibold">
            {formatDate(part.from)} to {formatDate(part.until)}
            {part.until_at ? ` (until the switch at ${timeOf(part.until_at)})` : ""}: composition (CMP-08), not in GSTR-1
          </h2>
          <p>
            {part.invoices} {part.invoices === 1 ? "bill of supply" : "bills of supply"}: taxable goods {formatINR(Number(part.taxable_paise))}, nil-rated{" "}
            {formatINR(Number(part.nil_paise))}. Regular GST from {formatDate(sw.effective_from)}
            {part.until_at ? ` ${timeOf(part.until_at)}` : ""}: everything below.
          </p>
          <ul className="mt-2 list-disc pl-5">
            <li>Tell the GST office you left composition (form GST CMP-04) by {formatDate(sw.intimation_by)}.</li>
            {c && c.switched ? (
              <li>
                CMP-08 for {c.label}: {formatINR(c.totalPaise)} (CGST {formatINR(c.tax.cgstPaise)} + {state} {formatINR(c.tax.sgstPaise)}) by {formatDate(c.dueDate)}, then the
                yearly GSTR-4 for the composition months.
              </li>
            ) : null}
            {itc ? (
              <li>
                Claim {formatINR(headsTotal(itc.claim))} of GST on stock held on {formatDate(itc.stockDay)} (form ITC-01) by {formatDate(itc.claimBy)}. Bills more than a
                year old are left out.
              </li>
            ) : (
              <li>
                Claim the GST paid on stock you held on {formatDate(status.quarter?.until ?? sw.effective_from)} (form ITC-01) by {formatDate(sw.itc_on_stock_by)}. Leave out
                purchase bills more than one year old.
              </li>
            )}
          </ul>
        </section>
      ) : null}
      {c || itc ? (
        <div className="grid gap-3 lg:grid-cols-2">
          {c ? (
            <Cmp08Card
              c={c}
              month={period.key}
              today={today}
              canExport={canExport}
              state={state}
              askBefore={!more.cmp08?.inputs && Number(status.opening_paise) > 0}
            />
          ) : null}
          {itc ? <Itc01Card itc={itc} month={period.key} canExport={canExport} state={state} /> : null}
        </div>
      ) : null}
    </div>
  );
}
