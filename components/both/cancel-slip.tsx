import { formatQty } from "@/lib/money";

export interface CancelSlipView {
  /** "TABLE 4", "TOKEN 12". */
  heading: string;
  /** "Order #12 · KOT #7". */
  orderLine: string;
  time: string;
  date: string;
  staff: string | null;
  lines: Array<{ id: string; quantity: number; name: string; addons: string[]; note: string | null }>;
  reason: string | null;
}

/**
 * The cancel slip for the kitchen printer: a dish cancelled after its KOT went
 * in. Big "CANCELLED - DO NOT MAKE" so the cook stops. Uses the KOT slip styles
 * (kotCss on top of thermalCss). No prices: it is not a bill.
 */
export function CancelSlip({ view }: { view: CancelSlipView }) {
  return (
    <article className="thermal" aria-label="Cancelled dish">
      <p className="thermal-center thermal-title">Kitchen cancel slip</p>
      <p className="kot-heading">{view.heading}</p>
      <p className="thermal-center thermal-bold">{view.orderLine}</p>
      <div className="thermal-rule" />
      <p className="kot-heading">CANCELLED</p>
      <p className="thermal-center thermal-bold">DO NOT MAKE</p>
      <div className="thermal-rule" />
      {view.lines.map((l) => (
        <div key={l.id} className="kot-void">
          <div className="kot-line">
            <span className="kot-qty">{formatQty(l.quantity)} x</span>
            <span className="kot-name">{l.name}</span>
          </div>
          {l.addons.map((a, i) => (
            <p key={`${i}-${a}`} className="kot-sub">
              + {a}
            </p>
          ))}
          {l.note ? <p className="kot-note">NOTE: {l.note}</p> : null}
        </div>
      ))}
      {view.reason ? (
        <>
          <div className="thermal-rule" />
          <p className="thermal-bold">Reason: {view.reason}</p>
        </>
      ) : null}
      <div className="thermal-rule" />
      <div className="thermal-row">
        <span className="thermal-bold">{view.time}</span>
        <span className="thermal-amount">{view.date}</span>
      </div>
      {view.staff ? <p className="thermal-small">By {view.staff}</p> : null}
      <p className="thermal-center thermal-bold thermal-footer">Cancel slip — not a bill</p>
    </article>
  );
}
