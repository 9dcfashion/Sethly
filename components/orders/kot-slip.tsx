import type { KotLine, KotView } from "@/lib/orders/kot";

/**
 * Extra slip styles for a KOT on top of `thermalCss` (components/invoice):
 * the table / token is printed big so the pass can read it from a distance.
 * Fixed text only (no user input), so it is safe to inject.
 */
export function kotCss(paper: 80 | 58): string {
  const base = paper === 80 ? 12 : 10;
  return `
.kot-heading { font-size: ${base + 14}px; font-weight: 800; line-height: 1.1; text-align: center; letter-spacing: 0.02em; margin: 1mm 0; }
.kot-station { font-weight: 800; text-transform: uppercase; border: 1px solid #000; padding: 0.4mm 1.2mm; display: inline-block; margin: 1mm 0 0.6mm; }
.kot-line { display: flex; gap: 2mm; margin: 0.6mm 0; break-inside: avoid; }
.kot-qty { flex-shrink: 0; min-width: 7mm; font-size: ${base + 3}px; font-weight: 800; }
.kot-name { flex: 1; font-size: ${base + 2}px; font-weight: 700; }
.kot-food { flex-shrink: 0; font-size: ${base - 1.5}px; font-weight: 700; }
.kot-sub { font-size: ${base}px; padding-left: 9mm; }
.kot-note { font-weight: 800; padding-left: 9mm; }
.kot-void .kot-name, .kot-void .kot-qty { text-decoration: line-through; }
`;
}

function Line({ line, cancelled = false }: { line: KotLine; cancelled?: boolean }) {
  return (
    <div className={cancelled ? "kot-void" : undefined}>
      <div className="kot-line">
        <span className="kot-qty">{line.quantity} x</span>
        <span className="kot-name">{line.name}</span>
        {line.food ? <span className="kot-food">{line.food}</span> : null}
      </div>
      {line.addons.map((a, i) => (
        <p key={`${i}-${a}`} className="kot-sub">
          + {a}
        </p>
      ))}
      {line.note ? <p className="kot-note">NOTE: {line.note}</p> : null}
    </div>
  );
}

/** The printed kitchen ticket. No prices: a KOT is not a bill. */
export function KotSlip({ view, reprint = false }: { view: KotView; reprint?: boolean }) {
  return (
    <article className="thermal" aria-label={`KOT ${view.kotNo}`}>
      {/* A ticket printed again (paper jam, lost slip) must not be cooked twice. */}
      {reprint ? <p className="thermal-center thermal-bold kot-station">REPRINT · already sent, do not prepare</p> : null}
      <p className="thermal-center thermal-title">Kitchen order ticket</p>
      <p className="kot-heading">{view.heading}</p>
      <p className="thermal-center thermal-bold">{view.orderLine}</p>
      {view.channelLine ? <p className="thermal-center thermal-bold">{view.channelLine}</p> : null}
      <div className="thermal-rule" />
      <div className="thermal-row">
        <span className="thermal-bold">KOT #{view.kotNo}</span>
        <span className="thermal-amount">{view.time}</span>
      </div>
      <div className="thermal-row thermal-small">
        <span>{view.staff ? `By ${view.staff}` : ""}</span>
        <span className="thermal-amount">{view.date}</span>
      </div>
      {view.guest ? <p className="thermal-small">Guest: {view.guest}</p> : null}
      {view.address ? <p className="thermal-small">Deliver to: {view.address}</p> : null}
      <div className="thermal-rule" />

      {view.groups.length === 0 ? <p className="thermal-center">No dishes on this KOT any more.</p> : null}
      {view.groups.map((g, i) => (
        <section key={g.station ?? `group-${i}`}>
          {g.station && view.groups.length > 1 ? <p className="kot-station">{g.station}</p> : null}
          {g.lines.map((l) => (
            <Line key={l.id} line={l} />
          ))}
        </section>
      ))}

      {view.cancelled.length > 0 ? (
        <>
          <div className="thermal-rule" />
          <p className="thermal-bold">CANCELLED - DO NOT MAKE</p>
          {view.cancelled.map((l) => (
            <Line key={l.id} line={l} cancelled />
          ))}
        </>
      ) : null}

      {view.orderNote ? (
        <>
          <div className="thermal-rule" />
          <p className="thermal-bold">ORDER NOTE: {view.orderNote}</p>
        </>
      ) : null}
      <div className="thermal-rule" />
      <div className="thermal-row">
        <span>Dishes</span>
        <span className="thermal-amount thermal-bold">{view.itemTotal}</span>
      </div>
      <p className="thermal-center thermal-bold thermal-footer">KOT — not a bill</p>
    </article>
  );
}
