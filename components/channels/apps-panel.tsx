"use client";

import { useState } from "react";
import { Loader2, Pencil, Plus, Smartphone } from "lucide-react";
import { EmptyState } from "@/components/shared/empty-state";
import { Field } from "@/components/shared/field";
import { StatusBadge } from "@/components/shared/status-badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { useAction } from "@/lib/use-action";
import { saveChannelAction } from "@/lib/channels/actions";
import { CHANNEL_PRESETS, MARKETPLACE_PRESETS, type SalesChannelRow } from "@/lib/channels/types";
import { formatINR, rupeesToPaise } from "@/lib/money";
import type { BusinessType } from "@/lib/types/db";

type Draft = Omit<SalesChannelRow, "id" | "business_id" | "sort_order"> & { id: string | null };

const blank = (name = ""): Draft => ({
  id: null,
  name,
  tax_by_operator: true,
  operator_name: null,
  operator_gstin: null,
  price_markup_percent: 0,
  packing_charge_paise: 0,
  commission_percent: 0,
  is_active: true,
  kind: "food_app",
  tcs_percent: 0,
  tds_percent: 0.1,
  fees_itc: false,
});

/** A shop's marketplace: the shop charges GST, the operator keeps TCS 0.5 % and TDS 0.1 %, its fees' GST is claimable. */
const blankMarketplace = (name = "", commission = 0): Draft => ({
  ...blank(name),
  tax_by_operator: false,
  kind: "marketplace",
  commission_percent: commission,
  tcs_percent: 0.5,
  fees_itc: true,
});

/**
 * The apps the business sells through: one tap adds Swiggy or Zomato (a
 * restaurant) or Amazon, Flipkart, ONDC (a shop), then its GSTIN.
 */
