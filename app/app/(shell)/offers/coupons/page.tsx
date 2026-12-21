import Link from "next/link";
import { Plus, TicketPercent } from "lucide-react";
import { CouponActiveSwitch } from "@/components/coupons/coupon-active-switch";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { describeCoupon } from "@/lib/coupons/engine";
import { COUPON_COLUMNS, WHERE_LABEL, couponState, limitsLabel, rowToTerms, usesLabel, type CouponRow, type CouponState } from "@/lib/coupons/rules";
import { istDateString } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { offerWhen } from "@/lib/retail/offer-describe";
import { createAdminClient } from "@/lib/supabase/admin";

export const metadata = { title: "Coupon codes" };

const GROUPS: Array<{ title: string; states: CouponState[] }> = [
  { title: "Running now", states: ["running"] },
  { title: "Starting later", states: ["later"] },
  { title: "Ended or switched off", states: ["ended", "off"] },
];

/** Every coupon code with how often it was used. Staff type or scan a code at the till. */
export default async function CouponsPage() {
  const ctx = await requirePage("products.view");
  const canManage = ctx.can("products.manage");
  const today = istDateString();

  const { data, error } = await ctx.supabase
    .from("coupons")
    .select(COUPON_COLUMNS)
    .eq("business_id", ctx.business.id)
    .order("code", { ascending: true })
    .limit(1000);
  if (error) throw new Error(`Could not load coupons: ${error.message}`);
  const rows = (data ?? []) as unknown as CouponRow[];

  // Uses that count (bills not cancelled) and what they gave, per coupon.
  const used = new Map<string, { count: number; paise: number; flagged: number }>();
  if (rows.length > 0) {
    const { data: uses } = await createAdminClient()
      .from("coupon_redemptions")
      .select("coupon_id, discount_paise, problem, invoice:sales_invoices!invoice_id(status)")
      .eq("business_id", ctx.business.id)
      .limit(20000);
    for (const u of (uses ?? []) as unknown as Array<{ coupon_id: string; discount_paise: number; problem: string | null; invoice: { status: string } | null }>) {
      if (u.invoice?.status === "cancelled") continue;
      const prev = used.get(u.coupon_id) ?? { count: 0, paise: 0, flagged: 0 };
      used.set(u.coupon_id, { count: prev.count + 1, paise: prev.paise + Number(u.discount_paise), flagged: prev.flagged + (u.problem ? 1 : 0) });
    }
  }
  const outletName = new Map(ctx.outlets.map((o) => [o.id, o.name]));
  const showOutlets = ctx.outlets.length > 1;
  const items = rows.map((row) => ({ row, state: couponState(row, today) }));

  const newButton = canManage ? (
    <Button asChild>
      <Link href="/app/offers/coupons/new">
        <Plus aria-hidden /> New coupon
      </Link>
    </Button>
  ) : undefined;

  return (
    <>
      <PageHeader
        title="Coupon codes"
        backHref="/app/offers"
        description="Codes customers bring, like LOYAL50. Staff type or scan the code on the bill; the limits are checked when the bill is saved."
        actions={newButton}
      />

      {items.length === 0 ? (
        <EmptyState
          icon={TicketPercent}
          title="No coupon codes yet"
          description="Add a code once: ₹ or % off, from what bill, for how long and how many times. Any cashier can then apply it."
          action={newButton}
        />
      ) : (
        <div className="grid gap-6">
          {GROUPS.map((group) => {
            const list = items.filter((i) => group.states.includes(i.state));
            if (list.length === 0) return null;
            return (
              <section key={group.title} aria-label={group.title}>
                <h2 className="mb-2 text-sm font-semibold text-muted-foreground">
                  {group.title} <span className="tabular font-normal">({list.length})</span>
                </h2>
                <ul className="grid gap-2">
                  {list.map(({ row, state }) => {
                    const u = used.get(row.id) ?? { count: 0, paise: 0, flagged: 0 };
                    const limits = limitsLabel(row);
                    return (
                      <li key={row.id} className="flex items-center gap-3 rounded-xl border bg-card p-3">
                        <Link href={`/app/offers/coupons/${row.id}`} className="min-w-0 flex-1 rounded-lg outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
                          <p className="truncate font-mono font-semibold tracking-wide">{row.code}</p>
                          <p className="mt-0.5 text-sm text-muted-foreground [overflow-wrap:anywhere]">
                            {describeCoupon(rowToTerms(row))}
                            {row.name ? ` · ${row.name}` : ""}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
                            <span>{offerWhen({ startsOn: row.starts_on, endsOn: row.ends_on }, today)}</span>
                            <span>{WHERE_LABEL[row.applies_to]}</span>
                            {showOutlets ? (
                              <span>{(row.outlet_ids ?? []).length === 0 ? "All outlets" : (row.outlet_ids ?? []).map((id) => outletName.get(id) ?? "Other outlet").join(", ")}</span>
                            ) : null}
                            {limits ? <span>{limits}</span> : null}
                            <span className="tabular">
                              {usesLabel(row, u.count)}
                              {u.paise > 0 ? ` · ${formatINR(u.paise)} given` : ""}
                            </span>
                            {u.flagged > 0 ? <StatusBadge tone="amber" label={`${u.flagged} offline over the limit`} /> : null}
                            {state === "off" ? <StatusBadge tone="gray" label="Switched off" /> : null}
                          </div>
                        </Link>
                        {canManage && state !== "ended" ? <CouponActiveSwitch id={row.id} code={row.code} isActive={row.is_active} /> : null}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
