import Link from "next/link";
import { notFound, redirect } from "next/navigation";
import { Ban, PackageCheck } from "lucide-react";
import { z } from "zod";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { requireContext } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { Decimal } from "@/lib/money";
import type { SalesInvoice, SalesInvoiceItem } from "@/lib/types/db";
import { CreditNoteForm, type ReturnLine } from "./credit-note-form";

export const metadata = { title: "Issue credit note" };

export default async function CreditNotePage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<{ restock?: string | string[] }> }) {
  const ctx = await requireContext();
  const { id } = await params;
  // A refund without the permission: the no-access page logs it as a refused attempt (wave 3, D23).
  if (!ctx.can("sales.credit_note")) redirect(`/app/no-access?tried=refund${z.uuid().safeParse(id).success ? `&bill=${id}` : ""}`);
  // From a transfer the other outlet did not fully accept (D21): the goods never came back, so nothing goes back into stock.
  const notReceived = (await searchParams).restock === "0";
  if (!z.uuid().safeParse(id).success) notFound();

  const { data: invoiceRow } = await ctx.supabase
    .from("sales_invoices")
    .select("id, invoice_number, invoice_date, customer_name, status, amount_due_paise, total_paise, outlet_id")
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  if (!invoiceRow) notFound();
  const invoice = invoiceRow as Pick<SalesInvoice, "id" | "invoice_number" | "invoice_date" | "customer_name" | "status" | "amount_due_paise" | "total_paise" | "outlet_id">;
  const backHref = `/app/sales/${invoice.id}`;

  const header = (
    <PageHeader
      backHref={backHref}
      title={`Credit note for ${invoice.invoice_number}`}
      description={`Bill dated ${formatDate(invoice.invoice_date)} · ${invoice.customer_name || "Walk-in customer"}`}
    />
  );

  if (invoice.status === "cancelled") {
    return (
      <>
        {header}
        <EmptyState
          icon={Ban}
          title="This bill is cancelled"
          description="A cancelled bill has already been reversed in full, so there is nothing to return against it."
          action={
            <Button variant="outline" asChild>
              <Link href={backHref}>Back to the bill</Link>
            </Button>
          }
        />
      </>
    );
  }

  const { data: itemRows, error } = await ctx.supabase
    .from("sales_invoice_items")
    .select("id, line_no, description, quantity, unit_code, unit_price_paise, total_paise, product_id")
    .eq("invoice_id", id)
    .order("line_no", { ascending: true });
  if (error) throw new Error(`Could not load the bill items: ${error.message}`);
  const items = (itemRows ?? []) as Array<Pick<SalesInvoiceItem, "id" | "line_no" | "description" | "quantity" | "unit_code" | "unit_price_paise" | "total_paise" | "product_id">>;
  // Items marked "Cannot be returned" (tinted, made to order, cut to length): warned on the line. The database
  // still refuses them for staff (manager PIN); an owner may go ahead, so the warning is the only stop for them.
  const productIds = [...new Set(items.map((i) => i.product_id).filter((v): v is string => !!v))];
  const { data: noReturnRows } = productIds.length
    ? await ctx.supabase.from("products").select("id, no_return, no_return_reason").in("id", productIds).eq("no_return", true)
    : { data: [] };
  const noReturn = new Map(((noReturnRows ?? []) as Array<{ id: string; no_return_reason: string | null }>).map((r) => [r.id, r.no_return_reason]));

  const [{ data: returnedRows }, { data: unitRows }, { data: valueRows }] = await Promise.all([
    items.length
      ? ctx.supabase
          .from("credit_note_items")
          .select("invoice_item_id, quantity, total_paise")
          .in(
            "invoice_item_id",
            items.map((i) => i.id),
          )
      : Promise.resolve({ data: [] }),
    ctx.supabase.from("units").select("code, allow_decimal"),
    // Price drops already given on a line (value-only credit notes): not given back again.
    items.length
      ? ctx.supabase
          .from("credit_note_value_lines")
          .select("invoice_item_id, total_paise")
          .in(
            "invoice_item_id",
            items.map((i) => i.id),
          )
      : Promise.resolve({ data: [] }),
  ]);

  const returned = new Map<string, Decimal>();
  const returnedPaise = new Map<string, number>();
  for (const row of (returnedRows ?? []) as Array<{ invoice_item_id: string; quantity: number; total_paise: number }>) {
    returned.set(row.invoice_item_id, (returned.get(row.invoice_item_id) ?? new Decimal(0)).plus(row.quantity));
    returnedPaise.set(row.invoice_item_id, (returnedPaise.get(row.invoice_item_id) ?? 0) + Number(row.total_paise));
  }
  const droppedPaise = new Map<string, number>();
  for (const row of (valueRows ?? []) as Array<{ invoice_item_id: string; total_paise: number }>) {
    droppedPaise.set(row.invoice_item_id, (droppedPaise.get(row.invoice_item_id) ?? 0) + Number(row.total_paise));
  }
  const decimalUnits = new Set(((unitRows ?? []) as Array<{ code: string; allow_decimal: boolean }>).filter((u) => u.allow_decimal).map((u) => u.code));

  const lines: ReturnLine[] = items.map((item) => {
    const sold = new Decimal(item.quantity);
    const back = returned.get(item.id) ?? new Decimal(0);
    const remaining = Decimal.max(sold.minus(back), 0);
    return {
      id: item.id,
      lineNo: item.line_no,
      description: item.description,
      unitCode: item.unit_code,
      // A line sold as 0.5 KGS must be returnable as 0.5 even if the unit list changed since.
      allowDecimal: decimalUnits.has(item.unit_code) || !sold.isInteger() || !remaining.isInteger(),
      sold: sold.toFixed(),
      returned: back.toFixed(),
      remaining: remaining.toFixed(),
      totalPaise: item.total_paise,
      ...(item.product_id && noReturn.has(item.product_id) ? { noReturn: noReturn.get(item.product_id) || "marked on the product" } : {}),
      // After a price drop, what is left of the line belongs to the pieces still here.
      valueBase: droppedPaise.has(item.id)
        ? {
            totalPaise: Math.max(item.total_paise - (returnedPaise.get(item.id) ?? 0) - (droppedPaise.get(item.id) ?? 0), 0),
            quantity: remaining.toFixed(),
          }
        : undefined,
    };
  });

  if (lines.every((l) => l.remaining === "0")) {
    return (
      <>
        {header}
        <EmptyState
          icon={PackageCheck}
          title="Everything on this bill has already been returned"
          description="There are no items left to issue a credit note for."
          action={
            <Button variant="outline" asChild>
              <Link href={backHref}>Back to the bill</Link>
            </Button>
          }
        />
      </>
    );
  }

  return (
    <>
      {header}
      <CreditNoteForm invoiceId={invoice.id} amountDuePaise={invoice.amount_due_paise} lines={lines} outletId={invoice.outlet_id} invoiceNumber={invoice.invoice_number} roundOff={ctx.business.round_off_enabled}
        defaultRestock={!notReceived}
        defaultReason={notReceived ? "Not accepted when the stock transfer arrived" : ""}
      />
    </>
  );
}
