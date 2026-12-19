import { OfferForm } from "@/components/retail/offer-form";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { loadOfferFormData } from "@/lib/retail/offer-data";
import { newOfferValues } from "@/lib/validation/offers";

export const metadata = { title: "New offer" };

export default async function NewOfferPage() {
  const ctx = await requirePage("products.manage");
  const today = istDateString();
  const data = await loadOfferFormData(ctx);
  return (
    <div className="max-w-3xl">
      <PageHeader title="New offer" backHref="/app/offers" description="Pick the kind of offer, then only what it needs." />
      <OfferForm
        offerId={null}
        defaults={newOfferValues(today)}
        products={data.products}
        categories={data.categories}
        outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))}
        vendors={data.vendors}
        today={today}
        canManage
      />
    </div>
  );
}
