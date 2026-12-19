"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Printer, ShieldCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useApproval } from "./ask-manager-dialog";

/**
 * Shown instead of the slip when a bill has been printed more than the free reprints:
 * the manager approves with their PIN here, then the page prints with the approval.
 */
export function ReprintGate({
  invoiceId,
  invoiceNumber,
  outletId,
  reprintNo,
  problem,
  backHref,
}: {
  invoiceId: string;
  invoiceNumber: string;
  outletId: string;
  reprintNo: number | null;
  problem: string | null;
  backHref: string;
}) {
  const router = useRouter();
  const pathname = usePathname();
  const params = useSearchParams();
  const approval = useApproval();

  async function ask() {
    const granted = await approval.request("reprint", {
      outletId,
      documentType: "bill",
      documentId: invoiceId,
      documentLabel: invoiceNumber,
      summary: `Print bill ${invoiceNumber} again${reprintNo ? ` (reprint ${reprintNo})` : ""}.`,
    });
    if (!granted) return;
    const next = new URLSearchParams(params.toString());
    next.set("approval", granted.id);
    next.delete("print");
    router.replace(`${pathname}?${next.toString()}`);
  }

  return (
    <div className="flex min-h-screen flex-1 items-center justify-center bg-zinc-100 p-4">
      <div className="grid w-full max-w-sm gap-4 rounded-2xl border bg-background p-6 text-center shadow-sm">
        <Printer className="mx-auto size-10 text-muted-foreground" aria-hidden />
        <div className="grid gap-1">
          <h1 className="text-lg font-semibold">Bill {invoiceNumber} was printed already</h1>
          <p className="text-sm text-muted-foreground">
            {problem ??
              `This would be reprint ${reprintNo ?? ""}. Reprints are logged and, after the first, a manager approves them with their PIN.`}
          </p>
        </div>
        <Button type="button" className="h-11" onClick={() => void ask()}>
          <ShieldCheck aria-hidden />
          Ask manager to approve
        </Button>
        <Button type="button" variant="ghost" asChild>
          <Link href={backHref}>Back to the bill</Link>
        </Button>
        {approval.dialog}
      </div>
    </div>
  );
}
