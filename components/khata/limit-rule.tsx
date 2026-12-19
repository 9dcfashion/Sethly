"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Switch } from "@/components/ui/switch";
import { setBlockOverLimitAction } from "@/lib/khata/actions";
import { useAction } from "@/lib/use-action";

/** Owner setting: a khata bill over the customer's limit only warns (default), or is refused. */
export function LimitRule({ block }: { block: boolean }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [on, setOn] = useState(block);

  return (
    <label className="flex items-start gap-3 rounded-xl border bg-card px-4 py-3">
      <Switch
        checked={on}
        disabled={pending}
        onCheckedChange={(next) => {
          setOn(next);
          run(() => setBlockOverLimitAction({ block: next }), {
            success: next ? "Bills over the limit are now refused" : "Bills over the limit now only warn",
            onSuccess: () => router.refresh(),
            onError: () => setOn(!next),
          });
        }}
        className="mt-0.5"
      />
      <span className="text-sm">
        <span className="block font-medium">Refuse khata bills over the credit limit</span>
        <span className="block text-muted-foreground">
          Off: billing shows a warning and the bill goes through. On: the bill is refused unless the owner or a manager makes it.
        </span>
      </span>
    </label>
  );
}
