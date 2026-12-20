"use client";

import { useEffect, useRef, useState } from "react";
import { ArrowDownUp, ArrowRight, Loader2, PackageSearch, Search, Trash2, X } from "lucide-react";
import { toast } from "sonner";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { newClientUuid } from "@/lib/pos/uuid";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { dispatchTransferAction, searchTransferProductsAction, sendTransferInvoiceAction, transferStockAction } from "@/lib/transfers/actions";
import { checkLine, itemsLabel, qtyWithUnit, stockAfter } from "@/lib/transfers/format";
import { consignmentValuePaise, EWAY_LIMIT_PAISE, transferDocKind, transferPricePaise } from "@/lib/transfers/pricing";
import { dispatchTransferSchema, TRANSFER_MAX_LINES } from "@/lib/transfers/schema";
import type { TransferDraftLine, TransferProductOption } from "@/lib/transfers/types";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

interface OutletOption {
  id: string;
  name: string;
  /** The GSTIN the outlet bills under (its own, else the business's). */
  gstin?: string | null;
}

interface Line {
  id: string;
  name: string;
  sku: string | null;
  unit_code: string;
  quantity: string;
  /** Tax-invoice transfer: price per unit before GST, typed in rupees (prefilled cost + markup). */
  rate: string;
  gst_rate: number;
}

/** The transfer price box: cost + markup, in rupees ("" when the cost is unknown). */
function priceText(costPaise: number | null | undefined, markupPercent: number): string {
  const p = transferPricePaise(costPaise, markupPercent);
  return p === null ? "" : paiseToRupees(p);
}

