import { notFound } from "next/navigation";
import { OfferForm } from "@/components/retail/offer-form";
import { OfferDeleteButton } from "@/components/retail/offer-row-actions";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { loadOfferFormData, offerProductIds } from "@/lib/retail/offer-data";
import { OFFER_COLUMNS, type OfferRow } from "@/lib/retail/queries";
import { offerRowToValues } from "@/lib/validation/offers";

export const metadata = { title: "Offer" };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export default async function OfferPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage("products.view");
  const { id } = await params;
  if (!UUID.test(id)) notFound();
  const canManage = ctx.can("products.manage");

  const { data: row } = await ctx.supabase.from("offers").select(OFFER_COLUMNS).eq("id", id).eq("business_id", ctx.business.id).maybeSingle();
  const offer = row as OfferRow | null;
  if (!offer) notFound();
  const today = istDateString();
  const data = await loadOfferFormData(ctx, { productIds: offerProductIds(offer), vendorId: offer.vendor_id });

  return (
    <div className="max-w-3xl">
      <PageHeader
        title={offer.name}
        backHref="/app/offers"
        description={canManage ? "Changes apply to the next bill. Bills already made keep the offer they got." : "You can see this offer but not change it."}
      />
      <OfferForm
        // Remount after a save so the form never holds stale values.
        key={JSON.stringify(offer)}
        offerId={offer.id}
        defaults={offerRowToValues(offer)}
        products={data.products}
        categories={data.categories}
        outlets={ctx.outlets.map((o) => ({ id: o.id, name: o.name }))}
        vendors={data.vendors}
        today={today}
        canManage={canManage}
      />
      {canManage ? (
        <section className="mt-6 rounded-xl border bg-card p-4">
          <h2 className="text-sm font-semibold">Remove this offer</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            To stop it, switch it off in the list or set an end date. Deleting only works for an offer that was never given on a bill.
          </p>
          <div className="mt-3">
            <OfferDeleteButton id={offer.id} name={offer.name} />
          </div>
        </section>
      ) : null}
    </div>
  );
}
