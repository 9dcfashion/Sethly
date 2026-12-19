"use client";

import { useState } from "react";
import { Ban } from "lucide-react";
import { Field } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { cancelProductionAction } from "@/lib/production/actions";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

export function CancelProductionDialog({ entryId, entryNo, compact = false }: { entryId: string; entryNo: number; compact?: boolean }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button variant={compact ? "ghost" : "outline"} size={compact ? "sm" : "default"}>
          <Ban aria-hidden /> Cancel
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Cancel production #{entryNo}?</DialogTitle>
          <DialogDescription>What was made comes out of stock again and the ingredients go back. The number stays used.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => cancelProductionAction({ id: entryId, reason }), {
              success: `Production #${entryNo} cancelled`,
              onSuccess: () => {
                setOpen(false);
                router.refresh();
              },
              onError: (message) => setError(message),
            });
          }}
        >
          <Field label="Reason" htmlFor={`cancel-prod-${entryId}`} error={error}>
            <Input id={`cancel-prod-${entryId}`} value={reason} onChange={(e) => setReason(e.target.value)} maxLength={200} placeholder="For example: Entered twice" className="h-11" autoFocus />
          </Field>
          <DialogFooter>
            <Button type="submit" variant="destructive" className="h-11" disabled={pending || reason.trim().length < 3}>
              Cancel production
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
