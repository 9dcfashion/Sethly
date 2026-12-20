import Link from "next/link";
import { RefundRows } from "@/components/refunds/refund-rows";
import type { RefundFailedContext } from "@/components/refunds/refund-failed-dialog";
import { parseRefundRows } from "@/lib/exchange/parse";
import { formatINR } from "@/lib/money";
import type { AppContext } from "@/lib/auth/context";
import type { CreditNote } from "@/lib/types/db";

const MODE_LABELS: Record<string, string> = {
  cash: "cash",
  upi: "UPI",
  card: "card",
  bank_transfer: "bank transfer",
  // The app refunded the customer and takes it back from its payout (lib/channels): nothing left the shop.
  channel: "the app (taken back from its payout)",
};

function Line({ label, value }: { label: React.ReactNode; value: string }) {
  return (
    <div className="flex justify-between gap-6">
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="tabular">{value}</dd>
    </div>
  );
}

/**
 * "How the customer gets the value back" on a credit note: taken off what was
 * owed, paid for the new bill of an exchange, paid back (cash, UPI …) or kept as
 * store credit, with where that credit was used since.
 */
export async function CreditNoteSettlement({
  supabase,
  note,
  refundContext = null,
}: {
  supabase: AppContext["supabase"];
  note: Pick<CreditNote, "id" | "adjusted_against_due_paise" | "refund_paise" | "refund_mode">;
  /** Set when the viewer may take returns: "refund failed? pay another way". */
  refundContext?: Omit<RefundFailedContext, "hasStoreCredit"> | null;
}) {
  const [exchangeResult, creditResult, refundsResult] = await Promise.all([
    supabase.from("exchanges").select("set_against_due_paise, applied_paise, kept_paise, new_invoice_id").eq("credit_note_id", note.id).maybeSingle(),
    supabase.from("store_credits").select("id, code, balance_paise").eq("credit_note_id", note.id).maybeSingle(),
    supabase.from("credit_note_refunds").select("id").eq("credit_note_id", note.id).limit(1),
  ]);
  const exchange = exchangeResult.data as { set_against_due_paise: number; applied_paise: number; kept_paise: number; new_invoice_id: string | null } | null;
  const credit = creditResult.data as { id: string; code: string; balance_paise: number } | null;

  const { data: entryRows } = credit
    ? await supabase.from("store_credit_entries").select("kind, amount_paise, invoice_id").eq("store_credit_id", credit.id).neq("kind", "issued")
    : { data: [] };
  // Net use per bill (a cancelled bill gives its share back).
  const perBill = new Map<string, number>();
  for (const e of (entryRows ?? []) as Array<{ kind: string; amount_paise: number; invoice_id: string | null }>) {
    if (e.invoice_id) perBill.set(e.invoice_id, (perBill.get(e.invoice_id) ?? 0) - Number(e.amount_paise));
  }
  const billIds = [...perBill.keys()];
  const { data: bills } = billIds.length
    ? await supabase.from("sales_invoices").select("id, invoice_number").in("id", billIds)
    : { data: [] };
  const numberOf = new Map(((bills ?? []) as Array<{ id: string; invoice_number: string }>).map((b) => [b.id, b.invoice_number]));
  const uses = billIds.filter((id) => (perBill.get(id) ?? 0) > 0 && id !== exchange?.new_invoice_id);

  const dueAdjusted = exchange ? Number(exchange.set_against_due_paise) : Number(note.adjusted_against_due_paise);
  const applied = exchange ? Number(exchange.applied_paise) : 0;
  const kept = note.refund_paise > 0 && !note.refund_mode;
  // Every way the money went back (store credit, cash, UPI …), with refunds the bank rejected.
  const hasRows = ((refundsResult.data ?? []) as unknown[]).length > 0;
  const { data: refundData } = hasRows || refundContext ? await supabase.rpc("credit_note_refunds_of", { p_credit_note_id: note.id }) : { data: null };
  const rows = parseRefundRows((refundData as { refunds?: unknown } | null)?.refunds ?? []);
  const actions = refundContext ? { ...refundContext, hasStoreCredit: !!credit } : null;

  return (
    <dl className="grid gap-1">
      {dueAdjusted > 0 ? <Line label="Set against the amount due on the bill" value={formatINR(dueAdjusted)} /> : null}
      {applied > 0 && exchange?.new_invoice_id ? (
        <Line
          label={
            <>
              Paid for the new bill{" "}
              <Link href={`/app/sales/${exchange.new_invoice_id}`} className="underline-offset-4 hover:underline print:no-underline">
                {numberOf.get(exchange.new_invoice_id) ?? ""}
              </Link>
            </>
          }
          value={formatINR(applied)}
        />
      ) : null}
      {rows.length > 0 ? (
        <RefundRows rows={rows} context={actions} />
      ) : kept ? (
        <Line label={`Kept as store credit${credit ? ` (code ${credit.code})` : ""}`} value={formatINR(note.refund_paise)} />
      ) : note.refund_paise > 0 || (dueAdjusted === 0 && applied === 0) ? (
        <Line label={note.refund_mode ? `Refunded by ${MODE_LABELS[note.refund_mode] ?? note.refund_mode}` : "Refunded"} value={formatINR(note.refund_paise)} />
      ) : null}
      {uses.map((id) => (
        <Line
          key={id}
          label={
            <>
              Used on bill{" "}
              <Link href={`/app/sales/${id}`} className="underline-offset-4 hover:underline print:no-underline">
                {numberOf.get(id) ?? "…"}
              </Link>
            </>
          }
          value={formatINR(perBill.get(id) ?? 0)}
        />
      ))}
      {rows.length === 0 && actions && note.refund_mode && note.refund_mode !== "cash" && note.refund_paise > 0 ? (
        <RefundRows rows={[]} context={actions} fallback={{ mode: note.refund_mode, amountPaise: note.refund_paise }} />
      ) : null}
      {credit && (kept || rows.some((r) => r.mode === "store_credit")) ? <Line label="Store credit left" value={formatINR(Number(credit.balance_paise))} /> : null}
    </dl>
  );
}
