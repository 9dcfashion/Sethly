"use client";

import { useEffect } from "react";
import Link from "next/link";
import { Printer } from "lucide-react";
import { Button } from "@/components/ui/button";

/** Prints the page once it has loaded, with Print / Back buttons that do not print. */
export function PrintNow({ backHref }: { backHref: string }) {
  useEffect(() => {
    const id = window.setTimeout(() => window.print(), 300);
    return () => window.clearTimeout(id);
  }, []);
  return (
    <div className="mx-auto mb-3 flex max-w-[80mm] justify-between gap-2 print:hidden">
      <Button asChild variant="outline" size="sm">
        <Link href={backHref}>Back</Link>
      </Button>
      <Button size="sm" onClick={() => window.print()}>
        <Printer aria-hidden /> Print
      </Button>
    </div>
  );
}
