"use client";

import { useState } from "react";
import Link from "next/link";
import { Plus, Shirt, X } from "lucide-react";
import { toast } from "sonner";
import { CommitInput } from "@/components/pos/commit-input";
import { MoneyInput } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { formatINR, formatQty, paiseToRupees, rupeesToPaise } from "@/lib/money";
import { addStyleVariantsAction, checkStyleAction, makeStyleAction, syncStyleDetailsAction, updateStyleVariantAction } from "@/lib/retail/style-actions";
import {
  COLOUR_SUGGESTIONS,
  MAX_STYLE_COLOURS,
  MAX_STYLE_SIZES,
  STYLE_SIZE_PRESETS,
  addOptions,
  blockerSentence,
  buildStyleGrid,
  itemCount,
  optionKey,
  planNewVariants,
  sortSizes,
  splitTyped,
  type StyleBlocker,
} from "@/lib/retail/styles";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import { cn } from "@/lib/utils";

// ── Chips for sizes / colours ───────────────────────────────────────────────

function OptionChips({
  id,
  label,
  values,
  suggestions,
  max,
  placeholder,
  onChange,
}: {
  id: string;
  label: string;
  values: string[];
  suggestions: Array<{ label: string; values: readonly string[] }>;
  max: number;
  placeholder: string;
  onChange: (values: string[]) => void;
}) {
  const [typed, setTyped] = useState("");
  const keys = new Set(values.map(optionKey));
  const add = (more: readonly string[]) => {
    const r = addOptions(values, more, max);
    if (r.overLimit.length) toast.error(`At most ${max} here`);
    onChange(r.list);
  };
  return (
    <div className="grid gap-2">
      <label htmlFor={id} className="text-sm font-medium">
        {label}
      </label>
      {values.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" aria-label={`${label} chosen`}>
          {values.map((v) => (
            <li key={v} className="inline-flex h-9 items-center gap-1 rounded-full border border-navy bg-navy pr-1 pl-3 text-sm font-medium text-white">
              {v}
              <button
                type="button"
                aria-label={`Remove ${v}`}
                onClick={() => onChange(values.filter((x) => x !== v))}
                className="flex size-7 items-center justify-center rounded-full outline-none hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-white/60"
              >
                <X className="size-3.5" aria-hidden />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <div className="flex gap-2">
        <Input
          id={id}
          value={typed}
          placeholder={placeholder}
          enterKeyHint="done"
          onChange={(e) => setTyped(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              add(splitTyped(typed));
              setTyped("");
            }
          }}
        />
        <Button
          type="button"
          variant="outline"
          onClick={() => {
            add(splitTyped(typed));
            setTyped("");
          }}
          disabled={!typed.trim()}
        >
          Add
        </Button>
      </div>
      {suggestions.map((s) => {
        const missing = s.values.filter((v) => !keys.has(optionKey(v)));
        if (missing.length === 0) return null;
        return (
          <div key={s.label} className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs text-muted-foreground">{s.label}:</span>
            {s.values.length > 1 && missing.length === s.values.length ? (
              <button
                type="button"
                onClick={() => add(s.values)}
                className="inline-flex h-8 items-center rounded-full border border-dashed border-primary/50 px-2.5 text-xs font-medium text-primary outline-none hover:bg-primary/5 focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                All
              </button>
            ) : null}
            {missing.map((v) => (
              <button
                key={v}
                type="button"
                onClick={() => add([v])}
                className="inline-flex h-8 items-center gap-1 rounded-full border bg-card px-2.5 text-xs font-medium outline-none hover:bg-muted focus-visible:ring-3 focus-visible:ring-ring/50"
              >
                <Plus className="size-3" aria-hidden /> {v}
              </button>
            ))}
          </div>
        );
      })}
    </div>
  );
}

const SIZE_SUGGESTIONS = STYLE_SIZE_PRESETS.map((p) => ({ label: p.label, values: p.sizes }));
const COLOUR_CHIPS = [{ label: "Colours", values: COLOUR_SUGGESTIONS }];

function Preview({ sizes, colours }: { sizes: string[]; colours: string[] }) {
  if (sizes.length === 0) return <p className="text-sm text-muted-foreground">Pick at least one size.</p>;
  const sorted = sortSizes(sizes);
  const count = sorted.length * Math.max(colours.length, 1);
  return (
    <div className="rounded-xl bg-muted/60 px-3 py-2.5 text-sm" aria-live="polite">
      <p className="font-medium">
        {sorted.length} {sorted.length === 1 ? "size" : "sizes"}
        {colours.length ? ` × ${colours.length} ${colours.length === 1 ? "colour" : "colours"}` : ""} = {itemCount(count)}
      </p>
      <p className="mt-0.5 text-muted-foreground [overflow-wrap:anywhere]">
        {sorted.join(", ")}
        {colours.length ? ` in ${colours.join(", ")}` : ""}. Each gets its own SKU and stock.
      </p>
    </div>
  );
}

// ── A plain product: give it sizes and colours ──────────────────────────────

export function StyleMakeCard({ productId, name, pricePaise }: { productId: string; name: string; pricePaise: number }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [sizes, setSizes] = useState<string[]>([]);
  const [colours, setColours] = useState<string[]>([]);
  const [price, setPrice] = useState(paiseToRupees(pricePaise));
  const [blockers, setBlockers] = useState<StyleBlocker[] | null>(null);

  function openDialog() {
    setOpen(true);
    setBlockers(null);
    void checkStyleAction({ product_id: productId }).then(
      (r) => setBlockers(r.ok ? r.data.blockers : ["unknown"]),
      () => setBlockers(["unknown"]),
    );
  }

  const sentence = blockers ? blockerSentence(blockers) : null;
  const mode = sentence ? "copy" : "convert";

  function submit(e: React.FormEvent) {
    e.preventDefault();
    if (sizes.length === 0) return void toast.error("Pick at least one size");
    if (rupeesToPaise(price) === null) return void toast.error("Type the price");
    run(() => makeStyleAction({ product_id: productId, mode, sizes, colours, price, mrp: null, stock: [] }), {
      success: (d) => `${itemCount(d.count)} made${d.copied ? " in a new style" : ""}`,
      onSuccess: (d) => {
        d.warnings.forEach((w) => toast.warning(w));
        setOpen(false);
        if (d.styleId !== productId) router.push(`/app/products/${d.styleId}`);
        else router.refresh();
      },
    });
  }

  return (
    <section className="rounded-xl border bg-card p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">Sizes and colours</h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            For clothes and shoes: one design with a separate SKU, barcode and stock for each size and colour.
          </p>
        </div>
        <Button type="button" variant="outline" onClick={openDialog}>
          <Shirt aria-hidden /> This comes in sizes or colours
        </Button>
      </div>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-lg">
          <form onSubmit={submit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Sizes and colours of {name}</DialogTitle>
              <DialogDescription>
                {blockers === null
                  ? "Checking this product…"
                  : sentence
                    ? `${sentence} A new style with these sizes will be made from its details.`
                    : "This product becomes the design; each size and colour becomes its own item to sell and stock."}
              </DialogDescription>
            </DialogHeader>
            <OptionChips id="style-sizes" label="Sizes" values={sizes} suggestions={SIZE_SUGGESTIONS} max={MAX_STYLE_SIZES} placeholder="Type a size, e.g. 42" onChange={setSizes} />
            <OptionChips id="style-colours" label="Colours (optional)" values={colours} suggestions={COLOUR_CHIPS} max={MAX_STYLE_COLOURS} placeholder="Type a colour, e.g. Mustard" onChange={setColours} />
            <div className="grid gap-1.5">
              <label htmlFor="style-price" className="text-sm font-medium">
                Price for each (₹)
              </label>
              <MoneyInput id="style-price" value={price} onChange={(e) => setPrice(e.target.value)} className="max-w-40" />
              <p className="text-xs text-muted-foreground">You can change the price of one size later.</p>
            </div>
            <Preview sizes={sizes} colours={colours} />
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <SubmitButton pending={pending} pendingText="Making…" disabled={blockers === null || sizes.length === 0}>
                {mode === "copy" ? "Make a new style" : `Make ${itemCount(sortSizes(sizes).length * Math.max(colours.length, 1))}`}
              </SubmitButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}

// ── A style: its sizes ──────────────────────────────────────────────────────

export interface StyleVariantView {
  id: string;
  sku: string | null;
  barcode: string | null;
  sale_price_paise: number;
  is_active: boolean;
  variant_size: string | null;
  variant_colour: string | null;
  variant_label: string | null;
  menu_sort: number;
  stock: number | null;
}

function VariantRow({ v, canManage }: { v: StyleVariantView; canManage: boolean }) {
  const router = useRouter();
  const [active, setActive] = useState(v.is_active);

  async function save(patch: { sale_price?: string; barcode?: string | null; is_active?: boolean }): Promise<boolean> {
    try {
      const r = await updateStyleVariantAction({ id: v.id, ...patch });
      if (!r.ok) {
        toast.error(r.error);
        return false;
      }
      router.refresh();
      return true;
    } catch {
      toast.error("Could not reach the server. Check your connection and try again.");
      return false;
    }
  }

  return (
    <li className={cn("grid grid-cols-[1fr_auto] items-center gap-x-3 gap-y-2 border-b px-3 py-2.5 last:border-b-0 sm:grid-cols-[minmax(0,1fr)_7rem_11rem_5rem_auto]", !active && "opacity-60")}>
      <div className="min-w-0">
        <p className="font-medium">{v.variant_label ?? "—"}</p>
        <p className="truncate text-xs text-muted-foreground">{v.sku ?? "No SKU"}</p>
      </div>
      <div className="order-last col-span-2 grid grid-cols-2 gap-2 sm:order-none sm:col-span-1 sm:contents">
        {canManage ? (
          <CommitInput
            aria-label={`Price of ${v.variant_label}`}
            inputMode="decimal"
            value={paiseToRupees(v.sale_price_paise)}
            onCommit={(value) => {
              if (rupeesToPaise(value) === null) {
                toast.error("Enter a valid price");
                return false;
              }
              void save({ sale_price: value });
            }}
          />
        ) : (
          <p className="tabular text-sm">{formatINR(v.sale_price_paise)}</p>
        )}
        {canManage ? (
          <CommitInput
            aria-label={`Barcode of ${v.variant_label}`}
            inputMode="numeric"
            placeholder="Barcode"
            value={v.barcode ?? ""}
            onCommit={(value) => void save({ barcode: value || null })}
          />
        ) : (
          <p className="truncate text-sm">{v.barcode ?? "No barcode"}</p>
        )}
      </div>
      <p className="tabular hidden text-right text-sm sm:block">{v.stock === null ? "—" : formatQty(v.stock)}</p>
      <div className="flex items-center gap-2 justify-self-end">
        <span className="tabular text-xs text-muted-foreground sm:hidden">{v.stock === null ? "" : `${formatQty(v.stock)} in stock`}</span>
        {canManage ? (
          <Switch
            checked={active}
            aria-label={active ? `Stop selling ${v.variant_label}` : `Sell ${v.variant_label} again`}
            onCheckedChange={async (next) => {
              setActive(next);
              if (!(await save({ is_active: next }))) setActive(!next);
            }}
          />
        ) : null}
      </div>
    </li>
  );
}

export function StyleSizesEditor({
  styleId,
  pricePaise,
  variants,
  canManage,
  outletName,
}: {
  styleId: string;
  pricePaise: number;
  variants: StyleVariantView[];
  canManage: boolean;
  /** Stock is shown for this outlet; null when the user cannot see stock. */
  outletName: string | null;
}) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [sizes, setSizes] = useState<string[]>([]);
  const [colours, setColours] = useState<string[]>([]);
  const [price, setPrice] = useState(paiseToRupees(pricePaise));

  const grid = buildStyleGrid(variants);
  // Rows in shop order: by size, then colour in the order added.
  const ordered = grid.rows.flatMap((r) => r.cells.filter((c): c is StyleVariantView => !!c)).concat(grid.repeats);
  const plan = planNewVariants(variants, sizes, colours);

  function submit(e: React.FormEvent) {
    e.preventDefault();
    run(() => addStyleVariantsAction({ style_id: styleId, sizes, colours, price, mrp: null, stock: [] }), {
      success: (d) => `${itemCount(d.count)} added`,
      onSuccess: (d) => {
        d.warnings.forEach((w) => toast.warning(w));
        setOpen(false);
        setSizes([]);
        setColours([]);
        router.refresh();
      },
    });
  }

  return (
    <section className="rounded-xl border bg-card">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b p-4">
        <div className="min-w-0">
          <h2 className="text-sm font-semibold">
            Sizes and colours <span className="tabular font-normal text-muted-foreground">({variants.length})</span>
          </h2>
          <p className="mt-0.5 text-xs text-muted-foreground">
            Bill a size by scanning its barcode, or search this design in billing and tap the size.
            {outletName ? ` Stock is at ${outletName}.` : ""}
          </p>
        </div>
        {canManage ? (
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              variant="ghost"
              disabled={pending}
              onClick={() =>
                run(() => syncStyleDetailsAction({ style_id: styleId }), {
                  success: (d) => `Name, HSN, GST and category copied to ${itemCount(d.count)}`,
                  onSuccess: () => router.refresh(),
                })
              }
              title="After changing this design's name, HSN, GST or category above"
            >
              Copy details to all sizes
            </Button>
            <Button type="button" variant="outline" onClick={() => setOpen(true)}>
              <Plus aria-hidden /> Add sizes or colours
            </Button>
          </div>
        ) : null}
      </div>
      {variants.length === 0 ? (
        <p className="p-4 text-sm text-muted-foreground">No sizes yet.</p>
      ) : (
        <>
          <div className="hidden grid-cols-[minmax(0,1fr)_7rem_11rem_5rem_auto] gap-x-3 border-b bg-muted/40 px-3 py-1.5 text-xs font-medium text-muted-foreground sm:grid">
            <span>Size / colour</span>
            <span>Price (₹)</span>
            <span>Barcode</span>
            <span className="text-right">Stock</span>
            <span className="w-9 text-right">{canManage ? "Sell" : ""}</span>
          </div>
          <ul aria-label="Sizes and colours">
            {ordered.map((v) => (
              <VariantRow key={v.id} v={v} canManage={canManage} />
            ))}
          </ul>
        </>
      )}

      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[calc(100dvh-1rem)] overflow-y-auto sm:max-w-lg">
          <form onSubmit={submit} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Add sizes or colours</DialogTitle>
              <DialogDescription>Every missing size and colour combination is made, with its own SKU and stock.</DialogDescription>
            </DialogHeader>
            <OptionChips id="style-add-sizes" label="New sizes" values={sizes} suggestions={SIZE_SUGGESTIONS} max={MAX_STYLE_SIZES} placeholder="Type a size" onChange={setSizes} />
            <OptionChips id="style-add-colours" label="New colours" values={colours} suggestions={COLOUR_CHIPS} max={MAX_STYLE_COLOURS} placeholder="Type a colour" onChange={setColours} />
            <div className="grid gap-1.5">
              <label htmlFor="style-add-price" className="text-sm font-medium">
                Price for each new one (₹)
              </label>
              <MoneyInput id="style-add-price" value={price} onChange={(e) => setPrice(e.target.value)} className="max-w-40" />
            </div>
            <p className="rounded-xl bg-muted/60 px-3 py-2.5 text-sm" aria-live="polite">
              {plan.combos.length === 0 ? "Pick a new size or colour." : `${itemCount(plan.combos.length)} will be made: ${plan.combos.map((c) => c.label).join(", ")}`}
            </p>
            <DialogFooter>
              <Button type="button" variant="ghost" onClick={() => setOpen(false)}>
                Cancel
              </Button>
              <SubmitButton pending={pending} pendingText="Adding…" disabled={plan.combos.length === 0}>
                Add {plan.combos.length > 0 ? itemCount(plan.combos.length) : ""}
              </SubmitButton>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** On a size: which style it belongs to. */
export function StyleMemberCard({ styleId, styleName, label }: { styleId: string; styleName: string; label: string | null }) {
  return (
    <section className="rounded-xl border bg-card p-4">
      <h2 className="text-sm font-semibold">Size {label ?? ""} of a style</h2>
      <p className="mt-0.5 text-sm text-muted-foreground">
        Part of{" "}
        <Link href={`/app/products/${styleId}`} className="font-medium text-primary underline-offset-4 hover:underline">
          {styleName}
        </Link>
        . Change all its sizes and colours there.
      </p>
    </section>
  );
}
