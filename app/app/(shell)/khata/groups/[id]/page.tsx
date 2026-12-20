import Link from "next/link";
import { notFound } from "next/navigation";
import { PeriodFilter } from "@/components/khata/khata-panel";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requirePage } from "@/lib/auth/context";
import { formatDate, istDateString } from "@/lib/dates";
import { mergeGroupStatements, resolvePeriod } from "@/lib/khata/logic";
import { describeRow } from "@/lib/khata/messages";
import { loadGroup, loadStatement } from "@/lib/khata/queries";
import type { Statement } from "@/lib/khata/types";
import { param, type SearchParams } from "@/lib/list";
import { formatINR } from "@/lib/money";
import { uuid } from "@/lib/validation/common";
import { BookOpenText } from "lucide-react";

export const metadata = { title: "Group statement" };

function Balance({ paise }: { paise: number }) {
  if (paise < 0) return <span className="tabular whitespace-nowrap text-emerald-700">{formatINR(-paise)} adv</span>;
  return <span className="tabular whitespace-nowrap font-medium">{formatINR(paise)}</span>;
}

/** One statement for a head office and its branches: every member's entries by date, one running balance. */
export default async function GroupStatementPage({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<SearchParams> }) {
  const ctx = await requirePage("customers.view");
  const { id } = await params;
  if (!uuid.safeParse(id).success) notFound();
  const group = await loadGroup(ctx, id);
  if (!group) notFound();
  const sp = await searchParams;
  const today = istDateString();
  const period = resolvePeriod(param(sp, "p"), today, { from: param(sp, "from"), to: param(sp, "to") });
  const statements = await Promise.all(group.members.map((m) => loadStatement(ctx, m.id, period.from, period.to)));
  const members = group.members.flatMap((m, i) => (statements[i] ? [{ id: m.id, name: m.name, statement: statements[i] as Statement }] : []));
  const merged = mergeGroupStatements(members);
  const base = `/app/khata/groups/${group.id}`;

  return (
    <>
      <PageHeader
        title={`${group.name}: group statement`}
        description={`${group.members.length} members · owes ${formatINR(Math.max(merged.closing_paise, 0))} on ${formatDate(period.to)}`}
        backHref={`/app/customers/${group.head_customer_id}`}
      />
      <div className="mb-4 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
        {members.map((m) => (
          <Link key={m.id} href={`/app/customers/${m.id}`} className="flex items-center justify-between rounded-xl border bg-card px-3 py-2 text-sm hover:bg-muted/40">
            <span className="truncate">
              {m.name}
              {m.id === group.head_customer_id ? <span className="text-muted-foreground"> (head office)</span> : null}
            </span>
            <Balance paise={Number(m.statement.balance_now_paise)} />
          </Link>
        ))}
      </div>
      <PeriodFilter base={base} active={period.key} from={period.from} to={period.to} />
      {merged.rows.length === 0 && merged.opening_paise === 0 ? (
        <EmptyState icon={BookOpenText} title="Nothing in this period" description="Bills and payments of every member show here. Pick another period above." />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-28">Date</TableHead>
                <TableHead>Member</TableHead>
                <TableHead>Details</TableHead>
                <TableHead className="text-right">Owes more (+)</TableHead>
                <TableHead className="text-right">Paid / less (−)</TableHead>
                <TableHead className="text-right">Balance</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              <TableRow className="bg-muted/30">
                <TableCell className="tabular">{formatDate(period.from)}</TableCell>
                <TableCell />
                <TableCell className="font-medium">Opening balance</TableCell>
                <TableCell />
                <TableCell />
                <TableCell className="text-right">
                  <Balance paise={merged.opening_paise} />
                </TableCell>
              </TableRow>
              {merged.rows.map((row) => {
                const words = describeRow(row);
                return (
                  <TableRow key={`${row.member_id}-${row.kind}-${row.id}`}>
                    <TableCell className="tabular align-top whitespace-nowrap">{formatDate(row.date)}</TableCell>
                    <TableCell className="align-top text-sm">{row.member_name}</TableCell>
                    <TableCell className="max-w-md align-top">
                      <span className="font-medium">{words.title}</span>
                      {words.detail ? <p className="text-xs whitespace-normal text-muted-foreground">{words.detail}</p> : null}
                    </TableCell>
                    <TableCell className="tabular text-right align-top">{row.debit_paise ? formatINR(row.debit_paise) : ""}</TableCell>
                    <TableCell className="tabular text-right align-top text-emerald-700">{row.credit_paise ? formatINR(row.credit_paise) : ""}</TableCell>
                    <TableCell className="text-right align-top">
                      <Balance paise={row.balance_paise} />
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
            <TableFooter>
              <TableRow>
                <TableCell />
                <TableCell />
                <TableCell className="font-semibold">Closing balance on {formatDate(period.to)}</TableCell>
                <TableCell className="tabular text-right">{formatINR(merged.debit_paise)}</TableCell>
                <TableCell className="tabular text-right">{formatINR(merged.credit_paise)}</TableCell>
                <TableCell className="text-right">
                  <Balance paise={merged.closing_paise} />
                </TableCell>
              </TableRow>
            </TableFooter>
          </Table>
        </div>
      )}
    </>
  );
}
