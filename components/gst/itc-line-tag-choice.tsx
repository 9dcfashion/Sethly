"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { setItcLineTagAction } from "@/lib/gst-settings/actions";
import { setItcLineOutletsAction } from "@/lib/gst-settings/itc-outlet-actions";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";

type Tag = "common" | "by_use" | "outlet";

/**
 * How one purchase line counts on the ITC split screen (D19 / D30): Common (split by sales),
 * By use (traced through sales, stock items only) or By outlet ("beans: 40 % hotel café,
 * 60 % Panaji café", with two or more outlets). One tap for the first two; By outlet asks
 * for the shares once.
 */
export function ItcLineTagChoice({
  itemId,
  tag,
  hasProduct,
  canEdit,
  outlets,
  shares,
}: {
  itemId: string;
  tag: Tag;
  hasProduct: boolean;
  canEdit: boolean;
  /** Outlets of this GSTIN (By outlet needs two or more). */
  outlets: Array<{ id: string; name: string }>;
  shares: Array<{ outlet_id: string; percent: number | string }> | null | undefined;
}) {
  const [value, setValue] = useState<Tag>(tag);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<Record<string, string>>(() =>
    Object.fromEntries(outlets.map((o) => [o.id, String(shares?.find((s) => s.outlet_id === o.id)?.percent ?? "")])),
  );
  const [error, setError] = useState<string | null>(null);
  const { run, pending } = useAction();
  const label = value === "common" ? "Common" : value === "by_use" ? "By use" : "By outlet";

  if (!canEdit) return <span className="text-xs text-muted-foreground">{label}</span>;

  const choices: Array<{ tag: Tag; label: string }> = [
    { tag: "common", label: "Common" },
    ...(hasProduct ? [{ tag: "by_use" as const, label: "By use" }] : []),
    ...(outlets.length > 1 ? [{ tag: "outlet" as const, label: "By outlet" }] : []),
  ];

  function choose(next: Tag) {
    setError(null);
    if (next === "outlet") return setEditing(true);
    const previous = value;
    setValue(next);
    setEditing(false);
    run(() => setItcLineTagAction({ item_id: itemId, tag: next }), {
      success: next === "common" ? "Split by sales from now on" : "Traced through sales from now on",
      onError: () => setValue(previous),
    });
  }

  const total = outlets.reduce((s, o) => s + (Number(draft[o.id]) || 0), 0);
  function saveShares() {
    const list = outlets.map((o) => ({ outlet_id: o.id, percent: Number(draft[o.id]) || 0 })).filter((s) => s.percent > 0);
    if (Math.round(total * 100) !== 10000) return setError(`The shares add up to ${total} %, not 100 %`);
    setError(null);
    run(() => setItcLineOutletsAction({ item_id: itemId, shares: list }), {
      success: "Split between outlets",
      onSuccess: () => {
        setValue("outlet");
        setEditing(false);
      },
      onError: (message) => setError(message),
    });
  }

  return (
    <div className="grid justify-items-end gap-1.5">
      <div className="flex gap-1" role="radiogroup" aria-label="How this purchase counts">
        {choices.map((c) => (
          <Button
            key={c.tag}
            type="button"
            size="sm"
            role="radio"
            aria-checked={value === c.tag}
            variant={value === c.tag ? "default" : "outline"}
            disabled={pending}
            onClick={() => choose(c.tag)}
          >
            {c.label}
          </Button>
        ))}
      </div>
      {editing ? (
        <div className="grid w-full max-w-xs gap-1.5 rounded-lg border bg-muted/40 p-2">
          {outlets.map((o) => (
            <label key={o.id} className="flex items-center justify-between gap-2 text-xs">
              <span className="min-w-0 truncate">{o.name}</span>
              <span className="flex items-center gap-1">
                <Input
                  inputMode="decimal"
                  aria-label={`${o.name}: share in percent`}
                  className="h-8 w-16 text-right"
                  value={draft[o.id] ?? ""}
                  onChange={(e) => setDraft({ ...draft, [o.id]: e.target.value.replace(/[^0-9.]/g, "") })}
                />
                %
              </span>
            </label>
          ))}
          <p className={cn("text-right text-xs", Math.round(total * 100) === 10000 ? "text-emerald-700" : "text-muted-foreground")}>Total {total} %</p>
          {error ? (
            <p className="text-xs text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-1">
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => setEditing(false)}>
              Close
            </Button>
            <Button type="button" size="sm" disabled={pending} onClick={saveShares}>
              {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
              Save shares
            </Button>
          </div>
        </div>
      ) : value === "outlet" && shares && shares.length > 0 ? (
        <p className="text-xs text-muted-foreground">
          {shares.map((s) => `${outlets.find((o) => o.id === s.outlet_id)?.name ?? "Outlet"} ${Number(s.percent)} %`).join(" · ")}
        </p>
      ) : null}
    </div>
  );
}
