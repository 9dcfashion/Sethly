"use client";

import { useState } from "react";
import { ChevronDown, Minus, Plus, Trash2 } from "lucide-react";
import { useFormState, useWatch, type UseFormReturn } from "react-hook-form";
import { MoneyInput, NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { purchaseExpiryWarning } from "@/lib/batches/expiry";
import { istDateString } from "@/lib/dates";
import type { LineResult } from "@/lib/gst";
import { formatINR } from "@/lib/money";
import { canDecreaseQuantity, stepQuantity } from "@/lib/purchases/flow";
import { schemeCostPaise } from "@/lib/purchases/scheme";
import type { GstRateOption, UnitOption } from "@/lib/purchases/types";
import { cn } from "@/lib/utils";
import type { PurchaseBillData, PurchaseBillInput } from "@/lib/validation/purchases";

type BillForm = UseFormReturn<PurchaseBillInput, unknown, PurchaseBillData>;

const big = "h-12 text-base lg:h-10";

function FieldError({ message }: { message?: string }) {
  return message ? (
    <p className="mt-1 text-sm text-destructive" role="alert">
      {message}
    </p>
  ) : null;
}

/**
 * One line of the purchase bill as a card: name, quantity with − / +, rate,
 * and the amount. GST rate, HSN, discount, "rate includes GST", cess and unit
 * sit under "More" (opened automatically when one of them has a problem).
 */
export function ItemCard({
  form,
  index,
  fieldId,
  units,
  gstRates,
  result,
  lastRatePaise,
  tracksBatches = false,
  stockUnit,
  packs,
  showAllErrors = false,
  onRemove,
}: {
  form: BillForm;
  index: number;
  fieldId: string;
  units: UnitOption[];
  gstRates: GstRateOption[];
  result: LineResult | null;
  /** Last purchase rate before GST, when known and the user may see it. */
  lastRatePaise: number | null;
  /** The product asks for batch, expiry and MRP: those boxes show on the card itself. */
  tracksBatches?: boolean;
  /** The unit the product's stock is kept in, when known (picked in this session). */
  stockUnit?: string;
  /** The product's box / pack sizes: buying in one adds factor × quantity to stock. */
  packs?: Array<{ unit_code: string; factor: number }>;
  /** After a save or "Next" was tried: show every problem, even on fields not visited yet. */
  showAllErrors?: boolean;
  onRemove: () => void;
}) {
  // An "Other expense" line (rent, software, freight) opens with its GST rate showing: hidden, it stayed 0 % and the credit was lost (D30).
  const [moreOpen, setMoreOpen] = useState(() => !form.getValues(`lines.${index}.product_id`));
  const line = useWatch({ control: form.control, name: `lines.${index}` });
  // Subscribe here: the parent passes the same `form` object every render, so it would not re-render this card on errors.
  const { errors, touchedFields } = useFormState({ control: form.control, name: `lines.${index}` });
  // react-hook-form updates nested error objects in place, so read plain strings (safe with the React Compiler's memoisation).
  const e = errors.lines?.[index];
  // Adding a line re-validates the whole list: a field shows its problem only once it was left, or a save was tried.
  const t = touchedFields.lines?.[index];
  const shown = (message: string | undefined, touched: boolean | undefined) => (showAllErrors || touched ? message : undefined);
  const err = {
    description: shown(e?.description?.message, t?.description),
    quantity: shown(e?.quantity?.message, t?.quantity),
    rate: shown(e?.rate?.message, t?.rate),
    discount: shown(e?.discount?.message, t?.discount),
    gst: shown(e?.gst_rate?.message, t?.gst_rate),
    cess: shown(e?.cess_rate?.message, t?.cess_rate),
    hsn: shown(e?.hsn_code?.message, t?.hsn_code),
    unit: shown(e?.unit_code?.message, t?.unit_code),
    free: shown(e?.free_quantity?.message, t?.free_quantity),
    short: shown(e?.short_quantity?.message, t?.short_quantity),
    batch: shown(e?.batch_no?.message, t?.batch_no),
    expiry: shown(e?.expiry_date?.message, t?.expiry_date),
    mrp: shown(e?.mrp?.message, t?.mrp),
    factor: shown(e?.unit_factor?.message, t?.unit_factor),
  };
  const hasError = Object.values(err).some(Boolean);
  const p = `line-${fieldId}`;
  const isExpense = !line?.product_id;
  const name = String(line?.description ?? "").trim() || (isExpense ? "Other expense" : "Item");
  const unit = String(line?.unit_code ?? "");
  const rateNow = String(line?.gst_rate ?? "");
  const rateListed = gstRates.some((r) => String(r.rate) === rateNow);
  const unitListed = units.some((u) => u.code === unit);
  const includesTax = !!line?.price_includes_tax;
  const batchHasError = !!(err.batch || err.expiry || err.mrp);
  const moreHasError = !!(
    err.gst || err.hsn || err.discount || err.cess || err.unit || err.free || err.short || (!isExpense && err.description) || (!tracksBatches && batchHasError)
  );
  const open = moreOpen || moreHasError;
  const discount = String(line?.discount ?? "").trim();
  const cess = Number(line?.cess_rate ?? 0);
  const free = Number(String(line?.free_quantity ?? "").trim() || 0);
  const short = Number(String(line?.short_quantity ?? "").trim() || 0);
  const noCredit = line?.itc_eligible === false;
  const batchNo = String(line?.batch_no ?? "").trim();
  const expiry = String(line?.expiry_date ?? "").trim();
  // Chemists refuse batches with under 6 months left; an expired one must never go into stock unnoticed.
  const expiryWarning = isExpense ? null : purchaseExpiryWarning(expiry, istDateString());
  // Buy by the box (D08): a line in a pack unit adds quantity × pieces per pack ("6 BOX × 12 = 72 PCS").
  const otherUnit = !isExpense && !!stockUnit && !!unit && unit !== stockUnit;
  const pack = otherUnit ? packs?.find((x) => x.unit_code === unit) : undefined;
  const typedFactor = Number(String(line?.unit_factor ?? "").trim() || 0);
  const factor = pack?.factor ?? (typedFactor > 0 ? typedFactor : null);
  const qtyNow = Number(String(line?.quantity ?? "").trim() || 0);
  const piecesIn = factor && qtyNow > 0 ? Math.round((qtyNow - short + free) * factor * 1000) / 1000 : null;
  const costPerPiece = factor && result && piecesIn && piecesIn > 0 && !free && !short ? Math.round(result.taxablePaise / piecesIn) : null;
  // What one unit really costs once free goods and the short supply are counted.
  const costAfterScheme =
    result && !isExpense && (free > 0 || short > 0)
      ? schemeCostPaise({ taxablePaise: result.taxablePaise, billed: String(line?.quantity ?? "0"), short: short || 0, free: free || 0 })
      : null;
  const extras = [
    free > 0 ? `+${free} free` : null,
    short > 0 ? `${short} short` : null,
    noCredit ? "No GST credit" : null,
    batchNo && !tracksBatches ? `Batch ${batchNo}` : null,
    expiry && !tracksBatches ? `Exp ${expiry}` : null,
    expiryWarning ? (expiryWarning.startsWith("Already") ? "Expired batch" : "Short expiry") : null,
    otherUnit ? (factor ? `${unit} of ${factor} ${stockUnit}` : `Unit ${unit}: how many ${stockUnit} in one?`) : null,
  ].filter(Boolean);

  const batchFields = (
    <>
      <div>
        <Label htmlFor={`${p}-batch`} className="text-sm">
          Batch no.
        </Label>
        <Input
          id={`${p}-batch`}
          autoComplete="off"
          maxLength={40}
          className={cn("mt-1", big)}
          aria-invalid={!!err.batch || undefined}
          {...form.register(`lines.${index}.batch_no`)}
        />
        <FieldError message={err.batch} />
      </div>
      <div>
        <Label htmlFor={`${p}-exp`} className="text-sm">
          Expiry
        </Label>
        <Input id={`${p}-exp`} type="date" className={cn("mt-1", big)} aria-invalid={!!err.expiry || undefined} {...form.register(`lines.${index}.expiry_date`)} />
        {err.expiry ? (
          <FieldError message={err.expiry} />
        ) : expiryWarning ? (
          <p className="mt-1 text-sm font-medium text-[#b85f00]" role="status">
            {expiryWarning}
          </p>
        ) : null}
      </div>
      <div>
        <Label htmlFor={`${p}-mrp`} className="text-sm">
          MRP on pack
        </Label>
        <div className="mt-1">
          <MoneyInput id={`${p}-mrp`} placeholder="0.00" className={big} aria-invalid={!!err.mrp || undefined} {...form.register(`lines.${index}.mrp`)} />
        </div>
        <FieldError message={err.mrp} />
      </div>
    </>
  );

  function setQty(next: string) {
    form.setValue(`lines.${index}.quantity`, next, { shouldDirty: true, shouldValidate: !!err.quantity });
  }

  return (
    <li className={cn("rounded-xl border bg-card p-3 shadow-xs", hasError && "border-destructive/50")} data-line-index={index}>
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          {isExpense ? (
            <>
              <Label htmlFor={`${p}-desc`} className="text-sm text-muted-foreground">
                Other expense (no stock)
              </Label>
              <Input
                id={`${p}-desc`}
                placeholder="What is it? For example: Freight"
                autoComplete="off"
                className={cn("mt-1", big)}
                aria-invalid={!!err.description || undefined}
                {...form.register(`lines.${index}.description`)}
              />
              <FieldError message={err.description} />
            </>
          ) : (
            <>
              <p className="line-clamp-2 text-base font-semibold">{name}</p>
              <p className="text-sm text-muted-foreground">
                GST {rateNow || "0"}%{cess > 0 ? ` + cess ${cess}%` : ""}
                {line?.hsn_code ? ` · HSN ${line.hsn_code}` : ""}
                {discount ? ` · Discount ₹${discount}` : ""}
              </p>
              {extras.length > 0 ? <p className="text-sm font-medium text-[#b85f00]">{extras.join(" · ")}</p> : null}
            </>
          )}
        </div>
        <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 text-muted-foreground hover:text-destructive" aria-label={`Remove ${name}`} onClick={onRemove}>
          <Trash2 className="size-5" aria-hidden />
        </Button>
      </div>

      <div className="mt-3 grid gap-3 sm:grid-cols-2">
        <div>
          <Label htmlFor={`${p}-qty`} className="text-sm">
            Qty{unit ? ` (${unit})` : ""}
          </Label>
          <div className="mt-1 flex items-center gap-2">
            <Button
              type="button"
              variant="outline"
              className="size-12 shrink-0 lg:size-10"
              aria-label={`One less ${name}`}
              disabled={!canDecreaseQuantity(line?.quantity)}
              onClick={() => setQty(stepQuantity(line?.quantity, -1))}
            >
              <Minus className="size-5" aria-hidden />
            </Button>
            <Input
              id={`${p}-qty`}
              inputMode="decimal"
              autoComplete="off"
              enterKeyHint="next"
              className={cn("tabular min-w-0 flex-1 text-center text-lg font-semibold", big)}
              aria-invalid={!!err.quantity || undefined}
              onFocus={(ev) => ev.currentTarget.select()}
              onKeyDown={(ev) => {
                if (ev.key === "Enter") {
                  ev.preventDefault();
                  form.setFocus(`lines.${index}.rate`, { shouldSelect: true });
                }
              }}
              {...form.register(`lines.${index}.quantity`)}
            />
            <Button
              type="button"
              variant="outline"
              className="size-12 shrink-0 lg:size-10"
              aria-label={`One more ${name}`}
              onClick={() => setQty(stepQuantity(line?.quantity, 1))}
            >
              <Plus className="size-5" aria-hidden />
            </Button>
          </div>
          {!isExpense && stockUnit && packs?.length ? (
            <div className="mt-2 flex flex-wrap gap-2" role="group" aria-label="Bought in">
              {[{ unit_code: stockUnit, factor: 1 }, ...packs].map((u) => (
                <button
                  key={u.unit_code}
                  type="button"
                  aria-pressed={unit === u.unit_code}
                  className={cn(
                    "min-h-10 rounded-full border px-3 text-sm font-medium",
                    unit === u.unit_code ? "border-primary bg-primary text-primary-foreground" : "bg-background",
                  )}
                  onClick={() => form.setValue(`lines.${index}.unit_code`, u.unit_code, { shouldDirty: true })}
                >
                  {u.factor === 1 ? `In ${u.unit_code}` : `In ${u.unit_code} of ${u.factor}`}
                </button>
              ))}
            </div>
          ) : null}
          {err.quantity ? (
            <FieldError message={err.quantity} />
          ) : otherUnit && factor ? (
            <p className="mt-1 text-sm font-medium text-[#0b6b3a]" role="status">
              {piecesIn !== null ? `${piecesIn} ${stockUnit} go into stock` : `1 ${unit} = ${factor} ${stockUnit}`}
              {costPerPiece !== null ? ` · ${formatINR(costPerPiece)} per ${stockUnit}` : ""}
            </p>
          ) : otherUnit ? (
            <div className="mt-2">
              <Label htmlFor={`${p}-factor`} className="text-sm font-medium text-[#b85f00]">
                1 {unit} holds how many {stockUnit}?
              </Label>
              <Input
                id={`${p}-factor`}
                inputMode="decimal"
                autoComplete="off"
                placeholder="12"
                className={cn("mt-1 tabular", big)}
                aria-invalid={!!err.factor || undefined}
                {...form.register(`lines.${index}.unit_factor`)}
              />
              <FieldError message={err.factor} />
            </div>
          ) : null}
        </div>
        <div>
          <Label htmlFor={`${p}-rate`} className="text-sm">
            Rate per {unit || "unit"} <span className="font-normal text-muted-foreground">({includesTax ? "with GST" : "before GST"})</span>
          </Label>
          <div className="mt-1">
            <MoneyInput
              id={`${p}-rate`}
              enterKeyHint="done"
              className={cn("text-lg font-semibold", big)}
              aria-invalid={!!err.rate || undefined}
              onFocus={(ev) => ev.currentTarget.select()}
              onKeyDown={(ev) => {
                if (ev.key === "Enter") {
                  ev.preventDefault();
                  // Straight on to the next item.
                  document.querySelector<HTMLInputElement>("[data-item-search]")?.focus();
                }
              }}
              {...form.register(`lines.${index}.rate`)}
            />
          </div>
          {err.rate ? (
            <FieldError message={err.rate} />
          ) : lastRatePaise !== null ? (
            <p className="mt-1 text-sm text-muted-foreground">Last time {formatINR(lastRatePaise)} before GST</p>
          ) : null}
        </div>
      </div>

      {tracksBatches && !isExpense ? (
        <div className="mt-3 grid grid-cols-2 gap-3 sm:grid-cols-3">
          {batchFields}
        </div>
      ) : null}

      <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
        <Button
          type="button"
          variant="ghost"
          className="h-11 px-2 text-sm text-muted-foreground"
          aria-expanded={open}
          aria-controls={`${p}-more`}
          onClick={() => setMoreOpen(!open)}
        >
          <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} aria-hidden />
          {isExpense ? "More: GST, HSN, discount" : "More: free qty, short, GST, discount"}
        </Button>
        <p className="tabular text-right">
          {result ? (
            <>
              <span className="block text-lg font-semibold">{formatINR(result.totalPaise)}</span>
              <span className="block text-xs text-muted-foreground">
                {formatINR(result.taxablePaise)} + GST {formatINR(result.totalPaise - result.taxablePaise)}
              </span>
              {costAfterScheme !== null ? (
                <span className="block text-xs font-medium text-emerald-700">
                  {formatINR(costAfterScheme)} per {unit || "unit"} after {free > 0 ? "free goods" : "the shortage"}
                </span>
              ) : null}
            </>
          ) : (
            <span className="text-sm text-muted-foreground">Fill qty and rate</span>
          )}
        </p>
      </div>

      <div id={`${p}-more`} hidden={!open} className="mt-2 grid gap-3 border-t pt-3 sm:grid-cols-2">
        {!isExpense ? (
          <>
            <div>
              <Label htmlFor={`${p}-free`} className="text-sm">
                Free qty <span className="font-normal text-muted-foreground">(scheme, e.g. 10 + 1)</span>
              </Label>
              <Input
                id={`${p}-free`}
                inputMode="decimal"
                autoComplete="off"
                placeholder="0"
                className={cn("tabular mt-1", big)}
                aria-invalid={!!err.free || undefined}
                {...form.register(`lines.${index}.free_quantity`)}
              />
              {err.free ? <FieldError message={err.free} /> : <p className="mt-1 text-xs text-muted-foreground">Goes into stock at no cost.</p>}
            </div>
            <div>
              <Label htmlFor={`${p}-short`} className="text-sm">
                Short <span className="font-normal text-muted-foreground">(billed, not received)</span>
              </Label>
              <Input
                id={`${p}-short`}
                inputMode="decimal"
                autoComplete="off"
                placeholder="0"
                className={cn("tabular mt-1", big)}
                aria-invalid={!!err.short || undefined}
                {...form.register(`lines.${index}.short_quantity`)}
              />
              {err.short ? <FieldError message={err.short} /> : <p className="mt-1 text-xs text-muted-foreground">Claimed back from the supplier.</p>}
            </div>
          </>
        ) : null}
        <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-lg border bg-card px-3 py-2 text-base sm:col-span-2">
          <input type="checkbox" className="size-5 shrink-0 accent-[var(--primary)]" {...form.register(`lines.${index}.price_includes_tax`)} />
          <span>
            Rate includes GST
            <span className="block text-sm text-muted-foreground">Tick this if the rate on the paper already has GST in it.</span>
          </span>
        </label>
        <div>
          <Label htmlFor={`${p}-gst`} className="text-sm">
            GST rate
          </Label>
          <NativeSelect id={`${p}-gst`} className={cn("mt-1", big)} aria-invalid={!!err.gst || undefined} {...form.register(`lines.${index}.gst_rate`)}>
            {rateListed || !rateNow ? null : <option value={rateNow}>{rateNow}%</option>}
            {gstRates.map((r) => (
              <option key={r.rate} value={String(r.rate)}>
                {r.label}
              </option>
            ))}
          </NativeSelect>
          <FieldError message={err.gst} />
        </div>
        <div>
          <Label htmlFor={`${p}-disc`} className="text-sm">
            Discount on this line (₹)
          </Label>
          <div className="mt-1">
            <MoneyInput id={`${p}-disc`} placeholder="0.00" className={big} aria-invalid={!!err.discount || undefined} {...form.register(`lines.${index}.discount`)} />
          </div>
          <FieldError message={err.discount} />
        </div>
        <div>
          <Label htmlFor={`${p}-hsn`} className="text-sm">
            HSN code
          </Label>
          <Input
            id={`${p}-hsn`}
            inputMode="numeric"
            maxLength={8}
            autoComplete="off"
            className={cn("tabular mt-1", big)}
            aria-invalid={!!err.hsn || undefined}
            {...form.register(`lines.${index}.hsn_code`)}
          />
          <FieldError message={err.hsn} />
        </div>
        <div>
          <Label htmlFor={`${p}-cess`} className="text-sm">
            Cess %
          </Label>
          <Input
            id={`${p}-cess`}
            inputMode="decimal"
            autoComplete="off"
            className={cn("tabular mt-1", big)}
            aria-invalid={!!err.cess || undefined}
            {...form.register(`lines.${index}.cess_rate`)}
          />
          <FieldError message={err.cess} />
        </div>
        <div>
          <Label htmlFor={`${p}-unit`} className="text-sm">
            Unit
          </Label>
          <NativeSelect id={`${p}-unit`} className={cn("mt-1", big)} aria-invalid={!!err.unit || undefined} {...form.register(`lines.${index}.unit_code`)}>
            {unitListed || !unit ? null : <option value={unit}>{unit}</option>}
            {units.map((u) => (
              <option key={u.code} value={u.code}>
                {u.name} ({u.code})
              </option>
            ))}
          </NativeSelect>
          <FieldError message={err.unit} />
        </div>
        <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-lg border bg-card px-3 py-2 text-base sm:col-span-2">
          <input type="checkbox" className="size-5 shrink-0 accent-[var(--primary)]" {...form.register(`lines.${index}.itc_eligible`)} />
          <span>
            GST credit (ITC) can be claimed
            <span className="block text-sm text-muted-foreground">Untick for blocked credit: food, staff welfare, personal use.</span>
          </span>
        </label>
        {!isExpense && !tracksBatches ? batchFields : null}
        {!isExpense ? (
          <div>
            <Label htmlFor={`${p}-desc`} className="text-sm">
              Name on this bill
            </Label>
            <Input
              id={`${p}-desc`}
              autoComplete="off"
              className={cn("mt-1", big)}
              aria-invalid={!!err.description || undefined}
              {...form.register(`lines.${index}.description`)}
            />
            <FieldError message={err.description} />
          </div>
        ) : null}
      </div>
    </li>
  );
}
