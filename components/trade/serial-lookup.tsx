"use client";

import { useState, useTransition } from "react";
import Link from "next/link";
import { Loader2, Search } from "lucide-react";
import { StatusBadge, type Tone } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatDate } from "@/lib/dates";
import { formatINR } from "@/lib/money";
import { checkVoucherAction, findSerialAction, type VoucherCheck } from "@/lib/trade/actions";
import { formatVoucherCode, isVoucherCode } from "@/lib/trade/money";
import type { SerialHit } from "@/lib/trade/queries";

const TONE: Record<SerialHit["status"], Tone> = { in_stock: "green", sold: "blue", defective: "red", gone: "gray" };

/** Scan or type a serial / IMEI (or a gift voucher code): who bought it, when, which bill, warranty. */
export function SerialLookup({ today }: { today: string }) {
  const [code, setCode] = useState("");
  const [hits, setHits] = useState<SerialHit[] | null>(null);
  const [voucher, setVoucher] = useState<VoucherCheck | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();

  function search() {
    const q = code.trim();
    if (q.length < 2) return;
    start(async () => {
      setError(null);
      const [serials, v] = await Promise.all([findSerialAction({ code: q }), isVoucherCode(q) ? checkVoucherAction({ code: q }) : Promise.resolve(null)]);
      if (!serials.ok) setError(serials.error);
      setHits(serials.ok ? serials.data : []);
      setVoucher(v && v.ok && v.data.valuePaise > 0 ? v.data : null);
    });
  }

  return (
    <section aria-label="Find a piece" className="rounded-xl border bg-card p-3 sm:p-4">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          search();
        }}
      >
        <div className="relative flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
          <Input
            autoFocus
            aria-label="Serial, IMEI or voucher code"
            placeholder="Scan or type a serial / IMEI (or its last digits), or a voucher code"
            className="h-11 pl-9 font-mono"
            autoComplete="off"
            spellCheck={false}
            value={code}
            onChange={(e) => setCode(e.target.value)}
          />
        </div>
        <Button type="submit" className="h-11" disabled={pending || code.trim().length < 2}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : null} Find
        </Button>
      </form>
      {error ? (
        <p className="mt-2 text-sm text-destructive" role="alert">
          {error}
        </p>
      ) : null}

      {voucher ? (
        <div className="mt-3 rounded-lg border p-3 text-sm">
          <p className="font-mono font-semibold">Gift voucher {formatVoucherCode(voucher.code)}</p>
          <p>
            {formatINR(voucher.balancePaise)} left of {formatINR(voucher.valuePaise)}
            {voucher.expiresOn ? ` · good till ${formatDate(voucher.expiresOn)}` : ""} · <span className={voucher.usable ? "text-emerald-700" : "text-destructive"}>{voucher.message}</span>
          </p>
        </div>
      ) : null}

      {hits !== null && hits.length === 0 && !voucher ? <p className="mt-3 text-sm text-muted-foreground">Nothing has this serial number.</p> : null}
      {hits && hits.length > 0 ? (
        <ul className="mt-3 grid gap-2">
          {hits.map((h) => {
            const warrantyOn = h.warranty_until && h.warranty_until >= today;
            return (
              <li key={h.id} className="rounded-lg border p-3">
                <div className="flex flex-wrap items-center gap-2">
                  <Link href={`/app/trade/serials/${h.id}`} className="font-mono font-semibold underline-offset-4 hover:underline">
                    {h.serial}
                  </Link>
                  <StatusBadge tone={TONE[h.status]} label={h.status_text} />
                  {h.condition === "used" ? <StatusBadge tone="amber" label="Second-hand" /> : null}
                </div>
                <p className="mt-1 text-sm">{h.product_name}</p>
                <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
                  {h.invoice ? (
                    <span>
                      Bill{" "}
                      <Link href={`/app/sales/${h.invoice.id}`} className="font-medium text-foreground underline-offset-4 hover:underline">
                        {h.invoice.number}
                      </Link>{" "}
                      · {formatDate(h.invoice.date)}
                      {h.invoice.customer ? ` · ${h.invoice.customer}` : ""}
                      {h.invoice.phone ? ` · ${h.invoice.phone}` : ""}
                    </span>
                  ) : null}
                  {h.warranty_until ? <span className={warrantyOn ? "text-emerald-700" : ""}>{warrantyOn ? `Warranty till ${formatDate(h.warranty_until)}` : `Warranty ended ${formatDate(h.warranty_until)}`}</span> : null}
                  {h.outlet_name ? <span>{h.outlet_name}</span> : null}
                  {h.cost_paise !== null && h.condition === "used" ? <span>Bought for {formatINR(h.cost_paise)}</span> : null}
                </div>
              </li>
            );
          })}
        </ul>
      ) : null}
    </section>
  );
}
