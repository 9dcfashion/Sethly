import { Download, FileJson, ReceiptText } from "lucide-react";
import { Cmp08Form } from "@/components/gst/cmp08-form";
import { Itc01AddButton, Itc01RemoveButton } from "@/components/gst/itc01-line-form";
import { GstPeriodPicker } from "@/components/gst-return/period-picker";
import { ReportTable } from "@/components/reports/report-table";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { stateTaxName } from "@/lib/gst";
import { buildCmp08, cmp08DueText, headsTotal, interestFrom, quarterLabel, quarterOf, type TaxHeads } from "@/lib/gst/cmp08";
import { loadCompositionReturns } from "@/lib/gst/composition-load";
import { buildItc01, ITC01_SECTIONS } from "@/lib/gst/itc01";
import { periodFromKey, resolvePeriod } from "@/lib/gst-return/period";
import { param, type SearchParams } from "@/lib/list";
import { formatINR, formatQty } from "@/lib/money";

export const metadata = { title: "CMP-08 and ITC-01" };

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 rounded-xl border bg-card p-3">
      <p className="truncate text-xs text-muted-foreground">{label}</p>
      <p className="tabular mt-0.5 truncate text-lg font-semibold">{value}</p>
      {hint ? <p className="truncate text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

const STATUS_WORDS = { claim: "", old: "More than a year old: no credit", not_eligible: "Marked no ITC on the purchase" } as const;

/** The last six quarters up to `anchor`, newest first, keyed by their first month ("2026-10"). */
function quarterChoices(anchor: string): Array<{ key: string; label: string }> {
  const list: Array<{ key: string; label: string }> = [];
  let from = quarterOf(anchor).from;
  for (let i = 0; i < 6; i++) {
    list.push({ key: from.slice(0, 7), label: quarterLabel(from) });
    const y = Number(from.slice(0, 4));
    const m = Number(from.slice(5, 7));
    from = m === 1 ? `${y - 1}-10-01` : `${y}-${String(m - 3).padStart(2, "0")}-01`;
  }
  return list;
}

/**
 * D28: CMP-08 for a quarter and the ITC-01 claim, worked out from the bills and the stock.
 * The owner types only what Sethly cannot know (sales before Sethly, reverse charge, bills
 * from before Sethly) and downloads the figures in the portal's layout.
 */
export default async function CompositionReturnsPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("reports.view");
  const sp = await searchParams;
  const business = ctx.business;
  const monthParam = param(sp, "month");
  const backHref = `/app/reports/gst${monthParam ? `?month=${monthParam}` : ""}`;
  const header = (
    <PageHeader
      title="CMP-08 and ITC-01"
      description="Composition tax for each quarter, and the GST on your stock that you claim when you leave the composition scheme."
      backHref={backHref}
    />
  );
  if (business.gst_scheme === "unregistered") {
    return (
      <>
        {header}
        <EmptyState icon={ReceiptText} title="Not registered for GST" description="CMP-08 and ITC-01 are for businesses under the composition scheme." />
      </>
    );
  }

  const first = await loadCompositionReturns(ctx.supabase, business.id, { period: resolvePeriod(null).from, cmp08: false });
  const status = first.status;
  const sw = status?.switch ?? null;
  if (!status || (business.gst_scheme !== "composition" && !sw)) {
    return (
      <>
        {header}
        <EmptyState icon={ReceiptText} title="Not under the composition scheme" description="Your business files regular GST returns. See Reports → GST returns." />
      </>
    );
  }

  const today = status.today;
  const picked = monthParam ? periodFromKey(monthParam) : null;
  const anchor = picked && picked.from <= today ? picked.from : sw ? sw.effective_from : today;
  const q = quarterOf(anchor);
  const choices = quarterChoices(sw ? sw.effective_from : today);
  const canSeeStock = ctx.can("settings.manage") || (ctx.can("reports.view") && ctx.can("purchases.view"));
  const canEdit = ctx.can("settings.manage") || ctx.can("reports.export") || ctx.can("purchases.create");
  const canExport = ctx.can("reports.export");
  const { cmp08, itc01 } = await loadCompositionReturns(ctx.supabase, business.id, { period: q.from, status: false, itc01: canSeeStock });
  const c = cmp08 ? buildCmp08(cmp08, today) : null;
  const itc = itc01 ? buildItc01(itc01) : null;
  const state = stateTaxName(business.state_code);
  const month = q.from.slice(0, 7);
  const exportHref = (file: string) => `/app/reports/gst/composition/export?month=${month}&file=${file}`;
  const headsCells = (h: TaxHeads) => [formatINR(h.igstPaise), formatINR(h.cgstPaise), formatINR(h.sgstPaise), formatINR(h.cessPaise)];
  const taxColumns = [
    { header: "Integrated tax", numeric: true },
    { header: "Central tax", numeric: true },
    { header: `${state === "UTGST" ? "UT" : "State"} tax`, numeric: true },
    { header: "Cess", numeric: true },
  ];
  const lastDate = itc ? (itc.switched ? itc.stockDay : today) : today;

  return (
    <>
      {header}
      <GstPeriodPicker months={choices} month={choices.some((x) => x.key === month) ? month : choices[0].key} gstins={[]} gstin={null} />

      {/* ── CMP-08 ── */}
      <section aria-label="CMP-08" className="mb-6 grid gap-3">
        {c ? (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-2">
              <h2 className="text-base font-semibold">
                CMP-08 · {c.label} <span className="text-sm font-normal text-muted-foreground">(Q{c.fyQuarter} {c.fyLabel}, {formatDate(c.from)} to {formatDate(c.until)})</span>
              </h2>
              <span className="text-sm text-muted-foreground">{c.running ? "Quarter still running: figures so far" : cmp08DueText(c, today)}</span>
            </div>
            <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
              <Stat label="To pay" value={formatINR(c.totalPaise)} hint={headsTotal(c.interest) > 0 ? `incl. interest ${formatINR(headsTotal(c.interest))}` : undefined} />
              <Stat label="Central tax (CGST)" value={formatINR(c.tax.cgstPaise)} />
              <Stat label={`State tax (${state})`} value={formatINR(c.tax.sgstPaise)} />
              <Stat label="Taxable sales" value={formatINR(c.outward.taxablePaise)} hint={`Rate ${c.rate}%`} />
            </div>
            <ReportTable
              title={`CMP-08 ${c.label}`}
              columns={[{ header: "Description", numeric: false }, { header: "Value", numeric: true }, ...taxColumns]}
              rows={c.rows.map((r, i) => [`${i + 1}. ${r.label}`, r.valuePaise === null ? "" : formatINR(r.valuePaise), ...headsCells(r)])}
              totals={null}
            />
            <ul className="grid gap-1 rounded-xl border bg-muted/40 p-3 text-sm">
              <li>
                Bills of supply in Sethly: {cmp08?.bills.count ?? 0} · taxable {formatINR(c.outward.billsTaxablePaise)} · nil-rated {formatINR(c.outward.billsExemptPaise)}
                {c.switched ? ` (made before the switch on ${formatDate(sw?.effective_from)})` : ""}.
              </li>
              {c.outward.returnsTaxablePaise + c.outward.returnsExemptPaise > 0 ? (
                <li>Returns on them this quarter: − {formatINR(c.outward.returnsTaxablePaise + c.outward.returnsExemptPaise)}.</li>
              ) : null}
              <li>
                Sales before Sethly: taxable {formatINR(c.outward.beforeTaxablePaise)} · nil-rated {formatINR(c.outward.beforeExemptPaise)}
                {c.outward.beforeTaxablePaise + c.outward.beforeExemptPaise === 0 ? " (none entered)" : ""}.
              </li>
              <li>
                Composition tax: {c.rate}% of {cmp08?.kind === "restaurant" ? "all sales" : "taxable sales"} {formatINR(c.outward.basePaise)} ={" "}
                {formatINR(c.rows[0].cgstPaise + c.rows[0].sgstPaise)} ({c.rate / 2}% CGST + {c.rate / 2}% {state}). No input tax credit.
              </li>
              <li>
                Due on {formatDate(c.dueDate)}. Paid later: interest at 18% a year from {formatDate(interestFrom(c))}
                {c.interest.days > 0 && !c.interest.typed ? ` (${c.interest.days} days so far: ${formatINR(headsTotal(c.interest))})` : ""}. File GSTR-4 for the year by 30 April.
              </li>
            </ul>
            {canExport ? (
              <div className="flex flex-wrap gap-2">
                <Button asChild variant="outline">
                  <a href={exportHref("cmp08-csv")} download>
                    <Download /> CMP-08 CSV
                  </a>
                </Button>
                <Button asChild variant="outline">
                  <a href={exportHref("cmp08-json")} download>
                    <FileJson /> CMP-08 JSON
                  </a>
                </Button>
              </div>
            ) : null}
            {canEdit && c.from <= today ? (
              <Cmp08Form
                key={`${c.from}-${cmp08?.inputs?.updated_at ?? ""}`}
                quarter={c.from}
                label={c.label}
                inputs={cmp08?.inputs ?? null}
                workedInterestPaise={c.interest.typed ? 0 : headsTotal(c.interest)}
              />
            ) : null}
          </>
        ) : (
          <p className="rounded-xl border bg-card p-4 text-sm text-muted-foreground">
            {quarterLabel(q.from)}: the business was not under the composition scheme, so there is no CMP-08 for it.
          </p>
        )}
      </section>

      {/* ── ITC-01 ── */}
      {itc && itc01 ? (
        <section id="itc-01" aria-label="ITC-01" className="mb-6 grid scroll-mt-20 gap-3">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <h2 className="text-base font-semibold">
              ITC-01 · GST on stock held on {formatDate(itc.switched ? itc.stockDay : today)}
              {itc.switched ? null : <span className="text-sm font-normal text-muted-foreground"> (if you switched now)</span>}
            </h2>
            <span className="text-sm text-muted-foreground">
              {itc.switched ? `File by ${formatDate(itc.claimBy)} (30 days from the switch)` : "Filed within 30 days of leaving composition"}
            </span>
          </div>
          <div className="grid grid-cols-2 gap-2 lg:grid-cols-4">
            <Stat label="You can claim" value={formatINR(headsTotal(itc.claim))} hint={`CGST ${formatINR(itc.claim.cgstPaise)} · ${state} ${formatINR(itc.claim.sgstPaise)}`} />
            <Stat label="GST on stock found" value={formatINR(headsTotal(itc.paid))} />
            <Stat label="Left out: over a year old" value={formatINR(headsTotal(itc.old))} hint={`Bills dated before ${formatDate(itc.oldBefore)}`} />
            <Stat
              label="Capital goods cut"
              value={formatINR(headsTotal(itc.capitalCut))}
              hint={headsTotal(itc.notEligible) > 0 ? `No-ITC purchases ${formatINR(headsTotal(itc.notEligible))}` : "5 points a quarter"}
            />
          </div>

          {itc.byRate.length > 0 ? (
            <ReportTable
              title="ITC-01 by GST rate"
              columns={[{ header: "GST rate", numeric: false }, { header: "Value", numeric: true }, ...taxColumns]}
              rows={itc.byRate.map((r) => [`${r.rate}%`, formatINR(r.valuePaise), ...headsCells(r)])}
              totals={["Total", formatINR(itc.byRate.reduce((s, r) => s + r.valuePaise, 0)), ...headsCells(itc.claim)]}
            />
          ) : null}

          {itc.lines.length > 0 ? (
            <ReportTable
              title="Bills behind the stock"
              columns={[
                { header: "Table", numeric: false },
                { header: "Bill", numeric: false },
                { header: "Date", numeric: false },
                { header: "Supplier GSTIN", numeric: false },
                { header: "Item", numeric: false },
                { header: "Qty", numeric: true },
                { header: "Value", numeric: true },
                { header: "GST on bill", numeric: true },
                { header: "Claim", numeric: true },
                { header: "Note", numeric: false },
              ]}
              rows={itc.lines.map((l) => [
                `7(b)(${l.section.slice(2)})`,
                l.invoiceNumber,
                formatDate(l.invoiceDate),
                l.supplierGstin ?? "",
                l.description,
                l.quantity ? formatQty(l.quantity) : "",
                formatINR(l.valuePaise),
                formatINR(headsTotal(l.paid)),
                formatINR(headsTotal(l.claim)),
                l.status !== "claim" ? STATUS_WORDS[l.status] : l.keptPercent !== null ? `${l.keptPercent}% kept (${l.quarters} quarters)` : l.source === "manual" ? "Typed" : "From Sethly",
              ])}
              totals={null}
            />
          ) : (
            <p className="rounded-xl border bg-card p-3 text-sm text-muted-foreground">No stock with GST found yet.</p>
          )}

          {itc.uncovered.length > 0 ? (
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-950">
              <p className="mb-2 font-medium">In stock, but no purchase bill in Sethly for it: add the supplier&apos;s bill to claim its GST.</p>
              <ul className="grid gap-1.5">
                {itc.uncovered.map((u) => (
                  <li key={u.product_id} className="flex flex-wrap items-center justify-between gap-2">
                    <span>
                      {u.product_name} · {formatQty(u.left)} {u.unit_code} · GST {Number(u.gst_rate)}%
                    </span>
                    {canEdit ? (
                      <Itc01AddButton
                        label="Add its bill"
                        lastDate={lastDate}
                        stateCode={business.state_code}
                        prefill={{ product_id: u.product_id, description: u.product_name, quantity: String(u.left), unit_code: u.unit_code, gst_rate: Number(u.gst_rate) }}
                      />
                    ) : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          {itc01.manual.length > 0 ? (
            <div className="rounded-xl border bg-card p-3">
              <p className="mb-1 text-sm font-medium">Bills you typed</p>
              <ul className="divide-y text-sm">
                {itc01.manual.map((m) => (
                  <li key={m.id} className="flex items-center gap-2 py-1.5">
                    <span className="min-w-0 flex-1 truncate">
                      {m.invoice_number} · {formatDate(m.invoice_date)} · {m.description} · GST {formatINR(Number(m.igst_paise) + Number(m.cgst_paise) + Number(m.sgst_paise) + Number(m.cess_paise))}
                    </span>
                    {canEdit ? <Itc01RemoveButton id={m.id} label={m.invoice_number} /> : null}
                  </li>
                ))}
              </ul>
            </div>
          ) : null}

          <div className="flex flex-wrap gap-2">
            {canEdit ? <Itc01AddButton label="Add a purchase bill from before Sethly" lastDate={lastDate} stateCode={business.state_code} variant="default" /> : null}
            {canExport && headsTotal(itc.claim) > 0 ? (
              <>
                <Button asChild variant="outline">
                  <a href={exportHref("itc01-csv")} download>
                    <Download /> ITC-01 CSV
                  </a>
                </Button>
                <Button asChild variant="outline">
                  <a href={exportHref("itc01-json")} download>
                    <FileJson /> ITC-01 JSON
                  </a>
                </Button>
              </>
            ) : null}
          </div>
          <p className="text-xs text-muted-foreground">
            How it is worked out: the stock of each item when you switched is matched to its latest purchase bills first, and each bill&apos;s GST is shared by quantity.
            Bills more than one year old on the switch date earn nothing; capital goods lose 5 points of their GST for every quarter or part of a quarter since the bill.
            Sections: {Object.values(ITC01_SECTIONS).join(" · ")}.
          </p>
        </section>
      ) : null}
    </>
  );
}
