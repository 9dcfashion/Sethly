import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { Clock, Download, Phone } from "lucide-react";
import { formatDate } from "@/lib/dates";
import { upiPaymentUri } from "@/lib/gst";
import { qrDataUrl } from "@/lib/invoices/qr";
import { PERIODS } from "@/lib/khata/logic";
import { describeRow } from "@/lib/khata/messages";
import { isKhataTokenShape, loadPublicStatement, publicPeriod } from "@/lib/khata/public";
import type { PublicStatement } from "@/lib/khata/types";
import { formatINR } from "@/lib/money";
import { rateLimitByIp } from "@/lib/rate-limit";
import { logoUrl } from "@/lib/storage";

export const dynamic = "force-dynamic";

// Never the shop or customer name in the title: this page must not leak into search results or link previews.
export const metadata: Metadata = {
  title: "Your khata",
  robots: { index: false, follow: false, nocache: true, googleBot: { index: false, follow: false } },
  referrer: "no-referrer",
};

const POWERED_BY = "Sethly · made by Nine Agents";
const DEFAULT_BRAND = "#1F3864";

function TooManyRequests() {
  return (
    <main className="mx-auto flex min-h-screen w-full max-w-md flex-1 flex-col items-center justify-center px-4 py-16 text-center">
      <Clock className="size-10 text-muted-foreground" aria-hidden />
      <h1 className="mt-4 text-lg font-semibold">Too many requests</h1>
      <p className="mt-2 text-sm text-muted-foreground">
        This page was opened too many times in a short while. Please wait a minute and try again.
      </p>
      <p className="mt-10 text-xs text-muted-foreground">{POWERED_BY}</p>
    </main>
  );
}

function signed(paise: number): string {
  return paise < 0 ? `-${formatINR(-paise)}` : formatINR(paise);
}

function balanceWords(paise: number): string {
  return paise < 0 ? `${formatINR(-paise)} advance` : formatINR(paise);
}

