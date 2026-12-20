"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Undo2 } from "lucide-react";
import { Field } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { withdrawAmendmentAction } from "@/lib/corrections/actions";
import { useAction } from "@/lib/use-action";

/** Take back an amendment recorded by mistake, before the month that carries it is filed. */
export function WithdrawAmendmentButton({ id, monthLabel }: { id: string; monthLabel: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("Recorded by mistake");
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <DialogTrigger asChild>
        <Button variant="ghost" size="sm">
          <Undo2 aria-hidden /> Withdraw
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Withdraw this correction?</DialogTitle>
          <DialogDescription>It is left out of {monthLabel}&apos;s GSTR-1. Possible only until that month is filed.</DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => withdrawAmendmentAction({ id, reason }), {
              success: "Correction withdrawn",
              silentError: true,
              onError: setError,
              onSuccess: () => {
                setOpen(false);
                router.refresh();
              },
            });
          }}
        >
          <Field label="Why" htmlFor={`wd-${id}`} error={error}>
            <Input id={`wd-${id}`} value={reason} maxLength={200} onChange={(e) => setReason(e.target.value)} />
          </Field>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Keep it
            </Button>
            <SubmitButton variant="destructive" pending={pending} pendingText="Withdrawing…">
              Withdraw
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
