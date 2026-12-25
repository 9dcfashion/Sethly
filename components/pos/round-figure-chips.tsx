"use client";

import { formatRoundFigure, roundFigureTargets } from "@/lib/pos/round-figure";
import { cn } from "@/lib/utils";
import { Kbd } from "./shortcut-legend";

/**
 * "Make it ₹1,240 · ₹1,200 · Other": one tap brings the bill down to a round total. The
 * difference goes on as the bill discount (lib/pos/round-figure), so GST is worked out again.
 */
export function RoundFigureChips({
  totalPaise,
  onPick,
  onOther,
  size = "sm",
  showKey = false,
  className,
}: {
  totalPaise: number;
  onPick: (targetPaise: number) => void;
  /** Type any total (opens the round figure dialog). Left out inside that dialog. */
  onOther?: () => void;
  /** "lg" on phones: 44 px touch targets. */
  size?: "sm" | "lg";
  /** The F7 key hint, on the keyboard-first desktop screen. */
  showKey?: boolean;
  className?: string;
}) {
  const targets = roundFigureTargets(totalPaise);
  if (targets.length === 0 && !onOther) return null;
  const chip = cn(
    "tabular shrink-0 rounded-lg border bg-background font-medium outline-none transition-colors hover:border-primary hover:bg-primary/5 focus-visible:ring-3 focus-visible:ring-ring/50",
    size === "lg" ? "h-11 px-3.5 text-base" : "h-7 px-2.5 text-sm",
  );
  return (
    <div role="group" aria-label="Round figure" className={cn("flex items-center gap-1.5 overflow-x-auto", className)}>
      {targets.length > 0 ? <span className={cn("shrink-0 text-muted-foreground", size === "lg" ? "text-sm" : "text-xs")}>Make it</span> : null}
      {targets.map((target) => (
        <button
          key={target}
          type="button"
          className={chip}
          aria-label={`Make the total ${formatRoundFigure(target)}`}
          onClick={() => onPick(target)}
        >
          {formatRoundFigure(target)}
        </button>
      ))}
      {onOther ? (
        <button type="button" className={cn(chip, "inline-flex items-center gap-1.5 text-primary")} onClick={onOther}>
          {targets.length > 0 ? "Other" : "Round figure"}
          {showKey ? <Kbd>F7</Kbd> : null}
        </button>
      ) : null}
    </div>
  );
}