export default async function PublicKhataPage({
  params,
  searchParams,
}: {
  params: Promise<{ token: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { token } = await params;
  // Reject junk before it reaches the rate limiter or the database.
  if (!isKhataTokenShape(token)) notFound();
  if (!(await rateLimitByIp("khata:public", 60, 60))) return <TooManyRequests />;

  const sp = await searchParams;
  const p = Array.isArray(sp.p) ? sp.p[0] : sp.p;
  const period = publicPeriod(p);

  // Unknown and turned-off links both come back as null, and both get the same page.
  let statement: PublicStatement | null;
  try {
    statement = await loadPublicStatement(token, period);
  } catch (error) {
    console.error("[khata-public] could not load:", error instanceof Error ? error.message : "unknown error");
    throw new Error("Could not load this khata. Please try again.");
  }
  if (!statement) notFound();

  const shop = statement.business;
  const brand = shop.brand_color || DEFAULT_BRAND;
  const balance = statement.balance_now_paise;
  const customer = statement.customer.name;
  const payUri =
    shop.upi_id && balance > 0
      ? upiPaymentUri({ upiId: shop.upi_id, payeeName: shop.name, amountPaise: balance, note: `Khata ${customer}` })
      : null;
  const qr = payUri ? await qrDataUrl(payUri, 360) : null;
  const logo = logoUrl(shop.logo_path);
  const pdfHref = `/k/${token}/pdf?p=${period.key}`;
  const rows = [...statement.rows].reverse(); // newest first on a phone

  return (
    <main className="min-h-screen flex-1 bg-muted/40 pb-10">
      <div className="h-1.5" style={{ backgroundColor: brand }} />
      <div className="mx-auto w-full max-w-2xl px-3 pt-4 sm:px-4 sm:pt-6">
        <header className="flex items-center gap-3">
          {logo ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={logo} alt="" className="size-12 shrink-0 rounded-lg border bg-white object-contain" />
          ) : null}
          <div className="min-w-0">
            <p className="truncate text-base font-semibold">{shop.name}</p>
            <h1 className="truncate text-sm text-muted-foreground">Khata of {customer}</h1>
          </div>
        </header>

        {/* What is owed now, and how to pay it */}
        <section className="mt-4 rounded-xl border bg-card px-4 py-5 text-center" aria-labelledby="balance-title">
          <h2 id="balance-title" className="text-sm text-muted-foreground">
            {balance > 0 ? "You owe" : balance < 0 ? "Your advance with the shop" : "Your khata"}
          </h2>
          <p className={`tabular mt-1 text-4xl font-semibold tracking-tight ${balance > 0 ? "text-amber-700" : balance < 0 ? "text-emerald-700" : ""}`}>
            {balance === 0 ? "Nothing due" : formatINR(Math.abs(balance))}
          </p>
          <p className="mt-1 text-xs text-muted-foreground">As of today</p>

          {payUri ? (
            <div className="mt-4 grid justify-items-center gap-3">
              <a
                href={payUri}
                className="inline-flex h-12 w-full max-w-xs items-center justify-center rounded-lg px-5 text-base font-semibold text-white outline-none focus-visible:ring-3 focus-visible:ring-ring/50"
                style={{ backgroundColor: brand }}
              >
                Pay {formatINR(balance)} by UPI
              </a>
              {qr ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={qr} alt={`UPI QR code to pay ${formatINR(balance)}`} className="size-44 rounded-lg border bg-white p-1" />
              ) : null}
              <p className="text-xs break-all text-muted-foreground">
                Scan from another phone, or pay to UPI ID <span className="font-medium text-foreground">{shop.upi_id}</span>. You can also pay part of it.
              </p>
            </div>
          ) : null}
        </section>

        {/* Entries */}
        <section className="mt-4 rounded-xl border bg-card" aria-labelledby="entries-title">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-3">
            <h2 id="entries-title" className="text-sm font-semibold">
              {formatDate(statement.from)} to {formatDate(statement.to)}
            </h2>
            <a href={`${pdfHref}&download=1`} className="inline-flex items-center gap-1.5 text-sm font-medium text-primary hover:underline">
              <Download className="size-4" aria-hidden />
              Download statement (PDF)
            </a>
          </div>
          <nav aria-label="Period" className="flex gap-1.5 overflow-x-auto border-b px-4 py-2">
            {PERIODS.map((option) => (
              <Link
                key={option.key}
                href={`/k/${token}?p=${option.key}`}
                aria-current={option.key === period.key ? "page" : undefined}
                className={`shrink-0 rounded-full border px-3 py-1 text-xs font-medium ${
                  option.key === period.key ? "border-transparent text-white" : "text-muted-foreground hover:text-foreground"
                }`}
                style={option.key === period.key ? { backgroundColor: brand } : undefined}
              >
                {option.label}
              </Link>
            ))}
          </nav>

          {rows.length === 0 ? (
            <p className="px-4 py-6 text-center text-sm text-muted-foreground">No entries in this period.</p>
          ) : (
            <ul className="divide-y">
              {rows.map((row) => {
                const words = describeRow(row);
                const net = row.debit_paise - row.credit_paise;
                return (
                  <li key={`${row.kind}-${row.id}`} className="flex items-start justify-between gap-3 px-4 py-3">
                    <div className="min-w-0">
                      <p className="text-sm font-medium">{words.title}</p>
                      <p className="text-xs text-muted-foreground">
                        <span className="tabular">{formatDate(row.date)}</span>
                        {words.detail ? ` · ${words.detail}` : ""}
                      </p>
                    </div>
                    <div className="shrink-0 text-right">
                      <p className={`tabular text-sm font-semibold ${net > 0 ? "" : "text-emerald-700"}`}>
                        {net > 0 ? `+${formatINR(net)}` : net < 0 ? `-${formatINR(-net)}` : formatINR(0)}
                      </p>
                      <p className="tabular text-xs text-muted-foreground">Bal {balanceWords(row.balance_paise)}</p>
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
          <div className="flex items-center justify-between gap-3 border-t bg-muted/40 px-4 py-2.5 text-sm">
            <span className="text-muted-foreground">Balance on {formatDate(statement.from)}</span>
            <span className="tabular font-medium">{signed(statement.opening_paise)}</span>
          </div>
        </section>

        {shop.phone ? (
          <p className="mt-5 text-center text-sm">
            <a href={`tel:${shop.phone}`} className="inline-flex items-center gap-1.5 text-primary hover:underline">
              <Phone className="size-3.5" aria-hidden />
              Call the shop
            </a>
          </p>
        ) : null}
        <p className="mt-6 text-center text-xs text-muted-foreground">{POWERED_BY}</p>
      </div>
    </main>
  );
}
