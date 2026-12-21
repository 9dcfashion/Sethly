"use client";

import { useState } from "react";
import { ChefHat } from "lucide-react";
import { toast } from "sonner";
import { openBlankPrintWindow } from "@/components/orders/print-window";
import { Button } from "@/components/ui/button";
import { billKotHtml, nextPrintNo, type BillKot } from "@/lib/cafe/bill-kot";

const STORE_KEY = "sethly.billKotPrints";
const KEEP = 60;

function readCounts(): Record<string, number> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORE_KEY) ?? "{}");
    return parsed && typeof parsed === "object" ? (parsed as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function saveCount(billNumber: string, printNo: number): void {
  try {
    const counts = { ...readCounts(), [billNumber]: printNo };
    const keys = Object.keys(counts);
    for (const k of keys.slice(0, Math.max(0, keys.length - KEEP))) delete counts[k];
    window.localStorage.setItem(STORE_KEY, JSON.stringify(counts));
  } catch {
    // Storage blocked: the count still holds for this screen.
  }
}

/**
 * "Print KOT" on the bill's success screen of a café counter. The dishes are
 * already on the kitchen screen (or will be, after sync); this prints the slip for
 * the KOT printer. The first print is the KOT; every later one on this tablet says
 * "REPRINT – already sent, do not prepare", so a printer jam never sends the food twice.
 */
export function BillKotButton({
  kot,
  billNumber,
  outletName,
  offline,
  className,
}: {
  kot: BillKot;
  billNumber: string;
  outletName: string;
  offline: boolean;
  className?: string;
}) {
  const [printed, setPrinted] = useState(() => (typeof window === "undefined" ? 0 : (readCounts()[billNumber] ?? 0)));

  function print() {
    const printNo = nextPrintNo(readCounts(), billNumber);
    const win = openBlankPrintWindow(printNo > 1 ? "Reprinting the KOT…" : "Printing the KOT…");
    if (!win) return void toast.error("Your browser blocked the print window. Allow pop-ups for Sethly, then try again.");
    try {
      win.document.open();
      win.document.write(billKotHtml({ kot, billNumber, outletName, printNo, offline }));
      win.document.close();
    } catch {
      return void toast.error("Could not print the KOT. Try again.");
    }
    saveCount(billNumber, printNo);
    setPrinted(printNo);
  }

  return (
    <Button type="button" variant="outline" className={className} onClick={print} title="Print the kitchen slip of this bill">
      <ChefHat aria-hidden /> {printed > 0 ? "Reprint KOT" : "Print KOT"}
    </Button>
  );
}
