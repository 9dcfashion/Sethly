import "server-only";
import type { ReactNode } from "react";
import { Document, Font, Image, Page, StyleSheet, Text, View, renderToBuffer, type Styles } from "@react-pdf/renderer";
import { formatDate, istDateString } from "@/lib/dates";
import { pdfMoney, pdfSafeDeep, pdfText } from "@/lib/pdf/format";
import { detectPdfImageFormat } from "@/lib/pdf/render";
import { logoUrl } from "@/lib/storage";
import { describeRow } from "./messages";
import type { Statement, StatementRow } from "./types";

/** The shop details printed on the statement. */
export interface StatementBusiness {
  name: string;
  legal_name?: string | null;
  gstin: string | null;
  phone: string | null;
  address: string | null;
  upi_id: string | null;
  logo_path?: string | null;
}

interface PdfImage {
  data: Buffer;
  format: "png" | "jpg";
}

const NAVY = "#1F3864";
const LINE = "#000000";
const MUTED = "#52525b";
const BORDER = 0.8;
const BOLD = "Helvetica-Bold";

// Wrap long words whole, as the invoice does.
Font.registerHyphenationCallback((word) => [word]);

const s = StyleSheet.create({
  page: { paddingTop: 34, paddingBottom: 48, paddingHorizontal: 36, fontFamily: "Helvetica", fontSize: 9, color: NAVY },
  shop: { fontFamily: "Times-Bold", fontSize: 17 },
  shopSmall: { fontSize: 8, color: MUTED, marginTop: 1.5 },
  title: { fontFamily: BOLD, fontSize: 11, letterSpacing: 0.4, textAlign: "center", marginTop: 10, marginBottom: 8 },
  logo: { width: 46, height: 40, objectFit: "contain", marginRight: 10 },
  boxRow: { flexDirection: "row", borderWidth: BORDER, borderColor: LINE },
  box: { flex: 1, padding: 6 },
  boxRight: { borderLeftWidth: BORDER, borderLeftColor: LINE },
  label: { fontSize: 7.5, color: MUTED, marginBottom: 1.5 },
  strong: { fontFamily: BOLD },
  summary: { flexDirection: "row", marginTop: 8, borderWidth: BORDER, borderColor: LINE },
  summaryCell: { flex: 1, paddingVertical: 5, paddingHorizontal: 6 },
  summaryValue: { fontFamily: BOLD, fontSize: 10.5, marginTop: 1 },
  table: { marginTop: 10, borderLeftWidth: BORDER, borderLeftColor: LINE, borderTopWidth: BORDER, borderTopColor: LINE },
  tr: { flexDirection: "row" },
  th: { fontFamily: BOLD, backgroundColor: "#EEF2F8" },
  cell: {
    paddingHorizontal: 4,
    paddingVertical: 3,
    borderRightWidth: BORDER,
    borderRightColor: LINE,
    borderBottomWidth: BORDER,
    borderBottomColor: LINE,
    justifyContent: "center",
  },
  right: { textAlign: "right" },
  detail: { fontSize: 7.5, color: MUTED, marginTop: 1 },
  closing: { flexDirection: "row", justifyContent: "flex-end", marginTop: 8 },
  closingBox: { borderWidth: 1.2, borderColor: LINE, paddingVertical: 6, paddingHorizontal: 10, minWidth: 210 },
  closingValue: { fontFamily: BOLD, fontSize: 13, textAlign: "right", marginTop: 1 },
  sectionTitle: { fontFamily: BOLD, fontSize: 9.5, marginTop: 14, marginBottom: 4 },
  note: { fontSize: 8, color: MUTED, marginTop: 10 },
  empty: { padding: 10, textAlign: "center", color: MUTED },
  footer: { position: "absolute", bottom: 20, left: 36, right: 36, fontSize: 7, color: MUTED, flexDirection: "row", justifyContent: "space-between" },
});

type Style = Styles[string];

/** Column widths of the entries table (percent). */
const COLS = { date: "12%", details: "46%", debit: "14%", credit: "14%", balance: "14%" } as const;

/** A balance: owed as a plain amount, an advance marked "Adv". */
function balanceText(paise: number): string {
  return paise < 0 ? `${pdfMoney(-paise)} Adv` : pdfMoney(paise);
}

const amount = (paise: number) => (paise > 0 ? pdfMoney(paise) : "");

function Cell({ width, style, children, align }: { width: string; style?: Style | Style[]; align?: "right"; children?: ReactNode }) {
  const box: Style[] = [s.cell, { width }];
  if (style) box.push(...(Array.isArray(style) ? style : [style]));
  return (
    <View style={box}>
      {typeof children === "string" ? <Text style={align === "right" ? s.right : undefined}>{children}</Text> : children}
    </View>
  );
}

