"use client";

import { useState } from "react";
import { Check, Loader2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { reviewEventAction } from "@/lib/controls/actions";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/** "Seen": ticks an alert, a borrowed-PIN flag or a back-dated bill off the list. */
export function ReviewEventButton({ eventId, label = "Seen" }: { eventId: string; label?: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      className="h-9"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const r = await reviewEventAction({ event_id: eventId });
          if (!r.ok) return void toast.error(r.error);
          router.refresh();
        } catch {
          toast.error("Could not reach the server. Check your connection.");
        } finally {
          setBusy(false);
        }
      }}
    >
      {busy ? <Loader2 className="animate-spin" aria-hidden /> : <Check aria-hidden />} {label}
    </Button>
  );
}
