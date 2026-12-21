"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { writeOffDueAction } from "@/lib/cafe/actions";
import { formatINR } from "@/lib/money";

/**
 * "Write off" next to the money still due on a bill (D20: UPI shown on a phone that
 * never came, a guest who never paid at pickup): for the owner or a manager, with a
 * reason. The bill itself stays as it is; only the amount to collect goes to zero.
 */
export function WriteOffDue({ invoiceId, amountDuePaise }: { invoiceId: string; amountDuePaise: number }) {
  const router = useRouter();
  const [reason, setReason] = useState("UPI never received");

  async function writeOff(): Promise<boolean> {
    if (reason.trim().length < 3) {
      toast.error("Give a reason");
      return false;
    }
    try {
      const r = await writeOffDueAction({ invoice_id: invoiceId, reason });
      if (!r.ok) {
        toast.error(r.error);
        return false;
      }
      toast.success(`${formatINR(r.data.written_off_paise)} written off`);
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
        <Button variant="outline" size="sm" className="h-9">
          Write off {formatINR(amountDuePaise)}
        </Button>
      }
      title={`Write off ${formatINR(amountDuePaise)}?`}
      description="The money is not coming. The bill stays as it is; it just stops showing money due. Your note is kept with who did it."
      confirmLabel="Write off"
      destructive
      onConfirm={writeOff}
    >
      <label className="grid gap-1.5 text-sm">
        <span className="font-medium">Why</span>
        <Input value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} />
      </label>
    </ConfirmDialog>
  );
}
