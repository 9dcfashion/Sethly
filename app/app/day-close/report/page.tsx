import type { Metadata } from "next";
import Link from "next/link";
import { redirect } from "next/navigation";
import { PrintNow } from "@/components/cash/print-now";
import { requireContext } from "@/lib/auth/context";
import { DENOMINATIONS, PAYMENT_MODE_WORDS, sourceLabel, variance } from "@/lib/cash/drawer";
import { loadClosedDrawer, loadDrawerDay } from "@/lib/cash/queries";
import type { DrawerModes, DrawerSummary, ShiftReport } from "@/lib/cash/types";
import { loadBusinessDay } from "@/lib/controls/queries";
import { istDateString } from "@/lib/dates";
import { loadDayClose } from "@/lib/day-close/queries";
import { formatDayLabel, resolveCloseDate } from "@/lib/day-close/summary";
import { formatINR } from "@/lib/money";
import type { NoteCounts } from "@/lib/cash/drawer";

export const metadata: Metadata = { title: "Cash report", robots: { index: false, follow: false } };

type SearchParams = Record<string, string | string[] | undefined>;
const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
const time = (iso: string | null) =>
  iso ? new Date(iso).toLocaleTimeString("en-IN", { hour: "numeric", minute: "2-digit", timeZone: "Asia/Kolkata" }) : "now";
const signed = (paise: number) => (paise < 0 ? `-${formatINR(-paise)}` : formatINR(paise));

function Row({ label, value, strong }: { label: string; value: string; strong?: boolean }) {
  return (
    <div className={strong ? "mt-1 flex justify-between border-t border-dashed pt-1 font-bold" : "flex justify-between gap-3"}>
      <span>{label}</span>
      <span className="tabular">{value}</span>
    </div>
  );
}

function Drawer({ drawer }: { drawer: DrawerSummary }) {
  return (
    <>
      <Row label="Cash at the start" value={formatINR(drawer.float_paise)} />
      {drawer.components.map((c) => (
        <Row key={c.source} label={`${sourceLabel(c.source)} (${c.count})`} value={signed(c.amount_paise)} />
      ))}
      <Row label="Should be in the drawer" value={formatINR(drawer.expected_paise)} strong />
    </>
  );
}

/** Money in by mode; then what was paid with an advance or a credit note (no money came in for it). */
function Modes({ sales }: { sales: Pick<DrawerModes, "modes" | "settled"> | undefined }) {
  const settled = sales?.settled ?? [];
  return (
    <>
      {(sales?.modes ?? []).map((m) => (
        <Row key={m.mode} label={PAYMENT_MODE_WORDS[m.mode] ?? m.mode} value={formatINR(m.amount_paise)} />
      ))}
      {settled.length > 0 ? <p className="mt-1">Paid earlier (no money in today):</p> : null}
      {settled.map((m) => (
        <Row key={`settled-${m.mode}`} label={PAYMENT_MODE_WORDS[m.mode] ?? m.mode} value={formatINR(m.amount_paise)} />
      ))}
    </>
  );
}

function Notes({ counts }: { counts: NoteCounts | null }) {
  if (!counts) return null;
  return (
    <>
      {DENOMINATIONS.filter((d) => (counts[`${d}`] ?? 0) > 0).map((d) => (
        <Row key={d} label={`₹${d} × ${counts[`${d}`]}`} value={formatINR(d * 100 * (counts[`${d}`] ?? 0))} />
      ))}
    </>
  );
}

function ShiftBlock({ s }: { s: ShiftReport }) {
  return (
    <section className="mt-3">
      <h2 className="font-bold">
        Shift {s.shift_no} · {s.opened_by_name}
      </h2>
      <p>
        {time(s.opened_at)} to {time(s.closed_at)}
      </p>
      <Drawer drawer={s.drawer} />
      <Modes sales={s.sales} />
      {s.counted_cash_paise !== null ? (
        <>
          <Row label="Counted" value={formatINR(s.counted_cash_paise)} />
          <Row label="Difference" value={variance(0, s.difference_paise ?? 0, formatINR).text} strong />
          {s.variance_reason ? <p>Reason: {s.variance_reason}</p> : null}
          <Notes counts={s.denominations} />
        </>
      ) : null}
    </section>
  );
}

/**
 * X report (a shift, or the day so far) and Z report (a closed day): a slip for the
 * 80 mm printer or A4, printed straight away.
 */
