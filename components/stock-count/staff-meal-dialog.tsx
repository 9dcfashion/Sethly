"use client";

import { useState } from "react";
import { Search, UtensilsCrossed, X } from "lucide-react";
import { NativeSelect } from "@/components/shared/field";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { newClientUuid } from "@/lib/pos/uuid";
import { unitShort } from "@/lib/recipes/units";
import { postStaffMealAction } from "@/lib/stock-count/extras-actions";
import { useAction } from "@/lib/use-action";
import { useAppRouter as useRouter } from "@/lib/use-app-router";

interface Item {
  id: string;
  name: string;
  unit_code: string;
}

/**
 * "Staff meal" in one step (D29): pick what the staff ate and how many. Not a sale and no GST; it
 * leaves stock as a staff meal (staff welfare), separate from wastage.
 */
export function StaffMealDialog({ outlets, defaultOutletId, items }: { outlets: Array<{ id: string; name: string }>; defaultOutletId: string; items: Item[] }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [outletId, setOutletId] = useState(defaultOutletId);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<Array<Item & { quantity: string }>>([]);
  const [clientUuid, setClientUuid] = useState(newClientUuid);
  const term = query.trim().toLowerCase();
  const matches = term ? items.filter((i) => i.name.toLowerCase().includes(term) && !picked.some((p) => p.id === i.id)).slice(0, 6) : [];
  const ready = picked.filter((p) => Number(p.quantity) > 0);

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setClientUuid(newClientUuid());
          setPicked([]);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <UtensilsCrossed aria-hidden /> Staff meal
        </Button>
      </DialogTrigger>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-md">
        <DialogHeader>
          <DialogTitle>Staff meal</DialogTitle>
          <DialogDescription>What the staff ate. It leaves stock now; not a sale, no GST.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-3">
          {outlets.length > 1 ? (
            <NativeSelect className="h-11" aria-label="Outlet" value={outletId} onChange={(e) => setOutletId(e.target.value)}>
              {outlets.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.name}
                </option>
              ))}
            </NativeSelect>
          ) : null}
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden />
            <Input className="h-11 pl-9" placeholder="Search an item" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus aria-label="Search an item" />
          </div>
          {matches.length > 0 ? (
            <ul className="divide-y rounded-lg border">
              {matches.map((m) => (
                <li key={m.id}>
                  <button
                    type="button"
                    className="flex min-h-11 w-full items-center justify-between px-3 text-left text-sm hover:bg-muted"
                    onClick={() => {
                      setPicked((list) => [...list, { ...m, quantity: "1" }]);
                      setQuery("");
                    }}
                  >
                    {m.name} <span className="text-xs text-muted-foreground">{unitShort(m.unit_code)}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : null}
          {picked.length > 0 ? (
            <ul className="grid gap-2">
              {picked.map((p) => (
                <li key={p.id} className="flex items-center gap-2 rounded-lg border px-3 py-2">
                  <span className="min-w-0 flex-1 truncate text-sm font-medium">{p.name}</span>
                  <Input
                    inputMode="decimal"
                    className="tabular h-11 w-20 text-right"
                    aria-label={`How many ${p.name}`}
                    value={p.quantity}
                    onChange={(e) => setPicked((list) => list.map((x) => (x.id === p.id ? { ...x, quantity: e.target.value.replace(/[^\d.]/g, "") } : x)))}
                  />
                  <span className="text-xs text-muted-foreground">{unitShort(p.unit_code)}</span>
                  <Button type="button" variant="ghost" size="icon" className="size-10" aria-label={`Remove ${p.name}`} onClick={() => setPicked((list) => list.filter((x) => x.id !== p.id))}>
                    <X aria-hidden />
                  </Button>
                </li>
              ))}
            </ul>
          ) : null}
        </div>
        <DialogFooter>
          <Button
            type="button"
            className="h-11"
            disabled={pending || ready.length === 0}
            onClick={() =>
              run(
                () => postStaffMealAction({ client_uuid: clientUuid, outlet_id: outletId, note: null, items: ready.map((p) => ({ product_id: p.id, quantity: p.quantity })) }),
                {
                  success: "Staff meal saved",
                  onSuccess: () => {
                    setOpen(false);
                    router.refresh();
                  },
                },
              )
            }
          >
            Save staff meal
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
