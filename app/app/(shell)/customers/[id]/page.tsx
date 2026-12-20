import Link from "next/link";
import { notFound } from "next/navigation";
import { ReceiptText } from "lucide-react";
import { KhataActions } from "@/components/khata/khata-actions";
import { KhataCards, PeriodFilter, StatementView } from "@/components/khata/khata-panel";
import { KhataExtras } from "@/components/khata/khata-wave2";
import { CustomerForm } from "@/components/parties/customer-form";
import { PartyTabs } from "@/components/parties/party-tabs";
import { StatCard } from "@/components/parties/stat-card";
import { EmptyState } from "@/components/shared/empty-state";
import { Pagination } from "@/components/shared/list-controls";
import { MobileList, MobileListItem } from "@/components/shared/mobile-list";
import { PageHeader } from "@/components/shared/page-header";
import { StatusBadge } from "@/components/shared/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requirePage } from "@/lib/auth/context";
import { formatDate, istDateString } from "@/lib/dates";
import { formatMobile } from "@/lib/gst";
import { resolvePeriod } from "@/lib/khata/logic";
import { loadKhataSummary, loadLinkedPayers, loadStatement } from "@/lib/khata/queries";
import { PAGE_SIZE, pageParam, pageRange, param, type SearchParams } from "@/lib/list";
import { formatINR } from "@/lib/money";
import type { Customer } from "@/lib/types/db";
import { uuid } from "@/lib/validation/common";
import { deleteCustomerAction, saveCustomerAction } from "../actions";
import { loadCustomerTotals } from "../queries";

export const metadata = { title: "Customer" };

interface InvoiceRow {
  id: string;
  invoice_number: string;
  invoice_date: string;
  total_paise: number;
  amount_due_paise: number;
  status: "posted" | "cancelled";
}

