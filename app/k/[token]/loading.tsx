import { Skeleton } from "@/components/ui/skeleton";

/** The public khata: shop, the balance box, then the entries. */
export default function Loading() {
  return (
    <main role="status" aria-live="polite" aria-busy="true" className="mx-auto w-full max-w-2xl px-3 py-6 sm:px-4">
      <span className="sr-only">Loading the khata</span>
      <div className="flex items-center gap-3">
        <Skeleton className="size-12 rounded-lg" />
        <div>
          <Skeleton className="h-5 w-40" />
          <Skeleton className="mt-2 h-3.5 w-28" />
        </div>
      </div>
      <div className="mt-4 grid justify-items-center gap-3 rounded-xl border p-5">
        <Skeleton className="h-4 w-20" />
        <Skeleton className="h-10 w-44" />
        <Skeleton className="h-12 w-64 max-w-full" />
      </div>
      <div className="mt-4 grid gap-3 rounded-xl border p-4">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-10 w-full" />
        ))}
      </div>
    </main>
  );
}
