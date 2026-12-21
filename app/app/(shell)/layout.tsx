import Link from "next/link";
import { Logo, LogoMark, PoweredBy } from "@/components/brand";
import { AppTour } from "@/components/app/app-tour";
import { ApprovalsBell } from "@/components/controls/approvals-bell";
import { BottomNav } from "@/components/app/bottom-nav";
import { navModeOf, outletKindOf } from "@/components/app/nav";
import { NewBillButton, RailNav, SidebarNav } from "@/components/app/sidebar-nav";
import { BusinessSwitcher, OutletSwitcher, ShellDataProvider, UserMenu, type ShellData } from "@/components/app/topbar";
import { requireContext } from "@/lib/auth/context";

export default async function ShellLayout({ children }: { children: React.ReactNode }) {
  const ctx = await requireContext();
  // Fire and forget: "last active" on the staff page. Never blocks rendering.
  void ctx.supabase.rpc("touch_member_activity", { p_business_id: ctx.business.id }).then(() => undefined, () => undefined);

  const businessType = ctx.business.business_type;
  const data: ShellData = {
    userName: ctx.profile.full_name,
    userEmail: ctx.user.email,
    roleName: ctx.role.name,
    businessId: ctx.business.id,
    businessName: ctx.business.trade_name || ctx.business.legal_name,
    // Falls back to "retail" while the restaurant migration has not been applied.
    businessType: businessType === "restaurant" || businessType === "both" ? businessType : "retail",
    memberships: ctx.memberships.map((m) => ({ businessId: m.businessId, businessName: m.businessName, roleName: m.roleName })),
    outlets: ctx.outlets.map((o) => ({ id: o.id, name: o.name, kind: outletKindOf(o.kind) })),
    outletId: ctx.outlet?.id ?? null,
    outletKind: navModeOf(businessType, ctx.outlet?.kind),
    permissions: [...ctx.permissions],
    hasRooms: !!ctx.outlet?.has_rooms,
  };

  return (
    <ShellDataProvider data={data}>
      <div className="flex min-h-dvh bg-canvas">
        {/* Desktop: full sidebar */}
        <aside className="no-print sticky top-0 hidden h-dvh w-64 shrink-0 flex-col border-r bg-sidebar lg:flex">
          <div className="flex h-16 items-center px-5">
            <Logo href="/app" className="h-7" />
          </div>
          <div className="grid gap-3 px-3 pb-4">
            <BusinessSwitcher data={data} />
            <NewBillButton permissions={data.permissions} outletKind={data.outletKind} />
          </div>
          <div className="flex-1 overflow-y-auto px-3 pb-4">
            <SidebarNav permissions={data.permissions} outletKind={data.outletKind} outletCount={data.outlets.length} hasRooms={data.hasRooms} />
          </div>
          <PoweredBy className="border-t px-5 py-3" />
        </aside>

        {/* Tablet: icon rail */}
        <aside className="no-print sticky top-0 hidden h-dvh w-[88px] shrink-0 flex-col items-center border-r bg-sidebar md:flex lg:hidden">
          <div className="flex h-16 items-center">
            <Link href="/app" aria-label="Sethly home" className="rounded-md outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
              <LogoMark className="size-9" />
            </Link>
          </div>
          <div className="pb-3">
            <NewBillButton permissions={data.permissions} outletKind={data.outletKind} compact />
          </div>
          <div className="w-full flex-1 overflow-y-auto px-2 pb-4">
            <RailNav permissions={data.permissions} outletKind={data.outletKind} outletCount={data.outlets.length} hasRooms={data.hasRooms} />
          </div>
        </aside>

        <div className="flex min-w-0 flex-1 flex-col">
          <header className="no-print sticky top-0 z-30 flex h-16 items-center gap-2 border-b bg-background/95 px-4 backdrop-blur sm:px-6">
            <Logo href="/app" className="h-6 md:hidden" />
            <div className="hidden min-w-0 md:block lg:hidden">
              <BusinessSwitcher data={data} variant="inline" />
            </div>
            <div className="ml-auto flex items-center gap-2 sm:gap-3">
              {/* Wave 2: requests from cashiers ("Ask on their phone") and alerts, for approvers. */}
              {ctx.can("approvals.grant") ? <ApprovalsBell outletId={ctx.outlet?.id ?? null} /> : null}
              <OutletSwitcher data={data} />
              <UserMenu data={data} />
            </div>
          </header>
          {/* Bottom padding on phones keeps content clear of the bottom bar. */}
          <main className="mx-auto w-full max-w-7xl flex-1 px-4 pt-5 pb-28 sm:px-6 md:pb-8 lg:pt-6">{children}</main>
          <BottomNav data={data} />
          <AppTour data={data} completed={!!ctx.profile.tour_completed_at} />
        </div>
      </div>
    </ShellDataProvider>
  );
}
