import Link from "next/link";
import { ClipboardList, Printer } from "lucide-react";
import { ProductionList } from "@/components/advances/production-list";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Button } from "@/components/ui/button";
import { requirePage } from "@/lib/auth/context";
import { loadProductionList } from "@/lib/advances/production";

export const metadata = { title: "Production list" };

/** For the baker / kitchen: open pre-orders due today and tomorrow (and anything late), by time. */
export default async function ProductionPage() {
  const ctx = await requirePage(["sales.create", "orders.take", "kitchen.use"]);
  const { groups, photos } = await loadProductionList(ctx);
  const count = groups.reduce((n, g) => n + g.rows.length, 0);

  return (
    <>
      <PageHeader
        title="Production list"
        description={count > 0 ? `${count} ${count === 1 ? "order" : "orders"} to make, earliest first.` : undefined}
        backHref="/app/preorders"
        actions={
          count > 0 ? (
            <Button asChild variant="outline">
              <Link href="/app/preorders/production/print" target="_blank">
                <Printer aria-hidden /> Print
              </Link>
            </Button>
          ) : null
        }
      />
      {count === 0 ? (
        <EmptyState icon={ClipboardList} title="Nothing to make for today or tomorrow" description="Pre-orders due today and tomorrow show here with their weight, message and design photo." />
      ) : (
        <ProductionList groups={groups} photos={photos} interactive />
      )}
    </>
  );
}
