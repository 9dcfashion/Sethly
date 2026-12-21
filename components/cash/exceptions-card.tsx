import Link from "next/link";
import { ShieldAlert } from "lucide-react";
import { APPROVAL_KIND_LABELS, type ApprovalKind } from "@/lib/approvals/types";
import { PAYMENT_MODE_WORDS } from "@/lib/cash/drawer";
import type { Exceptions } from "@/lib/cash/types";
import { REFUSED_ACTION_WORDS, eventLine } from "@/lib/controls/types";
import { formatINR } from "@/lib/money";
import { cn } from "@/lib/utils";

const time = (iso: string) => new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" });

/** How many things the owner should look at. */
export function exceptionCount(x: Exceptions): number {
  return (
    x.approvals.count +
    x.bills_cancelled.count +
    x.reprints.count +
    x.mode_fixes.count +
    x.cash.shift_differences.length +
    x.cash.float_gaps.length +
    (x.refused?.count ?? 0) +
    (x.flagged_approvals?.length ?? 0) +
    (x.events?.list.length ?? 0)
  );
}

function Line({ children, danger }: { children: React.ReactNode; danger?: boolean }) {
  return <li className={cn("px-3 py-2 text-sm", danger && "bg-red-50 text-red-900")}>{children}</li>;
}

/**
 * The day's exceptions, the way an owner checks them at night: cash differences,
 * bills cancelled (red when printed or after cash was taken: that can hide a theft),
 * reprints, payment modes fixed, and every manager approval with both names.
 */
