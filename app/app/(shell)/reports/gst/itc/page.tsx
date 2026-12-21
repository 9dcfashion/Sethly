import { redirect } from "next/navigation";
import { ItcLineTagChoice } from "@/components/gst/itc-line-tag-choice";
import { GstPeriodPicker } from "@/components/gst-return/period-picker";
import { ReportTable } from "@/components/reports/report-table";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { buildGstr1, taxTotal } from "@/lib/gst-return/gstr1";
import { buildGstr3b } from "@/lib/gst-return/gstr3b";
import { headsTotal, keptQuantity, shareLabel, summariseItcSplit } from "@/lib/gst-return/itc-split";
import { gstinParam, loadGstReturn } from "@/lib/gst-return/load";
import { recentPeriods, resolvePeriod } from "@/lib/gst-return/period";
import { param, type SearchParams } from "@/lib/list";
import { formatINR, formatQty } from "@/lib/money";
import { ReceiptText } from "lucide-react";

export const metadata = { title: "ITC split" };

function Stat({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="min-w-0 rounded-xl border bg-card p-3">
      <p className="truncate text-xs text-muted-foreground">{label}</p>
      <p className="tabular mt-0.5 truncate text-lg font-semibold">{value}</p>
      {hint ? <p className="truncate text-xs text-muted-foreground">{hint}</p> : null}
    </div>
  );
}

/**
 * Month-end ITC split (D30): one screen, nothing to type. Quantities come from the bills
 * (shelf vs table), write-offs and staff meals; common costs are split by turnover. The
 * reversal is already in GSTR-3B 4(B)(1) on the GST returns page.
 */
