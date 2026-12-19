import Link from "next/link";
import { ShieldCheck } from "lucide-react";
import { ControlRulesForm, MyPinForm } from "@/components/approvals/pin-forms";
import { EmptyState } from "@/components/shared/empty-state";
import { PageHeader } from "@/components/shared/page-header";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { APPROVAL_KIND_LABELS, type ApprovalKind } from "@/lib/approvals/types";
import { requirePage } from "@/lib/auth/context";
import { addDays, formatDateTime, istDateString } from "@/lib/dates";
import { formatINR } from "@/lib/money";

export const metadata = { title: "Approvals" };

interface ApprovalRow {
  id: string;
  kind: string;
  requested_by: string | null;
  approved_by: string | null;
  percent: number | string | null;
  amount_paise: number | string | null;
  reason: string | null;
  document_type: string | null;
  document_id: string | null;
  document_label: string | null;
  used_at: string | null;
  created_at: string;
}

interface PrintRow {
  invoice_id: string;
  print_no: number;
  printed_by: string | null;
  approval_id: string | null;
  created_at: string;
  invoice: { invoice_number: string } | null;
}

/**
 * Manager approvals: my PIN, the rules (free reprints, cash difference that needs a
 * reason, closed-day lock), and the log of every approval and reprint of the last week
 * with both names.
 */
