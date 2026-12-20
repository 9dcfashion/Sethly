"use client";

import { useState } from "react";
import { BellRing, BookUser, Copy, Download, FileSpreadsheet, IndianRupee, Link2Off, Loader2, MessageCircle, MoreHorizontal, Pencil, Phone, Scale, ShieldCheck, Users } from "lucide-react";
import { toast } from "sonner";
import { useRouter } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { formatDate } from "@/lib/dates";
import { khataShareTokenAction, revokeKhataShareAction } from "@/lib/khata/actions";
import { remindablePaise } from "@/lib/khata/logic";
import { MESSAGE_LANGUAGES, isMessageLanguage, khataLink, reminderMessage, statementHighlights, statementMessage } from "@/lib/khata/messages";
import type { KhataSummary, LinkedPayer, StatementRow } from "@/lib/khata/types";
import { useAction } from "@/lib/use-action";
import { AdjustmentDialog, CreditLimitDialog, LinkedPayersDialog, OpeningBalanceDialog } from "./khata-dialogs";
import { DisputeDialog, GroupDialog } from "./khata-wave2";
import { ReceivePaymentDialog } from "./receive-payment-dialog";
import { sendKhataWhatsApp, useMessageLanguage } from "./use-khata-share";

export interface KhataActionsProps {
  customer: { id: string; name: string; phone: string | null };
  summary: KhataSummary;
  payers: LinkedPayer[];
  period: { from: string; to: string; openingPaise: number; closingPaise: number };
  outletId: string | null;
  shop: { name: string; upiId: string | null };
  can: { receive: boolean; manageKhata: boolean; manageCustomer: boolean };
  /** Statement rows worth saying in the WhatsApp text itself (returned cheques, charges, who bought what). */
  highlightRows?: StatementRow[];
}

type DialogName = "receive" | "statement" | "opening" | "adjust" | "limit" | "payers" | "dispute" | "group" | null;

