# Manager approvals and the cash drawer

Migrations: `supabase/migrations/20261219060000_controls_approvals.sql`, `20261219060100_controls_cash.sql`. Tests: `supabase/tests/27_controls.test.ts`.

## 1. "Ask the manager" (approval by PIN)

A cashier who goes over a limit asks on the spot: the manager taps their name on the cashier's screen and types their PIN. The approval row keeps who asked, who approved, what (kind, percent / amount, reason, document) and when. It is valid for 10 minutes and for one action (an order's discount covers that order's bills).

Who can approve: an active member with `approvals.grant` (Owner and Manager get it), access to the outlet, a PIN, and, for the kind, the underlying right (a discount within their own limit; `orders.void` for a dish; `sales.cancel` for a bill; `day.close` to change a closed day). PINs are 4 to 6 digits, hashed with scrypt on the app server (`lib/approvals/pin.ts`); the table `staff_pins` is readable by the service role only. Five wrong PINs lock it for 15 minutes; the owner unlocks it by setting it again (Staff → Set PIN). Everyone sets their own under **Approvals**.

### Using it from a new feature

Client:

```tsx
const approval = useApproval();                       // components/approvals/ask-manager-dialog.tsx
const ok = await approval.request("other", {          // kinds: lib/approvals/types.ts
  outletId, amountPaise, reason, documentType: "bill", documentId, documentLabel: "A/0012",
  summary: "One line telling the manager what they approve",
});
if (ok) await myAction({ ..., approval_id: ok.id });
// render {approval.dialog} once in the component
```

Server (SQL): inside your security-definer function call

```sql
perform public.use_approval(p_approval_id, array['your_kind'], v_business_id, auth.uid(), v_document_id, false);
```

It raises `approval_invalid` / `approval_used` / `approval_expired` when the approval does not fit, marks it used, and sets `sethly.approval_id` for the rest of the transaction. While that is set, `has_perm()` also answers yes for `orders.void` (kinds void_item, comp_item, cancel_order), `sales.cancel` (cancel_bill) and `sales.discount` (discount), and `max_discount_for()` allows the approved percent, for the person who asked only. To let a new kind stand for a permission, add it to `approval_grants_perm()`; add the kind to the check constraint and `grant_manager_approval()` (who may approve it).

Wired today: POS bill discount (`post_sales_invoice_approved`), order discount on the settle screen (`update_order_approved`, then any cashier may settle that order's bills), cancel a dish / give it free / cancel an order after the KOT (`*_approved` wrappers), cancel a bill (no `sales.cancel`, or its day is closed), reprints past the free count (`log_bill_print`), cash taken out of the drawer (`record_cash_movement`, kind cash_pickup), payment-mode fixes (`correct_payment_mode`).

## 2. Cash drawer (Day close)

- One open shift per outlet (one drawer). The first shift's float is counted; later shifts start from the last count, so the day's difference is the sum of the shifts' differences.
- Paid out (category + note), taken out by the owner / to the bank (the taker's PIN), cash put in. Entered by anyone with `sales.create` or `day.close`; a mistaken entry is taken back (kept, crossed out) until the shift closes.
- Expected cash = float + every row of `drawer_cash_entries(outlet, from, to)`.
- Close shift / close day: count by notes (₹500 … ₹1) or a total; a reason is required when the difference is above the business's threshold (default ₹100, Approvals → Rules). Closing the day also closes the open shift, stores the Z snapshot (`day_closes.summary`: drawer, modes, shifts, exceptions, z) and the cash left for tomorrow, locks the day's bills (`sales_invoices_day_lock`), and queues the night report plus an exceptions message (template `META_WA_EXCEPTIONS_TEMPLATE_NAME`, 9 params).
- X report: `/app/day-close/report?date=…&shift=…` (a shift) or `?date=…` (the day so far); Z report: the same link once the day is closed.

### Adding a cash source (khata receipts, advance receipts, store-credit refunds …)

Add one `union all` branch at the end of `public.drawer_cash_entries()` (marked "Other features") in a new migration that re-creates the function: columns `source text, ref_id uuid, invoice_id uuid, label text, amount_paise bigint (signed: + in, − out), happened_at timestamptz, user_id uuid`, filtered by `p_outlet_id` and `[p_from, p_to)`. Give the source a label in `SOURCE_LABELS` (`lib/cash/drawer.ts`; `khata_receipt`, `advance_receipt`, `refund_voucher`, `store_credit_refund` are already named). Shifts, X/Z reports and Day close pick it up. Cash collected against a bill with `record_sale_collection` (is_collection) is already counted as `cash_collection`.
