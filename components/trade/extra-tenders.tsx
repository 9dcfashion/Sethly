"use client";

import { useState, useTransition } from "react";
import { Banknote, CreditCard, Gem, Gift, Loader2, Repeat2, X } from "lucide-react";
import { MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import type { PaymentEntry } from "@/lib/pos/types";
import { checkVoucherAction, type VoucherCheck } from "@/lib/trade/actions";
import { formatVoucherCode, oldGoldValue, voucherUse } from "@/lib/trade/money";
import { rateFor, type PosTrade } from "@/lib/trade/pos";
import type { TradeMode } from "@/lib/trade/sale-schema";
import { hasTool } from "@/lib/trade/tools";
import { cn } from "@/lib/utils";

type Kind = "exchange" | "old_gold" | "finance" | "bank_offer" | "voucher";

interface Draft {
  id: number;
  kind: Kind;
  amount: string;
  description: string;
  serial: string;
  idProof: string;
  partner: string;
  reference: string;
  code: string;
  voucher: VoucherCheck | null;
  weight: string;
  purity: string;
  hsn: string;
}

const MODE_OF: Record<Kind, TradeMode> = { exchange: "exchange", old_gold: "exchange", finance: "finance", bank_offer: "bank_offer", voucher: "voucher" };

const LABEL: Record<Kind, string> = {
  exchange: "Old item in exchange",
  old_gold: "Old gold",
  finance: "Finance (EMI)",
  bank_offer: "Bank offer",
  voucher: "Gift voucher",
};

const ICON = { exchange: Repeat2, old_gold: Gem, finance: Banknote, bank_offer: CreditCard, voucher: Gift } as const;

function entryOf(d: Draft, partners: PosTrade["partners"]): { entry: PaymentEntry; problem: string | null } {
  const amountPaise = rupeesToPaise(d.amount.trim() || "0") ?? 0;
  const label = LABEL[d.kind];
  let problem: string | null = amountPaise > 0 ? null : `${label}: enter the amount`;
  const base = { mode: MODE_OF[d.kind], amountPaise } as const;
  switch (d.kind) {
    case "exchange":
      if (!d.description.trim()) problem ??= "Old item: say what it is (e.g. Old 32\" TV, Samsung)";
      if (d.hsn.trim() && !/^(\d{4}|\d{6}|\d{8})$/.test(d.hsn.trim())) problem ??= "Old item: the HSN code has 4, 6 or 8 digits";
      return {
        problem,
        entry: {
          ...base,
          reference: `Old: ${d.description.trim()}`.slice(0, 100),
          details: {
            kind: "item",
            description: d.description.trim(),
            serial: d.serial.trim() || null,
            seller_id_proof: d.idProof.trim() || null,
            // Printed on the margin-scheme bill when the piece is sold again (GSTR-1 HSN summary needs it).
            hsn_code: /^(\d{4}|\d{6}|\d{8})$/.test(d.hsn.trim()) ? d.hsn.trim() : null,
          },
        },
      };
    case "old_gold":
      if (!(Number(d.weight) > 0) || !(Number(d.purity) > 0) || Number(d.purity) > 100) problem ??= "Old gold: enter its weight and purity";
      return {
        problem,
        entry: {
          ...base,
          reference: `Old gold ${d.weight} g at ${d.purity}%`.slice(0, 100),
          details: { kind: "old_gold", description: `Old gold ${d.weight} g, ${d.purity}% pure`, weight_g: Number(d.weight) || null, purity_percent: Number(d.purity) || null, seller_id_proof: d.idProof.trim() || null },
        },
      };
    case "finance":
    case "bank_offer": {
      const name = d.partner.trim();
      if (name.length < 2) problem ??= d.kind === "finance" ? "Finance: pick the finance company" : "Bank offer: pick the bank";
      const known = partners.find((p) => p.name.toLowerCase() === name.toLowerCase() && p.kind === (d.kind === "finance" ? "finance" : "bank"));
      return {
        problem,
        entry: {
          ...base,
          reference: [name, d.reference.trim()].filter(Boolean).join(" · ").slice(0, 100),
          details: { partner_id: known?.id ?? null, partner_name: name, reference: d.reference.trim() || null },
        },
      };
    }
    case "voucher":
      if (!d.voucher?.usable) problem ??= "Gift voucher: check the code first";
      else if (amountPaise > d.voucher.balancePaise) problem ??= `Gift voucher: only ${formatINR(d.voucher.balancePaise)} is left on it`;
      return { problem, entry: { ...base, reference: formatVoucherCode(d.voucher?.code ?? d.code) } };
  }
}

/**
 * Extra ways to pay for specialist trades, inside the POS payment dialog. None of them
 * lowers the GST on the bill: they are payments (an old item, a finance company, a bank,
 * a voucher), not discounts.
 */
export function ExtraTenders({
  trade,
  defaultHsn = null,
  remainingPaise,
  onChange,
}: {
  trade: PosTrade;
  /** HSN of the bill's main item, offered for an old item taken in exchange. */
  defaultHsn?: string | null;
  /** What the bill still needs, counting the cash that was filled in for the cashier as free. */
  remainingPaise: number;
  onChange: (entries: PaymentEntry[], problem: string | null) => void;
}) {
  const [drafts, setDrafts] = useState<Draft[]>([]);
  const [nextId, setNextId] = useState(1);
  const [checking, startCheck] = useTransition();
  const tools = trade.tools;
  const kinds: Kind[] = [
    ...(hasTool(tools, "exchange") ? (["exchange"] as const) : []),
    ...(hasTool(tools, "jewellery") ? (["old_gold"] as const) : []),
    ...(hasTool(tools, "finance") ? (["finance", "bank_offer"] as const) : []),
    ...(hasTool(tools, "vouchers") ? (["voucher"] as const) : []),
  ];
  if (kinds.length === 0) return null;
  const gold24 = rateFor(trade, "gold", "24K");

  function publish(next: Draft[]) {
    setDrafts(next);
    const built = next.map((d) => entryOf(d, trade.partners));
    onChange(
      built.map((b) => b.entry),
      built.find((b) => b.problem)?.problem ?? null,
    );
  }

  function add(kind: Kind) {
    const amount = kind === "voucher" || kind === "exchange" || kind === "old_gold" ? "" : remainingPaise > 0 ? paiseToRupees(remainingPaise) : "";
    publish([...drafts, { id: nextId, kind, amount, description: "", serial: "", idProof: "", partner: "", reference: "", code: "", voucher: null, weight: "", purity: "", hsn: kind === "exchange" ? (defaultHsn ?? "") : "" }]);
    setNextId(nextId + 1);
  }

  function patch(id: number, p: Partial<Draft>) {
    publish(drafts.map((d) => (d.id === id ? { ...d, ...p } : d)));
  }

  function checkVoucher(d: Draft) {
    startCheck(async () => {
      const r = await checkVoucherAction({ code: d.code });
      if (!r.ok) return patch(d.id, { voucher: { code: d.code, balancePaise: 0, valuePaise: 0, expiresOn: null, usable: false, message: r.error } });
      const use = voucherUse(r.data.balancePaise, remainingPaise + (rupeesToPaise(d.amount || "0") ?? 0));
      patch(d.id, { voucher: r.data, amount: r.data.usable && use > 0 ? paiseToRupees(use) : d.amount });
    });
  }

  const partnersOf = (kind: Kind) => trade.partners.filter((p) => p.kind === (kind === "finance" ? "finance" : "bank"));

  return (
    <div className="grid gap-2">
      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="More ways to pay">
        <span className="text-xs font-medium text-muted-foreground">Also paid by</span>
        {kinds.map((k) => {
          const Icon = ICON[k];
          return (
            <Button key={k} type="button" variant="outline" size="sm" onClick={() => add(k)}>
              <Icon aria-hidden /> {LABEL[k]}
            </Button>
          );
        })}
      </div>

      {drafts.map((d) => {
        const Icon = ICON[d.kind];
        const listId = `trade-partners-${d.id}`;
        return (
          <div key={d.id} className="grid gap-2 rounded-lg border bg-card p-2.5">
            <div className="flex items-center gap-2">
              <Icon className="size-4 text-muted-foreground" aria-hidden />
              <p className="flex-1 text-sm font-medium">{LABEL[d.kind]}</p>
              <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${LABEL[d.kind]}`} onClick={() => publish(drafts.filter((x) => x.id !== d.id))}>
                <X aria-hidden />
              </Button>
            </div>

            {d.kind === "exchange" ? (
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_9rem]">
                <Input autoFocus aria-label="Old item" placeholder={'What is it? e.g. Old 32" TV, Samsung'} maxLength={200} value={d.description} onChange={(e) => patch(d.id, { description: e.target.value })} />
                <MoneyInput aria-label="Agreed value" placeholder="Value ₹" value={d.amount} onChange={(e) => patch(d.id, { amount: e.target.value })} className="text-right" />
                <Input aria-label="IMEI or serial of the old item (optional)" placeholder="IMEI / serial (optional)" maxLength={60} value={d.serial} onChange={(e) => patch(d.id, { serial: e.target.value })} className="font-mono" />
                <Input aria-label="Seller's ID (optional)" placeholder="Customer ID, e.g. Aadhaar last 4" maxLength={100} value={d.idProof} onChange={(e) => patch(d.id, { idProof: e.target.value })} />
                <Input
                  aria-label="HSN code of the old item"
                  title="Printed when you sell it again under the margin scheme"
                  placeholder="HSN, e.g. 8528"
                  inputMode="numeric"
                  maxLength={8}
                  value={d.hsn}
                  onChange={(e) => patch(d.id, { hsn: e.target.value.replace(/\D/g, "") })}
                  className="font-mono sm:col-span-2 sm:max-w-40"
                />
              </div>
            ) : null}

            {d.kind === "old_gold" ? (
              <div className="grid gap-2 sm:grid-cols-3">
                <Input autoFocus inputMode="decimal" aria-label="Weight in grams" placeholder="Weight g" value={d.weight} onChange={(e) => patch(d.id, { weight: e.target.value })} />
                <Input inputMode="decimal" aria-label="Purity in percent" placeholder="Purity % (test)" value={d.purity} onChange={(e) => patch(d.id, { purity: e.target.value })} />
                <MoneyInput aria-label="Agreed value" placeholder="Value ₹" value={d.amount} onChange={(e) => patch(d.id, { amount: e.target.value })} className="text-right" />
                {(() => {
                  try {
                    const v = oldGoldValue(d.weight, d.purity, gold24 ?? 0);
                    return (
                      <p className="text-xs text-muted-foreground sm:col-span-3">
                        Fine gold {v.fineWeightG} g{gold24 ? ` × 24K ${formatINR(gold24)}/g = ${formatINR(v.valuePaise)}` : ""}.{" "}
                        {gold24 ? (
                          <button type="button" className="font-medium text-navy underline" onClick={() => patch(d.id, { amount: paiseToRupees(v.valuePaise) })}>
                            Use this value
                          </button>
                        ) : (
                          "Set today's 24K rate to see the value."
                        )}
                      </p>
                    );
                  } catch {
                    return null;
                  }
                })()}
              </div>
            ) : null}

            {d.kind === "finance" || d.kind === "bank_offer" ? (
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_9rem]">
                <Input
                  autoFocus
                  list={listId}
                  aria-label={d.kind === "finance" ? "Finance company" : "Bank"}
                  placeholder={d.kind === "finance" ? "Finance company" : "Bank"}
                  maxLength={80}
                  value={d.partner}
                  onChange={(e) => patch(d.id, { partner: e.target.value })}
                />
                <datalist id={listId}>
                  {partnersOf(d.kind).map((p) => (
                    <option key={p.id} value={p.name} />
                  ))}
                </datalist>
                <Input
                  aria-label={d.kind === "finance" ? "Loan or approval number" : "Offer reference (optional)"}
                  placeholder={d.kind === "finance" ? "Loan / approval no." : "Offer ref (optional)"}
                  maxLength={100}
                  value={d.reference}
                  onChange={(e) => patch(d.id, { reference: e.target.value })}
                />
                <MoneyInput aria-label="Amount" placeholder="₹" value={d.amount} onChange={(e) => patch(d.id, { amount: e.target.value })} className="text-right" />
                <p className="text-xs text-muted-foreground sm:col-span-3">
                  {d.kind === "finance"
                    ? "The finance company owes you this until it pays. What the customer pays now (cash, UPI, card above) is the down payment."
                    : "Paid by the bank, so GST stays on the full price. If the shop gives the discount itself, use Discount on the bill instead."}
                </p>
              </div>
            ) : null}

            {d.kind === "voucher" ? (
              <div className="grid gap-2 sm:grid-cols-[minmax(0,1fr)_auto_9rem]">
                <Input
                  autoFocus
                  aria-label="Voucher code"
                  placeholder="Scan or type the code"
                  className="font-mono uppercase"
                  value={d.code}
                  onChange={(e) => patch(d.id, { code: e.target.value, voucher: null })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      checkVoucher(d);
                    }
                  }}
                />
                <Button type="button" variant="outline" disabled={checking || d.code.trim().length < 4} onClick={() => checkVoucher(d)}>
                  {checking ? <Loader2 className="animate-spin" aria-hidden /> : null} Check
                </Button>
                <MoneyInput aria-label="Amount to use" placeholder="₹" value={d.amount} onChange={(e) => patch(d.id, { amount: e.target.value })} className="text-right" />
                {d.voucher ? (
                  <p className={cn("text-xs sm:col-span-3", d.voucher.usable ? "text-emerald-700" : "text-destructive")} role="status">
                    {d.voucher.usable
                      ? `${formatINR(d.voucher.balancePaise)} left on it${d.voucher.expiresOn ? `, good till ${d.voucher.expiresOn}` : ""}. What is not used stays on the voucher.`
                      : d.voucher.message}
                  </p>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}
