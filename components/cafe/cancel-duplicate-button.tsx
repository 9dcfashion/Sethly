"use client";

import { toast } from "sonner";
import { cancelInvoiceAction } from "@/app/app/(shell)/sales/actions";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Button } from "@/components/ui/button";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/**
 * "Cancel K2/2627/00212" on a possible duplicate in Needs attention (D20, token 58
 * punched on two tablets): one tap opens the question with the reason filled in,
 * one more cancels the bill. Its number stays (marked cancelled), its stock comes
 * back, and its kitchen order is cancelled. Someone who may not cancel bills is
 * taken to the bill, where a manager can approve it.
 */
export function CancelDuplicateButton({
  invoiceId,
  invoiceNumber,
  otherNumber,
  disabled,
}: {
  invoiceId: string;
  invoiceNumber: string;
  otherNumber: string;
  disabled?: boolean;
}) {
  const router = useRouter();

  async function cancel(): Promise<boolean> {
    try {
      const r = await cancelInvoiceAction({ invoice_id: invoiceId, reason: `Duplicate order: same as ${otherNumber}` });
      if (!r.ok) {
        if (/not allowed|permission/i.test(r.error)) {
          toast.message("A manager has to cancel this bill. Opening it…");
          router.push(`/app/sales/${invoiceId}`);
          return true;
        }
        toast.error(r.error);
        return false;
      }
      toast.success(`${invoiceNumber} cancelled as a duplicate. Its number stays, marked cancelled, and its stock is back.`);
      router.refresh();
      return true;
    } catch {
      toast.error("Could not reach the server. Check your connection.");
      return false;
    }
  }

  return (
    <ConfirmDialog
      trigger={
        <Button size="sm" className="h-9" disabled={disabled}>
          Cancel {invoiceNumber}
        </Button>
      }
      title={`Cancel ${invoiceNumber}?`}
      description={`It has the same items as ${otherNumber}, punched within 2 minutes. The bill stays in the books as cancelled (reason: duplicate order), its stock comes back and the kitchen is told not to make it.`}
      confirmLabel="Yes, cancel the bill"
      destructive
      onConfirm={cancel}
    />
  );
}
