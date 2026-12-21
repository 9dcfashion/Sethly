"use client";

import { createContext, useContext, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useAppRouter as useRouter } from "@/lib/use-app-router";
import {
  Check,
  ChevronDown,
  ChevronsUpDown,
  Compass,
  LogOut,
  Plus,
  Store,
  UtensilsCrossed,
} from "lucide-react";
import { startAppTour } from "./tour-steps";
import { signOutAction } from "@/app/(auth)/actions";
import { switchBusinessAction, switchOutletAction } from "@/app/app/actions";
import { PoweredBy } from "@/components/brand";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";
import type { BusinessType } from "@/lib/types/db";
import { NAV_GROUPS, TINTS, allowedItems, isActivePath, type NavMode, type OutletKind } from "./nav";

export interface ShellData {
  userName: string;
  userEmail: string;
  roleName: string;
  businessId: string;
  businessName: string;
  businessType: BusinessType;
  memberships: Array<{ businessId: string; businessName: string; roleName: string }>;
  outlets: Array<{ id: string; name: string; kind: OutletKind }>;
  outletId: string | null;
  /** Kind of the active outlet: a restaurant outlet gets the restaurant navigation. */
  /** How the menus work at the outlet in use (see navModeOf). */
  outletKind: NavMode;
  permissions: string[];
  /** The outlet in use has rooms (lib/folio): "Rooms" shows in the menu. */
  hasRooms?: boolean;
}

const ShellDataContext = createContext<ShellData | null>(null);

/** Makes the shell data readable by client components inside the shell (for example the settings tabs). */
export function ShellDataProvider({ data, children }: { data: ShellData; children: React.ReactNode }) {
  return <ShellDataContext.Provider value={data}>{children}</ShellDataContext.Provider>;
}

/** The shell data, or null outside the app shell. */
export function useShellData(): ShellData | null {
  return useContext(ShellDataContext);
}

function OutletIcon({ kind, className }: { kind: OutletKind; className?: string }) {
  return kind === "restaurant" ? <UtensilsCrossed className={className} aria-hidden /> : <Store className={className} aria-hidden />;
}

export function initials(name: string): string {
  const parts = name.trim().split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] ?? "") + (parts.length > 1 ? (parts[parts.length - 1][0] ?? "") : "")).toUpperCase() || "?";
}

/** Shop initials in a navy tile, used wherever the business is named. */
function ShopAvatar({ name, className }: { name: string; className?: string }) {
  return (
    <span
      aria-hidden
      className={cn("flex size-9 shrink-0 items-center justify-center rounded-lg bg-navy text-xs font-bold text-white", className)}
    >
      {initials(name)}
    </span>
  );
}