function EntryRow({ row }: { row: StatementRow }) {
  // Built from the row at render time, so it is made Helvetica-safe here (₹ → Rs.).
  const words = describeRow(row);
  return (
    <View style={s.tr} wrap={false}>
      <Cell width={COLS.date}>{formatDate(row.date)}</Cell>
      <Cell width={COLS.details}>
        <Text style={s.strong}>{pdfText(words.title)}</Text>
        {words.detail ? <Text style={s.detail}>{pdfText(words.detail)}</Text> : null}
      </Cell>
      <Cell width={COLS.debit} align="right">
        {amount(row.debit_paise)}
      </Cell>
      <Cell width={COLS.credit} align="right">
        {amount(row.credit_paise)}
      </Cell>
      <Cell width={COLS.balance} align="right">
        {balanceText(row.balance_paise)}
      </Cell>
    </View>
  );
}

/** Bills and returns of the period, for an office account's accounts team (C20). */
export function billsSummary(rows: readonly StatementRow[]) {
  let bills = 0;
  let returns = 0;
  let taxable = 0;
  let tax = 0;
  let total = 0;
  for (const row of rows) {
    if (row.kind === "bill") {
      bills += 1;
      total += row.debit_paise;
    } else if (row.kind === "return") {
      returns += 1;
      total -= row.credit_paise;
    } else continue;
    taxable += row.taxable_paise ?? 0;
    tax += row.tax_paise ?? 0;
  }
  return { bills, returns, taxablePaise: taxable, taxPaise: tax, totalPaise: total };
}

export interface StatementDocumentProps {
  /** Already passed through pdfSafeDeep(). */
  statement: Statement;
  business: StatementBusiness;
  logo?: PdfImage | null;
  generatedOn: string;
}

export function StatementDocument({ statement, business, logo, generatedOn }: StatementDocumentProps) {
  const c = statement.customer;
  const period = `${formatDate(statement.from)} to ${formatDate(statement.to)}`;
  const closing = statement.closing_paise;
  const sums = c.gstin ? billsSummary(statement.rows) : null;
  const shopLine = [business.address, business.phone ? `Ph: ${business.phone}` : null].filter(Boolean).join("  |  ");

  return (
    <Document title={`Khata statement ${c.name}`} author={business.name} subject={`Khata statement ${period}`} creator="Sethly" producer="Sethly">
      <Page size="A4" style={s.page}>
        <View style={s.footer} fixed>
          <Text>{`Khata statement of ${c.name}, ${period}. Made on ${formatDate(generatedOn)} with Sethly.`}</Text>
          <Text render={({ pageNumber, totalPages }) => `Page ${pageNumber} of ${totalPages}`} />
        </View>

        {/* Shop */}
        <View style={{ flexDirection: "row", alignItems: "center" }}>
          {/* eslint-disable-next-line jsx-a11y/alt-text */}
          {logo ? <Image src={logo} style={s.logo} /> : null}
          <View style={{ flex: 1 }}>
            <Text style={s.shop}>{business.name}</Text>
            {business.legal_name && business.legal_name !== business.name ? <Text style={s.shopSmall}>{business.legal_name}</Text> : null}
            {shopLine ? <Text style={s.shopSmall}>{shopLine}</Text> : null}
            {business.gstin ? <Text style={[s.shopSmall, s.strong]}>{`GSTIN: ${business.gstin}`}</Text> : null}
          </View>
        </View>

        <Text style={s.title}>KHATA STATEMENT</Text>

        {/* Customer | period */}
        <View style={s.boxRow}>
          <View style={s.box}>
            <Text style={s.label}>Customer</Text>
            <Text style={s.strong}>{c.name}</Text>
            {c.phone ? <Text>{`Ph: ${c.phone}`}</Text> : null}
            {c.gstin ? <Text>{`GSTIN: ${c.gstin}`}</Text> : null}
            {c.address ? <Text>{c.address}</Text> : null}
          </View>
          <View style={[s.box, s.boxRight]}>
            <Text style={s.label}>Period</Text>
            <Text style={s.strong}>{period}</Text>
            <Text style={[s.label, { marginTop: 5 }]}>Balance today</Text>
            <Text>{statement.balance_now_paise < 0 ? `Advance Rs. ${pdfMoney(-statement.balance_now_paise)}` : `Rs. ${pdfMoney(statement.balance_now_paise)}`}</Text>
          </View>
        </View>

        {/* Opening | added | paid | closing */}
        <View style={s.summary}>
          <View style={s.summaryCell}>
            <Text style={s.label}>Opening balance</Text>
            <Text style={s.summaryValue}>{balanceText(statement.opening_paise)}</Text>
          </View>
          <View style={[s.summaryCell, s.boxRight]}>
            <Text style={s.label}>Bills and other debits (+)</Text>
            <Text style={s.summaryValue}>{pdfMoney(statement.debit_paise)}</Text>
          </View>
          <View style={[s.summaryCell, s.boxRight]}>
            <Text style={s.label}>Payments and returns (-)</Text>
            <Text style={s.summaryValue}>{pdfMoney(statement.credit_paise)}</Text>
          </View>
          <View style={[s.summaryCell, s.boxRight]}>
            <Text style={s.label}>{closing < 0 ? "Advance at the end" : "Balance at the end"}</Text>
            <Text style={s.summaryValue}>{balanceText(closing)}</Text>
          </View>
        </View>

        {/* Entries. The header is fixed, so it repeats on every page the table reaches. */}
        <View style={s.table}>
          <View style={[s.tr, s.th]} fixed>
            <Cell width={COLS.date}>Date</Cell>
            <Cell width={COLS.details}>Details</Cell>
            <Cell width={COLS.debit} align="right">
              Debit (+)
            </Cell>
            <Cell width={COLS.credit} align="right">
              Credit (-)
            </Cell>
            <Cell width={COLS.balance} align="right">
              Balance
            </Cell>
          </View>
          <View style={s.tr} wrap={false}>
            <Cell width={COLS.date}>{formatDate(statement.from)}</Cell>
            <Cell width={COLS.details}>
              <Text style={s.strong}>Balance brought forward</Text>
            </Cell>
            <Cell width={COLS.debit} />
            <Cell width={COLS.credit} />
            <Cell width={COLS.balance} align="right">
              {balanceText(statement.opening_paise)}
            </Cell>
          </View>
          {statement.rows.length === 0 ? (
            <View style={s.tr}>
              <Cell width="100%">
                <Text style={s.empty}>No entries in this period.</Text>
              </Cell>
            </View>
          ) : (
            statement.rows.map((row) => <EntryRow key={`${row.kind}-${row.id}`} row={row} />)
          )}
          <View style={[s.tr, s.th]} wrap={false}>
            <Cell width={COLS.date} />
            <Cell width={COLS.details}>Total for the period</Cell>
            <Cell width={COLS.debit} align="right">
              {pdfMoney(statement.debit_paise)}
            </Cell>
            <Cell width={COLS.credit} align="right">
              {pdfMoney(statement.credit_paise)}
            </Cell>
            <Cell width={COLS.balance} align="right">
              {balanceText(closing)}
            </Cell>
          </View>
        </View>

        <View style={s.closing} wrap={false}>
          <View style={s.closingBox}>
            <Text style={s.label}>{closing < 0 ? `Advance with us on ${formatDate(statement.to)}` : `Balance due on ${formatDate(statement.to)}`}</Text>
            <Text style={s.closingValue}>{`Rs. ${pdfMoney(Math.abs(closing))}`}</Text>
          </View>
        </View>

        {sums ? (
          <View wrap={false}>
            <Text style={s.sectionTitle}>Bills in this period</Text>
            <View style={s.summary}>
              <View style={s.summaryCell}>
                <Text style={s.label}>Bills</Text>
                <Text style={s.summaryValue}>{sums.returns > 0 ? `${sums.bills} (${sums.returns} returns)` : String(sums.bills)}</Text>
              </View>
              <View style={[s.summaryCell, s.boxRight]}>
                <Text style={s.label}>Taxable value</Text>
                <Text style={s.summaryValue}>{pdfMoney(sums.taxablePaise)}</Text>
              </View>
              <View style={[s.summaryCell, s.boxRight]}>
                <Text style={s.label}>GST</Text>
                <Text style={s.summaryValue}>{pdfMoney(sums.taxPaise)}</Text>
              </View>
              <View style={[s.summaryCell, s.boxRight]}>
                <Text style={s.label}>Total billed</Text>
                <Text style={s.summaryValue}>{pdfMoney(sums.totalPaise)}</Text>
              </View>
            </View>
            <Text style={s.note}>Each bill is a separate GST invoice. Amounts are in rupees.</Text>
          </View>
        ) : (
          <Text style={s.note}>Amounts are in rupees. Debit (+) adds to what is owed; credit (-) lowers it. &quot;Adv&quot; is an advance with us.</Text>
        )}
        {business.upi_id && closing > 0 ? <Text style={s.note}>{`Pay by UPI to ${business.upi_id}`}</Text> : null}
      </Page>
    </Document>
  );
}

