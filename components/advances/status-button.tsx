"use client";

import { ChefHat, CircleCheck, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { setAdvanceStatusAction } from "@/lib/advances/actions";
import { nextStep } from "@/lib/advances/format";
import type { AdvanceStatus } from "@/lib/advances/types";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

/** One tap moves an order along the production list: to make → making → ready. */
export function ProductionStatusButton({ orderId, status }: { orderId: string; status: AdvanceStatus }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const step = nextStep(status);
  if (!step) return null;
  return (
    <Button
      type="button"
      variant={step.status === "ready" ? "brand" : "outline"}
      className="h-11 print:hidden"
      disabled={pending}
      onClick={() =>
        run(() => setAdvanceStatusAction({ order_id: orderId, status: step.status }), {
          onSuccess: () => router.refresh(),
        })
      }
    >
      {pending ? <Loader2 className="animate-spin" aria-hidden /> : step.status === "ready" ? <CircleCheck aria-hidden /> : <ChefHat aria-hidden />}
      {step.label}
    </Button>
  );
}