export function BusinessSwitcher({ data, variant = "card" }: { data: ShellData; variant?: "card" | "inline" }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const single = data.memberships.length <= 1;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          disabled={pending}
          className={cn(
            "flex min-w-0 items-center gap-2.5 text-left outline-none focus-visible:ring-3 focus-visible:ring-ring/50 disabled:opacity-60",
            variant === "card"
              ? "w-full rounded-xl border bg-background p-2 shadow-xs hover:bg-muted/60"
              : "rounded-lg px-1.5 py-1 hover:bg-muted",
          )}
          aria-label="Switch business"
        >
          <ShopAvatar name={data.businessName} className={variant === "inline" ? "size-8" : undefined} />
          <span className="min-w-0 flex-1">
            <span className="block truncate text-sm font-semibold">{data.businessName}</span>
            <span className="block truncate text-xs text-muted-foreground">{data.roleName}</span>
          </span>
          {single ? (
            <ChevronDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          ) : (
            <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" aria-hidden />
          )}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-64">
        <DropdownMenuLabel>Your businesses</DropdownMenuLabel>
        {data.memberships.map((m) => (
          <DropdownMenuItem
            key={m.businessId}
            className="py-2"
            onSelect={() => {
              if (m.businessId === data.businessId) return;
              run(() => switchBusinessAction(m.businessId), {
                onSuccess: () => {
                  router.replace("/app");
                  router.refresh();
                },
              });
            }}
          >
            <span className="min-w-0 flex-1">
              <span className="block truncate font-medium">{m.businessName}</span>
              <span className="block text-xs text-muted-foreground">{m.roleName}</span>
            </span>
            {m.businessId === data.businessId ? <Check className="size-4" aria-label="Current" /> : null}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        <DropdownMenuItem className="py-2" onSelect={() => router.push("/onboarding?new=1")}>
          <Plus aria-hidden /> Add another business
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function OutletSwitcher({ data }: { data: ShellData }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const current = data.outlets.find((o) => o.id === data.outletId);
  if (!current) return null;
  if (data.outlets.length === 1) {
    return (
      <span className="hidden items-center gap-1.5 rounded-full bg-muted px-3 py-1.5 text-xs font-medium text-muted-foreground sm:inline-flex">
        <OutletIcon kind={current.kind} className="size-3.5" /> <span className="max-w-40 truncate">{current.name}</span>
      </span>
    );
  }
  // Shops and restaurants have different sections, so a switch between the two starts from the home page.
  const mixed = data.outlets.some((o) => o.kind !== current.kind);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="outline" size="sm" className="rounded-full" disabled={pending} aria-label={`Outlet: ${current.name}. Switch outlet`}>
          <OutletIcon kind={current.kind} /> <span className="max-w-24 truncate sm:max-w-36">{current.name}</span>
          <ChevronDown className="text-muted-foreground" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-56">
        <DropdownMenuLabel>Working at</DropdownMenuLabel>
        {data.outlets.map((o) => (
          <DropdownMenuItem
            key={o.id}
            className="py-2"
            onSelect={() => {
              if (o.id === data.outletId) return;
              run(() => switchOutletAction(o.id), {
                onSuccess: () => {
                  if (o.kind !== current.kind) router.replace("/app");
                  router.refresh();
                },
              });
            }}
          >
            {mixed ? <OutletIcon kind={o.kind} className="text-muted-foreground" /> : null}
            <span className="flex-1 truncate">{o.name}</span>
            {o.id === data.outletId ? <Check className="size-4" aria-label="Current" /> : null}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export function UserMenu({ data }: { data: ShellData }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          className="flex size-10 items-center justify-center rounded-full bg-saffron/15 text-sm font-bold text-navy outline-none hover:bg-saffron/25 focus-visible:ring-3 focus-visible:ring-ring/50"
          aria-label="Account menu"
          data-tour="user-menu"
        >
          {initials(data.userName || data.userEmail)}
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-60">
        <DropdownMenuLabel className="font-normal">
          <span className="block truncate font-semibold">{data.userName || "Your account"}</span>
          <span className="block truncate text-xs text-muted-foreground">{data.userEmail}</span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        <DropdownMenuItem className="py-2" onSelect={() => startAppTour()}>
          <Compass aria-hidden /> Show me around
        </DropdownMenuItem>
        <DropdownMenuItem className="py-2" onSelect={() => void signOutAction()}>
          <LogOut aria-hidden /> Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * Phone "More" screen: a bottom sheet with every section as a big tile,
 * plus the business switcher and sign out. Easier to scan than a long menu.
 */
export function MoreSheet({ data, trigger }: { data: ShellData; trigger: React.ReactNode }) {
  const [open, setOpen] = useState(false);
  const pathname = usePathname();
  const items = allowedItems(data.permissions, data.outletKind, data.outlets.length, !!data.hasRooms);
  const close = () => setOpen(false);

  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>{trigger}</SheetTrigger>
      <SheetContent side="bottom" className="max-h-[88dvh] gap-0 rounded-t-3xl p-0">
        <div aria-hidden className="mx-auto mt-2.5 h-1.5 w-10 shrink-0 rounded-full bg-muted-foreground/25" />
        <div className="px-4 pt-3 pb-2">
          <SheetTitle className="text-lg font-bold">Menu</SheetTitle>
          <SheetDescription className="sr-only">All sections of Sethly</SheetDescription>
        </div>
        <div className="flex-1 overflow-y-auto px-4 pb-[calc(env(safe-area-inset-bottom)+1rem)]">
          <BusinessSwitcher data={data} />

          {NAV_GROUPS.map((group) => {
            const groupItems = items.filter((i) => i.group === group);
            if (groupItems.length === 0) return null;
            return (
              <section key={group} className="mt-5" aria-label={group}>
                <h3 className="mb-2 px-1 text-xs font-semibold tracking-wider text-muted-foreground uppercase">{group}</h3>
                <ul className="grid grid-cols-3 gap-2">
                  {groupItems.map((item) => {
                    const active = isActivePath(pathname, item.href);
                    return (
                      <li key={item.href}>
                        <Link
                          href={item.href}
                          onClick={close}
                          aria-current={active ? "page" : undefined}
                          className={cn(
                            "flex h-full min-h-24 flex-col items-center justify-center gap-2 rounded-2xl border bg-card p-2 text-center text-[13px] leading-tight font-semibold outline-none focus-visible:ring-3 focus-visible:ring-ring/50 active:scale-[0.98]",
                            active ? "border-navy bg-navy/5" : "bg-card",
                          )}
                        >
                          <span className={cn("flex size-11 items-center justify-center rounded-xl", TINTS[item.tint])}>
                            <item.icon className="size-[22px]" aria-hidden />
                          </span>
                          {item.label}
                        </Link>
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}

          <div className="mt-6 flex items-center gap-3 rounded-2xl border bg-muted/40 p-3">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-full bg-saffron/15 text-sm font-bold text-navy" aria-hidden>
              {initials(data.userName || data.userEmail)}
            </span>
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm font-semibold">{data.userName || "Your account"}</span>
              <span className="block truncate text-xs text-muted-foreground">{data.userEmail}</span>
            </span>
            <Button variant="outline" size="sm" onClick={() => void signOutAction()}>
              <LogOut aria-hidden /> Sign out
            </Button>
          </div>
          <PoweredBy className="mt-4 text-center" />
        </div>
      </SheetContent>
    </Sheet>
  );
}
