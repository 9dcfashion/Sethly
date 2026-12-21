import { CouponForm } from "@/components/coupons/coupon-form";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { NEW_COUPON_VALUES } from "@/lib/coupons/rules";
import { istDateString } from "@/lib/dates";

export const metadata = { title: "New coupon" };

export default async function NewCouponPage() {
  const ctx = await requirePage("products.manage");
  return (
    <div className="max-w-3xl">
      <PageHeader title="New coupon" backHref="/app/offers/coupons" description="The code, what it takes off, and its limits. One screen." />
      <CouponForm
        couponId={null}
        defaults={NEW_COUPON_VALUES}
        outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))}
        today={istDateString()}
        canManage
      />
    </div>
  );
}