const LOGO_TIMEOUT_MS = 4000;
const LOGO_MAX_BYTES = 2 * 1024 * 1024;

/** The public logo as PNG/JPEG bytes. Any failure just means no logo. */
async function fetchLogo(path: string | null | undefined): Promise<PdfImage | null> {
  const url = logoUrl(path ?? null);
  if (!url) return null;
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(LOGO_TIMEOUT_MS), cache: "no-store" });
    if (!response.ok) return null;
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length === 0 || data.length > LOGO_MAX_BYTES) return null;
    const format = detectPdfImageFormat(data);
    return format ? { data, format } : null;
  } catch {
    return null;
  }
}

/** Renders the A4 khata statement on the server. */
export async function renderStatementPdf(statement: Statement, business: StatementBusiness): Promise<Buffer> {
  const logo = await fetchLogo(business.logo_path);
  return renderToBuffer(
    <StatementDocument statement={pdfSafeDeep(statement)} business={pdfSafeDeep(business)} logo={logo} generatedOn={istDateString()} />,
  );
}

/** "Mrs Sharma", 2026-12-01, 2026-12-31 → "Khata-Mrs-Sharma-2026-12-01-to-2026-12-31.pdf" */
export function statementPdfFilename(customerName: string, from: string, to: string): string {
  const name = pdfText(customerName)
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^A-Za-z0-9._-]+/g, "")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return `Khata-${name || "customer"}-${from}-to-${to}.pdf`;
}