export default async function ApprovalsPage() {
  const ctx = await requirePage(["approvals.grant", "reports.view"]);
  // From the start of the IST day a week ago.
  const since = `${addDays(istDateString(), -7)}T00:00:00+05:30`;
  const canApprove = ctx.can("approvals.grant");

  const [approvalsRes, printsRes, pinRes, settingsRes] = await Promise.all([
    ctx.supabase
      .from("manager_approvals")
      .select("id, kind, requested_by, approved_by, percent, amount_paise, reason, document_type, document_id, document_label, used_at, created_at")
      .eq("business_id", ctx.business.id)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(200),
    ctx.supabase
      .from("bill_prints")
      .select("invoice_id, print_no, printed_by, approval_id, created_at, invoice:sales_invoices(invoice_number)")
      .eq("business_id", ctx.business.id)
      .gt("print_no", 1)
      .gte("created_at", since)
      .order("created_at", { ascending: false })
      .limit(200),
    canApprove ? ctx.supabase.rpc("staff_pin_status", { p_business_id: ctx.business.id }) : Promise.resolve({ data: [], error: null }),
    ctx.supabase.from("control_settings").select("free_reprints, variance_reason_paise, lock_closed_days").eq("business_id", ctx.business.id).maybeSingle(),
  ]);

  const approvals = (approvalsRes.data ?? []) as ApprovalRow[];
  const prints = (printsRes.data ?? []) as unknown as PrintRow[];
  const myPin = ((pinRes.data ?? []) as Array<{ user_id: string; locked: boolean }>).find((p) => p.user_id === ctx.user.id);
  const settings = (settingsRes.data as { free_reprints: number; variance_reason_paise: number; lock_closed_days: boolean } | null) ?? {
    free_reprints: 1,
    variance_reason_paise: 10000,
    lock_closed_days: true,
  };

  const ids = [...new Set([...approvals.flatMap((a) => [a.requested_by, a.approved_by]), ...prints.map((p) => p.printed_by)].filter((x): x is string => !!x))];
  const { data: people } = ids.length
    ? await ctx.supabase.from("profiles").select("id, full_name, email").in("id", ids)
    : { data: [] as Array<{ id: string; full_name: string | null; email: string | null }> };
  const names = new Map(((people ?? []) as Array<{ id: string; full_name: string | null; email: string | null }>).map((p) => [p.id, p.full_name?.trim() || p.email?.split("@")[0] || "Unknown"]));
  const nameOf = (id: string | null) => (id ? (names.get(id) ?? "Former staff") : "Former staff");
  const approverOf = new Map(approvals.map((a) => [a.id, a.approved_by]));

  return (
    <>
      <PageHeader
        title="Approvals"
        description="A manager approves on the cashier's own screen with a PIN: discounts over the limit, cancellations after KOT, cancelled bills, reprints, cash taken out."
      />

      <div className="grid gap-4 lg:grid-cols-2">
        {canApprove ? (
          <Card>
            <CardHeader>
              <CardTitle>My approval PIN</CardTitle>
              <CardDescription>
                {myPin
                  ? myPin.locked
                    ? "Locked after 5 wrong tries. Set a new PIN to unlock it."
                    : "Set. Change it any time."
                  : "Not set yet. Without a PIN nobody can ask you to approve."}
              </CardDescription>
            </CardHeader>
            <CardContent>
              <MyPinForm hasPin={!!myPin} />
            </CardContent>
          </Card>
        ) : null}
        {ctx.can("settings.manage") ? (
          <Card>
            <CardHeader>
              <CardTitle>Rules</CardTitle>
              <CardDescription>
                Managers&apos; PINs are set on <Link href="/app/staff" className="text-primary underline-offset-4 hover:underline">Staff</Link>.
              </CardDescription>
            </CardHeader>
            <CardContent>
              <ControlRulesForm
                freeReprints={Number(settings.free_reprints)}
                varianceRupees={Number(settings.variance_reason_paise) / 100}
                lockClosedDays={settings.lock_closed_days}
              />
            </CardContent>
          </Card>
        ) : null}
      </div>

      <section className="mt-6" aria-labelledby="log-title">
        <h2 id="log-title" className="mb-2 font-semibold">
          Last 7 days
        </h2>
        {approvals.length === 0 && prints.length === 0 ? (
          <EmptyState icon={ShieldCheck} title="No approvals yet" description="Approvals and reprints show here with who asked and who approved." />
        ) : (
          <ul className="divide-y rounded-xl border bg-card">
            {approvals.map((a) => (
              <li key={a.id} className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-0.5 px-3 py-2.5 text-sm">
                <span className="min-w-0">
                  <span className="font-medium">{APPROVAL_KIND_LABELS[a.kind as ApprovalKind] ?? a.kind}</span>
                  {a.kind === "discount" && a.percent !== null ? ` ${Number(a.percent)}%` : ""}
                  {a.kind !== "discount" && a.amount_paise !== null ? ` ${formatINR(Number(a.amount_paise))}` : ""}
                  {a.document_label ? (
                    a.document_type === "bill" && a.document_id ? (
                      <>
                        {" · "}
                        <Link href={`/app/sales/${a.document_id}`} className="text-primary underline-offset-4 hover:underline">
                          {a.document_label}
                        </Link>
                      </>
                    ) : (
                      ` · ${a.document_label}`
                    )
                  ) : null}
                  <span className="block text-xs text-muted-foreground">
                    {nameOf(a.requested_by)} asked · {nameOf(a.approved_by)} approved{a.used_at ? "" : " · not used"}
                    {a.reason ? ` · ${a.reason}` : ""}
                  </span>
                </span>
                <span className="text-xs text-muted-foreground">{formatDateTime(a.created_at)}</span>
              </li>
            ))}
            {prints.map((p) => (
              <li key={`${p.invoice_id}-${p.print_no}`} className="flex flex-wrap items-baseline justify-between gap-x-3 px-3 py-2.5 text-sm">
                <span className="min-w-0">
                  <span className="font-medium">Reprint {p.print_no - 1}</span>
                  {" · "}
                  <Link href={`/app/sales/${p.invoice_id}`} className="text-primary underline-offset-4 hover:underline">
                    {p.invoice?.invoice_number ?? "Bill"}
                  </Link>
                  <span className="block text-xs text-muted-foreground">
                    by {nameOf(p.printed_by)}
                    {p.approval_id ? ` · approved by ${nameOf(approverOf.get(p.approval_id) ?? null)}` : ""}
                  </span>
                </span>
                <span className="text-xs text-muted-foreground">{formatDateTime(p.created_at)}</span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </>
  );
}
