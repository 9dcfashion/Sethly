"use client";

import { Trash2 } from "lucide-react";
import { ConfirmDialog } from "@/components/shared/confirm-dialog";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { deleteClearanceRuleAction, setClearanceRuleActiveAction } from "@/lib/clearance/actions";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

export function RuleActiveSwitch({ id, active, name }: { id: string; active: boolean; name: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  return (
    <Switch
      checked={active}
      disabled={pending}
      aria-label={`${name}: ${active ? "on" : "off"}`}
      onCheckedChange={(next) =>
        run(() => setClearanceRuleActiveAction({ id, active: next }), {
          success: next ? "Rule turned on" : "Rule turned off",
          onSuccess: () => router.refresh(),
        })
      }
    />
  );
}

export function DeleteRuleButton({ id, name }: { id: string; name: string }) {
  const router = useRouter();
  const { run } = useAction();
  return (
    <ConfirmDialog
      trigger={
        <Button variant="ghost" size="icon" aria-label={`Delete ${name}`}>
          <Trash2 aria-hidden />
        </Button>
      }
      title={`Delete "${name}"?`}
      description="Bills already made keep their discount. New bills sell these items at the full price."
      confirmLabel="Delete rule"
      destructive
      onConfirm={() => run(() => deleteClearanceRuleAction({ id }), { success: "Rule deleted", onSuccess: () => router.refresh() })}
    />
  );
}
