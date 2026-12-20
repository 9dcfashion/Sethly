import Link from "next/link";
import { BanknoteArrowDown, CircleAlert, Gift, Percent, Receipt, Undo2, type LucideIcon } from "lucide-react";
import { DashCard, Muted, SalesHero } from "@/components/dashboard/cards";
import { VegMark } from "@/components/restaurant/veg-mark";
import { StatusBadge } from "@/components/shared/status-badge";
import { formatDayLabel, formatTimeIST, paymentModeName } from "@/lib/day-close/summary";
import type { DayItemEvent, DayStaffShare, DaySummary } from "@/lib/day-close/types";
import { formatINR, formatQty } from "@/lib/money";
import { CHANNEL, ORDER_STATUS, ORDER_TYPE, itemDisplayName, orderTitle } from "@/lib/restaurant/labels";
import { cn } from "@/lib/utils";

/*
 * The day's numbers, the same for a live day and a closed day's snapshot.
 * Server Components only (no state): the page composes them.
 */

function plural(n: number, one: string, many: string): string {
  return `${formatQty(n)} ${n === 1 ? one : many}`;
}

/** The navy headline card: sales, bills, average bill, orders or guests. */
export function DayHero({ summary }: { summary: DaySummary }) {
  const s = summary.sales;
  const stats = [
    { label: "Bills", value: formatQty(s.bill_count) },
    { label: "Average bill", value: formatINR(s.average_paise) },
    summary.orders.guests > 0
      ? { label: "Dine-in guests", value: formatQty(summary.orders.guests) }
      : { label: "Orders", value: formatQty(summary.orders.count) },
  ];
  return <SalesHero label={`Sales on ${formatDayLabel(summary.date)}`} total={formatINR(s.total_paise)} stats={stats} />;
}

/** Orders still open on the floor: they are not in the day's sales until they are billed. */
export function RunningOrdersAlert({ summary, canOpenOrders }: { summary: DaySummary; canOpenOrders: boolean }) {
  const running = summary.orders.running;
  if (running.count === 0) return null;
  return (
    <div role="status" className="mb-4 rounded-xl border border-amber-300 bg-amber-50 p-4 text-amber-950">
      <div className="flex items-start gap-2.5">
        <CircleAlert className="mt-0.5 size-5 shrink-0 text-amber-600" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="font-semibold">
            {running.count === 1 ? "1 order is still open" : `${running.count} orders are still open`}
            {running.amount_paise > 0 ? `, ${formatINR(running.amount_paise)} not billed yet` : ""}
          </p>
          <p className="mt-0.5 text-sm text-amber-900/80">
            Bill or cancel them before you close. Until they are billed they are not in the day&apos;s sales or cash.
          </p>
          <ul className="mt-3 grid gap-1.5 sm:grid-cols-2">
            {running.list.map((o) => {
              const title = orderTitle({ order_type: o.order_type, order_no: o.order_no, table_name: o.table_name });
              const body = (
                <>
                  <span className="min-w-0 truncate font-medium">
                    {title} <span className="font-normal text-amber-900/70">#{o.order_no}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-2">
                    <StatusBadge label={ORDER_STATUS[o.status]?.label ?? o.status} tone={ORDER_STATUS[o.status]?.tone ?? "gray"} />
                    <span className="tabular text-sm font-medium">{formatINR(o.amount_paise)}</span>
                  </span>
                </>
              );
              return (
                <li key={o.id}>
                  {canOpenOrders ? (
                    <Link
                      href={`/app/orders/${o.id}`}
                      className="flex min-h-11 items-center justify-between gap-2 rounded-lg bg-white/70 px-3 py-2 hover:bg-white"
                    >
                      {body}
                    </Link>
                  ) : (
                    <div className="flex min-h-11 items-center justify-between gap-2 rounded-lg bg-white/70 px-3 py-2">{body}</div>
                  )}
                </li>
              );
            })}
          </ul>
          {running.count > running.list.length ? (
            <p className="mt-2 text-xs">and {running.count - running.list.length} more.</p>
          ) : null}
        </div>
      </div>
    </div>
  );
}