export function AppsPanel({ channels, businessType = "both" }: { channels: SalesChannelRow[]; businessType?: BusinessType }) {
  const [editing, setEditing] = useState<Draft | null>(null);
  const taken = (name: string) => channels.some((c) => c.name.toLowerCase() === name.toLowerCase());
  const food = businessType === "retail" ? [] : CHANNEL_PRESETS.filter((p) => !taken(p.name));
  const market = businessType === "restaurant" ? [] : MARKETPLACE_PRESETS.filter((p) => !taken(p.name));

  return (
    <div className="grid gap-4">
      <div className="flex flex-wrap gap-2">
        {food.map((p) => (
          <Button
            key={p.name}
            variant="outline"
            onClick={() => setEditing({ ...blank(p.name), price_markup_percent: p.markup, packing_charge_paise: p.packing, commission_percent: p.commission })}
          >
            <Plus aria-hidden />
            Add {p.name}
          </Button>
        ))}
        {market.map((p) => (
          <Button key={p.name} variant="outline" onClick={() => setEditing(blankMarketplace(p.name, p.commission))}>
            <Plus aria-hidden />
            Add {p.name}
          </Button>
        ))}
        <Button variant="outline" onClick={() => setEditing(businessType === "retail" ? blankMarketplace() : blank())}>
          <Plus aria-hidden />
          Another app
        </Button>
      </div>

      {channels.length === 0 ? (
        <EmptyState
          icon={Smartphone}
          title="No apps yet"
          description={
            businessType === "retail"
              ? "Add Amazon, Flipkart or ONDC. Their orders are then billed from the billing screen (Online order), with the right GST."
              : "Add Swiggy or Zomato. Their orders are then entered in two taps from the orders screen, at their prices."
          }
        />
      ) : (
        <ul className="grid gap-3 sm:grid-cols-2">
          {channels.map((c) => (
            <li key={c.id} className="rounded-xl border bg-card p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <p className="flex items-center gap-2 text-base font-bold">
                    {c.name}
                    {!c.is_active ? <StatusBadge tone="gray" label="Off" /> : null}
                    {c.kind === "marketplace" ? <StatusBadge tone="blue" label="Marketplace" /> : null}
                  </p>
                  <p className="text-sm text-muted-foreground">
                    {c.kind === "marketplace"
                      ? `You charge GST; it keeps TCS ${c.tcs_percent}%${c.operator_gstin ? ` · GSTIN ${c.operator_gstin}` : ""}`
                      : c.tax_by_operator
                        ? `GST on food paid by the app (9(5))${c.operator_gstin ? ` · GSTIN ${c.operator_gstin}` : ""}`
                        : "You charge GST on these orders"}
                  </p>
                </div>
                <Button size="icon" variant="ghost" aria-label={`Change ${c.name}`} onClick={() => setEditing({ ...c })}>
                  <Pencil aria-hidden />
                </Button>
              </div>
              <p className="mt-2 text-sm">
                {c.kind === "marketplace"
                  ? `Commission ${c.commission_percent}% · TDS ${c.tds_percent}% · GST on its fees ${c.fees_itc ? "claimed (ITC)" : "not claimed"}`
                  : `Prices ${c.price_markup_percent > 0 ? `+${c.price_markup_percent}%` : "same as the menu"} · packing ${formatINR(c.packing_charge_paise)} · commission ${c.commission_percent}%`}
              </p>
              {(c.tax_by_operator || c.kind === "marketplace") && !c.operator_gstin ? (
                <p className="mt-2 text-xs font-medium text-[#b45309]">Add the app&apos;s GSTIN (on its payout statement): your GST return needs it.</p>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      <Dialog open={!!editing} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent className="sm:max-w-md">{editing ? <ChannelForm draft={editing} onDone={() => setEditing(null)} /> : null}</DialogContent>
      </Dialog>
    </div>
  );
}

function ChannelForm({ draft, onDone }: { draft: Draft; onDone: () => void }) {
  const { run, pending } = useAction();
  const market = draft.kind === "marketplace";
  const [name, setName] = useState(draft.name);
  const [gstin, setGstin] = useState(draft.operator_gstin ?? "");
  const [legal, setLegal] = useState(draft.operator_name ?? "");
  const [markup, setMarkup] = useState(String(draft.price_markup_percent));
  const [packing, setPacking] = useState(draft.packing_charge_paise > 0 ? String(draft.packing_charge_paise / 100) : "0");
  const [commission, setCommission] = useState(String(draft.commission_percent));
  const [tcs, setTcs] = useState(String(draft.tcs_percent));
  const [tds, setTds] = useState(String(draft.tds_percent));
  const [feesItc, setFeesItc] = useState(draft.fees_itc);
  const [taxByApp, setTaxByApp] = useState(draft.tax_by_operator);
  const [active, setActive] = useState(draft.is_active);
  const [errors, setErrors] = useState<Record<string, string[]>>({});

  return (
    <form
      noValidate
      className="grid gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        run(
          () =>
            saveChannelAction({
              id: draft.id,
              name,
              kind: draft.kind,
              operator_gstin: gstin,
              operator_name: legal,
              price_markup_percent: market ? "0" : markup || "0",
              packing_charge_paise: market ? 0 : (rupeesToPaise(packing || "0") ?? -1),
              commission_percent: commission || "0",
              tax_by_operator: market ? false : taxByApp,
              tcs_percent: tcs || "0",
              tds_percent: tds || "0",
              fees_itc: feesItc,
              is_active: active,
            }),
          { success: `${name} saved`, onSuccess: onDone, onError: (_e, fieldErrors) => setErrors(fieldErrors ?? {}) },
        );
      }}
    >
      <DialogHeader>
        <DialogTitle>{draft.id ? `Change ${draft.name}` : market ? "Add a marketplace" : "Add an app"}</DialogTitle>
        <DialogDescription>
          {market
            ? "Its orders are billed on the billing screen (Online order): GST by where the goods go, paid on the marketplace."
            : "Orders from this app are entered with its order number and priced for it."}
        </DialogDescription>
      </DialogHeader>
      <Field label="Name" htmlFor="channel-name" required error={errors.name?.[0]}>
        <Input id="channel-name" maxLength={40} className="h-11" value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      {market ? null : (
        <label htmlFor="channel-95" className="flex min-h-11 cursor-pointer items-start justify-between gap-3 rounded-xl border px-3 py-2 text-sm">
          <span>
            <span className="font-medium">The app pays GST on the food</span>
            <span className="block text-xs text-muted-foreground">Section 9(5): food delivery apps collect and pay the 5%. Your bill then charges no GST on food; packed goods keep theirs.</span>
          </span>
          <Switch id="channel-95" checked={taxByApp} onCheckedChange={setTaxByApp} />
        </label>
      )}
      {taxByApp || market ? (
        <div className="grid gap-3 sm:grid-cols-2">
          <Field label={market ? "Its GSTIN (on its invoice)" : "App's GSTIN (your state)"} htmlFor="channel-gstin" error={errors.operator_gstin?.[0]} hint="On its payout statement or invoice.">
            <Input id="channel-gstin" maxLength={15} className="h-11 uppercase" value={gstin} onChange={(e) => setGstin(e.target.value.toUpperCase())} />
          </Field>
          <Field label="Its company name" htmlFor="channel-legal" error={errors.operator_name?.[0]}>
            <Input id="channel-legal" maxLength={120} className="h-11" value={legal} onChange={(e) => setLegal(e.target.value)} />
          </Field>
        </div>
      ) : null}
      {market ? null : (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Prices +%" htmlFor="channel-markup" error={errors.price_markup_percent?.[0]} hint="On top of the menu">
            <Input id="channel-markup" inputMode="decimal" className="h-11" value={markup} onChange={(e) => setMarkup(e.target.value)} />
          </Field>
          <Field label="Packing ₹" htmlFor="channel-packing" error={errors.packing_charge_paise?.[0]} hint="Per order">
            <Input id="channel-packing" inputMode="decimal" className="h-11" value={packing} onChange={(e) => setPacking(e.target.value)} />
          </Field>
        </div>
      )}
      <div className="grid grid-cols-3 gap-3">
        <Field label="Commission %" htmlFor="channel-commission" error={errors.commission_percent?.[0]} hint="For estimates">
          <Input id="channel-commission" inputMode="decimal" className="h-11" value={commission} onChange={(e) => setCommission(e.target.value)} />
        </Field>
        <Field label="TDS %" htmlFor="channel-tds" error={errors.tds_percent?.[0]} hint="194-O: 0.1">
          <Input id="channel-tds" inputMode="decimal" className="h-11" value={tds} onChange={(e) => setTds(e.target.value)} />
        </Field>
        {market ? (
          <Field label="TCS %" htmlFor="channel-tcs" error={errors.tcs_percent?.[0]} hint="GST TCS: 0.5">
            <Input id="channel-tcs" inputMode="decimal" className="h-11" value={tcs} onChange={(e) => setTcs(e.target.value)} />
          </Field>
        ) : null}
      </div>
      <label htmlFor="channel-itc" className="flex min-h-11 cursor-pointer items-start justify-between gap-3 rounded-xl border px-3 py-2 text-sm">
        <span>
          <span className="font-medium">Claim the GST on its fees (ITC)</span>
          <span className="block text-xs text-muted-foreground">
            A shop: yes. A restaurant charging 5% GST cannot claim it: the GST on the app&apos;s fees is then a cost.
          </span>
        </span>
        <Switch id="channel-itc" checked={feesItc} onCheckedChange={setFeesItc} />
      </label>
      {draft.id ? (
        <label htmlFor="channel-active" className="flex min-h-11 items-center justify-between gap-3 rounded-xl border px-3 text-sm font-medium">
          Taking orders from this app
          <Switch id="channel-active" checked={active} onCheckedChange={setActive} />
        </label>
      ) : null}
      <DialogFooter>
        <Button type="submit" size="lg" disabled={pending}>
          {pending ? <Loader2 className="animate-spin" aria-hidden /> : null}
          Save
        </Button>
      </DialogFooter>
    </form>
  );
}