export default async function CustomerPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<SearchParams>;
}) {
  const ctx = await requirePage("customers.view");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const sp = await searchParams;
  const tabParam = param(sp, "tab");
  // The khata (running account) is the first thing a shop wants to see for a customer.
  const tab = tabParam === "details" ? "details" : tabParam === "bills" ? "bills" : "khata";
  const page = pageParam(sp);
  const [from, to] = pageRange(page);

  const { data: customerRow } = await ctx.supabase
    .from("customers")
    .select("*")
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  if (!customerRow) notFound();
  const customer = customerRow as Customer;

  const today = istDateString();
  const period = resolvePeriod(param(sp, "p"), today, { from: param(sp, "from"), to: param(sp, "to") });
  const [totals, history, summary, statement, payers] = await Promise.all([
    tab === "khata" ? null : loadCustomerTotals(ctx, customer.id),
    tab === "bills"
      ? ctx.supabase
          .from("sales_invoices")
          .select("id, invoice_number, invoice_date, total_paise, amount_due_paise, status", { count: "exact" })
          .eq("business_id", ctx.business.id)
          .eq("customer_id", customer.id)
          .order("invoice_date", { ascending: false })
          .order("created_at", { ascending: false })
          .range(from, to)
      : null,
    tab === "khata" ? loadKhataSummary(ctx, customer.id) : null,
    tab === "khata" ? loadStatement(ctx, customer.id, period.from, period.to) : null,
    tab === "khata" ? loadLinkedPayers(ctx, customer.id) : [],
  ]);
  const invoices = (history?.data ?? []) as InvoiceRow[];
  const invoiceTotal = history?.count ?? 0;
  const base = `/app/customers/${customer.id}`;
  const subtitle = [customer.phone ? formatMobile(customer.phone) : null, customer.gstin].filter(Boolean).join(" · ");

  return (
    <>
      <PageHeader title={customer.name} description={subtitle || undefined} backHref="/app/customers" />

      {totals ? (
        <div className="mb-5 grid gap-3 sm:grid-cols-3">
          <StatCard
            label="Total spent"
            value={formatINR(totals.spentPaise)}
            hint={totals.truncated ? "Based on the first 20,000 bills" : "Across posted bills"}
          />
          <StatCard label="Bills" value={totals.truncated ? `${totals.billCount.toLocaleString("en-IN")}+` : totals.billCount.toLocaleString("en-IN")} />
          <StatCard
            label="Outstanding due"
            value={formatINR(totals.duePaise)}
            tone={totals.duePaise > 0 ? "warning" : "default"}
            hint={totals.duePaise > 0 ? "Still to be collected" : "Nothing to collect"}
          />
        </div>
      ) : null}

      <PartyTabs
        active={tab}
        tabs={[
          { key: "khata", label: "Khata", href: base },
          { key: "bills", label: "Purchase history", href: `${base}?tab=bills` },
          { key: "details", label: "Details", href: `${base}?tab=details` },
        ]}
      />

      {tab === "khata" ? (
        summary && statement ? (
          <>
            <KhataCards summary={summary} today={today} />
            <KhataExtras
              customer={{ id: customer.id, name: customer.name }}
              summary={summary}
              can={{ manageKhata: ctx.can("khata.manage"), receive: ctx.can("sales.create"), manageCustomer: ctx.can("customers.manage") }}
            />
            <div className="mb-4">
              <KhataActions
                customer={{ id: customer.id, name: customer.name, phone: customer.phone }}
                summary={summary}
                payers={payers}
                period={{ from: period.from, to: period.to, openingPaise: Number(statement.opening_paise), closingPaise: Number(statement.closing_paise) }}
                outletId={ctx.outlet?.id ?? null}
                shop={{ name: ctx.business.trade_name || ctx.business.legal_name, upiId: ctx.business.upi_id }}
                can={{ receive: ctx.can("sales.create"), manageKhata: ctx.can("khata.manage"), manageCustomer: ctx.can("customers.manage") }}
                highlightRows={statement.rows.filter(
                  (r) => ["cheque_bounced", "cheque_pending", "bill_moved", "debit"].includes(r.kind) || (r.kind === "bill" && !!r.bought_by),
                )}
              />
            </div>
            <PeriodFilter base={base} active={period.key} from={period.from} to={period.to} />
            <StatementView statement={statement} />
          </>
        ) : (
          <EmptyState icon={ReceiptText} title="The khata could not be loaded" description="Please refresh the page to try again." />
        )
      ) : tab === "details" ? (
        <CustomerForm
          key={customer.id}
          customer={customer}
          canManage={ctx.can("customers.manage")}
          saveAction={saveCustomerAction}
          deleteAction={deleteCustomerAction}
        />
      ) : history?.error ? (
        <EmptyState icon={ReceiptText} title="Bills could not be loaded" description="Please refresh the page to try again." />
      ) : invoices.length === 0 ? (
        <EmptyState
          icon={ReceiptText}
          title={page > 1 ? "No more bills" : "No bills yet"}
          description={
            page > 1
              ? "There are no bills on this page."
              : "Bills made for this customer will show here. Pick the customer while billing to link a sale to them."
          }
        />
      ) : (
        <>
          <MobileList label="Bills">
            {invoices.map((inv) => (
              <MobileListItem
                key={inv.id}
                href={`/app/sales/${inv.id}`}
                title={<span className="tabular">{inv.invoice_number}</span>}
                subtitle={<span className="tabular">{formatDate(inv.invoice_date)}</span>}
                value={formatINR(inv.total_paise)}
                valueHint={
                  inv.amount_due_paise > 0 ? <span className="font-medium text-amber-700">{formatINR(inv.amount_due_paise)} due</span> : undefined
                }
                badges={inv.status === "cancelled" ? <StatusBadge status={inv.status} /> : undefined}
              />
            ))}
          </MobileList>
          <div className="hidden overflow-x-auto rounded-xl border bg-card md:block">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Date</TableHead>
                  <TableHead>Bill no.</TableHead>
                  <TableHead className="text-right">Total</TableHead>
                  <TableHead className="text-right">Due</TableHead>
                  <TableHead>Status</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {invoices.map((inv) => (
                  <TableRow key={inv.id}>
                    <TableCell className="tabular whitespace-nowrap">{formatDate(inv.invoice_date)}</TableCell>
                    <TableCell className="tabular whitespace-nowrap">
                      <Link href={`/app/sales/${inv.id}`} className="font-medium text-primary hover:underline">
                        {inv.invoice_number}
                      </Link>
                    </TableCell>
                    <TableCell className="tabular text-right whitespace-nowrap">{formatINR(inv.total_paise)}</TableCell>
                    <TableCell className="tabular text-right whitespace-nowrap">
                      {inv.amount_due_paise > 0 ? (
                        <span className="font-medium text-amber-700">{formatINR(inv.amount_due_paise)}</span>
                      ) : (
                        <span className="text-muted-foreground">-</span>
                      )}
                    </TableCell>
                    <TableCell>
                      <StatusBadge status={inv.status} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
          <Pagination page={page} pageSize={PAGE_SIZE} total={invoiceTotal} />
        </>
      )}
    </>
  );
}
