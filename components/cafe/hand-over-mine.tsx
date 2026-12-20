"use client";

import { useState } from "react";
import { UsersRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { HandOverDialog } from "./hand-over-dialog";

/** "Hand over my tables": the end of a waiter's shift in 2 taps (this button, then a name). */
export function HandOverMine({ outletId, userId, count }: { outletId: string; userId: string; count: number }) {
  const [open, setOpen] = useState(false);
  if (count === 0) return null;
  return (
    <>
      <Button variant="outline" size="lg" className="h-14 rounded-xl text-base" onClick={() => setOpen(true)}>
        <UsersRound aria-hidden />
        Hand over my tables ({count})
      </Button>
      <HandOverDialog
        open={open}
        onOpenChange={setOpen}
        outletId={outletId}
        orderIds={null}
        fromUser={userId}
        currentWaiter={userId}
        title={`Hand over your ${count} ${count === 1 ? "table" : "tables"} to`}
      />
    </>
  );
}