/** How a bill was paid without money coming in that day. */
const SETTLED_WORDS: Readonly<Record<string, string>> = {
  advance: "an advance taken earlier",
  store_credit: "a credit note",
  exchange: "an old item in exchange",
  finance: "finance (EMI): the company pays later",
  bank_offer: "a bank offer: the bank pays later",
  voucher: "a gift voucher sold earlier",
  channel: "the app's payout (an app or marketplace order)",
};

/**
 * Money received by mode: on today's bills, as tab / khata payments and as advances
 * (and gift vouchers) taken today. Bills paid with an advance or a credit note are listed under the
 * total: no money came in for them today.
 */
export function PaymentsCard({ summary }: { summary: DaySummary }) {
  const { modes, received_paise, bills_paise, collections_paise, advances_paise, settled } = summary.payments;
  const showSplit = collections_paise > 0 || advances_paise !== 0;
  const showAdvances = advances_paise !== 0;
  return (
    <DashCard title="Payments" description="Money received, by how it was paid.">
      {modes.length === 0 ? (
        <Muted>No payments yet.</Muted>
      ) : (
        <table className="w-full text-sm">
          <thead className="sr-only sm:not-sr-only">
            <tr className="text-xs text-muted-foreground">
              <th className="pb-2 text-left font-medium">Mode</th>
              {showSplit ? <th className="hidden pb-2 text-right font-medium sm:table-cell">On bills</th> : null}
              {showSplit ? <th className="hidden pb-2 text-right font-medium sm:table-cell">Tab payments</th> : null}
              {showAdvances ? <th className="hidden pb-2 text-right font-medium sm:table-cell">Advances and vouchers</th> : null}
              <th className="pb-2 text-right font-medium">Total</th>
            </tr>
          </thead>
          <tbody className="divide-y border-y">
            {modes.map((m) => (
              <tr key={m.mode}>
                <td className="py-2.5 pr-3">
                  <span className="font-medium">{paymentModeName(m.mode)}</span>
                  {m.collections_paise > 0 || m.advances_paise !== 0 ? (
                    <span className="tabular block text-xs text-muted-foreground sm:hidden">
                      {formatINR(m.bills_paise)} on bills
                      {m.collections_paise > 0 ? ` + ${formatINR(m.collections_paise)} tab payments` : ""}
                      {m.advances_paise !== 0 ? ` + ${formatINR(m.advances_paise)} advances and vouchers` : ""}
                    </span>
                  ) : null}
                </td>
                {showSplit ? <td className="tabular hidden py-2.5 text-right sm:table-cell">{formatINR(m.bills_paise)}</td> : null}
                {showSplit ? (
                  <td className="tabular hidden py-2.5 text-right sm:table-cell">{formatINR(m.collections_paise)}</td>
                ) : null}
                {showAdvances ? (
                  <td className="tabular hidden py-2.5 text-right sm:table-cell">{formatINR(m.advances_paise)}</td>
                ) : null}
                <td className="tabular py-2.5 text-right font-semibold">{formatINR(m.total_paise)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr className="font-semibold">
              <td className="pt-2.5">Total received</td>
              {showSplit ? <td className="tabular hidden pt-2.5 text-right sm:table-cell">{formatINR(bills_paise)}</td> : null}
              {showSplit ? <td className="tabular hidden pt-2.5 text-right sm:table-cell">{formatINR(collections_paise)}</td> : null}
              {showAdvances ? <td className="tabular hidden pt-2.5 text-right sm:table-cell">{formatINR(advances_paise)}</td> : null}
              <td className="tabular pt-2.5 text-right">{formatINR(received_paise)}</td>
            </tr>
          </tfoot>
        </table>
      )}
      <dl className="mt-3 grid gap-2 text-sm">
        {settled.map((m) => (
          <div key={`settled-${m.mode}`} className="flex items-baseline justify-between gap-3 rounded-lg bg-muted px-3 py-2">
            <dt>
              Paid with {SETTLED_WORDS[m.mode] ?? m.mode} ({plural(m.count, "bill", "bills")}).{" "}
              <span className="text-muted-foreground">No money came in today.</span>
            </dt>
            <dd className="tabular font-medium">{formatINR(m.total_paise)}</dd>
          </div>
        ))}
        {(summary.payments.cheques_in_hand?.amount_paise ?? 0) > 0 ? (
          <div className="flex items-baseline justify-between gap-3 rounded-lg bg-muted px-3 py-2">
            <dt>
              Cheques in hand ({plural(summary.payments.cheques_in_hand?.count ?? 0, "cheque", "cheques")}).{" "}
              <span className="text-muted-foreground">Counted when they clear.</span>
            </dt>
            <dd className="tabular font-medium">{formatINR(summary.payments.cheques_in_hand?.amount_paise ?? 0)}</dd>
          </div>
        ) : null}
        {summary.tabs.total_paise > 0 ? (
          <div className="flex items-baseline justify-between gap-3 rounded-lg bg-muted px-3 py-2">
            <dt>Put on tabs ({plural(summary.tabs.count, "bill", "bills")})</dt>
            <dd className="tabular font-medium">{formatINR(summary.tabs.total_paise)}</dd>
          </div>
        ) : null}
        {summary.cancelled_bills.count > 0 ? (
          <div className="flex items-baseline justify-between gap-3 rounded-lg bg-muted px-3 py-2">
            <dt>Bills cancelled ({formatQty(summary.cancelled_bills.count)})</dt>
            <dd className="tabular font-medium">{formatINR(summary.cancelled_bills.total_paise)}</dd>
          </div>
        ) : null}
      </dl>
    </DashCard>
  );
}

function StaffList({ people, unit }: { people: DayStaffShare[]; unit: "items" | "bills" | "dishes" }) {
  if (people.length === 0) return null;
  const word = { items: ["item", "items"], bills: ["bill", "bills"], dishes: ["dish", "dishes"] }[unit];
  return (
    <ul className="mt-3 flex flex-wrap gap-1.5" aria-label="By staff">
      {people.map((p) => (
        <li key={p.user_id ?? p.name} className="rounded-full bg-muted px-3 py-1 text-sm">
          <span className="font-medium">{p.name}</span>{" "}
          <span className="tabular text-muted-foreground">
            {plural(p.count, word[0], word[1])} · {formatINR(p.amount_paise)}
          </span>
        </li>
      ))}
    </ul>
  );
}

function ItemList({ items }: { items: DayItemEvent[] }) {
  if (items.length === 0) return null;
  return (
    <ul className="mt-3 divide-y border-t">
      {items.map((i) => (
        <li key={i.id} className="py-2.5 text-sm">
          <div className="flex items-start justify-between gap-3">
            <p className="flex min-w-0 items-center gap-1.5 font-medium">
              <VegMark type={i.food_type} />
              <span className="truncate">
                {formatQty(i.quantity)} × {itemDisplayName(i)}
              </span>
            </p>
            <span className="tabular shrink-0 font-medium">{formatINR(i.amount_paise)}</span>
          </div>
          <p className="mt-0.5 text-xs text-muted-foreground">
            {i.reason ? <>“{i.reason}” · </> : null}
            {i.by_name} · order #{i.order_no}
            {i.happened_at ? ` · ${formatTimeIST(i.happened_at)}` : ""}
          </p>
        </li>
      ))}
    </ul>
  );
}

function Headline({ icon: Icon, text, amount, quiet }: { icon: LucideIcon; text: string; amount?: number; quiet: boolean }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <p className={cn("flex items-center gap-2 text-sm", quiet ? "text-muted-foreground" : "font-semibold")}>
        <Icon className={cn("size-4 shrink-0", quiet ? "text-muted-foreground" : "text-navy")} aria-hidden />
        {text}
      </p>
      {amount !== undefined && !quiet ? <span className="tabular font-semibold">{formatINR(amount)}</span> : null}
    </div>
  );
}

/** Items cancelled after they went to the kitchen, with who did it and why. */
export function VoidsCard({ summary }: { summary: DaySummary }) {
  const v = summary.voids;
  return (
    <DashCard title="Cancelled after KOT" description="Items the kitchen had, cancelled from a running order.">
      <Headline
        icon={Undo2}
        quiet={v.count === 0}
        text={v.count === 0 ? "Nothing cancelled after the KOT." : plural(v.count, "item", "items")}
        amount={v.amount_paise}
      />
      <StaffList people={v.by_staff} unit="items" />
      <ItemList items={v.items} />
    </DashCard>
  );
}

/** Dishes given free (comps), with who gave them and why. */
export function CompsCard({ summary }: { summary: DaySummary }) {
  const c = summary.comps;
  return (
    <DashCard title="Free dishes" description="Dishes given on the house, at menu price.">
      <Headline
        icon={Gift}
        quiet={c.count === 0}
        text={c.count === 0 ? "No dishes given free." : plural(c.count, "dish", "dishes")}
        amount={c.amount_paise}
      />
      <StaffList people={c.by_staff} unit="dishes" />
      <ItemList items={c.items} />
    </DashCard>
  );
}

/** Discounts on the day's bills, by who made the bill. */
export function DiscountsCard({ summary }: { summary: DaySummary }) {
  const d = summary.discounts;
  return (
    <DashCard title="Discounts" description="Given on the day's bills, by who made the bill.">
      <Headline
        icon={Percent}
        quiet={d.count === 0}
        text={d.count === 0 ? "No discounts given." : `On ${plural(d.count, "bill", "bills")}`}
        amount={d.amount_paise}
      />
      <StaffList people={d.by_staff} unit="bills" />
    </DashCard>
  );
}

/** Whole orders cancelled or turned down (a merge of two tables is not counted). */
export function CancelledOrdersCard({ summary }: { summary: DaySummary }) {
  const c = summary.orders.cancelled;
  return (
    <DashCard title="Cancelled orders" description="Whole orders cancelled, and QR orders turned down.">
      <Headline
        icon={Receipt}
        quiet={c.count === 0}
        text={
          c.count === 0
            ? "No orders cancelled."
            : `${plural(c.count, "order", "orders")}${c.after_kot > 0 ? `, ${formatQty(c.after_kot)} after the KOT` : ""}`
        }
      />
      {c.list.length > 0 ? (
        <ul className="mt-3 divide-y border-t">
          {c.list.map((o) => (
            <li key={o.id} className="py-2.5 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="font-medium">
                  #{o.order_no} · {ORDER_TYPE[o.order_type]?.label ?? o.order_type}
                </p>
                <span className="flex items-center gap-1.5">
                  {o.rejected ? <StatusBadge tone="gray" label="Turned down" /> : null}
                  {o.items_sent > 0 ? (
                    <StatusBadge tone="red" label={`${plural(o.items_sent, "item", "items")} sent · ${formatINR(o.sent_amount_paise)}`} />
                  ) : (
                    <StatusBadge tone="gray" label="Before KOT" />
                  )}
                </span>
              </div>
              <p className="mt-0.5 text-xs text-muted-foreground">
                {o.reason ? <>“{o.reason}” · </> : null}
                {o.by_name}
                {o.cancelled_at ? ` · ${formatTimeIST(o.cancelled_at)}` : ""}
              </p>
            </li>
          ))}
        </ul>
      ) : null}
    </DashCard>
  );
}

/** Orders by type (with what their bills came to) and by where they came from. */
export function OrdersCard({ summary }: { summary: DaySummary }) {
  const o = summary.orders;
  return (
    <DashCard title="Orders" description="Orders taken that day (cancelled ones left out).">
      {o.count === 0 ? (
        <Muted>No restaurant orders on this day. Bills made at the counter still count in sales.</Muted>
      ) : (
        <>
          <ul className="grid gap-2 sm:grid-cols-3">
            {o.by_type.map((t) => (
              <li key={t.order_type} className="rounded-xl bg-muted px-3 py-2.5">
                <p className="text-xs text-muted-foreground">{ORDER_TYPE[t.order_type]?.label ?? t.order_type}</p>
                <p className="tabular text-lg font-semibold">{formatQty(t.count)}</p>
                <p className="tabular text-xs text-muted-foreground">{formatINR(t.sales_paise)} paid</p>
              </li>
            ))}
          </ul>
          <ul className="mt-3 flex flex-wrap gap-1.5" aria-label="By channel">
            {o.by_channel.map((c) => (
              <li key={c.channel} className="rounded-full border px-3 py-1 text-sm">
                {CHANNEL[c.channel]?.label ?? c.channel} <span className="tabular font-semibold">{formatQty(c.count)}</span>
              </li>
            ))}
          </ul>
          {o.guests > 0 ? <p className="mt-3 text-sm text-muted-foreground">{plural(o.guests, "guest", "guests")} dined in.</p> : null}
        </>
      )}
    </DashCard>
  );
}

/** The five best sellers by quantity on the day's bills. */
export function TopDishesCard({ summary }: { summary: DaySummary }) {
  return (
    <DashCard title="Top dishes" description="Best sellers on the day's bills, by quantity.">
      {summary.top_dishes.length === 0 ? (
        <Muted>No dishes billed yet.</Muted>
      ) : (
        <ol className="divide-y">
          {summary.top_dishes.map((d, i) => (
            <li key={d.product_id || d.name} className="flex items-center gap-3 py-2.5 text-sm">
              <span className="tabular w-5 shrink-0 text-muted-foreground">{i + 1}</span>
              <VegMark type={d.food_type} />
              <span className="min-w-0 flex-1 truncate font-medium">{d.name}</span>
              <span className="tabular shrink-0 text-muted-foreground">{formatQty(d.quantity)} sold</span>
              <span className="tabular w-24 shrink-0 text-right font-medium">{formatINR(d.total_paise)}</span>
            </li>
          ))}
        </ol>
      )}
    </DashCard>
  );
}

/** Cash in and out of the drawer, down to what should be there. */
export function CashBreakdown({ summary, className }: { summary: DaySummary; className?: string }) {
  const c = summary.cash;
  const rows = [
    { label: "Cash on the day's bills", value: formatINR(c.bills_paise) },
    ...(c.collections_paise > 0 ? [{ label: "Tab and khata payments in cash", value: formatINR(c.collections_paise) }] : []),
    ...(c.advances_paise !== 0 ? [{ label: "Advances in cash", value: c.advances_paise < 0 ? `− ${formatINR(-c.advances_paise)}` : formatINR(c.advances_paise) }] : []),
    ...(c.tips_paise > 0 ? [{ label: "Tips in cash", value: formatINR(c.tips_paise) }] : []),
    ...(c.refunds_paise > 0 ? [{ label: "Cash refunds", value: `− ${formatINR(c.refunds_paise)}` }] : []),
  ];
  return (
    <dl className={cn("grid gap-1.5 text-sm", className)}>
      {rows.map((r) => (
        <div key={r.label} className="flex items-baseline justify-between gap-3">
          <dt className="text-muted-foreground">{r.label}</dt>
          <dd className="tabular">{r.value}</dd>
        </div>
      ))}
      <div className="mt-1 flex items-baseline justify-between gap-3 border-t pt-2.5">
        <dt className="flex items-center gap-1.5 font-semibold">
          <BanknoteArrowDown className="size-4 text-navy" aria-hidden /> Should be in the drawer
        </dt>
        <dd className="tabular text-lg font-bold">{formatINR(c.expected_paise)}</dd>
      </div>
    </dl>
  );
}

/** Every detail card, in reading order (phones: one column; desktop: two). */
export function DayDetails({ summary }: { summary: DaySummary }) {
  return (
    <div className="grid min-w-0 gap-4 xl:grid-cols-2">
      <PaymentsCard summary={summary} />
      <VoidsCard summary={summary} />
      <CompsCard summary={summary} />
      <DiscountsCard summary={summary} />
      <CancelledOrdersCard summary={summary} />
      <OrdersCard summary={summary} />
      <TopDishesCard summary={summary} />
    </div>
  );
}

