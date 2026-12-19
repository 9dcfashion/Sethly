"use client";

import { AlertTriangle, ArrowRight, ChefHat, CheckCircle2, MessageCircle, Printer } from "lucide-react";
import { Button } from "@/components/ui/button";
import { formatINR } from "@/lib/money";
import { billLink, whatsappUrl } from "@/lib/pos/share";
import { settleShareText, type SettleResult } from "@/lib/settle/sale";
import { TIP_MODE_LABELS, type TipMode } from "@/lib/table-bills/tips";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import type { SettleSettings } from "./types";

const POPUP = "noopener,width=480,height=720";

/** After a bill is paid: the invoice, change to give back, print / share, then the next bill or done. */
function tipModeLabel(mode: string): string {
  return TIP_MODE_LABELS[mode as TipMode] ?? mode;
}

export function SettleSuccess({
  orderId,
  billNo,
  billCount,
  result,
  changePaise,
  settings,
  onNextBill,
}: {
  orderId: string;
  billNo: number;
  /** Bills the order had when this one was paid (1 = not split). */
  billCount: number;
  result: SettleResult;
  changePaise: number;
  settings: SettleSettings;
  onNextBill: (billNo: number) => void;
}) {
  const router = useRouter();
  const next = result.remainingBills[0] ?? null;

  function printBill() {
    window.open(`/app/sales/${result.invoiceId}/print?format=${settings.defaultPrintFormat}`, "_blank", POPUP);
  }

  function printKot() {
    if (result.kot) window.open(`/app/orders/${orderId}/kot/${result.kot.id}/print`, "_blank", POPUP);
  }

  function share() {
    const text = settleShareText({
      businessName: settings.businessName,
      invoiceNumber: result.invoiceNumber,
      totalPaise: result.totalPaise,
      link: billLink(window.location.origin, result.publicToken),
    });
    window.open(whatsappUrl(text, result.customerPhone), "_blank", "noopener");
  }

  const sending = [result.whatsappQueued ? "on WhatsApp" : null, result.emailQueued ? "by email" : null].filter(Boolean);

  return (
    <section className="mx-auto grid w-full max-w-lg gap-4" aria-live="polite">
      <div className="flex flex-col items-center gap-1 rounded-xl border bg-card px-4 py-6 text-center">
        <CheckCircle2 className="size-12 text-emerald-600" aria-hidden />
        <p className="mt-1 text-lg font-semibold">{billCount > 1 ? `Bill ${billNo} paid` : "Paid"}</p>
        <p className="tabular text-sm text-muted-foreground">{result.invoiceNumber}</p>
        <p className="tabular text-4xl font-bold tracking-tight">{formatINR(result.totalPaise)}</p>
        {result.tip ? (
          <p className="tabular text-sm text-muted-foreground">
            + tip {formatINR(result.tip.amountPaise)} ({tipModeLabel(result.tip.mode)}), kept off the bill
          </p>
        ) : null}
        {changePaise > 0 ? (
          <p className="mt-3 rounded-lg bg-saffron/15 px-4 py-2 text-base">
            Give back <span className="tabular text-2xl font-bold">{formatINR(changePaise)}</span>
          </p>
        ) : null}
        {sending.length > 0 ? <p className="mt-2 text-sm text-muted-foreground">The bill is on its way {sending.join(" and ")}.</p> : null}
      </div>

      {result.warnings.length > 0 ? (
        <ul className="grid gap-1.5 rounded-xl border border-amber-200 bg-amber-50 p-3 text-sm text-amber-900" role="alert">
          {result.warnings.map((w, i) => (
            <li key={i} className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />
              {w}
            </li>
          ))}
        </ul>
      ) : null}

      {result.kot ? (
        <div className="flex items-center justify-between gap-3 rounded-xl border bg-card px-4 py-3 text-sm">
          <p className="flex items-center gap-2">
            <ChefHat className="size-4 text-muted-foreground" aria-hidden />
            KOT #{result.kot.no} sent to the kitchen
          </p>
          {settings.kotPrintEnabled ? (
            <Button type="button" variant="outline" className="h-11" onClick={printKot}>
              <Printer aria-hidden /> Print KOT
            </Button>
          ) : null}
        </div>
      ) : null}

      <div className="grid grid-cols-2 gap-2">
        <Button type="button" variant="outline" className="h-12" onClick={printBill}>
          <Printer aria-hidden /> Print bill
        </Button>
        <Button type="button" variant="outline" className="h-12" onClick={share}>
          <MessageCircle aria-hidden /> Share on WhatsApp
        </Button>
      </div>

      {next ? (
        <>
          <Button type="button" variant="brand" size="lg" className="h-14 text-base" autoFocus onClick={() => onNextBill(next.billNo)}>
            Next: Bill {next.billNo} · {formatINR(next.totalPaise)} <ArrowRight aria-hidden />
          </Button>
          <Button type="button" variant="ghost" className="h-11" onClick={() => router.push("/app/orders")}>
            Back to orders
          </Button>
        </>
      ) : (
        <Button type="button" size="lg" className="h-14 text-base" autoFocus onClick={() => router.push("/app/orders")}>
          Done
        </Button>
      )}
    </section>
  );
}
