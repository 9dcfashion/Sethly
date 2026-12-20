"use client";

import { HandHelping } from "lucide-react";
import { Button } from "@/components/ui/button";
import { handOverAction } from "@/lib/transfers/elsewhere-actions";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/** The customer collected it here: one tap, the item leaves this outlet's stock. */
export function HandOverButton({ id, label }: { id: string; label: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  return (
    <Button
      type="button"
      className="h-11"
      disabled={pending}
      onClick={() => run(() => handOverAction({ id }), { success: `${label} handed over`, onSuccess: () => router.refresh() })}
    >
      <HandHelping aria-hidden /> Handed over
    </Button>
  );
}
