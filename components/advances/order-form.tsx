"use client";

import { useEffect, useRef, useState } from "react";
import { Loader2, PenLine, Plus, Search, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Field, MoneyInput, NativeSelect } from "@/components/shared/field";
import { PhoneInput } from "@/components/shared/phone-input";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { lookupAdvanceCustomerAction, saveAdvanceOrderAction, searchAdvanceProductsAction } from "@/lib/advances/actions";
import { fromIstInput, MONEY_MODE_LABELS, MONEY_MODES, todayAndTomorrow, toIstInput } from "@/lib/advances/format";
import { advanceTax, lineAmount, orderEstimate, percentOfAdvance } from "@/lib/advances/money";
import { describeSplit, expandOrderPacks, packWord, splitQuantity, type PackMap } from "@/lib/advances/packs";
import { saveAdvanceOrderSchema, type SaveAdvanceOrderInput } from "@/lib/advances/schema";
import { RESTAURANT_SAC } from "@/lib/validation/menu";
import type { AdvanceKind, AdvanceProductOption, Fulfilment, MoneyMode, SupplyKind, TableOption } from "@/lib/advances/types";
import { formatINR, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { newClientUuid } from "@/lib/pos/uuid";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";
import { Chips } from "./mode-chips";
import { OrderPhotoField } from "./photo-field";

export interface OrderFormItem {
  product_id: string | null;
  description: string;
  hsn_code: string | null;
  quantity: string;
  unit_code: string;
  unit_price_paise: number;
  price_includes_tax: boolean;
  gst_rate: number;
  note: string | null;
  /** Goes to another member of the customer's group (a branch with its own GSTIN). */
  ship_to_customer_id?: string | null;
  ship_to_state?: string | null;
}

/** A customer an order line can go to (the order's customer and its group's branches). */
export interface ShipToOption {
  id: string;
  name: string;
  gstin: string | null;
  state_code: string | null;
}

export interface OrderFormDefaults {
  id: string | null;
  /** "" for a new order: the form makes one. */
  client_uuid: string;
  kind: AdvanceKind;
  supply_kind: SupplyKind;
  customer: { name: string; phone: string | null; gstin: string | null; address: string | null };
  due_at: string;
  ends_at: string | null;
  party_size: number | null;
  fulfilment: Fulfilment;
  delivery_address: string | null;
  note: string | null;
  photo_path: string | null;
  photo_url: string | null;
  service_gst_rate: number;
  items: OrderFormItem[];
  table_ids: string[];
}

interface Line extends Omit<OrderFormItem, "unit_price_paise"> {
  key: string;
  price: string;
}

const UNITS = [
  { value: "KGS", label: "kg" },
  { value: "PCS", label: "pcs" },
  { value: "NOS", label: "plate / nos" },
  { value: "BOX", label: "box" },
  { value: "SET", label: "set" },
  { value: "GMS", label: "g" },
];

const rupees = (paise: number) => (paise > 0 ? paiseToRupees(paise).replace(/\.00$/, "") : "");

function toLine(item: OrderFormItem): Line {
  const { unit_price_paise, ...rest } = item;
  return { ...rest, key: newClientUuid(), price: rupees(unit_price_paise) };
}

/** Today or tomorrow, keeping the time typed. */
function withDay(value: string, day: string): string {
  const time = /T(\d{2}:\d{2})$/.exec(value)?.[1] ?? "19:00";
  return `${day}T${time}`;
}

/**
 * One screen for a custom order or a table booking: who, when, what (menu /
 * products or a custom line with weight, price and the message), design photo,
 * pickup or delivery, and the advance with how it was paid. Totals are worked
 * out as you type; the save is never optimistic.
 */
export function AdvanceOrderForm({
  businessId,
  outletId,
  defaults,
  tables,
  gstRates,
  canTakeMoney,
  chargeTax,
  roundOff,
  shipToOptions = [],
  packs = {},
}: {
  businessId: string;
  outletId: string;
  defaults: OrderFormDefaults;
  tables: TableOption[];
  /** Active GST rates (for custom lines and the service advance). */
  gstRates: number[];
  canTakeMoney: boolean;
  /** Regular GST scheme (composition / unregistered shops show no tax). */
  chargeTax: boolean;
  roundOff: boolean;
  /** The customer's group (head office + branches): each line can go to one of them. */
  shipToOptions?: ShipToOption[];
  /** Coil / box sizes of the products already on the order (D12: full packs first, like the POS). */
  packs?: PackMap;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const isNew = !defaults.id;
  // The order's request id (a retried save returns the same order), also its photo folder.
  const [clientUuid] = useState(() => defaults.client_uuid || newClientUuid());
  const kind = defaults.kind;
  const booking = kind === "booking";

  const [phone, setPhone] = useState(defaults.customer.phone ?? "");
  const [name, setName] = useState(defaults.customer.name);
  const [company, setCompany] = useState(!!defaults.customer.gstin);
  const [gstin, setGstin] = useState(defaults.customer.gstin ?? "");
  const [address, setAddress] = useState(defaults.customer.address ?? "");
  const [due, setDue] = useState(toIstInput(defaults.due_at));
  const [ends, setEnds] = useState(defaults.ends_at ? toIstInput(defaults.ends_at) : "");
  const [party, setParty] = useState(defaults.party_size ? String(defaults.party_size) : "");
  const [tableIds, setTableIds] = useState<string[]>(defaults.table_ids);
  const [lines, setLines] = useState<Line[]>(() => defaults.items.map(toLine));
  const [fulfilment, setFulfilment] = useState<Fulfilment>(defaults.fulfilment);
  const [deliveryAddress, setDeliveryAddress] = useState(defaults.delivery_address ?? "");
  const [note, setNote] = useState(defaults.note ?? "");
  const [photo, setPhoto] = useState<string | null>(defaults.photo_path);
  const [supply, setSupply] = useState<SupplyKind>(defaults.supply_kind);
  const [rate, setRate] = useState(String(defaults.service_gst_rate));
  const [advance, setAdvance] = useState("");
  const [mode, setMode] = useState<MoneyMode>("upi");
  const [reference, setReference] = useState("");
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [focusKey, setFocusKey] = useState<string | null>(null);
  const [shipTo, setShipTo] = useState<ShipToOption[]>(shipToOptions);
  const [packMap, setPackMap] = useState<PackMap>(packs);
  // One request id for the advance, made on the first save: a retry after a lost reply never takes it twice.
  const advanceRequest = useRef<string | null>(null);

  const items: OrderFormItem[] = lines.map(({ key: _key, price, ...l }) => {
    void _key;
    return { ...l, unit_price_paise: rupeesToPaise(price) ?? 0 };
  });
  // 125 m of wire with a 90 m coil is saved as 1 coil + 35 m (the server does the same).
  const saveItems = expandOrderPacks(items, packMap, { append: !isNew });
  const estimate = orderEstimate(saveItems, { chargeTax, roundOff });
  const advancePaise = rupeesToPaise(advance) ?? 0;
  const serviceTaxed = chargeTax && supply === "service" && Number(rate) > 0;
  const advanceParts = serviceTaxed && advancePaise > 0 ? advanceTax(advancePaise, rate) : null;

  function addProduct(p: AdvanceProductOption) {
    if (p.packs?.length) setPackMap((m) => ({ ...m, [p.id]: { baseUnit: p.unit_code, packs: p.packs ?? [] } }));
    const line: Line = {
      key: newClientUuid(),
      product_id: p.id,
      description: p.name,
      hsn_code: p.hsn_code,
      quantity: booking && party ? party : "1",
      unit_code: p.unit_code,
      price: rupees(p.sale_price_paise),
      price_includes_tax: p.price_includes_tax,
      gst_rate: p.gst_rate,
      note: null,
    };
    setLines((l) => [...l, line]);
    setFocusKey(line.key);
    setErrors((e) => ({ ...e, items: "" }));
  }

  function addCustom() {
    const line: Line = {
      key: newClientUuid(),
      product_id: null,
      description: "",
      // A table booking is restaurant service: its custom lines (package, food, a cancellation charge) carry the SAC, so the GST summary has no blank HSN row.
      hsn_code: booking ? RESTAURANT_SAC : null,
      quantity: "1",
      unit_code: booking ? "NOS" : "KGS",
      price: "",
      price_includes_tax: true,
      gst_rate: gstRates.includes(5) ? 5 : (gstRates[0] ?? 0),
      note: null,
    };
    setLines((l) => [...l, line]);
    setFocusKey(line.key);
  }

  /** A saved customer's details fill in by themselves once the number is complete (nothing typed is replaced). */
  function changePhone(next: string) {
    setPhone(next);
    if (!/^\+91[6-9]\d{9}$/.test(next) || next === defaults.customer.phone) return;
    lookupAdvanceCustomerAction({ phone: next })
      .then((r) => {
        if (!r.ok || !r.data) return;
        const found = r.data;
        setName((n) => (n.trim() ? n : found.name));
        if (found.group && found.group.length > 1) setShipTo(found.group);
        if (found.gstin) {
          setGstin((g) => g || (found.gstin ?? ""));
          setAddress((a) => a || (found.address ?? ""));
          setCompany(true);
        }
      })
      .catch(() => undefined);
  }

  const patch = (key: string, change: Partial<Line>) => setLines((l) => l.map((x) => (x.key === key ? { ...x, ...change } : x)));

  function submit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const dueIso = fromIstInput(due);
    const endsIso = ends ? fromIstInput(ends) : null;
    if (!dueIso) {
      setErrors({ due_at: "Pick the date and time" });
      toast.error("Pick the date and time");
      return;
    }
    if (isNew && advancePaise > 0) advanceRequest.current ??= newClientUuid();
    const payload: SaveAdvanceOrderInput = {
      id: defaults.id,
      client_uuid: clientUuid,
      outlet_id: outletId,
      kind,
      supply_kind: supply,
      customer: { name, phone: phone || null, gstin: company ? gstin : null, address: company ? address : null },
      due_at: dueIso,
      ends_at: booking ? endsIso : null,
      party_size: party ? Number(party) : null,
      fulfilment: booking ? "dine_in" : fulfilment,
      delivery_address: !booking && fulfilment === "delivery" ? deliveryAddress : null,
      note,
      photo_path: photo,
      service_gst_rate: Number(rate) || 0,
      items: saveItems,
      table_ids: booking ? tableIds : [],
      advance:
        isNew && advancePaise > 0 && advanceRequest.current
          ? { amount_paise: advancePaise, mode, reference: reference || null, client_uuid: advanceRequest.current }
          : null,
    };
    const parsed = saveAdvanceOrderSchema.safeParse(payload);
    if (!parsed.success) {
      const next: Record<string, string> = {};
      for (const issue of parsed.error.issues) next[issue.path.join(".")] ??= issue.message;
      setErrors(next);
      toast.error(parsed.error.issues[0]?.message ?? "Please check the order");
      return;
    }
    setErrors({});
    run(() => saveAdvanceOrderAction(payload), {
      success: (d) =>
        isNew
          ? `${booking ? "Booking" : "Order"} #${d.order_no} saved${d.voucher_number ? `, advance ${formatINR(advancePaise)} on ${d.voucher_number}` : ""}`
          : "Changes saved",
      onSuccess: (d) => router.push(`/app/preorders/${d.id}${isNew ? "?saved=1" : ""}`),
      onError: (_m, fieldErrors) => {
        const next: Record<string, string> = {};
        for (const [k, v] of Object.entries(fieldErrors ?? {})) if (v[0]) next[k] = v[0];
        setErrors(next);
      },
    });
  }

  const { today, tomorrow } = todayAndTomorrow();
  const dueDay = due.slice(0, 10);
  const balance = Math.max(estimate - advancePaise, 0);

  return (
    <form noValidate onSubmit={submit} className="grid max-w-3xl gap-4 pb-24 sm:pb-6">
      <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-5" aria-label="Customer">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Mobile" htmlFor="adv-phone" error={errors["customer.phone"]} hint="Fills in a saved customer's name">
            <PhoneInput id="adv-phone" value={phone} onChange={changePhone} invalid={!!errors["customer.phone"]} />
          </Field>
          <Field label="Name" htmlFor="adv-name" required error={errors["customer.name"]}>
            <Input id="adv-name" className="h-11" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} aria-invalid={!!errors["customer.name"] || undefined} />
          </Field>
        </div>
        <label className="flex w-fit items-center gap-2 text-sm">
          <input type="checkbox" className="size-4" checked={company} onChange={(e) => setCompany(e.target.checked)} />
          Bill a company (GSTIN)
        </label>
        {company ? (
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="GSTIN" htmlFor="adv-gstin" error={errors["customer.gstin"]}>
              <Input id="adv-gstin" className="h-11 uppercase" value={gstin} maxLength={15} onChange={(e) => setGstin(e.target.value)} />
            </Field>
            <Field label="Company address" htmlFor="adv-address" error={errors["customer.address"]}>
              <Input id="adv-address" className="h-11" value={address} maxLength={400} onChange={(e) => setAddress(e.target.value)} />
            </Field>
          </div>
        ) : null}
      </section>

      <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-5" aria-label="When">
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={booking ? "Booking from" : "Ready by"} htmlFor="adv-due" required error={errors.due_at}>
            <Input id="adv-due" type="datetime-local" className="h-11" value={due} onChange={(e) => setDue(e.target.value)} />
          </Field>
          {booking ? (
            <Field label="Until" htmlFor="adv-ends" error={errors.ends_at} hint="Blank: two hours">
              <Input id="adv-ends" type="datetime-local" className="h-11" value={ends} onChange={(e) => setEnds(e.target.value)} />
            </Field>
          ) : null}
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant={dueDay === today ? "default" : "outline"} size="sm" onClick={() => setDue(withDay(due, today))}>
            Today
          </Button>
          <Button type="button" variant={dueDay === tomorrow ? "default" : "outline"} size="sm" onClick={() => setDue(withDay(due, tomorrow))}>
            Tomorrow
          </Button>
        </div>
        {booking ? (
          <>
            <Field label="Guests" htmlFor="adv-party" error={errors.party_size}>
              <Input id="adv-party" className="tabular h-11 w-28" inputMode="numeric" value={party} onChange={(e) => setParty(e.target.value.replace(/\D/g, "").slice(0, 3))} />
            </Field>
            {tables.length > 0 ? (
              <div className="grid gap-1.5">
                <p className="text-sm font-medium">Tables to keep for them</p>
                <div className="flex flex-wrap gap-2">
                  {tables.map((t) => {
                    const on = tableIds.includes(t.id);
                    return (
                      <button
                        key={t.id}
                        type="button"
                        aria-pressed={on}
                        onClick={() => setTableIds((ids) => (on ? ids.filter((x) => x !== t.id) : [...ids, t.id]))}
                        className={cn(
                          "h-11 rounded-lg border px-3 text-sm font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                          on ? "border-navy bg-navy text-white" : "bg-background hover:bg-muted",
                        )}
                      >
                        {t.name} <span className="font-normal opacity-70">· {t.seats}</span>
                      </button>
                    );
                  })}
                </div>
                {party && tableIds.length > 0 ? (
                  <p className="text-xs text-muted-foreground">
                    {tables.filter((t) => tableIds.includes(t.id)).reduce((s, t) => s + t.seats, 0)} seats for {party} guests
                  </p>
                ) : null}
              </div>
            ) : null}
          </>
        ) : (
          <div className="grid gap-2">
            <Chips
              label="Pickup or delivery"
              value={fulfilment}
              onChange={setFulfilment}
              options={[
                { value: "pickup", label: "Customer picks up" },
                { value: "delivery", label: "Home delivery" },
              ]}
            />
            {fulfilment === "delivery" ? (
              <Field label="Delivery address" htmlFor="adv-delivery" required error={errors.delivery_address}>
                <Textarea id="adv-delivery" rows={2} maxLength={400} value={deliveryAddress} onChange={(e) => setDeliveryAddress(e.target.value)} />
              </Field>
            ) : null}
          </div>
        )}
      </section>

      <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-5" aria-labelledby="adv-items">
        <div className="flex items-baseline justify-between gap-2">
          <h2 id="adv-items" className="text-sm font-semibold">
            {booking ? "Menu (optional)" : "What they ordered"}
          </h2>
          {estimate > 0 ? <span className="tabular text-sm font-semibold">{formatINR(estimate)}</span> : null}
        </div>
        <ProductSearch onPick={addProduct} />
        {errors.items ? (
          <p className="text-xs text-destructive" role="alert">
            {errors.items}
          </p>
        ) : null}
        <ul className="grid gap-2" aria-label="Items">
          {lines.map((line, i) => {
            const pricePaise = rupeesToPaise(line.price) ?? 0;
            const packInfo = line.product_id ? packMap[line.product_id] : undefined;
            const split = packInfo && line.unit_code === packInfo.baseUnit ? splitQuantity(line.quantity, packInfo.packs, pricePaise) : null;
            const amount = split
              ? split.parts.reduce((sum, p) => sum + p.count * p.pack.pricePaise, 0) + lineAmount(split.rest, pricePaise)
              : lineAmount(line.quantity, pricePaise);
            const err = (f: string) => errors[`items.${i}.${f}`];
            return (
              <li key={line.key} className="grid gap-2 rounded-lg border bg-background p-3">
                <div className="flex items-start gap-2">
                  {line.product_id ? (
                    <p className="min-w-0 flex-1 pt-2 font-medium">{line.description}</p>
                  ) : (
                    <Input
                      aria-label="Item"
                      placeholder="e.g. Chocolate truffle cake"
                      className="h-11 flex-1"
                      value={line.description}
                      maxLength={200}
                      autoFocus={focusKey === line.key}
                      aria-invalid={!!err("description") || undefined}
                      onChange={(e) => patch(line.key, { description: e.target.value })}
                    />
                  )}
                  <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${line.description || "item"}`} onClick={() => setLines((l) => l.filter((x) => x.key !== line.key))}>
                    <Trash2 aria-hidden />
                  </Button>
                </div>
                <div className="flex flex-wrap items-end gap-2">
                  <label className="grid gap-1 text-xs text-muted-foreground">
                    {line.unit_code === "KGS" ? "Weight" : "Qty"}
                    <Input
                      className="tabular h-11 w-24 text-right"
                      inputMode="decimal"
                      value={line.quantity}
                      autoFocus={!!line.product_id && focusKey === line.key}
                      aria-invalid={!!err("quantity") || undefined}
                      onChange={(e) => patch(line.key, { quantity: e.target.value })}
                    />
                  </label>
                  {line.product_id ? (
                    <span className="pb-3 text-sm text-muted-foreground">
                      {packInfo && line.unit_code !== packInfo.baseUnit ? packWord(line.unit_code).toLowerCase() : line.unit_code.toLowerCase()}
                    </span>
                  ) : (
                    <label className="grid gap-1 text-xs text-muted-foreground">
                      Unit
                      <NativeSelect className="h-11 w-28" value={line.unit_code} onChange={(e) => patch(line.key, { unit_code: e.target.value })}>
                        {UNITS.map((u) => (
                          <option key={u.value} value={u.value}>
                            {u.label}
                          </option>
                        ))}
                      </NativeSelect>
                    </label>
                  )}
                  <label className="grid gap-1 text-xs text-muted-foreground">
                    {line.unit_code === "KGS" ? "Price per kg" : "Price each"}
                    <MoneyInput className="h-11 w-32" value={line.price} aria-invalid={!!err("unit_price_paise") || undefined} onChange={(e) => patch(line.key, { price: e.target.value })} />
                  </label>
                  {!line.product_id && chargeTax ? (
                    <label className="grid gap-1 text-xs text-muted-foreground">
                      GST
                      <NativeSelect className="h-11 w-24" value={String(line.gst_rate)} onChange={(e) => patch(line.key, { gst_rate: Number(e.target.value) })}>
                        {gstRates.map((r) => (
                          <option key={r} value={r}>
                            {r}%
                          </option>
                        ))}
                      </NativeSelect>
                    </label>
                  ) : null}
                  <span className="tabular ml-auto pb-3 text-sm font-semibold">{amount > 0 ? formatINR(amount) : ""}</span>
                </div>
                {split && packInfo ? (
                  <p className="tabular text-xs text-muted-foreground" data-testid="pack-split">
                    Billed as {describeSplit(split, packInfo.baseUnit, (p) => formatINR(p))}
                  </p>
                ) : null}
                {!booking && shipTo.length > 1 ? (
                  <label className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                    Goes to
                    <NativeSelect
                      className="h-10 min-w-48"
                      value={line.ship_to_customer_id ?? ""}
                      onChange={(e) => {
                        const c = shipTo.find((x) => x.id === e.target.value) ?? null;
                        patch(line.key, { ship_to_customer_id: c?.id ?? null, ship_to_state: c ? (c.gstin?.slice(0, 2) ?? c.state_code) : null });
                      }}
                    >
                      <option value="">{shipTo[0]?.name ?? "This customer"} (the order&apos;s customer)</option>
                      {shipTo.slice(1).map((c) => (
                        <option key={c.id} value={c.id}>
                          {c.name}
                          {c.gstin ? ` · ${c.gstin}` : ""}
                        </option>
                      ))}
                    </NativeSelect>
                  </label>
                ) : null}
                <Input
                  aria-label="Message or instructions"
                  placeholder={booking ? "Note for the kitchen" : "Message on the cake, flavour, eggless…"}
                  className="h-10"
                  value={line.note ?? ""}
                  maxLength={300}
                  onChange={(e) => patch(line.key, { note: e.target.value || null })}
                />
              </li>
            );
          })}
        </ul>
        <Button type="button" variant="outline" className="h-11 w-fit" onClick={addCustom}>
          <PenLine aria-hidden /> {booking ? "Add a package or custom item" : "Custom item (cake, hamper…)"}
        </Button>
        {!booking ? (
          <div className="grid gap-1.5">
            <p className="text-sm font-medium">Design photo</p>
            <OrderPhotoField businessId={businessId} folder={clientUuid} value={photo} previewUrl={defaults.photo_url} onChange={setPhoto} />
          </div>
        ) : null}
        <Field label="Note" htmlFor="adv-note" error={errors.note}>
          <Textarea id="adv-note" rows={2} maxLength={500} value={note} onChange={(e) => setNote(e.target.value)} placeholder={booking ? "Birthday, high chair, window side…" : "Anything else for the baker"} />
        </Field>
        {chargeTax ? (
          <details className="text-sm" open={supply === "service" && !booking}>
            <summary className="cursor-pointer text-muted-foreground">GST on the advance: {supply === "service" ? `service, ${rate}% included` : "goods, none"}</summary>
            <div className="mt-2 grid gap-2">
              <Chips
                label="Goods or service"
                value={supply}
                onChange={setSupply}
                options={[
                  { value: "goods", label: "Goods (cake, sweets, hamper)" },
                  { value: "service", label: "Service (catering, booking)" },
                ]}
              />
              {supply === "service" ? (
                <label className="flex items-center gap-2">
                  GST rate
                  <NativeSelect className="h-10 w-24" value={rate} onChange={(e) => setRate(e.target.value)}>
                    {gstRates.map((r) => (
                      <option key={r} value={r}>
                        {r}%
                      </option>
                    ))}
                  </NativeSelect>
                </label>
              ) : null}
              <p className="text-xs text-muted-foreground">
                Goods: no GST on an advance. Services (table booking, catering): GST is due on the advance and is shown on the receipt.
              </p>
            </div>
          </details>
        ) : null}
      </section>

      {isNew && canTakeMoney ? (
        <section className="grid gap-3 rounded-xl border bg-card p-4 sm:p-5" aria-label="Advance">
          <div className="flex flex-wrap items-end gap-3">
            <Field label="Advance" htmlFor="adv-amount" error={errors["advance.amount_paise"]} className="w-40">
              <MoneyInput id="adv-amount" className="h-11" value={advance} onChange={(e) => setAdvance(e.target.value)} />
            </Field>
            {estimate > 0 ? (
              <div className="flex flex-wrap gap-2 pb-0.5">
                <Button type="button" variant="outline" size="sm" className="h-11" onClick={() => setAdvance(rupees(percentOfAdvance(estimate, 50)))}>
                  Half · {formatINR(percentOfAdvance(estimate, 50))}
                </Button>
                <Button type="button" variant="outline" size="sm" className="h-11" onClick={() => setAdvance(rupees(estimate))}>
                  Full
                </Button>
              </div>
            ) : null}
          </div>
          {advancePaise > 0 ? (
            <>
              <Chips label="Paid by" value={mode} onChange={setMode} options={MONEY_MODES.map((m) => ({ value: m, label: MONEY_MODE_LABELS[m] }))} />
              {mode !== "cash" ? (
                <Input className="h-10 max-w-xs" placeholder={mode === "card" ? "Last 4 digits (optional)" : "Reference (optional)"} value={reference} maxLength={100} onChange={(e) => setReference(e.target.value)} />
              ) : null}
              {advanceParts ? (
                <p className="tabular text-xs text-muted-foreground">
                  Includes GST {formatINR(advanceParts.cgstPaise + advanceParts.sgstPaise + advanceParts.igstPaise)} ({rate}%) on {formatINR(advanceParts.taxablePaise)}
                </p>
              ) : null}
            </>
          ) : (
            <p className="text-xs text-muted-foreground">Leave blank if the customer pays everything later.</p>
          )}
        </section>
      ) : null}

      <div className="fixed inset-x-0 bottom-0 z-20 border-t bg-background/95 p-3 backdrop-blur sm:static sm:border-0 sm:bg-transparent sm:p-0">
        <div className="mx-auto flex max-w-3xl items-center gap-3">
          <p className="tabular min-w-0 flex-1 text-sm" aria-live="polite">
            {estimate > 0 ? (
              <>
                <span className="font-semibold">{formatINR(estimate)}</span>
                {isNew && advancePaise > 0 ? <span className="text-muted-foreground"> · balance {formatINR(balance)}</span> : null}
              </>
            ) : (
              <span className="text-muted-foreground">{booking ? "Add the menu now or on the day" : "Add what they ordered"}</span>
            )}
          </p>
          <SubmitButton size="lg" variant="brand" pending={pending} pendingText="Saving…">
            {!isNew ? "Save changes" : advancePaise > 0 ? `Save & take ${formatINR(advancePaise)}` : booking ? "Save booking" : "Save order"}
          </SubmitButton>
        </div>
      </div>
    </form>
  );
}

/** Search the menu and products. Tap a result to add it. */
function ProductSearch({ onPick }: { onPick: (p: AdvanceProductOption) => void }) {
  const [q, setQ] = useState("");
  const [rows, setRows] = useState<AdvanceProductOption[] | null>(null);
  const [loading, setLoading] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(0);

  useEffect(() => () => void (timer.current && clearTimeout(timer.current)), []);

  function search(text: string) {
    const ticket = ++latest.current;
    setLoading(true);
    searchAdvanceProductsAction({ q: text })
      .then((result) => {
        if (ticket !== latest.current) return;
        if (!result.ok) {
          toast.error(result.error);
          return;
        }
        setRows(result.data);
      })
      .catch(() => ticket === latest.current && toast.error("Could not reach the server. Check your connection."))
      .finally(() => ticket === latest.current && setLoading(false));
  }

  return (
    <div className="grid gap-2">
      <div className="relative">
        <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
        <Input
          type="search"
          aria-label="Search the menu and products"
          placeholder="Search menu or products"
          className="h-11 pr-9 pl-9"
          value={q}
          onChange={(e) => {
            const next = e.target.value;
            setQ(next);
            if (timer.current) clearTimeout(timer.current);
            if (!next.trim()) {
              latest.current++;
              setRows(null);
              setLoading(false);
              return;
            }
            timer.current = setTimeout(() => search(next.trim()), 250);
          }}
        />
        {loading ? <Loader2 className="absolute top-1/2 right-3 size-4 -translate-y-1/2 animate-spin text-muted-foreground" aria-hidden /> : null}
      </div>
      {rows && q.trim() ? (
        rows.length === 0 ? (
          <p className="text-sm text-muted-foreground">Nothing found. Add it as a custom item below.</p>
        ) : (
          <ul className="grid gap-1 sm:grid-cols-2" aria-label="Search results">
            {rows.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  onClick={() => {
                    onPick(p);
                    setQ("");
                    setRows(null);
                  }}
                  className="flex h-12 w-full items-center gap-2 rounded-lg border bg-background px-3 text-left text-sm outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
                >
                  <Plus className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                  <span className="min-w-0 flex-1 truncate font-medium">{p.name}</span>
                  <span className="tabular shrink-0 text-muted-foreground">{formatINR(p.sale_price_paise)}</span>
                </button>
              </li>
            ))}
          </ul>
        )
      ) : null}
    </div>
  );
}