function daysBefore(day: string, days: number): string {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

/** Stock is remembered per "outlet:product", so a slow reply is never shown against the wrong outlet. */
const stockKey = (outletId: string, productId: string) => `${outletId}:${productId}`;

/**
 * Move stock between two outlets: pick where it leaves and where it goes, add
 * stock-tracked products (with the stock at the source), quantities and a note.
 * Posting is never optimistic: the page moves on only after the server confirms.
 */
export function TransferForm({
  outlets,
  defaultFromId,
  defaultToId,
  initialLines,
  allowNegative,
  markupPercent = 10,
  today,
}: {
  /** Active outlets the user can work with (at least two). */
  outlets: OutletOption[];
  defaultFromId: string;
  defaultToId: string;
  /** Lines to start with (sending a past transfer again). Their stock is at `defaultFromId`. */
  initialLines: TransferDraftLine[];
  /** businesses.allow_negative_stock: when false the database refuses more than the source has. */
  allowNegative: boolean;
  /** Default transfer price = cost + this % (stock settings). */
  markupPercent?: number;
  /** Today (IST), YYYY-MM-DD: a challan may be dated up to 7 days back. */
  today: string;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [fromId, setFromId] = useState(defaultFromId);
  const [toId, setToId] = useState(defaultToId);
  const [lines, setLines] = useState<Line[]>(() =>
    initialLines.map((l) => ({
      id: l.product.id,
      name: l.product.name,
      sku: l.product.sku,
      unit_code: l.product.unit_code,
      quantity: l.quantity,
      rate: priceText(l.product.cost_paise, markupPercent),
      gst_rate: l.product.gst_rate ?? 0,
    })),
  );
  const [stock, setStock] = useState<Record<string, string>>(() =>
    Object.fromEntries(initialLines.map((l) => [stockKey(defaultFromId, l.product.id), l.product.stock])),
  );
  const [note, setNote] = useState("");
  const [vehicle, setVehicle] = useState("");
  const [sentOn, setSentOn] = useState(today);
  const [receivedNow, setReceivedNow] = useState(false);
  // One request id per transfer, made on the first tap of "Move stock": a double
  // tap or a retry after a lost reply returns the transfer already made. It lives
  // in a ref (not a server prop) because browser Back re-shows this page from the
  // router cache, and an id that was already used would silently return the old
  // transfer instead of making a new one.
  const requestId = useRef<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [focusId, setFocusId] = useState<string | null>(null);

  const nameOf = (id: string) => outlets.find((o) => o.id === id)?.name ?? "the outlet";
  const fromName = nameOf(fromId);
  const toName = nameOf(toId);
  // Two GSTINs are two "distinct persons": the goods are a taxable supply even with no payment.
  const fromGstin = outlets.find((o) => o.id === fromId)?.gstin ?? null;
  const toGstin = outlets.find((o) => o.id === toId)?.gstin ?? null;
  const otherGstin = transferDocKind(fromGstin, toGstin) === "tax_invoice";
  const taxKind = fromGstin && toGstin && fromGstin.slice(0, 2) === toGstin.slice(0, 2) ? "CGST + SGST" : "IGST";
  const priced = lines.map((l) => ({ quantity: Number(l.quantity) || 0, ratePaise: rupeesToPaise(l.rate) ?? 0, gstRate: l.gst_rate }));
  const taxablePaise = priced.reduce((a, l) => a + Math.round(l.quantity * l.ratePaise), 0);
  const gstPaise = priced.reduce((a, l) => a + Math.round((Math.round(l.quantity * l.ratePaise) * l.gstRate) / 100), 0);
  const consignment = consignmentValuePaise(priced);

  async function loadStock(outletId: string, productIds: string[]) {
    if (productIds.length === 0) return;
    let result;
    try {
      result = await transferStockAction({ outlet_id: outletId, product_ids: productIds });
    } catch {
      result = null;
    }
    if (!result || !result.ok) {
      toast.error(`Could not check the stock at ${nameOf(outletId)}. Check your connection; the stock is still checked when you move it.`);
      return;
    }
    const found = result.data;
    setStock((known) => {
      const next = { ...known };
      for (const [productId, quantity] of Object.entries(found)) next[stockKey(outletId, productId)] = quantity;
      return next;
    });
  }

  function changeRoute(nextFrom: string, nextTo: string) {
    setFromId(nextFrom);
    setToId(nextTo);
    setErrors({});
    // Always ask again: stock at an outlet may have changed since it was last shown.
    if (nextFrom !== fromId) void loadStock(nextFrom, lines.map((l) => l.id));
  }

  function addProduct(product: TransferProductOption, outletId: string) {
    setStock((known) => ({ ...known, [stockKey(outletId, product.id)]: product.stock }));
    if (lines.some((l) => l.id === product.id)) {
      toast.info(`${product.name} is already in the list`);
      return;
    }
    if (lines.length >= TRANSFER_MAX_LINES) {
      toast.error(`A transfer can have at most ${TRANSFER_MAX_LINES} items. Move these first, then make another transfer.`);
      return;
    }
    setLines((current) => [
      ...current,
      {
        id: product.id,
        name: product.name,
        sku: product.sku,
        unit_code: product.unit_code,
        quantity: "",
        rate: priceText(product.cost_paise, markupPercent),
        gst_rate: product.gst_rate ?? 0,
      },
    ]);
    setFocusId(product.id);
    setErrors((e) => ({ ...e, items: "" }));
  }

  function setQuantity(id: string, quantity: string) {
    setLines((current) => current.map((l) => (l.id === id ? { ...l, quantity } : l)));
  }

  function setRate(id: string, rate: string) {
    setLines((current) => current.map((l) => (l.id === id ? { ...l, rate } : l)));
  }

  function removeLine(id: string) {
    setLines((current) => current.filter((l) => l.id !== id));
    setErrors({});
  }

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    requestId.current ??= newClientUuid();
    const payload = {
      client_uuid: requestId.current,
      from_outlet_id: fromId,
      to_outlet_id: toId,
      note,
      vehicle_no: vehicle,
      dispatched_on: sentOn || null,
      receive_now: receivedNow,
      items: lines.map((l) => ({ product_id: l.id, quantity: l.quantity })),
    };
    if (otherGstin) {
      // Another GSTIN: a tax invoice at the transfer price.
      const missing = lines.findIndex((l) => !(rupeesToPaise(l.rate) ?? 0));
      if (missing >= 0) {
        setErrors({ [`items.${missing}.rate`]: "Enter the transfer price" });
        toast.error(`Enter the transfer price of ${lines[missing].name}`);
        return;
      }
      setErrors({});
      run(
        () =>
          sendTransferInvoiceAction({
            client_uuid: payload.client_uuid,
            from_outlet_id: fromId,
            to_outlet_id: toId,
            note,
            vehicle_no: vehicle,
            items: lines.map((l) => ({ product_id: l.id, quantity: l.quantity, rate_paise: rupeesToPaise(l.rate) ?? 0 })),
          }),
        {
          success: (data) => `Tax invoice ${data.invoiceNumber} made. The goods are on the way to ${toName}.`,
          onSuccess: (data) => {
            requestId.current = null;
            router.push(data.transferId ? `/app/transfers/${data.transferId}` : `/app/sales/${data.invoiceId}`);
          },
          onError: (_error, fieldErrors) => {
            const next: Record<string, string> = {};
            for (const [key, messages] of Object.entries(fieldErrors ?? {})) if (messages[0]) next[key] = messages[0];
            setErrors(next);
          },
        },
      );
      return;
    }
    const parsed = dispatchTransferSchema.safeParse(payload);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) next[issue.path.join(".")] ??= issue.message;
      setErrors(next);
      toast.error(parsed.error.issues[0]?.message ?? "Please check the transfer");
      return;
    }
    setErrors({});
    run(() => dispatchTransferAction(payload), {
      success: (data) =>
        data.in_transit ? `Challan #${data.transfer_no} made. On the way until ${toName} receives it.` : `Challan #${data.transfer_no} done. Stock is at ${toName}.`,
      onSuccess: (data) => {
        // The next transfer made from this form gets a new request id.
        requestId.current = null;
        router.push(`/app/transfers/${data.id}`);
      },
      onError: (_error, fieldErrors) => {
        const next: Record<string, string> = {};
        for (const [key, messages] of Object.entries(fieldErrors ?? {})) if (messages[0]) next[key] = messages[0];
        setErrors(next);
      },
    });
  }

  const checks = lines.map((l) =>
    checkLine({ stock: stock[stockKey(fromId, l.id)] ?? null, quantity: l.quantity, unit: l.unit_code, allowNegative }),
  );
  const shortCount = checks.filter((c) => c?.kind === "short").length;

  return (
    <form noValidate onSubmit={submit} className="grid max-w-3xl gap-5">
      <section className="rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="route-heading">
        <h2 id="route-heading" className="mb-4 text-sm font-semibold">
          Where is the stock going?
        </h2>
        <div className="grid items-end gap-3 sm:grid-cols-[1fr_auto_1fr]">
          <Field label="From" htmlFor="transfer-from" required error={errors.from_outlet_id}>
            <NativeSelect
              id="transfer-from"
              className="h-11"
              value={fromId}
              aria-invalid={!!errors.from_outlet_id || undefined}
              onChange={(e) => {
                const next = e.target.value;
                changeRoute(next, next === toId ? fromId : toId);
              }}
            >
              {outlets.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Button
            type="button"
            variant="outline"
            size="icon"
            className="mx-auto size-11 sm:mb-0"
            aria-label="Swap the two outlets"
            title="Swap"
            onClick={() => changeRoute(toId, fromId)}
          >
            <ArrowDownUp className="sm:rotate-90" aria-hidden />
          </Button>
          <Field label="To" htmlFor="transfer-to" required error={errors.to_outlet_id}>
            <NativeSelect
              id="transfer-to"
              className="h-11"
              value={toId}
              aria-invalid={!!errors.to_outlet_id || undefined}
              onChange={(e) => {
                const next = e.target.value;
                changeRoute(next === fromId ? toId : fromId, next);
              }}
            >
              {outlets.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </NativeSelect>
          </Field>
        </div>
        <p className="mt-3 flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground">
          Stock goes down at <span className="font-medium text-foreground">{fromName}</span>
          <ArrowRight className="size-4" aria-hidden />
          and up at <span className="font-medium text-foreground">{toName}</span>.
        </p>
        {otherGstin ? (
          <p className="mt-3 rounded-lg bg-amber-50 px-3 py-2 text-sm text-amber-950" role="status">
            <span className="font-semibold">Tax invoice.</span> {toName} bills under another GSTIN (<span className="tabular">{toGstin}</span>), so
            this goes on a tax invoice with {taxKind}, at the transfer price (cost + {markupPercent}%, or type the market value). {toName} receives
            it when it arrives.
          </p>
        ) : (
          <p className="mt-3 rounded-lg bg-muted/60 px-3 py-2 text-sm" role="status">
            <span className="font-semibold">Delivery challan.</span> Same GSTIN, so no tax. The stock is on the way until {toName} receives it.
          </p>
        )}
      </section>

      <section className="rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="items-heading">
        <div className="mb-3 flex items-baseline justify-between gap-2">
          <h2 id="items-heading" className="text-sm font-semibold">
            Items to move
          </h2>
          {lines.length > 0 ? <span className="text-xs text-muted-foreground">{itemsLabel(lines.length)}</span> : null}
        </div>

        <ProductSearch
          key={fromId}
          outletId={fromId}
          outletName={fromName}
          addedIds={lines.map((l) => l.id)}
          onPick={(p) => addProduct(p, fromId)}
        />
        {errors.items ? (
          <p className="mt-2 text-xs text-destructive" role="alert">
            {errors.items}
          </p>
        ) : null}

        {lines.length === 0 ? (
          <p className="mt-4 rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
            Search above and tap a product to add it. Only products that track stock can be moved.
          </p>
        ) : (
          <ul className="mt-4 grid gap-2" aria-label="Items to move">
            {lines.map((line, i) => {
              const at = stock[stockKey(fromId, line.id)];
              const after = at === undefined ? null : stockAfter(at, line.quantity);
              const check = checks[i];
              const qtyError = errors[`items.${i}.quantity`] ?? errors[`items.${i}.product_id`];
              return (
                <li key={line.id} className="rounded-lg border bg-background p-3">
                  <div className="flex items-start gap-2">
                    <div className="min-w-0 flex-1">
                      <p className="truncate font-medium">{line.name}</p>
                      <p className="tabular truncate text-xs text-muted-foreground">
                        {at === undefined ? (
                          "Checking stock…"
                        ) : (
                          <>
                            At {fromName}: {qtyWithUnit(at, line.unit_code)}
                            {after !== null ? <> · leaves {qtyWithUnit(after, line.unit_code)}</> : null}
                          </>
                        )}
                        {line.sku ? <> · SKU {line.sku}</> : null}
                      </p>
                    </div>
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="-mt-1 -mr-1 shrink-0 text-muted-foreground"
                      aria-label={`Remove ${line.name}`}
                      onClick={() => removeLine(line.id)}
                    >
                      <Trash2 aria-hidden />
                    </Button>
                  </div>
                  <div className="mt-2 flex items-center gap-2">
                    <label htmlFor={`qty-${line.id}`} className="text-sm text-muted-foreground">
                      Quantity
                    </label>
                    <Input
                      id={`qty-${line.id}`}
                      value={line.quantity}
                      onChange={(e) => setQuantity(line.id, e.target.value)}
                      inputMode="decimal"
                      autoComplete="off"
                      autoFocus={line.id === focusId}
                      placeholder="0"
                      aria-invalid={!!qtyError || check?.kind === "short" || undefined}
                      className="tabular h-11 w-28 text-right"
                    />
                    <span className="text-sm text-muted-foreground">{line.unit_code}</span>
                  </div>
                  {otherGstin ? (
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <label htmlFor={`rate-${line.id}`} className="text-sm text-muted-foreground">
                        Price per {line.unit_code} (before GST)
                      </label>
                      <MoneyInput
                        id={`rate-${line.id}`}
                        value={line.rate}
                        onChange={(e) => setRate(line.id, e.target.value)}
                        aria-invalid={!!errors[`items.${i}.rate`] || undefined}
                        className="h-11 w-32 text-right"
                      />
                      <span className="tabular text-sm text-muted-foreground">
                        GST {line.gst_rate}% · {formatINR(Math.round((Number(line.quantity) || 0) * (rupeesToPaise(line.rate) ?? 0)))}
                      </span>
                    </div>
                  ) : null}
                  {qtyError || errors[`items.${i}.rate`] ? (
                    <p className="mt-1.5 text-xs text-destructive" role="alert">
                      {qtyError ?? errors[`items.${i}.rate`]}
                    </p>
                  ) : check ? (
                    <p className={cn("mt-1.5 text-xs", check.kind === "short" ? "text-destructive" : "text-amber-700")}>{check.text}</p>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
      </section>

      <section className="grid gap-3 rounded-xl border bg-card p-4 sm:grid-cols-2 sm:p-5">
        <Field label="Vehicle no." htmlFor="transfer-vehicle" error={errors.vehicle_no} hint="Optional">
          <Input id="transfer-vehicle" className="h-11 uppercase" maxLength={20} autoComplete="off" value={vehicle} onChange={(e) => setVehicle(e.target.value)} />
        </Field>
        {otherGstin ? null : (
          <Field label="Sent on" htmlFor="transfer-date" error={errors.dispatched_on} hint="Up to 7 days back, e.g. sent last night">
            <Input id="transfer-date" type="date" className="h-11" max={today} min={daysBefore(today, 7)} value={sentOn} onChange={(e) => setSentOn(e.target.value)} />
          </Field>
        )}
        <Field label="Note" htmlFor="transfer-note" error={errors.note} hint="Optional" className="sm:col-span-2">
          <Textarea id="transfer-note" rows={2} maxLength={300} value={note} onChange={(e) => setNote(e.target.value)} />
        </Field>
        {otherGstin ? (
          <div className="grid gap-1 text-sm sm:col-span-2" aria-live="polite">
            <p className="tabular">
              Value {formatINR(taxablePaise)} + {taxKind} {formatINR(gstPaise)} = <span className="font-semibold">{formatINR(taxablePaise + gstPaise)}</span>
            </p>
            {consignment > EWAY_LIMIT_PAISE ? (
              <p className="font-medium text-[#b85f00]">Over ₹50,000 of taxed goods: make an e-way bill before the van leaves.</p>
            ) : (
              <p className="text-muted-foreground">Under ₹50,000 of taxed goods: no e-way bill needed.</p>
            )}
          </div>
        ) : (
          <label className="flex min-h-11 items-center gap-2 text-sm sm:col-span-2">
            <input type="checkbox" className="size-5" checked={receivedNow} onChange={(e) => setReceivedNow(e.target.checked)} />
            {toName} has it already (same building): no receiving step
          </label>
        )}
      </section>

      <div className="grid gap-2 sm:flex sm:items-center sm:justify-between">
        <p className="text-sm text-muted-foreground" aria-live="polite">
          {lines.length === 0
            ? "Add the items to move."
            : shortCount > 0
              ? `${shortCount === 1 ? "1 item needs" : `${shortCount} items need`} more stock than ${fromName} has.`
              : `${itemsLabel(lines.length)} from ${fromName} to ${toName}.`}
        </p>
        <SubmitButton size="lg" variant="brand" pending={pending} pendingText="Sending…" disabled={lines.length === 0}>
          {otherGstin ? "Make tax invoice and send" : "Send on challan"}
        </SubmitButton>
      </div>
    </form>
  );
}

/**
 * Product search for the form. Empty search shows what the source outlet has
 * in stock (most recently moved first), so a daily dispatch is a few taps.
 * Remounted (key) when the source outlet changes, so old results never show.
 */
function ProductSearch({
  outletId,
  outletName,
  addedIds,
  onPick,
}: {
  outletId: string;
  outletName: string;
  addedIds: string[];
  onPick: (product: TransferProductOption) => void;
}) {
  const [q, setQ] = useState("");
  const [found, setFound] = useState<Record<string, TransferProductOption[]>>({});
  const [loading, setLoading] = useState(false);
  const [showQuick, setShowQuick] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(0);

  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  async function search(text: string) {
    const ticket = ++latest.current;
    setLoading(true);
    let result;
    try {
      result = await searchTransferProductsAction({ q: text, outlet_id: outletId });
    } catch {
      result = null;
    }
    if (ticket !== latest.current) return;
    setLoading(false);
    if (!result || !result.ok) {
      toast.error(result ? result.error : "Could not reach the server. Check your connection.");
      return;
    }
    const rows = result.data;
    setFound((known) => ({ ...known, [text]: rows }));
  }

  const text = q.trim();
  const rows = text ? (found[text] ?? null) : showQuick ? (found[""] ?? null) : null;
  const added = new Set(addedIds);

  return (
    <div>
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          value={q}
          type="search"
          aria-label="Search a product to move"
          autoComplete="off"
          placeholder="Search name, SKU or barcode"
          className="h-11 pr-9 pl-9"
          onFocus={() => {
            setShowQuick(true);
            if (!found[""] && !q.trim()) void search("");
          }}
          onChange={(e) => {
            const next = e.target.value;
            setQ(next);
            if (timer.current) clearTimeout(timer.current);
            const nextText = next.trim();
            if (!nextText) {
              latest.current++;
              setLoading(false);
              if (!found[""]) void search("");
              return;
            }
            timer.current = setTimeout(() => void search(nextText), 250);
          }}
          onKeyDown={(e) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            const fresh = rows?.filter((r) => !added.has(r.id)) ?? [];
            if (fresh.length === 1) {
              onPick(fresh[0]);
              setQ("");
            }
          }}
        />
        {loading ? <Loader2 className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden /> : null}
      </div>

      {rows ? (
        <div className="mt-2 rounded-lg border bg-background">
          <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5 text-xs text-muted-foreground">
            <span>{text ? "Matching products" : `In stock at ${outletName}`}</span>
            {!text ? (
              <Button type="button" variant="ghost" size="icon-xs" aria-label="Hide the list" onClick={() => setShowQuick(false)}>
                <X aria-hidden />
              </Button>
            ) : null}
          </div>
          {rows.length > 0 ? (
            <ul className="max-h-72 divide-y overflow-y-auto">
              {rows.map((p) => {
                const isAdded = added.has(p.id);
                return (
                  <li key={p.id}>
                    <button
                      type="button"
                      disabled={isAdded}
                      onClick={() => {
                        onPick(p);
                        setQ("");
                      }}
                      className="flex min-h-12 w-full items-center gap-3 px-3 py-2 text-left text-sm hover:bg-muted focus-visible:bg-muted focus-visible:outline-none disabled:cursor-default disabled:opacity-60 disabled:hover:bg-transparent"
                    >
                      <span className="min-w-0 flex-1">
                        <span className="block truncate font-medium">{p.name}</span>
                        <span className="block truncate text-xs text-muted-foreground">{p.sku ? `SKU ${p.sku}` : p.unit_code}</span>
                      </span>
                      <span className={cn("tabular shrink-0 text-right text-xs", Number(p.stock) <= 0 ? "text-destructive" : "text-muted-foreground")}>
                        {isAdded ? "Added" : qtyWithUnit(p.stock, p.unit_code)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : (
            <p className="flex items-center gap-2 px-3 py-3 text-sm text-muted-foreground">
              <PackageSearch className="size-4 shrink-0" aria-hidden />
              {text
                ? `No stock-tracked product matches "${text}".`
                : `Nothing is in stock at ${outletName} yet. Search for a product by name.`}
            </p>
          )}
        </div>
      ) : null}
    </div>
  );
}
