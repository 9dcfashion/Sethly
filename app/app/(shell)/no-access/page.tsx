import { ShieldAlert } from "lucide-react";
import { LogRefusedPage } from "@/components/controls/log-refused-page";
import { EmptyState } from "@/components/shared/empty-state";
import { requireContext } from "@/lib/auth/context";

export const metadata = { title: "No access" };

export default async function NoAccessPage() {
  const ctx = await requireContext();
  return (
    <>
      <EmptyState
        icon={ShieldAlert}
        title="You don't have access to this page"
        description="Your role does not include this section. Ask the owner of the business if you need it."
        className="mt-10"
      />
      {/* A refused attempt for the owner's log (wave 2 controls). */}
      {ctx.outlet ? <LogRefusedPage outletId={ctx.outlet.id} /> : null}
    </>
  );
}
