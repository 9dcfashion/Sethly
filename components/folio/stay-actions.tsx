"use client";

import { useState } from "react";
import { Pencil, X } from "lucide-react";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Button } from "@/components/ui/button";
import { cancelFolioAction } from "@/lib/folio/actions";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { toast } from "sonner";
import { StayFormDialog, type StayDefaults } from "./stay-form-dialog";

/** "Change stay" (room, price, guest, GST bill) and "Cancel stay" (opened by mistake, nothing billed). */
export function StayActions({ outletId, stay, canCancel }: { outletId: string; stay: StayDefaults; canCancel: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Pencil aria-hidden /> Change stay
      </Button>
      {open ? <StayFormDialog open={open} onOpenChange={setOpen} outletId={outletId} stay={stay} /> : null}
      {canCancel ? (
        <ConfirmDialog
          trigger={
            <Button variant="ghost">
              <X aria-hidden /> Cancel stay
            </Button>
          }
          title={`Cancel the stay in room ${stay.roomNo}?`}
          description="Use this only for a stay opened by mistake. Nothing has been billed on it."
          confirmLabel="Cancel stay"
          destructive
          onConfirm={async () => {
            const result = await cancelFolioAction({ folio_id: stay.folioId, reason: null });
            if (!result.ok) {
              toast.error(result.error);
              return false;
            }
            toast.success(`Room ${stay.roomNo} is free again`);
            router.push("/app/rooms");
          }}
        />
      ) : null}
    </>
  );
}
