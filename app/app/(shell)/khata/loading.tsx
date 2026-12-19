import { FiltersSkeleton, TableSkeleton } from "@/components/shared/skeletons";
import { Skeleton } from "@/components/ui/skeleton";

export default function Loading() {
  return (
    <div aria-busy="true" aria-label="Loading who owes you">
      <div className="mb-5 flex items-start justify-between gap-3">
        <div>
          <Skeleton className="mb-2 h-7 w-40" />
          <Skeleton className="h-4 w-64" />
        </div>
        <Skeleton className="h-8 w-32" />
      </div>
      <FiltersSkeleton count={1} />
      <TableSkeleton rows={8} columns={6} />
    </div>
  );
}
