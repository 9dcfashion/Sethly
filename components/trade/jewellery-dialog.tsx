"use client";

import { useState } from "react";
import { MoneyInput } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import type { ManualItemInput } from "@/lib/pos/types";
import { newClientUuid } from "@/lib/pos/uuid";
import { JEWELLERY_GST_RATE, JEWELLERY_HSN, jewelleryPlan } from "@/lib/trade/money";
import { rateFor, type PosTrade } from "@/lib/trade/pos";
import { cn } from "@/lib/utils";

const PURITIES = ["24K", "22K", "18K", "14K"];

/**
 * POS: one gold piece priced from its weight and the day's rate. It goes on the bill as
 * separate lines (metal, making, stones, hallmarking: BIS wants them shown), all at 3 %
 * under HSN 7113 (making charges are part of the same supply).
 */
export function JewelleryDialog({
  open,
  onOpenChange,
  trade,
  onAdd,
  onClosed,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trade: PosTrade;
  /** Returns an error message, or null when the lines went on the bill. */
  onAdd: (items: ManualItemInput[]) => string | null;
  onClosed?: () => boolean | void;
}) {
  const [purity, setPurity] = useState("22K");
  const [description, setDescription] = useState("");
  const [huid, setHuid] = useState("");
  const [gross, setGross] = useState("");
  const [stones, setStones] = useState("");
  const [rate, setRate] = useState("");
  const [makingPercent, setMakingPercent] = useState("12");
  const [stoneCharge, setStoneCharge] = useState("");
  const [hallmark, setHallmark] = useState("45");
  const [error, setError] = useState<string | null>(null);

  const dayRate = rateFor(trade, "gold", purity);
  const ratePaise = rate.trim() ? rupeesToPaise(rate) : dayRate;

  let plan: ReturnType<typeof jewelleryPlan> | null = null;
  let planError: string | null = null;
  try {
    if (gross.trim())
      plan = jewelleryPlan({
        description,
        purity,
        huid,
        grossWeightG: gross,
        stoneWeightG: stones || "0",
        ratePerGPaise: ratePaise ?? 0,
        making: { kind: "percent", percent: makingPercent || "0" },
        stonesPaise: rupeesToPaise(stoneCharge || "0") ?? 0,
        hallmarkPaise: rupeesToPaise(hallmark || "0") ?? 0,
      });
  } catch (e) {
    planError = e instanceof Error ? e.message : "Check the piece";
  }

  function add() {
    if (!plan) return setError(planError ?? "Enter the gross weight");
    const stamp = newClientUuid();
    const problem = onAdd(
      plan.lines.map((l, i) => ({
        key: `manual-gold-${stamp}-${i}`,
        name: l.description,
        quantity: l.quantity,
        unitPricePaise: l.unitPricePaise,
        priceIncludesTax: false,
        gstRate: JEWELLERY_GST_RATE,
        hsnCode: JEWELLERY_HSN,
        unitCode: l.unitCode,
        allowDecimal: l.unitCode === "GMS",
      })),
    );
    if (problem) return setError(problem);
    setDescription("");
    setHuid("");
    setGross("");
    setStones("");
    setStoneCharge("");
    setError(null);
    onOpenChange(false);
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-lg"
        onCloseAutoFocus={(e) => {
          if (onClosed?.() !== false) e.preventDefault();
        }}
      >
        <DialogHeader>
          <DialogTitle>Gold piece</DialogTitle>
          <DialogDescription>Weight × today&apos;s rate, making and stones. GST 3 % on the whole piece.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            add();
          }}
        >
          <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Purity">
            {PURITIES.map((p) => (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={purity === p}
                onClick={() => {
                  setPurity(p);
                  setRate("");
                }}
                className={cn("h-10 rounded-full border px-4 text-sm font-medium", purity === p ? "border-navy bg-navy text-white" : "bg-card hover:bg-muted")}
              >
                {p}
                {rateFor(trade, "gold", p) ? <span className="ml-1 text-xs opacity-80">{formatINR(rateFor(trade, "gold", p))}/g</span> : null}
              </button>
            ))}
          </div>
          <div className="grid gap-2 sm:grid-cols-2">
            <div className="grid gap-1">
              <Label htmlFor="gold-desc">Piece</Label>
              <Input id="gold-desc" autoFocus placeholder="Necklace, ring, bangle…" maxLength={80} value={description} onChange={(e) => setDescription(e.target.value)} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="gold-huid">HUID</Label>
              <Input id="gold-huid" placeholder="6 characters" maxLength={6} className="font-mono uppercase" value={huid} onChange={(e) => setHuid(e.target.value)} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="gold-gross">Gross weight (g)</Label>
              <Input id="gold-gross" inputMode="decimal" placeholder="21.100" value={gross} onChange={(e) => setGross(e.target.value)} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="gold-stones">Stone weight (g)</Label>
              <Input id="gold-stones" inputMode="decimal" placeholder="0.850" value={stones} onChange={(e) => setStones(e.target.value)} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="gold-rate">Rate per gram ({purity})</Label>
              <MoneyInput id="gold-rate" placeholder={dayRate ? paiseToRupees(dayRate) : "Rate ₹/g"} value={rate} onChange={(e) => setRate(e.target.value)} className="text-right" />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="gold-making">Making charges (%)</Label>
              <Input id="gold-making" inputMode="decimal" value={makingPercent} onChange={(e) => setMakingPercent(e.target.value)} />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="gold-stone-charge">Stone charges ₹</Label>
              <MoneyInput id="gold-stone-charge" placeholder="0.00" value={stoneCharge} onChange={(e) => setStoneCharge(e.target.value)} className="text-right" />
            </div>
            <div className="grid gap-1">
              <Label htmlFor="gold-hallmark">Hallmarking ₹</Label>
              <MoneyInput id="gold-hallmark" value={hallmark} onChange={(e) => setHallmark(e.target.value)} className="text-right" />
            </div>
          </div>
          <div className="rounded-lg bg-muted/60 px-3 py-2 text-sm" aria-live="polite">
            {plan ? (
              <>
                <p>
                  Net {plan.netWeightG} g · gold {formatINR(plan.metalPaise)} · making {formatINR(plan.makingPaise)}
                </p>
                <p className="font-semibold">
                  Before GST {formatINR(plan.taxablePaise)} · with 3 % GST about {formatINR(Math.round(plan.taxablePaise * 1.03))}
                </p>
              </>
            ) : (
              <p className="text-muted-foreground">{gross.trim() ? planError : dayRate ? "Enter the weight." : `No ${purity} rate for today yet: type the rate, or set it in Serials & vouchers.`}</p>
            )}
          </div>
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={!plan}>
              Add to bill
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