export default async function CashReportPage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const ctx = await requireContext();
  if (!ctx.can(["day.close", "reports.view"])) redirect("/app/no-access");
  const outlet = ctx.outlet;
  if (!outlet) redirect("/app/day-close");
  const sp = await searchParams;
  // The outlet's business day (a night shift past midnight is still that day).
  const date = resolveCloseDate(first(sp.date), (await loadBusinessDay(ctx, outlet.id)).today ?? istDateString());
  const shiftId = first(sp.shift);

  const [day, closedDrawer, close] = await Promise.all([
    loadDrawerDay(ctx, outlet.id, date),
    loadClosedDrawer(ctx, outlet.id, date),
    loadDayClose(ctx, { id: outlet.id, name: outlet.name }, date),
  ]);
  if (!day) redirect("/app/day-close");

  const shift = shiftId ? day.shifts.find((s) => s.id === shiftId) ?? null : null;
  const z = close && closedDrawer?.z ? closedDrawer : null;
  const title = shift ? `X report · shift ${shift.shift_no}` : z ? "Z report · day closed" : "X report · day so far";

  return (
    <div className="min-h-screen bg-zinc-100 p-4 print:bg-white print:p-0">
      <PrintNow backHref={`/app/day-close?date=${date}`} />
      <article className="mx-auto w-full max-w-[80mm] bg-white p-3 font-mono text-[12px] leading-snug text-black shadow print:shadow-none">
        <header className="mb-2 text-center">
          <p className="font-bold">{ctx.business.trade_name || ctx.business.legal_name}</p>
          <p>{outlet.name}</p>
          <p className="mt-1 font-bold">{title}</p>
          <p>{formatDayLabel(date)}</p>
          <p>Printed {time(new Date().toISOString())}</p>
        </header>

        {shift ? (
          <ShiftBlock s={shift} />
        ) : (
          <>
            <section>
              <h2 className="font-bold">Money in by mode</h2>
              <Modes sales={z?.drawer_modes ?? day.modes} />
              <Row label={`Bills (${(z?.drawer_modes ?? day.modes).bill_count})`} value={formatINR((z?.drawer_modes ?? day.modes).bills_paise)} />
              {(z?.drawer_modes ?? day.modes).credit_paise > 0 ? (
                <Row label="On tab / khata" value={formatINR((z?.drawer_modes ?? day.modes).credit_paise)} />
              ) : null}
            </section>
            <section className="mt-3">
              <h2 className="font-bold">Cash drawer</h2>
              <Drawer drawer={z?.drawer ?? day.drawer} />
              {z?.z ? (
                <>
                  <Row label="Counted" value={formatINR(z.z.counted_cash_paise)} />
                  <Row label="Difference" value={variance(0, z.z.difference_paise, formatINR).text} strong />
                  {z.z.variance_reason ? <p>Reason: {z.z.variance_reason}</p> : null}
                  {z.z.closing_float_paise !== null ? <Row label="Left for tomorrow" value={formatINR(z.z.closing_float_paise)} /> : null}
                  {z.z.taken_out_paise !== null ? <Row label="With owner / to bank" value={formatINR(z.z.taken_out_paise)} /> : null}
                  <Notes counts={z.z.denominations} />
                </>
              ) : null}
            </section>
            {(z?.shifts ?? day.shifts).map((s) => (
              <ShiftBlock key={s.id} s={s} />
            ))}
            {(() => {
              const x = z?.exceptions ?? day.exceptions;
              return (
                <section className="mt-3">
                  <h2 className="font-bold">Exceptions</h2>
                  <Row label="Paid out" value={formatINR(x.cash.paid_out_paise)} />
                  <Row label="Taken out" value={formatINR(x.cash.pickup_paise)} />
                  <Row label="Discounts over limit" value={String(x.discounts_approved)} />
                  <Row label={`Bills cancelled (${x.bills_cancelled.count})`} value={formatINR(x.bills_cancelled.total_paise)} />
                  {x.bills_cancelled.list.map((b) => (
                    <p key={b.id}>
                      · {b.invoice_number} {formatINR(b.total_paise)} {b.by_name} {time(b.cancelled_at)}
                      {b.printed ? " printed" : ""}
                      {b.cash_paise > 0 ? " cash taken" : ""}
                    </p>
                  ))}
                  <Row label="Reprints" value={String(x.reprints.count)} />
                  <Row label="Payment modes fixed" value={String(x.mode_fixes.count)} />
                  {x.mode_fixes.list.map((f) => (
                    <p key={f.id}>
                      · {f.invoice_number} {f.from_mode}→{f.to_mode} {formatINR(f.amount_paise)}
                    </p>
                  ))}
                </section>
              );
            })()}
            {close ? (
              <p className="mt-3 text-center">
                Closed by {close.closed_by_name ?? "staff"} at {time(close.created_at)}
              </p>
            ) : null}
          </>
        )}
      </article>
      <p className="mt-3 text-center text-sm print:hidden">
        <Link href={`/app/day-close?date=${date}`} className="text-primary underline-offset-4 hover:underline">
          Back to Day close
        </Link>
      </p>
    </div>
  );
}
