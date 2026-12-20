import Link from "next/link";
import { notFound } from "next/navigation";
import { ReceiptText } from "lucide-react";
import { PartyTabs } from "@/components/parties/party-tabs";
import { StatCard } from "@/components/parties/stat-card";
import { VendorForm } from "@/components/parties/vendor-form";
import { EmptyState } from "@/components/shared/empty-state";
import { Pagination } from "@/components/shared/list-controls";
import { MobileList, MobileListItem } from "@/components/shared/mobile-list";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { PayVendorDialog, RemoveSupplierPaymentButton } from "@/components/supplier-ledger/pay-vendor-dialog";
import { requirePage } from "@/lib/auth/context";
import { formatDate, istDateString } from "@/lib/dates";
import { duesByVendor, withRunningBalance } from "@/lib/supplier-ledger/ledger";
import { loadOpenBills, loadVendorLedger } from "@/lib/supplier-ledger/queries";
import { PAGE_SIZE, pageParam, pageRange, param, type SearchParams } from "@/lib/list";
import { formatINR } from "@/lib/money";
import type { Vendor } from "@/lib/types/db";
import { uuid } from "@/lib/validation/common";
import { deleteVendorAction, saveVendorAction } from "../actions";

export const metadata = { title: "Vendor" };

interface BillRow {
  id: string;
  vendor_invoice_number: string | null;
  vendor_invoice_date: string | null;
  created_at: string;
  total_paise: number;
  amount_paid_paise: number;
  status: "draft" | "posted" | "cancelled";
  payment_status: "unpaid" | "partial" | "paid";
}

interface PayableRow {
  vendor_id: string;
  bill_count: number;
  outstanding_paise: number;
}

