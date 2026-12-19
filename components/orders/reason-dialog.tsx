"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Field } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/** Ready-made reasons, one tap each (staff can still type their own). */
export const REASONS = {
  void: ["Guest changed their mind", "Wrong item entered", "Kitchen mistake", "Took too long"],
  comp: ["Guest complaint", "Regular guest", "Owner's guest", "Birthday treat"],
  cancel: ["Guest left", "Wrong order", "Duplicate order", "Guest changed their mind"],
  reject: ["Kitchen is closed", "Item not available", "Too busy right now", "Outside delivery area"],
} as const;

/**
 * Asks for the short reason the database insists on (void, free dish, cancel,
 * reject: 3 to 200 characters). Open it by rendering with `open`; it stays open
 * while `onConfirm` runs and closes when it resolves to true.
 */
export function ReasonDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  destructive = false,
  presets,
  pending,
  onConfirm,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: React.ReactNode;
  confirmLabel: string;
  destructive?: boolean;
  presets: readonly string[];
  pending: boolean;
  onConfirm: (reason: string) => void;
  /** Extra controls above the reasons (how many to cancel). */
  children?: React.ReactNode;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => !pending && onOpenChange(next)}>
      <DialogContent className="sm:max-w-md">
        {/* A fresh form per opening: the reason never carries over to the next item. */}
        {open ? (
          <ReasonForm
            title={title}
            description={description}
            confirmLabel={confirmLabel}
            destructive={destructive}
            presets={presets}
            pending={pending}
            onCancel={() => onOpenChange(false)}
            onConfirm={onConfirm}
          >
            {children}
          </ReasonForm>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function ReasonForm({
  title,
  description,
  confirmLabel,
  destructive,
  presets,
  pending,
  onCancel,
  onConfirm,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  confirmLabel: string;
  destructive: boolean;
  presets: readonly string[];
  pending: boolean;
  onCancel: () => void;
  onConfirm: (reason: string) => void;
  children?: React.ReactNode;
}) {
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | null>(null);
  const trimmed = reason.trim();

  function submit() {
    if (trimmed.length < 3) return setError("Give a reason (at least 3 letters)");
    if (trimmed.length > 200) return setError("Keep the reason under 200 letters");
    onConfirm(trimmed);
  }

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <DialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description ? <DialogDescription>{description}</DialogDescription> : null}
      </DialogHeader>
      {children}
      <div className="flex flex-wrap gap-2" role="group" aria-label="Common reasons">
        {presets.map((p) => (
          <button
            key={p}
            type="button"
            aria-pressed={trimmed === p}
            onClick={() => {
              setReason(p);
              setError(null);
            }}
            className={cn(
              "min-h-10 rounded-full border px-3 text-sm font-medium outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
              trimmed === p ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
            )}
          >
            {p}
          </button>
        ))}
      </div>
      <Field label="Reason" htmlFor="order-reason" error={error} required>
        <Textarea
          id="order-reason"
          value={reason}
          maxLength={200}
          rows={2}
          aria-invalid={!!error}
          placeholder="Type a reason or tap one above"
          onChange={(e) => {
            setReason(e.target.value);
            setError(null);
          }}
        />
      </Field>
      <DialogFooter>
        <Button type="button" variant="outline" size="lg" disabled={pending} onClick={onCancel}>
          Go back
        </Button>
        <Button type="submit" size="lg" variant={destructive ? "destructive" : "default"} disabled={pending}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          {confirmLabel}
        </Button>
      </DialogFooter>
    </form>
  );
}
