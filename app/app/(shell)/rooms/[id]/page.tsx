import Link from "next/link";
import { notFound } from "next/navigation";
import { Printer } from "lucide-react";
import { CheckOutPanel, CollectPanel } from "@/components/folio/check-out-panel";
import { FolioStatementView } from "@/components/folio/folio-statement";
import { StayActions } from "@/components/folio/stay-actions";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { formatDate, istDateString } from "@/lib/dates";
import { nightsStayed } from "@/lib/folio/money";
import { loadFolioStatement } from "@/lib/folio/queries";
import { chargesTax } from "@/lib/gst";
import { isUuid } from "@/lib/invoices/token";

export const metadata = { title: "Room bill" };

/** One stay: the folio statement, and check-out (or "Take payment" when it is still owed). */
export default async function FolioPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePage(["sales.create", "sales.view_all", "reports.view"]);
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const statement = await loadFolioStatement(ctx, id);
  if (!statement) notFound();
  const { folio } = statement;
  const canBill = ctx.can("sales.create");
  const open = folio.status === "open";
  const postedBills = statement.bills.filter((b) => b.status === "posted").length;

  const status =
    folio.status === "open"
      ? `In since ${formatDate(folio.check_in_date)}`
      : folio.status === "cancelled"
        ? "Stay cancelled"
        : statement.owed_paise > 0
          ? "Checked out · not paid yet"
          : "Checked out · paid";

  return (
    <>
      <PageHeader
        title={`Room ${folio.room_no} · ${folio.guest_name}`}
        description={`${status} · stay ${folio.folio_no} · ${folio.outlet_name}`}
        backHref="/app/rooms"
        actions={
          <>
            {statement.bills.length > 0 ? (
              <Button asChild variant="outline">
                <Link href={`/app/rooms/${folio.id}/print`}>
                  <Printer aria-hidden /> Print summary
                </Link>
              </Button>
            ) : null}
            {open && canBill ? (
              <StayActions
                outletId={folio.outlet_id}
                canCancel={postedBills === 0}
                stay={{
                  folioId: folio.id,
                  roomNo: folio.room_no,
                  guestName: folio.guest_name,
                  guestPhone: folio.guest_phone,
                  guestGstin: folio.guest_gstin,
                  guestCompany: folio.guest_company,
                  guestAddress: folio.guest_address,
                  guestStateCode: folio.guest_state_code,
                  nightlyRatePaise: folio.nightly_rate_paise,
                  expectedCheckOut: folio.expected_check_out,
                  notes: folio.notes,
                }}
              />
            ) : null}
          </>
        }
      />
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_24rem] lg:items-start">
        <FolioStatementView statement={statement} />
        {canBill && open ? (
          <div className="lg:sticky lg:top-4">
            <CheckOutPanel
              folioId={folio.id}
              roomNo={folio.room_no}
              nightlyRatePaise={folio.nightly_rate_paise}
              defaultNights={nightsStayed(folio.check_in_date, istDateString())}
              earlierOwedPaise={statement.owed_paise}
              chargeTax={chargesTax(ctx.business.gst_scheme)}
              roundOff={ctx.business.round_off_enabled}
            />
          </div>
        ) : canBill && folio.status === "checked_out" && statement.owed_paise > 0 ? (
          <div className="lg:sticky lg:top-4">
            <CollectPanel folioId={folio.id} owedPaise={statement.owed_paise} />
          </div>
        ) : null}
      </div>
    </>
  );
}
