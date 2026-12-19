import { notFound, redirect } from "next/navigation";
import { PageHeader } from "@/components/shared/page-header";
import { ReturnForm, type ReturnLine } from "@/components/purchase-returns/return-form";
import { requirePage } from "@/lib/auth/context";
import { formatDate } from "@/lib/dates";
import { Decimal } from "@/lib/money";
import { loadBillReturns } from "@/lib/purchase-returns/queries";
import { returnableQuantity, type LineAmounts } from "@/lib/purchases/scheme";
import { param, type SearchParams } from "@/lib/list";
import type { PurchaseBillItem } from "@/lib/types/db";
import { uuid } from "@/lib/validation/common";

export const metadata = { title: "Return goods to supplier" };

const amountsOf = (r: { taxable_paise: number | string; cgst_paise: number | string; sgst_paise: number | string; igst_paise: number | string; cess_paise: number | string }): LineAmounts => ({
  taxablePaise: Number(r.taxable_paise),
  cgstPaise: Number(r.cgst_paise),
  sgstPaise: Number(r.sgst_paise),
  igstPaise: Number(r.igst_paise),
  cessPaise: Number(r.cess_paise),
});

export default async function ReturnGoodsPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("purchases.post");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const sp = await searchParams;

  const { data: billRow } = await ctx.supabase
    .from("purchase_bills")
    .select("id, status, outlet_id, vendor_invoice_number, vendor_invoice_date, vendor:vendors(name)")
    .eq("id", id)
    .eq("business_id", ctx.business.id)
    .maybeSingle();
  const bill = billRow as unknown as {
    id: string;
    status: string;
    outlet_id: string;
    vendor_invoice_number: string | null;
    vendor_invoice_date: string | null;
    vendor: { name: string } | null;
  } | null;
  if (!bill) notFound();
  if (bill.status !== "posted") redirect(`/app/purchases/${id}`);

  const canSeeStock = ctx.can("inventory.view");
  const [{ data: itemRows }, returns, { data: batchRows }] = await Promise.all([
    ctx.supabase.from("purchase_bill_items").select("*").eq("purchase_bill_id", id).not("product_id", "is", null).order("line_no"),
    loadBillReturns(ctx, id),
    canSeeStock
      ? ctx.supabase.from("stock_batches").select("id, purchase_bill_item_id, batch_no, expiry_date").eq("purchase_bill_id", id)
      : Promise.resolve({ data: [] }),
  ]);
  const items = (itemRows ?? []) as PurchaseBillItem[];
  const batches = new Map(
    ((batchRows ?? []) as { id: string; purchase_bill_item_id: string; batch_no: string | null; expiry_date: string | null }[]).map((b) => [b.purchase_bill_item_id, b]),
  );
  const stock = new Map<string, string>();
  if (canSeeStock && items.length > 0) {
    const { data: levels } = await ctx.supabase
      .from("stock_levels")
      .select("product_id, quantity")
      .eq("outlet_id", bill.outlet_id)
      .in("product_id", items.map((i) => i.product_id as string));
    for (const l of (levels ?? []) as { product_id: string; quantity: number | string }[]) stock.set(l.product_id, String(l.quantity));
  }

  // What earlier return debit notes (not shortage claims) already took from each line.
  const done = new Map<string, { qty: Decimal; amounts: LineAmounts }>();
  for (const r of returns) {
    if (r.kind !== "return" || r.status !== "posted") continue;
    for (const it of r.items) {
      const prev = done.get(it.purchase_bill_item_id) ?? { qty: new Decimal(0), amounts: { taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0 } };
      const a = amountsOf(it);
      done.set(it.purchase_bill_item_id, {
        qty: prev.qty.plus(it.quantity),
        amounts: {
          taxablePaise: prev.amounts.taxablePaise + a.taxablePaise,
          cgstPaise: prev.amounts.cgstPaise + a.cgstPaise,
          sgstPaise: prev.amounts.sgstPaise + a.sgstPaise,
          igstPaise: prev.amounts.igstPaise + a.igstPaise,
          cessPaise: prev.amounts.cessPaise + a.cessPaise,
        },
      });
    }
  }

  const lines: ReturnLine[] = items.map((i) => {
    const prev = done.get(i.id);
    const batch = batches.get(i.id);
    return {
      id: i.id,
      description: i.description,
      unitCode: i.unit_code,
      billed: String(i.quantity),
      free: String(i.free_quantity ?? 0),
      short: String(i.short_quantity ?? 0),
      returned: prev?.qty.toString() ?? "0",
      returnable: returnableQuantity({ billed: i.quantity, short: i.short_quantity, free: i.free_quantity, returned: prev?.qty }).toString(),
      amounts: amountsOf(i),
      alreadyAmounts: prev?.amounts ?? { taxablePaise: 0, cgstPaise: 0, sgstPaise: 0, igstPaise: 0, cessPaise: 0 },
      batch: batch ? { id: batch.id, batchNo: batch.batch_no, expiry: batch.expiry_date ? formatDate(batch.expiry_date) : null } : null,
      stock: canSeeStock ? (stock.get(i.product_id as string) ?? "0") : null,
    };
  });
  const initial = param(sp, "item");
  const vendorName = bill.vendor?.name ?? "the supplier";

  return (
    <>
      <PageHeader
        title="Return goods"
        description={`To ${vendorName}, against bill ${bill.vendor_invoice_number ?? ""}${bill.vendor_invoice_date ? ` of ${formatDate(bill.vendor_invoice_date)}` : ""}. A numbered debit note is made at once.`}
        backHref={`/app/purchases/${id}`}
      />
      {lines.length === 0 ? (
        <p className="rounded-xl border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">This bill has no goods to return, only expense lines.</p>
      ) : (
        <ReturnForm billId={id} lines={lines} initialItemId={initial && uuid.safeParse(initial).success ? initial : null} vendorName={vendorName} />
      )}
    </>
  );
}
