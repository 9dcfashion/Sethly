"use client";

import { useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { deleteOfferAction, setOfferActiveAction } from "@/lib/retail/offer-actions";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/** The on/off switch on an offer row: one tap, no confirmation (nothing is lost). */
export function OfferActiveSwitch({ id, name, isActive }: { id: string; name: string; isActive: boolean }) {
  const router = useRouter();
  const [on, setOn] = useState(isActive);
  const [busy, setBusy] = useState(false);

  async function change(next: boolean) {
    setOn(next);
    setBusy(true);
    try {
      const result = await setOfferActiveAction({ id, is_active: next });
      if (!result.ok) {
        setOn(!next);
        toast.error(result.error);
        return;
      }
      toast.success(next ? `${name} is on` : `${name} is off`);
      router.refresh();
    } catch {
      setOn(!next);
      toast.error("Could not reach the server. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }

  return <Switch checked={on} disabled={busy} onCheckedChange={(v) => void change(v)} aria-label={on ? `Switch off ${name}` : `Switch on ${name}`} />;
}

/** Delete an offer never given on a bill (otherwise the message says to switch it off). */
export function OfferDeleteButton({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  async function remove() {
    let result;
    try {
      result = await deleteOfferAction({ id });
    } catch {
      toast.error("Could not reach the server. Check your connection and try again.");
      return false;
    }
    if (!result.ok) {
      toast.error(result.error);
      return;
    }
    toast.success("Offer deleted");
    router.push("/app/offers");
  }
  return (
    <ConfirmDialog
      trigger={<Button variant="outline">Delete offer</Button>}
      title={`Delete ${name}?`}
      description="Only an offer that was never given on a bill can be deleted. Otherwise switch it off: past bills keep it."
      confirmLabel="Delete"
      destructive
      onConfirm={remove}
    />
  );
}