export function ExceptionsCard({ exceptions: x, className }: { exceptions: Exceptions; className?: string }) {
  const n = exceptionCount(x);
  return (
    <section aria-labelledby="exceptions-title" className={cn("rounded-2xl border bg-card p-4 shadow-xs sm:p-5", className)}>
      <h2 id="exceptions-title" className="flex items-center gap-2 font-semibold">
        <ShieldAlert className="size-4 text-rose-600" aria-hidden /> Exceptions
        <span className="text-sm font-normal text-muted-foreground">{n === 0 ? "none today" : n}</span>
      </h2>
      <p className="mb-3 text-xs text-muted-foreground">
        Paid out {formatINR(x.cash.paid_out_paise)} · taken out {formatINR(x.cash.pickup_paise)}
        {x.cash.cash_in_paise > 0 ? ` · put in ${formatINR(x.cash.cash_in_paise)}` : ""}
      </p>
      {n === 0 ? null : (
        <ul className="divide-y overflow-hidden rounded-xl border">
          {(x.flagged_approvals ?? []).map((f) => (
            <Line key={`fl-${f.id}`} danger>
              {f.approved_by_name}&apos;s PIN typed{f.device_label ? ` on ${f.device_label}` : ""} for {f.requested_by_name}
              {f.percent !== null && f.kind === "discount" ? ` (${Number(f.percent)}% off${f.amount_paise !== null ? `, ${formatINR(f.amount_paise)}` : ""})` : ""} at{" "}
              {time(f.created_at)} while {f.approved_by_name} had the app open on another device.
              <span className="block text-xs opacity-80">Flagged: a borrowed PIN? Change the PIN on Staff if so.</span>
            </Line>
          ))}
          {x.refused && x.refused.count > 0 ? (
            <Line danger={x.refused.count >= 2}>
              Refused attempts: {x.refused.count} ({x.refused.by_person.map((p) => `${p.name ?? "Someone"} ${p.count}`).join(", ")})
              <span className="block text-xs opacity-80">
                {x.refused.list
                  .slice(0, 4)
                  .map(
                    (r) =>
                      `${time(r.created_at)} ${r.by_name ?? ""}: ${r.kind === "pin_wrong" ? "wrong PIN" : (REFUSED_ACTION_WORDS[r.action ?? ""] ?? r.action ?? "")}${
                        r.kind === "denied" ? " (the owner said no)" : r.detail?.why === "expired" ? " (no answer)" : r.detail?.why === "backed_out" ? " (backed out)" : ""
                      }`,
                  )
                  .join(" · ")}
              </span>
            </Line>
          ) : null}
          {(x.events?.list ?? []).map((e) => (
            <Line key={`ev-${e.id}`} danger={e.kind === "alert"}>
              {e.kind === "denied"
                ? `${String(e.detail?.by ?? "The owner")} said no to ${e.by_name ?? "a cashier"}${e.document ? ` (${e.document})` : ""}${e.detail?.note ? `: ${String(e.detail.note)}` : ""}`
                : eventLine({ ...e, document_label: e.document }, formatINR)}
            </Line>
          ))}
          {x.cash.shift_differences.map((s) => (
            <Line key={`sd-${s.shift_no}`} danger={s.difference_paise < 0}>
              Shift {s.shift_no} ({s.by_name}): {s.difference_paise < 0 ? "short" : "over"} by {formatINR(Math.abs(s.difference_paise))}
              {s.reason ? <span className="text-muted-foreground"> · {s.reason}</span> : null}
            </Line>
          ))}
          {x.cash.float_gaps.map((g) => (
            <Line key={`fg-${g.shift_no}`} danger={g.gap_paise < 0}>
              Shift {g.shift_no} ({g.by_name}) started with {formatINR(g.float_paise)}, the last count left {formatINR(g.carried_paise)}
            </Line>
          ))}
          {x.bills_cancelled.list.map((b) => (
            <Line key={`bc-${b.id}`} danger={b.printed || b.cash_paise > 0}>
              Bill{" "}
              <Link href={`/app/sales/${b.id}`} className="font-medium underline-offset-4 hover:underline">
                {b.invoice_number}
              </Link>{" "}
              cancelled, {formatINR(b.total_paise)}, by {b.by_name} at {time(b.cancelled_at)}
              {b.printed ? " · after printing" : ""}
              {b.cash_paise > 0 ? ` · ${formatINR(b.cash_paise)} cash had been taken` : ""}
              {b.approved_by_name ? ` · approved by ${b.approved_by_name}` : ""}
              {b.reason ? <span className="block text-xs opacity-80">Reason: {b.reason}</span> : null}
            </Line>
          ))}
          {x.mode_fixes.list.map((f) => (
            <Line key={`mf-${f.id}`}>
              Bill{" "}
              <Link href={`/app/sales/${f.invoice_id}`} className="font-medium underline-offset-4 hover:underline">
                {f.invoice_number}
              </Link>
              : {formatINR(f.amount_paise)} {PAYMENT_MODE_WORDS[f.from_mode] ?? f.from_mode} → {PAYMENT_MODE_WORDS[f.to_mode] ?? f.to_mode} by {f.by_name}
              {f.approved_by_name ? `, approved by ${f.approved_by_name}` : ""}
              <span className="block text-xs text-muted-foreground">{f.reason}</span>
            </Line>
          ))}
          {x.reprints.list.map((r) => (
            <Line key={`rp-${r.invoice_id}-${r.print_no}`}>
              Bill{" "}
              <Link href={`/app/sales/${r.invoice_id}`} className="font-medium underline-offset-4 hover:underline">
                {r.invoice_number}
              </Link>{" "}
              reprinted (print {r.print_no}) by {r.by_name} at {time(r.printed_at)}
              {r.approved_by_name ? `, approved by ${r.approved_by_name}` : ""}
            </Line>
          ))}
          {x.approvals.list
            .filter((a) => a.kind !== "cancel_bill" && a.kind !== "reprint" && a.kind !== "payment_mode")
            .map((a) => (
              <Line key={`ap-${a.id}`}>
                {APPROVAL_KIND_LABELS[a.kind as ApprovalKind] ?? a.kind}
                {a.percent !== null && a.kind === "discount" ? ` ${Number(a.percent)}%` : ""}
                {a.amount_paise !== null && a.kind !== "discount" ? ` ${formatINR(a.amount_paise)}` : ""}
                {a.document ? ` · ${a.document}` : ""}: {a.requested_by_name} asked, {a.approved_by_name} approved
                {a.via === "remote" ? " from their phone" : ""} at {time(a.created_at)}
                {a.lines ? ` · on ${a.lines} item${a.lines === 1 ? "" : "s"} only` : ""}
                {a.used ? "" : " (not used)"}
                {a.reason ? <span className="block text-xs text-muted-foreground">Reason: {a.reason}</span> : null}
              </Line>
            ))}
        </ul>
      )}
    </section>
  );
}
