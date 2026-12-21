"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { cn } from "@/lib/utils";
import { NAV_GROUPS, allowedItems, isActivePath, primaryActionFor, secondaryActionFor, type NavMode, type PrimaryAction } from "./nav";

/**
 * The big orange button that sits above the menu: "New bill" on a shop,
 * "New order" on a restaurant outlet, and both side by side on a shop-and-café counter.
 */
export function NewBillButton({
  permissions,
  outletKind = "shop",
  compact = false,
  onNavigate,
}: {
  permissions: string[];
  outletKind?: NavMode;
  compact?: boolean;
  onNavigate?: () => void;
}) {
  const action = primaryActionFor(permissions, outletKind);
  if (!action) return null;
  const second = secondaryActionFor(permissions, outletKind);
  const button = (a: PrimaryAction, primary: boolean) => (
    <Link
      key={a.href}
      href={a.href}
      onClick={onNavigate}
      data-tour={primary ? "primary-action" : "second-action"}
      aria-label={compact ? a.label : undefined}
      className={cn(
        "flex items-center justify-center gap-2 rounded-xl bg-saffron font-semibold text-navy shadow-sm transition-colors outline-none hover:bg-saffron/90 focus-visible:ring-3 focus-visible:ring-ring/50",
        compact ? "size-12" : second ? "h-11 min-w-0 flex-1 gap-1.5 px-1.5 text-sm" : "h-11 w-full text-[15px]",
      )}
    >
      <a.icon className={cn("shrink-0", compact ? "size-6" : second ? "size-4" : "size-5")} aria-hidden />
      {compact ? null : <span className="truncate">{a.label}</span>}
    </Link>
  );
  if (!second) return button(action, true);
  return <div className={cn("flex gap-2", compact && "flex-col")}>{[button(action, true), button(second, false)]}</div>;
}

/** Desktop sidebar links, grouped. Hiding a link is UX only; pages re-check permissions. */
export function SidebarNav({
  permissions,
  outletKind = "shop",
  outletCount,
  hasRooms = false,
  onNavigate,
}: {
  permissions: string[];
  outletKind?: NavMode;
  /** Outlets this user can open: "Transfers" needs two. */
  outletCount?: number;
  /** The outlet in use has rooms: "Rooms" shows. */
  hasRooms?: boolean;
  onNavigate?: () => void;
}) {
  const pathname = usePathname();
  const items = allowedItems(permissions, outletKind, outletCount, hasRooms);

  return (
    <nav aria-label="Main" className="flex flex-col gap-5">
      {NAV_GROUPS.map((group) => {
        const groupItems = items.filter((i) => i.group === group);
        if (groupItems.length === 0) return null;
        return (
          <div key={group}>
            <p className="mb-1.5 px-3 text-[11px] font-semibold tracking-wider text-muted-foreground uppercase">{group}</p>
            <ul className="grid gap-0.5">
              {groupItems.map((item) => {
                const active = isActivePath(pathname, item.href);
                return (
                  <li key={item.href}>
                    <Link
                      href={item.href}
                      onClick={onNavigate}
                      data-tour={item.href}
                      aria-current={active ? "page" : undefined}
                      className={cn(
                        "flex h-10 items-center gap-3 rounded-lg px-3 text-sm font-medium transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                        active ? "bg-navy text-white shadow-sm" : "text-foreground/75 hover:bg-muted hover:text-foreground",
                      )}
                    >
                      <item.icon className="size-[18px] shrink-0" aria-hidden />
                      {item.label}
                    </Link>
                  </li>
                );
              })}
            </ul>
          </div>
        );
      })}
    </nav>
  );
}

/** Tablet rail: icon over a short label, one column. */
export function RailNav({
  permissions,
  outletKind = "shop",
  outletCount,
  hasRooms = false,
}: {
  permissions: string[];
  outletKind?: NavMode;
  outletCount?: number;
  hasRooms?: boolean;
}) {
  const pathname = usePathname();
  const items = allowedItems(permissions, outletKind, outletCount, hasRooms);

  return (
    <nav aria-label="Main">
      <ul className="grid gap-1">
        {items.map((item) => {
          const active = isActivePath(pathname, item.href);
          return (
            <li key={item.href}>
              <Link
                href={item.href}
                data-tour={item.href}
                aria-current={active ? "page" : undefined}
                className={cn(
                  "group flex flex-col items-center gap-1 rounded-xl px-1 py-2 text-center text-[11px] leading-tight font-semibold transition-colors outline-none focus-visible:ring-3 focus-visible:ring-ring/50",
                  active ? "text-navy" : "text-muted-foreground hover:text-foreground",
                )}
              >
                <span
                  className={cn(
                    "flex h-8 w-12 items-center justify-center rounded-full transition-colors",
                    active ? "bg-navy text-white" : "group-hover:bg-muted",
                  )}
                >
                  <item.icon className="size-5" aria-hidden />
                </span>
                {item.label}
              </Link>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
