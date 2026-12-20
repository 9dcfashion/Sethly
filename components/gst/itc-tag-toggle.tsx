"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { setItcLineTagAction } from "@/lib/gst-settings/actions";
import { useAction } from "@/lib/use-action";

/**
 * One tap on the ITC split screen: count a purchase line as common (split by turnover)
 * or by use (traced through sales). Lines with a product start "by use", others "common".
 */
export function ItcTagToggle({ itemId, tag, hasProduct, canEdit }: { itemId: string; tag: "common" | "by_use"; hasProduct: boolean; canEdit: boolean }) {
  const [value, setValue] = useState(tag);
  const { run, pending } = useAction();
  const label = value === "common" ? "Common" : "By use";
  if (!canEdit || !hasProduct) return <span className="text-xs text-muted-foreground">{label}</span>;
  const next = value === "common" ? "by_use" : "common";
  return (
    <Button
      type="button"
      size="sm"
      variant="outline"
      disabled={pending}
      aria-label={`Counted ${label.toLowerCase()}. Tap to count it ${next === "common" ? "as common" : "by use"}`}
      onClick={() => {
        const previous = value;
        setValue(next);
        run(() => setItcLineTagAction({ item_id: itemId, tag: next }), {
          success: next === "common" ? "Split by turnover from now on" : "Traced through sales from now on",
          onError: () => setValue(previous),
        });
      }}
    >
      {label}
    </Button>
  );
}
