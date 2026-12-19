"use client";

import { cn } from "@/lib/utils";

/** A row of one-tap options (radio group). Big enough to hit on a phone. */
export function ChoiceChips<T extends string>({
  label,
  value,
  options,
  onChange,
  size = "md",
  allowNone = false,
}: {
  label: string;
  value: T | null;
  options: ReadonlyArray<{ value: T; label: string; disabled?: boolean; title?: string }>;
  onChange: (value: T | null) => void;
  size?: "sm" | "md";
  /** Tapping the chosen option again clears it. */
  allowNone?: boolean;
}) {
  return (
    <div role="radiogroup" aria-label={label} className="flex flex-wrap gap-1.5">
      {options.map((o) => {
        const on = value === o.value;
        return (
          <button
            key={o.value}
            type="button"
            role="radio"
            aria-checked={on}
            disabled={o.disabled}
            title={o.title}
            onClick={() => onChange(on && allowNone ? null : o.value)}
            className={cn(
              "rounded-lg border font-medium outline-none transition-colors focus-visible:ring-3 focus-visible:ring-ring/50 disabled:pointer-events-none disabled:opacity-40",
              size === "sm" ? "h-8 px-2.5 text-xs" : "h-10 px-3.5 text-sm",
              on ? "border-primary bg-primary text-primary-foreground" : "border-border bg-background hover:bg-muted",
            )}
          >
            {o.label}
          </button>
        );
      })}
    </div>
  );
}
