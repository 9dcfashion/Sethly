import type { NoteCounts } from "./drawer";

/** What `cash_drawer_day()` returns (numbers already converted). */

export interface DrawerComponent {
  source: string;
  amount_paise: number;
  count: number;
}

export interface DrawerSummary {
  float_paise: number;
  expected_paise: number;
  components: DrawerComponent[];
}

export interface DrawerEntry {
  source: string;
  ref_id: string;
  invoice_id: string | null;
  label: string | null;
  amount_paise: number;
  happened_at: string;
  by_name: string | null;
  /** A cash payment already moved to another mode. */
  fixed: boolean;
}

export interface ModeTotal {
  mode: string;
  amount_paise: number;
}

/** Money in by mode (`drawer_modes()`): bills, khata receipts and advances taken. */
export interface DrawerModes {
  modes: ModeTotal[];
  /** Paid with an advance or a credit note: no money came in for these. Missing in older snapshots. */
  settled?: ModeTotal[];
  // Wave 2 (missing in older snapshots):
  /** Tips by mode (not part of the bills). */
  tips?: ModeTotal[];
  /** Payments that came in after the bill was paid another way, and what happened to them. */
  late_payments?: { in_paise: number; refunded_paise: number; kept_paise: number; open_paise: number };
  /** Money out by mode: refunds, advance refunds, supplier payments, paid-outs, late payments given back. */
  out?: Array<{ mode: string; kind: string; amount_paise: number }>;
  /** In − out per mode, each rupee once. */
  net?: ModeTotal[];
  /** Offline UPI not checked yet, and UPI checked and never received (already off "modes"). */
  checks?: { to_verify_paise: number; to_verify_count: number; not_received_paise: number };
  bill_count: number;
  bills_paise: number;
  credit_paise: number;
}

export interface ShiftReport {
  id: string;
  shift_no: number;
  shift_date: string;
  status: "open" | "closed";
  opened_by: string | null;
  opened_by_name: string | null;
  opened_at: string;
  closed_by_name: string | null;
  closed_at: string | null;
  opening_float_paise: number;
  carried_float_paise: number | null;
  counted_cash_paise: number | null;
  difference_paise: number | null;
  variance_reason: string | null;
  denominations: NoteCounts | null;
  generated_at: string;
  drawer: DrawerSummary;
  sales: DrawerModes;
}

export interface CashMovement {
  id: string;
  kind: "paid_out" | "pickup" | "cash_in" | "rider_float";
  amount_paise: number;
  category: string | null;
  note: string | null;
  taken_by_name: string | null;
  by_name: string | null;
  approved_by_name: string | null;
  created_at: string;
  voided: boolean;
  void_reason: string | null;
  shift_id: string | null;
  /** Float handed to a rider (wave 2). */
  rider_name?: string | null;
}

export interface ApprovalLogItem {
  id: string;
  kind: string;
  requested_by_name: string | null;
  approved_by_name: string | null;
  percent: number | null;
  amount_paise: number | null;
  reason: string | null;
  document: string | null;
  used: boolean;
  created_at: string;
  /** Wave 2: "remote" = approved on the approver's phone; flags e.g. approver_elsewhere. */
  via?: "pin" | "remote";
  device_label?: string | null;
  flags?: string[];
  lines?: number | null;
}

/** Wave 2 additions to a day's exceptions (missing in older snapshots). */
export interface ExceptionsW2 {
  refused?: {
    count: number;
    by_person: Array<{ name: string | null; count: number }>;
    list: Array<{ id: string; kind: string; action: string | null; by_name: string | null; document: string | null; created_at: string; detail?: Record<string, unknown> | null }>;
  };
  flagged_approvals?: Array<{
    id: string;
    kind: string;
    approved_by_name: string | null;
    requested_by_name: string | null;
    percent: number | null;
    amount_paise: number | null;
    document: string | null;
    device_label: string | null;
    created_at: string;
  }>;
  events?: {
    alerts: number;
    denied: number;
    backdated: number;
    after_close: number;
    /** Wave 3: pre-orders cancelled after they went for making. */
    orders_cancelled?: number;
    list: Array<{ id: string; kind: string; action: string | null; by_name: string | null; document: string | null; document_id: string | null; detail: Record<string, unknown>; created_at: string }>;
  };
}

export interface Exceptions extends ExceptionsW2 {
  approvals: { count: number; list: ApprovalLogItem[] };
  discounts_approved: number;
  bills_cancelled: {
    count: number;
    total_paise: number;
    after_print: number;
    cash_taken: number;
    list: Array<{
      id: string;
      invoice_number: string;
      total_paise: number;
      reason: string | null;
      cancelled_at: string;
      by_name: string | null;
      printed: boolean;
      cash_paise: number;
      approved_by_name: string | null;
      other_day: boolean;
    }>;
  };
  reprints: {
    count: number;
    bills: number;
    list: Array<{ invoice_id: string; invoice_number: string; print_no: number; by_name: string | null; approved_by_name: string | null; printed_at: string }>;
  };
  mode_fixes: {
    count: number;
    list: Array<{
      id: string;
      invoice_id: string;
      invoice_number: string;
      from_mode: string;
      to_mode: string;
      amount_paise: number;
      reason: string;
      by_name: string | null;
      approved_by_name: string | null;
      created_at: string;
    }>;
  };
  cash: {
    paid_out_paise: number;
    pickup_paise: number;
    cash_in_paise: number;
    voided: number;
    shift_differences: Array<{ shift_no: number; by_name: string | null; difference_paise: number; reason: string | null }>;
    float_gaps: Array<{ shift_no: number; by_name: string | null; float_paise: number; carried_paise: number; gap_paise: number }>;
  };
}

export interface DrawerDay {
  date: string;
  /** Wave 2: the outlet's business day now, and this day's window (missing before the migration). */
  business_today?: string;
  window?: { from: string; to: string; day_ends_at: string };
  riders?: Array<{ id: string; name: string; float_paise: number }>;
  closed: boolean;
  settings: { variance_reason_paise: number; free_reprints: number; lock_closed_days: boolean };
  float: { float_paise: number; source: "shift" | "carried" | "none"; carried_paise: number | null };
  drawer: DrawerSummary;
  entries: DrawerEntry[];
  modes: DrawerModes;
  open_shift: ShiftReport | null;
  shifts: ShiftReport[];
  movements: CashMovement[];
  exceptions: Exceptions;
}

/** The parts of a closed day's snapshot (day_closes.summary) this feature adds. */
export interface ClosedDrawer {
  drawer: (DrawerSummary & { float?: DrawerDay["float"] }) | null;
  drawer_modes: DrawerDay["modes"] | null;
  shifts: ShiftReport[];
  exceptions: Exceptions | null;
  z: {
    counted_cash_paise: number;
    difference_paise: number;
    variance_reason: string | null;
    closing_float_paise: number | null;
    taken_out_paise: number | null;
    denominations: NoteCounts | null;
  } | null;
}
