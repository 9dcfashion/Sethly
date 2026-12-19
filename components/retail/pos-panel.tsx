"use client";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { useKeyboardInset } from "@/components/pos/use-quick-bill";

/**
 * A small billing-screen panel: a bottom sheet on phones, a dialog on the
 * desktop counter (same as the quick item dialog).
 */
export function PosPanel({
  open,
  variant,
  title,
  description,
  onOpenChange,
  onClosed,
  children,
}: {
  open: boolean;
  variant: "sheet" | "dialog";
  title: string;
  description: string;
  onOpenChange: (open: boolean) => void;
  /** After closing. Return false to let focus go back to the button that opened it. */
  onClosed: () => boolean | void;
  children: React.ReactNode;
}) {
  const inset = useKeyboardInset();
  const closeAutoFocus = (e: Event) => {
    if (onClosed() !== false) e.preventDefault();
  };

  if (variant === "sheet") {
    return (
      <Sheet open={open} onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          showCloseButton={false}
          style={inset > 0 ? { bottom: inset } : undefined}
          className="max-h-[100dvh] gap-0 overflow-y-auto rounded-t-2xl pb-[max(1rem,env(safe-area-inset-bottom))] motion-reduce:animate-none!"
          onCloseAutoFocus={closeAutoFocus}
        >
          <SheetHeader className="flex-row items-start gap-3 px-4 pt-4 pb-2">
            <div className="min-w-0 flex-1">
              <SheetTitle className="text-xl font-semibold [overflow-wrap:anywhere]">{title}</SheetTitle>
              <SheetDescription>{description}</SheetDescription>
            </div>
            <Button type="button" variant="outline" className="h-11 px-4" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
          </SheetHeader>
          <div className="px-4">{children}</div>
        </SheetContent>
      </Sheet>
    );
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-1rem)] overflow-y-auto" onCloseAutoFocus={closeAutoFocus}>
        <DialogHeader>
          <DialogTitle className="text-lg [overflow-wrap:anywhere]">{title}</DialogTitle>
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        {children}
      </DialogContent>
    </Dialog>
  );
}
