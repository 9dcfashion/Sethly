import Link from "next/link";
import { notFound } from "next/navigation";
import { CouponForm } from "@/components/coupons/coupon-form";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { COUPON_COLUMNS, couponRowToValues, usesLabel, type CouponRow } from "@/lib/coupons/rules";
import { formatDate, istDateString } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { createAdminClient } from "@/lib/supabase/admin";

export const metadata = { title: "Coupon" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

interface UseRow {
  id: string;
  invoice_id: string;
  code: string;
  discount_paise: number;
  problem: string | null;
  customer_phone: string | null;
  created_at: string;
  invoice: { invoice_number: string; status: string; customer_name: string | null } | null;
}

export default async function CouponPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("products.view");
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const canManage = ctx.can("products.manage");

  const { data } = await ctx.supabase.from("coupons").select(COUPON_COLUMNS).eq("id", id).eq("business_id", ctx.business.id).maybeSingle();
  const coupon = data as CouponRow | null;
  if (!coupon) notFound();

  const { data: useRows } = await createAdminClient()
    .from("coupon_redemptions")
    .select("id, invoice_id, code, discount_paise, problem, customer_phone, created_at, invoice:sales_invoices!invoice_id(invoice_number, status, customer_name)")
    .eq("business_id", ctx.business.id)
    .eq("coupon_id", coupon.id)
    .order("created_at", { ascending: false })
    .limit(50);
  const uses = (useRows ?? []) as unknown as UseRow[];
  const live = uses.filter((u) => u.invoice?.status !== "cancelled");

  return (
    <div className="max-w-3xl">
      <PageHeader
        title={coupon.code}
        backHref="/app/offers/coupons"
        description={canManage ? "Changes apply to the next bill. Bills already made keep the coupon they got." : "You can see this coupon but not change it."}
      />
      <CouponForm
        key={JSON.stringify(coupon)}
        couponId={coupon.id}
        defaults={couponRowToValues(coupon)}
        outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))}
        today={istDateString()}
        canManage={canManage}
      />
      <section className="mt-6 rounded-xl border bg-card p-4" aria-labelledby="coupon-uses">
        <h2 id="coupon-uses" className="text-sm font-semibold">
          Bills that used it
        </h2>
        <p className="mt-0.5 text-xs text-muted-foreground">
          {usesLabel(coupon, live.length)}
          {uses.length >= 50 ? " (latest 50 shown)" : ""}. A cancelled bill gives its use back.
        </p>
        {uses.length > 0 ? (
          <ul className="mt-3 divide-y">
            {uses.map((u) => (
              <li key={u.id} className="flex items-center justify-between gap-3 py-2 text-sm">
                <span className="min-w-0">
                  <Link href={`/app/sales/${u.invoice_id}`} className="font-medium text-primary underline-offset-4 hover:underline">
                    {u.invoice?.invoice_number ?? "Bill"}
                  </Link>
                  <span className="text-muted-foreground">
                    {" "}
                    · {formatDate(u.created_at)}
                    {u.invoice?.customer_name ? ` · ${u.invoice.customer_name}` : ""}
                    {u.invoice?.status === "cancelled" ? " · cancelled" : ""}
                  </span>
                  {u.problem ? <span className="block text-xs text-amber-700">Offline bill: {u.problem}</span> : null}
                </span>
                <span className="tabular shrink-0">−{formatINR(u.discount_paise)}</span>
              </li>
            ))}
          </ul>
        ) : null}
      </section>
    </div>
  );
}