export default async function VendorPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const ctx = await requirePage(["vendors.manage", "purchases.view"]);
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const sp = await searchParams;
  const canSeeBills = ctx.can("purchases.view");
  const tabParam = param(sp, "tab");
  const tab = !canSeeBills || tabParam === "details" ? "details" : tabParam === "statement" ? "statement" : "bills";
  const page = pageParam(sp);
  const [from, to] = pageRange(page);

  const { data: vendorRow } = await ctx.supabase
    .from("vendors")
    .select("*")
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  if (!vendorRow) notFound();
  const vendor = vendorRow as Vendor;

  const today = istDateString();
  const [payablesResult, history, openBills, ledger] = await Promise.all([
    canSeeBills ? ctx.supabase.rpc("vendor_payables", { p_business_id: ctx.business.id }) : null,
    tab === "bills"
      ? ctx.supabase
          .from("purchase_bills")
          .select(
            "id, vendor_invoice_number, vendor_invoice_date, created_at, total_paise, amount_paid_paise, status, payment_status",
            { count: "exact" },
          )
          .eq("business_id", ctx.business.id)
          .eq("vendor_id", vendor.id)
          .order("vendor_invoice_date", { ascending: false, nullsFirst: true })
          .order("created_at", { ascending: false })
          .range(from, to)
      : null,
    canSeeBills ? loadOpenBills(ctx, vendor.id) : Promise.resolve([]),
    tab === "statement" ? loadVendorLedger(ctx, vendor.id) : Promise.resolve(null),
  ]);
  const dues = duesByVendor(openBills, today)[0] ?? null;
  const statement = ledger ? withRunningBalance(ledger.entries).reverse() : [];
  const removable = new Set((ledger?.supplierPayments ?? []).filter((p) => !p.removed_at).map((p) => `pay-${p.id}`));
  const payable = ((payablesResult?.data ?? []) as PayableRow[]).find((row) => row.vendor_id === vendor.id);
  const outstanding = Number(payable?.outstanding_paise ?? 0);
  const unpaidBills = Number(payable?.bill_count ?? 0);
  const bills = (history?.data ?? []) as BillRow[];
  const billTotal = history?.count ?? 0;
  const base = `/app/vendors/${vendor.id}`;
  const subtitle = [vendor.gstin, vendor.phone].filter(Boolean).join(" · ");

  return (
    <>
      <PageHeader
        title={
          <span className="flex items-center gap-2">
            <span className="truncate">{vendor.name}</span>
            {vendor.is_active ? null : <StatusBadge status="inactive" />}
          </span>
        }
        description={subtitle || undefined}
        backHref="/app/vendors"
        actions={
          canSeeBills && ctx.can("purchases.create") && outstanding > 0 ? (
            <PayVendorDialog vendorId={vendor.id} vendorName={vendor.name} openBills={openBills} today={today} />
          ) : null
        }
      />

      {canSeeBills ? (
        <>
          <div className="mb-5 grid gap-3 sm:grid-cols-3 sm:max-w-3xl">
            <StatCard
              label="Outstanding payable"
              value={formatINR(outstanding)}
              tone={outstanding > 0 ? "warning" : "default"}
              hint={outstanding > 0 ? `On ${unpaidBills} ${unpaidBills === 1 ? "bill" : "bills"}, after payments and debit notes` : "Nothing to pay"}
            />
            <StatCard
              label="Overdue"
              value={formatINR(dues?.overduePaise ?? 0)}
              tone={(dues?.overduePaise ?? 0) > 0 ? "warning" : "default"}
              hint={dues && dues.overduePaise > 0 ? `Oldest is ${dues.mostDaysLate} ${dues.mostDaysLate === 1 ? "day" : "days"} late` : "Nothing past its due date"}
            />
            <StatCard
              label="Next due"
              value={dues?.nextDue ? formatDate(dues.nextDue) : "-"}
              hint={vendor.credit_days !== null && vendor.credit_days !== undefined ? `${vendor.credit_days} days credit` : "Set credit days under Details"}
            />
          </div>
          <PartyTabs
            active={tab}
            tabs={[
              { key: "bills", label: "Purchase history", href: base },
              { key: "statement", label: "Statement", href: `${base}?tab=statement` },
              { key: "details", label: "Details", href: `${base}?tab=details` },
            ]}
          />
        </>
      ) : null}

      {tab === "statement" ? (
        statement.length === 0 ? (
          <EmptyState icon={ReceiptText} title="Nothing yet" description="Posted bills, payments and debit notes for this supplier show here with a running balance." />
        ) : (
          <div className="overflow-x-auto rounded-xl border bg-card">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Entry</TableHead>
                  <TableHead className="text-right">You owe more</TableHead>
                  <TableHead className="text-right">Paid / credited</TableHead>
                  <TableHead className="text-right">Balance</TableHead>
                  <TableHead>
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {statement.map((e) => (
                  <TableRow key={e.id}>
                    <TableCell className="tabular whitespace-nowrap">{formatDate(e.date)}</TableCell>
                    <TableCell>
                      <span className="font-medium">
                        {e.kind === "bill" ? "Bill " : e.kind === "payment" ? "Paid · " : e.kind === "shortage" ? "Short supply " : e.kind === "rate" ? "Rate difference " : "Returned "}
                      </span>
                      {e.href ? (
                        <Link href={e.href} className="tabular text-primary hover:underline">
                          {e.ref}
                        </Link>
                      ) : (
                        <span className="tabular">{e.ref}</span>
                      )}
                      {e.note ? <span className="block text-xs text-muted-foreground">{e.note}</span> : null}
                    </TableCell>
                    <TableCell className="tabular text-right whitespace-nowrap">{e.debitPaise ? formatINR(e.debitPaise) : ""}</TableCell>
                    <TableCell className="tabular text-right whitespace-nowrap">{e.creditPaise ? formatINR(e.creditPaise) : ""}</TableCell>
                    <TableCell className="tabular text-right font-medium whitespace-nowrap">{formatINR(e.balancePaise)}</TableCell>
                    <TableCell className="text-right">
                      {removable.has(e.id) && ctx.can("purchases.post") ? (
                        <RemoveSupplierPaymentButton id={e.id.slice(4)} vendorId={vendor.id} label={formatINR(e.creditPaise)} />
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )
      ) : tab === "details" ? (
        <VendorForm
          key={vendor.id}
          vendor={vendor}
          canManage={ctx.can("vendors.manage")}
          saveAction={saveVendorAction}
          deleteAction={deleteVendorAction}
        />
      ) : history?.error ? (
        <EmptyState icon={ReceiptText} title="Bills could not be loaded" description="Please refresh the page to try again." />
      ) : bills.length === 0 ? (
        <EmptyState
          icon={ReceiptText}
          title={page > 1 ? "No more bills" : "No purchase bills yet"}
          description={
            page > 1
              ? "There are no bills on this page."
              : "Purchase bills entered for this vendor at the outlets you can access will show here."
          }
        />
      ) : (
        <>
          <MobileList label="Purchase bills">
            {bills.map((bill) => (
              <MobileListItem
                key={bill.id}
                href={`/app/purchases/${bill.id}`}
                title={<span className="tabular">{bill.vendor_invoice_number || "No number yet"}</span>}
                subtitle={<span className="tabular">{formatDate(bill.vendor_invoice_date ?? bill.created_at)}</span>}
                value={formatINR(bill.total_paise)}
                valueHint={bill.status === "posted" ? `Paid ${formatINR(bill.amount_paid_paise)}` : undefined}
                badges={bill.status === "posted" ? <StatusBadge status={bill.payment_status} /> : <StatusBadge status={bill.status} />}
              />
            ))}
          </MobileList>
          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Vendor invoice no.</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead className="text-right">Paid</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead>Payment</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {bills.map((bill) => (
                  <TableRow key={bill.id}>
                    <TableCell className="tabular whitespace-nowrap">
                      {formatDate(bill.vendor_invoice_date ?? bill.created_at)}
                    </TableCell>
                    <TableCell className="tabular whitespace-nowrap">
                      <Link href={`/app/purchases/${bill.id}`} className="font-medium text-primary hover:underline">
                        {bill.vendor_invoice_number || "No number yet"}
                      </Link>
                    </TableCell>
                    <TableCell className="tabular text-right whitespace-nowrap">{formatINR(bill.total_paise)}</TableCell>
                    <TableCell className="tabular text-right whitespace-nowrap">{formatINR(bill.amount_paid_paise)}</TableCell>
                    <TableCell>
                      <StatusBadge status={bill.status} />
                    </TableCell>
                    <TableCell>
                      {bill.status === "posted" ? (
                        <StatusBadge status={bill.payment_status} />
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={billTotal} />
        </>
      )}
    </>
  );
}
