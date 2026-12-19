"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { Switch } from "@/components/ui/switch";
import { setMetalRateAction, setTradeToolsAction } from "@/lib/trade/actions";
import { TRADE_TOOLS, type TradeTool } from "@/lib/trade/tools";
import { useAction } from "@/lib/use-action";
import { MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { formatINR, rupeesToPaise } from "@/lib/money";

/** Owner: turn on the tools of this trade. Each switch saves at once (no Save button). */
export function ToolsSettings({ initial }: { initial: TradeTool[] }) {
  const [tools, setTools] = useState<TradeTool[]>(initial);
  const { run, pending } = useAction();
  const router = useRouter();

  function toggle(key: TradeTool, on: boolean) {
    const next = on ? [...tools, key] : tools.filter((t) => t !== key);
    const before = tools;
    setTools(next);
    run(() => setTradeToolsAction({ tools: next }), {
      success: on ? "Turned on" : "Turned off",
      onSuccess: () => router.refresh(),
      onError: () => setTools(before),
    });
  }

  return (
    <section aria-labelledby="trade-tools-title" className="rounded-xl border bg-card p-3 sm:p-4">
      <h2 id="trade-tools-title" className="text-base font-semibold">
        Tools for your trade
      </h2>
      <p className="text-sm text-muted-foreground">Turn on only what your shop uses. They show up on the billing screen and here.</p>
      <ul className="mt-3 divide-y">
        {TRADE_TOOLS.map((t) => (
          <li key={t.key}>
            <label className="flex cursor-pointer items-start gap-3 py-2.5">
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-medium">{t.label}</span>
                <span className="block text-xs text-muted-foreground">{t.hint}</span>
              </span>
              <Switch className="mt-1" checked={tools.includes(t.key)} disabled={pending} onCheckedChange={(on) => toggle(t.key, on)} aria-label={t.label} />
            </label>
          </li>
        ))}
      </ul>
    </section>
  );
}

const PURITIES: Array<{ metal: "gold" | "silver"; purity: string; label: string }> = [
  { metal: "gold", purity: "24K", label: "Gold 24K" },
  { metal: "gold", purity: "22K", label: "Gold 22K" },
  { metal: "gold", purity: "18K", label: "Gold 18K" },
  { metal: "silver", purity: "999", label: "Silver 999" },
];

/** Today's rate per gram, one field per purity: typing a new rate and pressing Enter saves it. */
export function MetalRatesCard({ rates, today, canEdit }: { rates: Array<{ metal: string; purity: string; rate_per_g_paise: number; rate_date: string }>; today: string; canEdit: boolean }) {
  const { run, pending } = useAction();
  const router = useRouter();
  const [values, setValues] = useState<Record<string, string>>({});

  return (
    <section aria-labelledby="gold-rate-title" className="rounded-xl border bg-card p-3 sm:p-4">
      <h2 id="gold-rate-title" className="text-base font-semibold">
        Today&apos;s rate per gram
      </h2>
      <div className="mt-3 grid gap-2 sm:grid-cols-2">
        {PURITIES.map((p) => {
          const key = `${p.metal}:${p.purity}`;
          const current = rates.find((r) => r.metal === p.metal && r.purity === p.purity);
          const stale = current && current.rate_date !== today;
          return (
            <form
              key={key}
              className="flex items-center gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                const paise = rupeesToPaise(values[key] ?? "");
                if (!paise) return;
                run(() => setMetalRateAction({ metal: p.metal, purity: p.purity, rate_per_g_paise: paise }), {
                  success: `${p.label} rate saved`,
                  onSuccess: () => {
                    setValues({ ...values, [key]: "" });
                    router.refresh();
                  },
                });
              }}
            >
              <span className="w-24 shrink-0 text-sm font-medium">{p.label}</span>
              <MoneyInput
                aria-label={`${p.label} rate per gram`}
                disabled={!canEdit || pending}
                placeholder={current ? String(current.rate_per_g_paise / 100) : "Rate ₹/g"}
                value={values[key] ?? ""}
                onChange={(e) => setValues({ ...values, [key]: e.target.value })}
                className="h-9 text-right"
              />
              {canEdit ? (
                <Button type="submit" size="sm" variant="outline" disabled={pending || !values[key]}>
                  Save
                </Button>
              ) : null}
              <span className={stale ? "w-28 text-xs text-amber-700" : "w-28 text-xs text-muted-foreground"}>
                {current ? (stale ? `${formatINR(current.rate_per_g_paise)} (old)` : formatINR(current.rate_per_g_paise)) : "Not set"}
              </span>
            </form>
          );
        })}
      </div>
    </section>
  );
}
