"use client";

import { useState } from "react";
import { PackageCheck } from "lucide-react";
import { NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatQty } from "@/lib/money";
import { receiveTransferAction } from "@/lib/transfers/actions";
import { RECEIVE_REASONS, type ReceiveReason } from "@/lib/transfers/pricing";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

interface ReceiveLine {
  id: string;
  name: string;
  unit: string;
  sent: string;
}

/**
 * Receive at the other outlet (D21, D29): everything sent is filled in, so "All arrived" is one tap.
 * Change a quantity when less came; say what happened to the rest.
 */
export function ReceiveTransferForm({ transferId, fromName, lines }: { transferId: string; fromName: string; lines: ReceiveLine[] }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [got, setGot] = useState<Record<string, string>>(() => Object.fromEntries(lines.map((l) => [l.id, formatQty(l.sent)])));
  const [why, setWhy] = useState<Record<string, ReceiveReason>>({});
  const short = lines.filter((l) => Number(got[l.id] ?? l.sent) < Number(l.sent));

  function receive() {
    run(
      () =>
        receiveTransferAction({
          transfer_id: transferId,
          items: lines.map((l) => ({ item_id: l.id, received: String(got[l.id] ?? l.sent).trim() || "0", reason: why[l.id] ?? null })),
        }),
      {
        success: (r) => (r.notReceived > 0 ? "Received. The rest is noted as not received." : "Received. The stock is here now."),
        onSuccess: () => router.refresh(),
      },
    );
  }

  return (
    <section className="rounded-xl border border-amber-300 bg-amber-50/60 p-4 sm:p-5" aria-labelledby="receive-heading">
      <h2 id="receive-heading" className="text-sm font-semibold">
        Receive from {fromName}
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">Check what came. Change a number only if less arrived.</p>
      <ul className="mt-3 grid gap-2">
        {lines.map((l) => {
          const less = Number(got[l.id] ?? l.sent) < Number(l.sent);
          return (
            <li key={l.id} className="grid gap-2 rounded-lg border bg-background p-3 sm:grid-cols-[1fr_auto_auto] sm:items-center">
              <div className="min-w-0">
                <p className="truncate font-medium">{l.name}</p>
                <p className="text-xs text-muted-foreground">
                  Sent {formatQty(l.sent)} {l.unit}
                </p>
              </div>
              <label className="flex items-center gap-2 text-sm">
                <span className="text-muted-foreground">Arrived</span>
                <Input
                  inputMode="decimal"
                  className="tabular h-11 w-24 text-right"
                  value={got[l.id] ?? ""}
                  onChange={(e) => setGot((g) => ({ ...g, [l.id]: e.target.value }))}
                  aria-label={`${l.name} arrived`}
                />
              </label>
              {less ? (
                <NativeSelect
                  className="h-11"
                  aria-label={`What happened to the rest of ${l.name}`}
                  value={why[l.id] ?? "damaged"}
                  onChange={(e) => setWhy((w) => ({ ...w, [l.id]: e.target.value as ReceiveReason }))}
                >
                  {RECEIVE_REASONS.map((r) => (
                    <option key={r.value} value={r.value}>
                      {r.label}
                    </option>
                  ))}
                </NativeSelect>
              ) : (
                <span className="hidden sm:block" />
              )}
            </li>
          );
        })}
      </ul>
      <div className="mt-3 flex flex-wrap items-center gap-3">
        <Button type="button" size="lg" className="h-12" disabled={pending} onClick={receive}>
          <PackageCheck aria-hidden /> {short.length > 0 ? "Receive what arrived" : "All arrived"}
        </Button>
        {short.length > 0 ? <span className="text-sm text-[#b85f00]">{short.length === 1 ? "1 item" : `${short.length} items`} short</span> : null}
      </div>
    </section>
  );
}