export default async function ItcSplitPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("reports.view");
  const sp = await searchParams;
  const period = resolvePeriod(param(sp, "month"));
  const months = recentPeriods().map((p) => ({ key: p.key, label: p.label }));
  const business = ctx.business;
  const backHref = `/app/reports/gst?month=${period.key}`;
  const header = (
    <PageHeader
      title="ITC split"
      description="What your input tax credit went into this month: kept for goods sold with tax, given back for food served at 5 %, exempt sales, stock thrown away and staff meals."
      backHref={backHref}
    />
  );
  if (business.gst_scheme !== "regular") {
    return (
      <>
        {header}
        <EmptyState icon={ReceiptText} title="No input tax credit" description="Only a regular GST registration claims input tax credit." />
      </>
    );
  }
  if (!ctx.can("purchases.view")) redirect("/app/no-access");

  const knownGstins = [...new Set([business.gstin, ...ctx.outlets.map((o) => o.gstin)].filter((g): g is string => !!g))];
  const gstin = gstinParam(param(sp, "gstin"), knownGstins);
  const result = await loadGstReturn(ctx.supabase, business.id, period, gstin);
  if (!result.ok) {
    if (result.forbidden) redirect("/app/no-access");
    throw new Error(`Could not load the ITC split: ${result.message}`);
  }
  const data = result.data;
  const split = data.itc_split;
  const b = buildGstr3b(data, buildGstr1(data));
  const s = summariseItcSplit(split);
  const available = b.itc.available.reduce((sum, r) => sum + taxTotal(r), 0);
  const canEdit = ctx.can("purchases.create") || ctx.can("settings.manage") || ctx.can("reports.export");

  const itemRows = (split?.items ?? []).map((i) => [
    i.name,
    `${formatQty(i.purchased_qty)}${Number(i.opening_qty) > 0 ? ` + ${formatQty(i.opening_qty)} held` : ""}`,
    formatQty(keptQuantity(i.uses)),
    formatQty(Number(i.uses.restaurant) + Number(i.uses.dishes_reverse) + Number(i.uses.made_dishes)),
    formatQty(Number(i.uses.exempt)),
    formatQty(Number(i.uses.written_off) + Number(i.uses.staff_meal)),
    formatQty(i.held_qty),
    formatINR(Number(i.itc_paise)),
    formatINR(headsTotal(i.reverse)),
    formatINR(Number(i.held_paise)),
  ]);
  const commonLines = (split?.lines ?? []).filter((l) => l.eligible);
  // D19: outlets under this GSTIN (a line can be split between them).
  const gstinOutlets = ctx.outlets
    .filter((o) => (o.gstin ?? business.gstin ?? "") === (data.gstin ?? ""))
    .map((o) => ({ id: o.id, name: o.name }));
  const outletParts = split?.outlets?.parts ?? [];
  const outletTurnover = (split?.outlets?.turnover ?? []).filter((t) => Number(t.total_paise) !== 0);

  return (
    <>
      {header}
      <GstPeriodPicker months={months} month={period.key} gstins={data.gstins} gstin={data.gstin} />

      <section aria-label="The month's ITC" className="mb-4 grid grid-cols-2 gap-2 lg:grid-cols-4">
        <Stat label="ITC on purchases" value={b.itc.hidden ? "Hidden" : formatINR(available)} />
        <Stat label="Given back (GSTR-3B 4(B))" value={formatINR(taxTotal(b.itc.reversed[0]))} hint={`Food at 5 %, exempt, thrown away: ${formatINR(s.tracedReversePaise + s.outletReversePaise)}`} />
        <Stat label="Net ITC" value={formatINR(taxTotal(b.itc.net))} hint={s.heldPaise > 0 ? `Includes ${formatINR(s.heldPaise)} on stock still on the shelf` : undefined} />
        <Stat
          label="GST to pay in cash"
          value={b.payable ? formatINR(Math.max(taxTotal(b.payable), 0)) : "Hidden"}
          hint={
            !b.payable
              ? undefined
              : taxTotal(b.payable) < 0
                ? `Nothing to pay: ${formatINR(-taxTotal(b.payable))} of credit carries to next month`
                : `CGST ${formatINR(b.payable.cgstPaise)} · SGST ${formatINR(b.payable.sgstPaise)}`
          }
        />
      </section>

      <section aria-label="Stock bought this month" className="mb-4">
        <h2 className="mb-1 text-base font-semibold">Stock bought this month, by where it went</h2>
        <p className="mb-2 text-sm text-muted-foreground">
          From your bills, wastage and staff meals. Sold with tax keeps its credit; served at tables at 5 %, sold at 0 % or thrown away gives it back. What is
          still on the shelf is claimed now and checked again next month.
        </p>
        {itemRows.length === 0 ? (
          <p className="rounded-xl border bg-card p-3 text-sm text-muted-foreground">No stock with GST credit was bought this month.</p>
        ) : (
          <ReportTable
            title="Stock bought this month, by where it went"
            columns={[
              { header: "Item", numeric: false },
              { header: "Bought", numeric: true },
              { header: "Sold with tax", numeric: true },
              { header: "Food at 5 %", numeric: true },
              { header: "Sold at 0 %", numeric: true },
              { header: "Thrown away / staff", numeric: true },
              { header: "Still in stock", numeric: true },
              { header: "ITC", numeric: true },
              { header: "Given back", numeric: true },
              { header: "Held", numeric: true },
            ]}
            rows={itemRows}
            totals={[
              "Total",
              "",
              "",
              "",
              "",
              "",
              "",
              formatINR((split?.items ?? []).reduce((a, i) => a + Number(i.itc_paise), 0)),
              formatINR(s.tracedReversePaise),
              formatINR(s.heldPaise),
            ]}
          />
        )}
      </section>

      <section aria-label="Common costs" className="mb-4">
        <h2 className="mb-1 text-base font-semibold">Costs shared by the whole shop</h2>
        {gstinOutlets.length > 1 ? (
          <p className="mb-1 text-sm text-muted-foreground">Bought for one outlet only (or split between them)? Tap &quot;By outlet&quot; on the line and give each outlet its share.</p>
        ) : null}
        <p className="mb-2 text-sm text-muted-foreground">
          Rent, software and other costs with no stock item are split by sales: {shareLabel(s.reverseShare)} of this month&apos;s sales earn no credit (food at 5 %{" "}
          {formatINR(Number(split?.turnover.no_itc_paise ?? 0))}, sold at 0 % {formatINR(Number(split?.turnover.exempt_paise ?? 0))}, out of{" "}
          {formatINR(Number(split?.turnover.total_paise ?? 0))}), so that share of {formatINR(s.commonItcPaise)} is given back: {formatINR(s.commonReversePaise)}.
        </p>
        {commonLines.length === 0 ? (
          <p className="rounded-xl border bg-card p-3 text-sm text-muted-foreground">No purchase lines with GST this month.</p>
        ) : (
          <ul className="divide-y rounded-xl border bg-card">
            {commonLines.map((l) => (
              <li key={l.id} className="flex items-center gap-3 px-3 py-2 text-sm">
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-medium">{l.description}</span>
                  <span className="block truncate text-xs text-muted-foreground">
                    {[l.vendor, l.bill_number, formatDate(l.bill_date)].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <span className="tabular shrink-0">{formatINR(Number(l.tax_paise))}</span>
                <ItcLineTagChoice itemId={l.id} tag={l.tag} hasProduct={!!l.product_id} canEdit={canEdit} outlets={gstinOutlets} shares={l.outlet_shares} />
              </li>
            ))}
          </ul>
        )}
      </section>

      {outletParts.length > 0 ? (
        <section aria-label="Bought for one outlet" className="mb-4">
          <h2 className="mb-1 text-base font-semibold">Bought for an outlet</h2>
          <p className="mb-2 text-sm text-muted-foreground">
            Each outlet&apos;s share keeps or gives back its credit by what that outlet sells:{" "}
            {outletTurnover
              .map((t) => `${t.name} ${shareLabel(Number(t.reverse_share))} of sales earn no credit`)
              .join(" · ")}
            . Given back: {formatINR(s.outletReversePaise)} of {formatINR(s.outletItcPaise)}.
          </p>
          <ReportTable
            title="Bought for an outlet"
            columns={[
              { header: "Purchase", numeric: false },
              { header: "Outlet", numeric: false },
              { header: "Share", numeric: true },
              { header: "ITC", numeric: true },
              { header: "Given back", numeric: true },
              { header: "Kept", numeric: true },
            ]}
            rows={outletParts.map((p) => [
              p.description,
              p.name,
              `${Number(p.percent)} %`,
              formatINR(Number(p.tax_paise)),
              formatINR(Number(p.reverse_paise)),
              formatINR(Number(p.tax_paise) - Number(p.reverse_paise)),
            ])}
            totals={["Total", "", "", formatINR(s.outletItcPaise), formatINR(s.outletReversePaise), formatINR(s.outletItcPaise - s.outletReversePaise)]}
          />
        </section>
      ) : null}

      {s.tracedReversePaise + s.commonReversePaise + s.outletReversePaise > 0 ? (
        <p className="mb-4 rounded-xl border bg-muted/40 p-3 text-sm">
          {business.business_type === "retail"
            ? `The ${formatINR(s.tracedReversePaise + s.commonReversePaise + s.outletReversePaise)} of credit given back is a cost of the goods sold at 0 % or thrown away.`
            : `Café side cost: the ${formatINR(s.tracedReversePaise + s.commonReversePaise + s.outletReversePaise)} of credit given back is a cost of serving food, not of the shelf.`}
        </p>
      ) : null}

      <p className="text-xs text-muted-foreground">
        Method: stock is traced by actual use; common costs are split by turnover (Rule 42). Credit held on stock from last month is used first. Your accountant
        may choose another accepted method: these figures are the quantities and sales split that need.
      </p>
    </>
  );
}
