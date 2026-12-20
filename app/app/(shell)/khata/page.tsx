import { BookOpenText } from "lucide-react";
import { DuesList } from "@/components/khata/dues-list";
import { ChequesToClear, UnmatchedMoney } from "@/components/khata/khata-wave2";
import { LimitRule } from "@/components/khata/limit-rule";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { duesTotals } from "@/lib/khata/logic";
import { loadDues, loadDuesFlags, loadPendingCheques, loadUnmatched } from "@/lib/khata/queries";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";

export const metadata = { title: "Who owes me" };

function Bucket({ label, paise, total, tone }: { label: string; paise: number; total: number; tone: string }) {
  const share = total > 0 ? Math.round((paise * 100) / total) : 0;
  return (
    <div className="rounded-xl border bg-card px-3 py-2.5">
      <p className="text-xs text-muted-foreground">{label}</p>
      <p className="tabular mt-0.5 text-base font-semibold">{formatINR(paise)}</p>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div className={cn("h-full rounded-full", tone)} style={{ width: `${share}%` }} />
      </div>
    </div>
  );
}

/** Everyone who owes money, how old it is, and one tap to remind or take the money. */
export default async function KhataPage() {
  const ctx = await requirePage("customers.view");
  const today = istDateString();
  const [rows, settings, flags, unmatched, cheques] = await Promise.all([
    loadDues(ctx, today),
    ctx.supabase.from("khata_settings").select("block_over_limit").eq("business_id", ctx.business.id).maybeSingle(),
    loadDuesFlags(ctx),
    loadUnmatched(ctx),
    loadPendingCheques(ctx),
  ]);
  const block = !!(settings.data as { block_over_limit: boolean } | null)?.block_over_limit;
  const shop = { name: ctx.business.trade_name || ctx.business.legal_name, upiId: ctx.business.upi_id };

  if (!rows) {
    return (
      <>
        <PageHeader title="Who owes me" />
        <EmptyState icon={BookOpenText} title="The khata could not be loaded" description="Please refresh the page to try again." />
      </>
    );
  }

  const t = duesTotals(rows);
  return (
    <>
      <PageHeader
        title="Who owes me"
        description={
          t.customers
            ? `${formatINR(t.totalPaise)} to collect from ${t.customers} ${t.customers === 1 ? "customer" : "customers"}${t.advancePaise ? ` · ${formatINR(t.advancePaise)} advance held for ${t.advanceCustomers}` : ""}`
            : "Khata bills and old balances show here until they are paid."
        }
      />

      <div className="mb-4 grid grid-cols-2 gap-2 sm:grid-cols-4">
        <Bucket label="0-30 days" paise={t.age0to30Paise} total={t.totalPaise} tone="bg-emerald-500" />
        <Bucket label="31-60 days" paise={t.age31to60Paise} total={t.totalPaise} tone="bg-amber-500" />
        <Bucket label="61-90 days" paise={t.age61to90Paise} total={t.totalPaise} tone="bg-orange-500" />
        <Bucket label="Over 90 days" paise={t.age90PlusPaise} total={t.totalPaise} tone="bg-red-500" />
      </div>

      <UnmatchedMoney rows={unmatched} outletId={ctx.can("sales.create") ? (ctx.outlet?.id ?? null) : null} canClose={ctx.can("khata.manage")} />
      <ChequesToClear rows={cheques} canManage={ctx.can("khata.manage")} />

      <DuesList
        rows={rows}
        today={today}
        shop={shop}
        outletId={ctx.outlet?.id ?? null}
        canReceive={ctx.can("sales.create")}
        flags={Object.fromEntries(flags)}
      />

      {ctx.can("settings.manage") ? (
        <div className="mt-6">
          <LimitRule block={block} />
        </div>
      ) : null}
    </>
  );
}
