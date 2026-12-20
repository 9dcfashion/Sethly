import { PageHeader } from "@/components/shared/page-header";
import { TransferForm } from "@/components/transfers/transfer-form";
import { NeedTwoOutlets } from "@/components/transfers/outlet-route";
import { requirePage } from "@/lib/auth/context";
import { istDateString } from "@/lib/dates";
import { param, type SearchParams } from "@/lib/list";
import { transferTitle } from "@/lib/transfers/format";
import { loadCopyLines, loadTransfer } from "@/lib/transfers/queries";
import type { TransferDraftLine } from "@/lib/transfers/types";
import { uuid } from "@/lib/validation/common";

export const metadata = { title: "New transfer" };

/**
 * New transfer. Optional query: `from` / `to` outlet ids, or `copy` = a past
 * transfer to send again (same outlets and items, today's stock).
 */
export default async function NewTransferPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("inventory.adjust");
  const sp = await searchParams;
  // The GSTIN each outlet bills under: goods moving to another GSTIN need a tax invoice, not a transfer (D21).
  const outlets = ctx.outlets.map((o) => ({ id: o.id, name: o.name, gstin: o.gstin || ctx.business.gstin || null }));

  if (outlets.length < 2) {
    return (
      <>
        <PageHeader title="New transfer" backHref="/app/transfers" />
        <NeedTwoOutlets canManageOutlets={ctx.can("settings.manage")} />
      </>
    );
  }

  const mine = new Set(outlets.map((o) => o.id));
  const pick = (id: string | null | undefined) => (id && mine.has(id) ? id : null);

  // Sending a past transfer again: its outlets (when the user may use both) and its items.
  const copyId = param(sp, "copy");
  const found = uuid.safeParse(copyId).success ? await loadTransfer(ctx, copyId) : null;
  const copy = found && pick(found.transfer.from_outlet_id) && pick(found.transfer.to_outlet_id) ? found : null;

  const fromId = pick(param(sp, "from")) ?? copy?.transfer.from_outlet_id ?? pick(ctx.outlet?.id) ?? outlets[0].id;
  const toParam = pick(param(sp, "to"));
  const copyTo = copy?.transfer.to_outlet_id;
  const toId =
    (toParam && toParam !== fromId ? toParam : null) ??
    (copyTo && copyTo !== fromId ? copyTo : null) ??
    (outlets.find((o) => o.id !== fromId) ?? outlets[1]).id;

  const initialLines: TransferDraftLine[] = copy ? await loadCopyLines(ctx, copy.items, fromId) : [];
  // Default transfer price for a tax invoice: cost + this % (Settings → Stock).
  const { data: settings } = await ctx.supabase
    .from("stock_settings")
    .select("transfer_markup_percent")
    .eq("business_id", ctx.business.id)
    .maybeSingle<{ transfer_markup_percent: number | string }>();
  const markupPercent = settings ? Number(settings.transfer_markup_percent) : 10;
  const copyOf = copy ? copy.transfer.transfer_no : null;

  return (
    <>
      <PageHeader
        title="New transfer"
        description={
          copyOf !== null
            ? `Same items as ${transferTitle(copyOf)}. Check the quantities before you move the stock.`
            : "Same GSTIN: a delivery challan, no tax. Another GSTIN: a tax invoice. The other outlet receives it when it arrives."
        }
        backHref="/app/transfers"
      />
      <TransferForm
        outlets={outlets}
        defaultFromId={fromId}
        defaultToId={toId}
        initialLines={initialLines}
        allowNegative={ctx.business.allow_negative_stock}
        markupPercent={markupPercent}
        today={istDateString()}
      />
    </>
  );
}