/** The khata buttons on the customer page: Receive, Send statement, Remind, and the rarely used ones in a menu. */
export function KhataActions({ customer, summary, payers, period, outletId, shop, can, highlightRows = [] }: KhataActionsProps) {
  const [dialog, setDialog] = useState<DialogName>(null);
  const [lang] = useMessageLanguage();
  const balance = Number(summary.balance_paise);
  // A reminder never asks for the part the customer disputes.
  const remindable = remindablePaise(balance, Number(summary.disputed_paise ?? 0));
  const oldest = summary.open_items.find((i) => !(i.disputed_paise ?? 0))?.date ?? summary.open_items[0]?.date ?? null;
  const close = (name: DialogName) => (open: boolean) => setDialog(open ? name : null);

  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        {can.receive && outletId ? (
          <Button variant="brand" onClick={() => setDialog("receive")}>
            <IndianRupee aria-hidden /> Receive payment
          </Button>
        ) : null}
        <Button variant="outline" onClick={() => setDialog("statement")}>
          <MessageCircle aria-hidden /> Send statement
        </Button>
        {remindable > 0 ? (
          <Button
            variant="outline"
            onClick={() =>
              sendKhataWhatsApp({
                customerId: customer.id,
                phone: customer.phone,
                text: (link) =>
                  reminderMessage({ shop: shop.name, customerName: customer.name, balancePaise: remindable, sinceDate: oldest, upiId: shop.upiId, link }, lang),
              })
            }
          >
            <BellRing aria-hidden /> Remind
          </Button>
        ) : null}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="icon" aria-label="More khata actions">
              <MoreHorizontal aria-hidden />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {can.manageKhata && !summary.opening ? (
              <DropdownMenuItem onSelect={() => setDialog("opening")}>
                <BookUser aria-hidden /> Opening balance (old khata)
              </DropdownMenuItem>
            ) : null}
            {can.manageKhata ? (
              <DropdownMenuItem onSelect={() => setDialog("adjust")}>
                <Pencil aria-hidden /> Correct the khata
              </DropdownMenuItem>
            ) : null}
            {can.manageKhata ? (
              <DropdownMenuItem onSelect={() => setDialog("limit")}>
                <ShieldCheck aria-hidden /> Credit limit
              </DropdownMenuItem>
            ) : null}
            {can.manageKhata && summary.open_items.length > 0 ? (
              <DropdownMenuItem onSelect={() => setDialog("dispute")}>
                <Scale aria-hidden /> Mark an amount disputed
              </DropdownMenuItem>
            ) : null}
            {can.manageCustomer ? (
              <DropdownMenuItem onSelect={() => setDialog("group")}>
                <Users aria-hidden /> {summary.group ? `Group: ${summary.group.name}` : "Head office + branches (group)"}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={() => setDialog("payers")}>
              <Phone aria-hidden /> Other numbers on this khata{payers.length ? ` (${payers.length})` : ""}
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <a href={`/api/khata/statement/${customer.id}?from=${period.from}&to=${period.to}&download=1`}>
                <Download aria-hidden /> Download statement (PDF)
              </a>
            </DropdownMenuItem>
            <DropdownMenuItem asChild>
              <a href={`/api/khata/statement/${customer.id}?from=${period.from}&to=${period.to}&format=csv`}>
                <FileSpreadsheet aria-hidden /> Download for Excel (CSV)
              </a>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      {can.receive && outletId ? (
        <ReceivePaymentDialog
          open={dialog === "receive"}
          onOpenChange={close("receive")}
          customerId={customer.id}
          customerName={customer.name}
          customerPhone={customer.phone}
          outletId={outletId}
          shopName={shop.name}
          summary={summary}
        />
      ) : null}
      {dialog === "statement" ? (
        <StatementDialog
          open
          onOpenChange={close("statement")}
          customer={customer}
          period={period}
          shopName={shop.name}
          canTurnOff={can.manageCustomer}
          highlightRows={highlightRows}
        />
      ) : null}
      {dialog === "dispute" ? <DisputeDialog open onOpenChange={close("dispute")} customerId={customer.id} summary={summary} /> : null}
      {dialog === "group" ? <GroupDialog open onOpenChange={close("group")} customer={customer} group={summary.group ?? null} /> : null}
      {dialog === "opening" ? <OpeningBalanceDialog open onOpenChange={close("opening")} customerId={customer.id} customerName={customer.name} /> : null}
      {dialog === "adjust" ? <AdjustmentDialog open onOpenChange={close("adjust")} customerId={customer.id} customerName={customer.name} /> : null}
      {dialog === "limit" ? (
        <CreditLimitDialog
          open
          onOpenChange={close("limit")}
          customerId={customer.id}
          customerName={customer.name}
          limitPaise={summary.credit_limit_paise === null ? null : Number(summary.credit_limit_paise)}
          balancePaise={balance}
        />
      ) : null}
      {dialog === "payers" ? (
        <LinkedPayersDialog
          open
          onOpenChange={close("payers")}
          customerId={customer.id}
          customerName={customer.name}
          payers={payers}
          canManage={can.manageCustomer}
        />
      ) : null}
    </>
  );
}

/** Send the statement of the period on screen: WhatsApp message with the khata link, the PDF, or the link itself. */
function StatementDialog({
  open,
  onOpenChange,
  customer,
  period,
  shopName,
  canTurnOff,
  highlightRows,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  customer: { id: string; name: string; phone: string | null };
  period: { from: string; to: string; openingPaise: number; closingPaise: number };
  shopName: string;
  canTurnOff: boolean;
  highlightRows: StatementRow[];
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [lang, setLang] = useMessageLanguage();
  const [busy, setBusy] = useState(false);
  const text = (link: string | null) =>
    statementMessage(
      {
        shop: shopName,
        customerName: customer.name,
        from: period.from,
        to: period.to,
        openingPaise: period.openingPaise,
        closingPaise: period.closingPaise,
        link,
        highlights: statementHighlights(highlightRows, lang),
      },
      lang,
    );
  const pdfHref = `/api/khata/statement/${customer.id}?from=${period.from}&to=${period.to}`;

  async function copyLink() {
    setBusy(true);
    try {
      const result = await khataShareTokenAction(customer.id);
      if (!result.ok) return void toast.error(result.error);
      await navigator.clipboard.writeText(khataLink(window.location.origin, result.data.token));
      toast.success("Link copied");
    } catch {
      toast.error("Could not copy the link");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Send statement</DialogTitle>
          <DialogDescription>
            {formatDate(period.from)} to {formatDate(period.to)}. The message carries a link where {customer.name} sees every entry and can pay by UPI.
          </DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          <div role="radiogroup" aria-label="Message language" className="flex gap-2">
            {MESSAGE_LANGUAGES.map((l) => (
              <Button
                key={l.key}
                type="button"
                role="radio"
                aria-checked={lang === l.key}
                variant={lang === l.key ? "default" : "outline"}
                size="sm"
                onClick={() => isMessageLanguage(l.key) && setLang(l.key)}
              >
                {l.label}
              </Button>
            ))}
          </div>
          <pre className="max-h-48 overflow-y-auto rounded-lg bg-muted/60 p-3 font-sans text-sm whitespace-pre-wrap">{text("(link)")}</pre>
        </div>
        <DialogFooter className="gap-2 sm:justify-between">
          <div className="flex flex-wrap gap-2">
            <Button asChild variant="outline">
              <a href={pdfHref} target="_blank" rel="noopener">
                <Download aria-hidden /> PDF
              </a>
            </Button>
            <Button type="button" variant="outline" onClick={copyLink} disabled={busy}>
              {busy ? <Loader2 className="animate-spin" aria-hidden /> : <Copy aria-hidden />} Copy link
            </Button>
            {canTurnOff ? (
              <Button
                type="button"
                variant="ghost"
                disabled={pending}
                onClick={() =>
                  run(() => revokeKhataShareAction(customer.id), {
                    success: "Old link turned off. Sending again makes a new one.",
                    onSuccess: () => router.refresh(),
                  })
                }
              >
                <Link2Off aria-hidden /> Turn link off
              </Button>
            ) : null}
          </div>
          <Button
            type="button"
            variant="brand"
            onClick={() => {
              void sendKhataWhatsApp({ customerId: customer.id, phone: customer.phone, text });
              onOpenChange(false);
            }}
          >
            <MessageCircle aria-hidden /> Send on WhatsApp
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
