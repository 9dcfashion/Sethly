import { AdvanceOrderForm } from "@/components/advances/order-form";
import { navModeOf, takesOrders } from "@/components/app/nav";
import { PageHeader } from "@/components/shared/page-header";
import { requirePage } from "@/lib/auth/context";
import { defaultDue, loadFormReference } from "@/lib/advances/form-data";
import { chargesTax } from "@/lib/gst";
import { param, type SearchParams } from "@/lib/list";

export const metadata = { title: "New pre-order" };

/** Take a custom order (?kind=booking: book a table) with its advance, on one screen. */
export default async function NewPreorderPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const sp = await searchParams;
  const wantsBooking = param(sp, "kind") === "booking";
  const ctx = await requirePage(wantsBooking ? ["sales.create", "orders.take"] : "sales.create");
  const outlet = ctx.outlet ?? ctx.outlets[0];
  const restaurant = takesOrders(navModeOf(ctx.business.business_type, outlet?.kind));
  const kind = wantsBooking && restaurant ? "booking" : "preorder";
  const { gstRates, tables } = await loadFormReference(ctx, outlet.id, kind === "booking");

  return (
    <>
      <PageHeader
        title={kind === "booking" ? "Book a table" : "New pre-order"}
        description={
          kind === "booking"
            ? "Party, time and tables, with an advance. The tables show as reserved on the orders board."
            : "Custom cake, hamper or bulk order: what, when, the design and the advance."
        }
        backHref="/app/preorders"
      />
      <AdvanceOrderForm
        businessId={ctx.business.id}
        outletId={outlet.id}
        defaults={{
          id: null,
          // Made in the browser when the form opens (a page shown again by Back gets a new one).
          client_uuid: "",
          kind,
          supply_kind: kind === "booking" ? "service" : "goods",
          customer: { name: "", phone: null, gstin: null, address: null },
          due_at: defaultDue(kind),
          ends_at: null,
          party_size: null,
          fulfilment: kind === "booking" ? "dine_in" : "pickup",
          delivery_address: null,
          note: null,
          photo_path: null,
          photo_url: null,
          service_gst_rate: 5,
          items: [],
          table_ids: [],
        }}
        tables={tables}
        gstRates={gstRates}
        canTakeMoney={ctx.can("sales.create")}
        chargeTax={chargesTax(ctx.business.gst_scheme)}
        roundOff={ctx.business.round_off_enabled}
      />
    </>
  );
}
