import { beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { creditNoteFor, settleExchange, type BillLine } from "@/lib/exchange/math";
import {
  addMember,
  asService,
  asUser,
  createBusiness,
  createDb,
  createProduct,
  createUser,
  expectError,
  stockOf,
  type Db,
  type TestBusiness,
} from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

let db: Db;
let owner: string, manager: string, cashier: string, stranger: string;
let biz: TestBusiness, other: TestBusiness;
let shirt: string, kurta: string, tee: string, shoes: string, sandals: string, kids: string, shoes3499: string;

async function post(actor: string, lines: PayloadLine[], extra: Record<string, unknown> = {}) {
  const payload = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines, ...extra });
  return (await asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: actor, p: JSON.stringify(payload) }))) as { invoice_id: string; invoice_number: string };
}

async function itemsOf(invoiceId: string) {
  return (await db.query<any>(`select * from public.sales_invoice_items where invoice_id = $1 order by line_no`, [invoiceId])).rows;
}

/** Bills posted online are always dated today; move one back to test the return window. */
async function backdate(invoiceId: string, days: number) {
  await db.exec(`alter table public.sales_invoices disable trigger sales_invoices_guard`);
  await db.query(`update public.sales_invoices set invoice_date = public.ist_today() - $2::int where id = $1`, [invoiceId, days]);
  await db.exec(`alter table public.sales_invoices enable trigger sales_invoices_guard`);
}

interface ExchangeOpts {
  invoiceId: string;
  lines: Array<{ invoice_item_id: string; quantity: number | string; reason?: string; restock?: boolean }>;
  refundMode?: string | null;
  newLines?: PayloadLine[];
  pays?: Array<{ mode: string; amount_paise: number; reference?: string }>;
  overrideReason?: string;
  approvedBy?: string;
  clientUuid?: string;
  customerId?: string | null;
  business?: TestBusiness;
}

function exchangePayload(o: ExchangeOpts) {
  const b = o.business ?? biz;
  const clientUuid = o.clientUuid ?? randomUUID();
  const exchange = {
    invoice_id: o.invoiceId,
    lines: o.lines,
    refund_mode: o.refundMode === undefined ? "cash" : o.refundMode,
    override_reason: o.overrideReason ?? null,
    approved_by: o.approvedBy ?? null,
  };
  if (o.newLines) {
    const bill = buildInvoicePayload({
      businessId: b.id,
      outletId: b.outletId,
      lines: o.newLines,
      clientUuid,
      payments: o.pays ?? [],
      customerId: o.customerId ?? null,
    });
    return { ...bill, exchange };
  }
  return { business_id: b.id, outlet_id: b.outletId, client_uuid: clientUuid, exchange };
}

async function runExchange(actor: string, o: ExchangeOpts) {
  return (await asService(db, (s) => s.rpc("post_exchange", { p_actor: actor, p: JSON.stringify(exchangePayload(o)) }))) as any;
}

async function returnBill(actor: string, invoiceId: string) {
  return (await asUser(db, actor, (s) => s.rpc("return_bill", { p_invoice_id: invoiceId }))) as any;
}

/** The bill as the screen sees it, in the shape lib/exchange/math.ts takes. */
function toBillLines(bill: any): BillLine[] {
  return bill.lines.map((l: any) => ({
    id: l.id,
    quantity: String(l.quantity),
    taxablePaise: Number(l.taxable_paise),
    cgstPaise: Number(l.cgst_paise),
    sgstPaise: Number(l.sgst_paise),
    igstPaise: Number(l.igst_paise),
    cessPaise: Number(l.cess_paise),
    totalPaise: Number(l.total_paise),
    returned: {
      quantity: String(l.returned.quantity),
      taxablePaise: Number(l.returned.taxable_paise),
      cgstPaise: Number(l.returned.cgst_paise),
      sgstPaise: Number(l.returned.sgst_paise),
      igstPaise: Number(l.returned.igst_paise),
      cessPaise: Number(l.returned.cess_paise),
    },
    // wave 2: as lib/exchange/parse.ts reads return_bill (part lines like the database, price drops).
    gstRate: Number(l.gst_rate),
    cessRate: Number(l.cess_rate ?? 0),
    priceIncludesTax: typeof l.price_includes_tax === "boolean" ? l.price_includes_tax : undefined,
    valueCredited: l.value_credited
      ? {
          taxablePaise: Number(l.value_credited.taxable_paise),
          cgstPaise: Number(l.value_credited.cgst_paise),
          sgstPaise: Number(l.value_credited.sgst_paise),
          igstPaise: Number(l.value_credited.igst_paise),
          cessPaise: Number(l.value_credited.cess_paise),
        }
      : null,
  }));
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "owner@cloth.in", "Owner");
  manager = await createUser(db, "manager@cloth.in", "Manager");
  cashier = await createUser(db, "cashier@cloth.in", "Cashier");
  stranger = await createUser(db, "owner@other.in", "Other owner");
  biz = await createBusiness(db, owner, { prefix: "A" });
  other = await createBusiness(db, stranger, { prefix: "Z", name: "Other Traders" });
  await addMember(db, biz, manager, "manager");
  await addMember(db, biz, cashier, "cashier");
  shirt = await createProduct(db, biz, { name: "Shirt", gst_rate: 5, sale_price_paise: 1299_00, opening: 10 });
  kurta = await createProduct(db, biz, { name: "Kurta L", gst_rate: 18, sale_price_paise: 2999_00, opening: 10 });
  tee = await createProduct(db, biz, { name: "T-shirt", gst_rate: 5, sale_price_paise: 799_00, opening: 10 });
  shoes = await createProduct(db, biz, { name: "Sports shoes 8", gst_rate: 5, sale_price_paise: 2999_00, opening: 5 });
  sandals = await createProduct(db, biz, { name: "Sandals", gst_rate: 5, sale_price_paise: 1299_00, opening: 5 });
  kids = await createProduct(db, biz, { name: "Kids school shoes", gst_rate: 5, sale_price_paise: 899_00, opening: 5 });
  shoes3499 = await createProduct(db, biz, { name: "Runner 9", gst_rate: 18, sale_price_paise: 3499_00, opening: 5 });
});

describe("setup", () => {
  it("adds the store credit payment mode, the return window and the permissions", async () => {
    const b = (await db.query<any>(`select return_window_days, return_window_on, business_type from public.businesses where id = $1`, [biz.id])).rows[0];
    expect(b.return_window_days).toBe(7);
    expect(b.return_window_on).toBeNull();
    const perms = (await db.query<any>(
      `select r.system_key, rp.permission from public.role_permissions rp join public.roles r on r.id = rp.role_id
       where r.business_id = $1 and rp.permission in ('sales.exchange', 'sales.return_override') order by 1, 2`,
      [biz.id],
    )).rows.map((r) => `${r.system_key}:${r.permission}`);
    expect(perms).toEqual([
      "cashier:sales.exchange",
      "manager:sales.exchange",
      "manager:sales.return_override",
      "owner:sales.exchange",
      "owner:sales.return_override",
    ]);
  });

  it("signed-in users cannot call post_exchange directly", async () => {
    const r = await db.query<any>(`select has_function_privilege('authenticated', 'public.post_exchange(uuid, jsonb)', 'execute') as ok`);
    expect(r.rows[0].ok).toBe(false);
    const anon = await db.query<any>(`select has_function_privilege('anon', 'public.return_bill(uuid)', 'execute') as ok`);
    expect(anon.rows[0].ok).toBe(false);
  });
});

describe("C04 clothing exchange: sale shirt back, kurta out, one screen", () => {
  let invoiceId: string;

  it("values the shirt at the price paid (₹1,039.20), credit note at 5 %, kurta at 18 %, customer pays ₹1,960", async () => {
    // Shirt tag ₹1,299, Flat 20 % off → ₹1,039.20 (5 %), six days ago.
    // (The sale had the owner's 20 % sale discount; the cashier takes the exchange.)
    const sale = await post(owner, [{ productId: shirt, description: "Shirt", unitPricePaise: 1299_00, gstRate: 5, discountPaise: 259_80 }], {
      customer: { name: "Customer A", phone: "+919876500001" },
    });
    invoiceId = sale.invoice_id;
    await backdate(invoiceId, 6);
    const [line] = await itemsOf(invoiceId);
    expect(Number(line.taxable_paise)).toBe(989_72);
    expect(Number(line.cgst_paise) + Number(line.sgst_paise)).toBe(49_48);

    // The screen works out the same numbers before saving.
    const bill = await returnBill(cashier, invoiceId);
    expect(bill.days_since_sale).toBe(6);
    expect(bill.window_days).toBe(7);
    const kurtaBill = buildInvoicePayload({ businessId: biz.id, outletId: biz.outletId, lines: [{ productId: kurta, unitPricePaise: 2999_00, gstRate: 18 }] });
    const note = creditNoteFor(
      { lines: toBillLines(bill), roundOffPaise: Number(bill.invoice.round_off_paise), returnedRoundOffPaise: Number(bill.returned_round_off_paise) },
      [{ lineId: line.id, quantity: 1 }],
      { roundOff: true },
    );
    const plan = settleExchange({ returnPaise: note.totalPaise, amountDuePaise: 0, newBillPaise: kurtaBill.total_paise, refundMode: "cash" });
    expect(kurtaBill.taxable_paise).toBe(2541_52);
    expect(kurtaBill.cgst_paise + kurtaBill.sgst_paise).toBe(457_48);
    expect(note.totalPaise).toBe(1039_00); // ₹1,039.20 back, the bill's own -0.20 round-off returned with it
    expect(plan.customerPaysPaise).toBe(1960_00);

    const shirtBefore = await stockOf(db, shirt, biz.outletId);
    const kurtaBefore = await stockOf(db, kurta, biz.outletId);
    const r = await runExchange(cashier, {
      invoiceId,
      lines: [{ invoice_item_id: line.id, quantity: 1, reason: "size", restock: true }],
      newLines: [{ productId: kurta, description: "Kurta L", unitPricePaise: 2999_00, gstRate: 18 }],
      pays: [{ mode: "upi", amount_paise: 1960_00 }],
    });
    expect(r.duplicate).toBe(false);
    expect(Number(r.return_paise)).toBe(note.totalPaise);
    expect(Number(r.applied_paise)).toBe(1039_00);
    expect(Number(r.customer_pays_paise)).toBe(1960_00);
    expect(Number(r.kept_paise)).toBe(0);

    // Credit note: own series, against the original bill, reverses 5 %.
    const cn = (await db.query<any>(`select * from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(cn.credit_note_number).toMatch(/^ACN\//);
    expect(cn.invoice_id).toBe(invoiceId);
    expect(Number(cn.taxable_paise)).toBe(989_72);
    expect(Number(cn.cgst_paise) + Number(cn.sgst_paise)).toBe(49_48);
    expect(Number(cn.total_paise)).toBe(1039_00);
    expect(Number(cn.adjusted_against_due_paise)).toBe(1039_00); // set against the new bill
    expect(Number(cn.refund_paise)).toBe(0);
    expect(cn.reason).toBe("Exchange: wrong size");
    const cnItems = (await db.query<any>(`select * from public.credit_note_items where credit_note_id = $1`, [r.credit_note_id])).rows;
    expect(cnItems[0].return_reason).toBe("size");
    expect(cnItems[0].restocked).toBe(true);
    expect(Number(cnItems[0].gst_rate)).toBe(5);

    // New bill: kurta at 18 %, paid by the credit note + UPI.
    const inv = (await db.query<any>(`select * from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect(Number(inv.total_paise)).toBe(2999_00);
    expect(Number(inv.taxable_paise)).toBe(2541_52);
    const pays = (await db.query<any>(`select mode, amount_paise, reference from public.sales_payments where invoice_id = $1 order by mode desc`, [r.invoice_id])).rows;
    expect(pays.map((p) => [p.mode, Number(p.amount_paise), p.reference])).toEqual([
      ["upi", 1960_00, null],
      ["store_credit", 1039_00, cn.credit_note_number],
    ]);

    // The credit was used up in full on the new bill.
    const sc = (await db.query<any>(`select * from public.store_credits where credit_note_id = $1`, [r.credit_note_id])).rows[0];
    expect(Number(sc.original_paise)).toBe(1039_00);
    expect(Number(sc.balance_paise)).toBe(0);
    expect(sc.customer_phone).toBe("+919876500001");

    // Stock: shirt back, kurta out.
    expect(await stockOf(db, shirt, biz.outletId)).toBe(shirtBefore + 1);
    expect(await stockOf(db, kurta, biz.outletId)).toBe(kurtaBefore - 1);

    const ex = (await db.query<any>(`select * from public.exchanges where id = $1`, [r.exchange_id])).rows[0];
    expect(ex.days_since_sale).toBe(6);
    expect(ex.outside_window).toBe(false);
    expect((await db.query(`select 1 from public.audit_log where action = 'sale.exchange' and entity_id = $1`, [r.exchange_id])).rows).toHaveLength(1);
  });

  it("is idempotent: the same request returns the same exchange", async () => {
    const sale = await post(owner, [{ productId: shirt, unitPricePaise: 1299_00, gstRate: 5 }]);
    const [line] = await itemsOf(sale.invoice_id);
    const clientUuid = randomUUID();
    const opts: ExchangeOpts = {
      invoiceId: sale.invoice_id,
      clientUuid,
      lines: [{ invoice_item_id: line.id, quantity: 1, reason: "changed_mind" }],
      newLines: [{ productId: kurta, unitPricePaise: 2999_00, gstRate: 18 }],
      pays: [{ mode: "cash", amount_paise: 1700_00 }],
    };
    const first = await runExchange(owner, opts);
    const again = await runExchange(owner, opts);
    expect(again.duplicate).toBe(true);
    expect(again.exchange_id).toBe(first.exchange_id);
    expect(again.invoice_id).toBe(first.invoice_id);
    expect((await db.query(`select 1 from public.credit_notes where invoice_id = $1`, [sale.invoice_id])).rows).toHaveLength(1);
  });

  it("refuses when the amounts the screen showed are out of date", async () => {
    const sale = await post(owner, [{ productId: shirt, unitPricePaise: 1299_00, gstRate: 5 }]);
    const [line] = await itemsOf(sale.invoice_id);
    await expectError(
      runExchange(owner, {
        invoiceId: sale.invoice_id,
        lines: [{ invoice_item_id: line.id, quantity: 1 }],
        newLines: [{ productId: kurta, unitPricePaise: 2999_00, gstRate: 18 }],
        pays: [{ mode: "cash", amount_paise: 1500_00 }],
      }),
      /customer pays ₹1700\.00 now, not ₹1500\.00/,
    );
    // Nothing was saved: no credit note, no number used.
    expect((await db.query(`select 1 from public.credit_notes where invoice_id = $1`, [sale.invoice_id])).rows).toHaveLength(0);
  });
});

describe("return window", () => {
  it("outside the window: a cashier is stopped, the owner (or a manager's approval) can allow it with a reason", async () => {
    const sale = await post(cashier, [{ productId: shirt, unitPricePaise: 1299_00, gstRate: 5 }]);
    await backdate(sale.invoice_id, 9);
    const [line] = await itemsOf(sale.invoice_id);
    const base: ExchangeOpts = { invoiceId: sale.invoice_id, lines: [{ invoice_item_id: line.id, quantity: 1, reason: "defect", restock: false }], refundMode: null };

    await expectError(runExchange(cashier, base), /9 days old and returns are accepted within 7 days/);
    await expectError(runExchange(owner, base), /Give a reason/);
    // The seam for the manager PIN: the server passes the approver after checking their PIN.
    await expectError(runExchange(cashier, { ...base, approvedBy: cashier, overrideReason: "Regular customer" }), /9 days old/);
    const r = await runExchange(cashier, { ...base, approvedBy: manager, overrideReason: "Regular customer, sole came off" });
    const ex = (await db.query<any>(`select * from public.exchanges where id = $1`, [r.exchange_id])).rows[0];
    expect(ex.outside_window).toBe(true);
    expect(ex.approved_by).toBe(manager);
    expect(ex.window_days).toBe(7);
    const audit = (await db.query<any>(`select after from public.audit_log where action = 'sale.return_override' and entity_id = $1`, [r.exchange_id])).rows;
    expect(audit).toHaveLength(1);
    expect(audit[0].after.reason).toBe("Regular customer, sole came off");
  });

  it("restaurants have no window unless the owner turns it on; 0 means same day only", async () => {
    const sale = await post(owner, [{ productId: shirt, unitPricePaise: 1299_00, gstRate: 5, quantity: 2 }]);
    await backdate(sale.invoice_id, 30);
    const [line] = await itemsOf(sale.invoice_id);
    await db.query(`update public.businesses set business_type = 'restaurant' where id = $1`, [biz.id]);
    try {
      expect((await returnBill(owner, sale.invoice_id)).window_days).toBeNull();
      await runExchange(cashier, { invoiceId: sale.invoice_id, lines: [{ invoice_item_id: line.id, quantity: 1 }] });
      await db.query(`update public.businesses set return_window_on = true, return_window_days = 0 where id = $1`, [biz.id]);
      expect((await returnBill(owner, sale.invoice_id)).window_days).toBe(0);
      await expectError(runExchange(cashier, { invoiceId: sale.invoice_id, lines: [{ invoice_item_id: line.id, quantity: 1 }] }), /30 days old/);
    } finally {
      await db.query(`update public.businesses set business_type = 'retail', return_window_on = null, return_window_days = 7 where id = $1`, [biz.id]);
    }
  });
});

describe("C04 Buy-2-Get-1: a returned T-shirt is credited at its share", () => {
  it("1 of '3 for ₹1,598' is ₹532.67; three returns add up to the bill exactly", async () => {
    const sale = await post(owner, [{ productId: tee, unitPricePaise: 799_00, gstRate: 5, quantity: 3, discountPaise: 799_00 }]);
    const inv = (await db.query<any>(`select * from public.sales_invoices where id = $1`, [sale.invoice_id])).rows[0];
    expect(Number(inv.total_paise)).toBe(1598_00);
    expect(Number(inv.taxable_paise)).toBe(1521_90);
    expect(Number(inv.cgst_paise) + Number(inv.sgst_paise)).toBe(76_10);
    const [line] = await itemsOf(sale.invoice_id);

    const totals: number[] = [];
    const lineTotals: number[] = [];
    for (let i = 0; i < 3; i++) {
      const bill = await returnBill(owner, sale.invoice_id);
      const preview = creditNoteFor(
        { lines: toBillLines(bill), roundOffPaise: Number(bill.invoice.round_off_paise), returnedRoundOffPaise: Number(bill.returned_round_off_paise) },
        [{ lineId: line.id, quantity: 1 }],
        { roundOff: true },
      );
      const r = await runExchange(owner, { invoiceId: sale.invoice_id, lines: [{ invoice_item_id: line.id, quantity: 1, reason: "changed_mind" }] });
      const cn = (await db.query<any>(`select * from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
      const item = (await db.query<any>(`select * from public.credit_note_items where credit_note_id = $1`, [r.credit_note_id])).rows[0];
      // The screen and the database agree to the paisa.
      expect(Number(cn.total_paise)).toBe(preview.totalPaise);
      expect(Number(cn.taxable_paise)).toBe(preview.taxablePaise);
      expect(Number(cn.cgst_paise)).toBe(preview.cgstPaise);
      expect(Number(cn.sgst_paise)).toBe(preview.sgstPaise);
      expect(Number(cn.round_off_paise)).toBe(preview.roundOffPaise);
      totals.push(Number(cn.total_paise));
      lineTotals.push(Number(item.total_paise));
    }
    expect(lineTotals).toEqual([532_67, 532_67, 532_66]);
    expect(totals).toEqual([533_00, 533_00, 532_00]); // rounded to the rupee; the last one squares it
    expect(totals.reduce((a, b) => a + b, 0)).toBe(1598_00);
  });
});

describe("C05 footwear: offer drops the rate, exchange moves it back up", () => {
  it("bill ₹4,747 (card ₹3,000 + cash ₹1,747); return ₹2,549.15 at 5 %, new pair ₹3,499 at 18 %, pays ₹950", async () => {
    const sale = await post(
      owner,
      [
        { productId: shoes, description: "Sports shoes 8", unitPricePaise: 2999_00, gstRate: 5, discountPaise: 449_85 },
        { productId: sandals, description: "Sandals", unitPricePaise: 1299_00, gstRate: 5 },
        { productId: kids, description: "Kids school shoes", unitPricePaise: 899_00, gstRate: 5 },
      ],
      { payments: [{ mode: "card", amount_paise: 3000_00 }, { mode: "cash", amount_paise: 1747_00 }] },
    );
    const inv = (await db.query<any>(`select * from public.sales_invoices where id = $1`, [sale.invoice_id])).rows[0];
    expect(Number(inv.total_paise)).toBe(4747_00);
    expect(Number(inv.round_off_paise)).toBe(-15);
    expect(Number(inv.cgst_paise) + Number(inv.sgst_paise)).toBe(226_04);
    await backdate(sale.invoice_id, 7);
    const [shoeLine] = await itemsOf(sale.invoice_id);
    expect(Number(shoeLine.taxable_paise)).toBe(2427_77);

    const r = await runExchange(cashier, {
      invoiceId: sale.invoice_id,
      lines: [{ invoice_item_id: shoeLine.id, quantity: 1, reason: "size", restock: true }],
      newLines: [{ productId: shoes3499, description: "Runner 9", unitPricePaise: 3499_00, gstRate: 18 }],
      pays: [{ mode: "cash", amount_paise: 950_00 }],
    });
    const cn = (await db.query<any>(`select * from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(Number(cn.taxable_paise)).toBe(2427_77);
    expect(Number(cn.cgst_paise) + Number(cn.sgst_paise)).toBe(121_38);
    expect(Number(cn.round_off_paise)).toBe(-15); // ₹2,549.15 → ₹2,549
    expect(Number(cn.total_paise)).toBe(2549_00);
    const newInv = (await db.query<any>(`select * from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect(Number(newInv.taxable_paise)).toBe(2965_26);
    expect(Number(newInv.cgst_paise) + Number(newInv.sgst_paise)).toBe(533_74);
    expect(Number(r.customer_pays_paise)).toBe(950_00);
  });

  it("a damaged pair is written off, not put back for sale", async () => {
    const sale = await post(owner, [{ productId: kids, unitPricePaise: 899_00, gstRate: 5 }]);
    const [line] = await itemsOf(sale.invoice_id);
    const before = await stockOf(db, kids, biz.outletId);
    const r = await runExchange(owner, { invoiceId: sale.invoice_id, lines: [{ invoice_item_id: line.id, quantity: 1, reason: "defect", restock: false }], refundMode: "upi" });
    expect(await stockOf(db, kids, biz.outletId)).toBe(before);
    const moves = (await db.query<any>(`select movement_type, quantity_delta::float as q, reason from public.stock_movements where source_id = $1 order by created_at, q desc`, [r.credit_note_id])).rows;
    expect(moves.map((m) => [m.movement_type, m.q, m.reason])).toEqual([
      ["sale_return", 1, null],
      ["adjustment", -1, "damage"],
    ]);
    const cn = (await db.query<any>(`select restock, refund_mode, refund_paise from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(cn.restock).toBe(false);
    expect(cn.refund_mode).toBe("upi");
    expect(Number(cn.refund_paise)).toBe(899_00);
  });
});

describe("khata and change", () => {
  it("a return against a khata bill first reduces what the customer owes", async () => {
    const customerId = randomUUID();
    await db.query(`insert into public.customers (id, business_id, name, phone) values ($1, $2, 'Khata Customer', '+919876500002')`, [customerId, biz.id]);
    const sale = await post(owner, [{ productId: shirt, unitPricePaise: 1299_00, gstRate: 5, quantity: 2 }], {
      customerId,
      customer: { name: "Khata Customer", phone: "+919876500002" },
      payments: [{ mode: "cash", amount_paise: 598_00 }, { mode: "credit", amount_paise: 2000_00 }],
    });
    const [line] = await itemsOf(sale.invoice_id);
    // One shirt (₹1,299) back for a kurta (₹2,999): all ₹1,299 goes off the ₹2,000 due; the kurta is paid in full.
    const r = await runExchange(owner, {
      invoiceId: sale.invoice_id,
      lines: [{ invoice_item_id: line.id, quantity: 1 }],
      newLines: [{ productId: kurta, unitPricePaise: 2999_00, gstRate: 18 }],
      pays: [{ mode: "cash", amount_paise: 2999_00 }],
      customerId,
    });
    expect(Number(r.set_against_due_paise)).toBe(1299_00);
    expect(Number(r.applied_paise)).toBe(0);
    const due = (await db.query<any>(`select amount_due_paise from public.sales_invoices where id = $1`, [sale.invoice_id])).rows[0];
    expect(Number(due.amount_due_paise)).toBe(701_00);
    expect((await db.query(`select 1 from public.store_credits where credit_note_id = $1`, [r.credit_note_id])).rows).toHaveLength(0);
  });

  it("a cheaper new item: the change is given back in cash (counted as a cash refund for the day)", async () => {
    const sale = await post(owner, [{ productId: kurta, unitPricePaise: 2999_00, gstRate: 18 }]);
    const [line] = await itemsOf(sale.invoice_id);
    const r = await runExchange(owner, {
      invoiceId: sale.invoice_id,
      lines: [{ invoice_item_id: line.id, quantity: 1, reason: "size" }],
      newLines: [{ productId: tee, unitPricePaise: 799_00, gstRate: 5 }],
      pays: [],
      refundMode: "cash",
    });
    expect(Number(r.applied_paise)).toBe(799_00);
    expect(Number(r.customer_pays_paise)).toBe(0);
    expect(Number(r.refund_paise)).toBe(2200_00);
    const cn = (await db.query<any>(`select * from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(cn.refund_mode).toBe("cash");
    expect(Number(cn.refund_paise)).toBe(2200_00);
    expect(Number(cn.adjusted_against_due_paise)).toBe(799_00);
    const pays = (await db.query<any>(`select mode, amount_paise from public.sales_payments where invoice_id = $1`, [r.invoice_id])).rows;
    expect(pays.map((p) => [p.mode, Number(p.amount_paise)])).toEqual([["store_credit", 799_00]]);
  });
});

describe("store credit on a later bill", () => {
  let code: string;

  it("kept credit is used in part on a POS bill, can never go below zero, and comes back when that bill is cancelled", async () => {
    const sale = await post(owner, [{ productId: kurta, unitPricePaise: 2999_00, gstRate: 18 }], { customer: { name: "Walk-in", phone: "+919876500003" } });
    const [line] = await itemsOf(sale.invoice_id);
    const r = await runExchange(owner, { invoiceId: sale.invoice_id, lines: [{ invoice_item_id: line.id, quantity: 1, reason: "changed_mind" }], refundMode: null });
    expect(Number(r.kept_paise)).toBe(2999_00);
    code = r.store_credit_code;
    expect(code).toBe(r.credit_note_number);
    const cn = (await db.query<any>(`select refund_mode, refund_paise from public.credit_notes where id = $1`, [r.credit_note_id])).rows[0];
    expect(cn.refund_mode).toBeNull(); // kept, not paid out
    expect(Number(cn.refund_paise)).toBe(2999_00);

    // A T-shirt (₹799) paid fully by the credit note, typed in lower case.
    const used = await post(cashier, [{ productId: tee, unitPricePaise: 799_00, gstRate: 5 }], {
      payments: [{ mode: "store_credit", amount_paise: 799_00, reference: code.toLowerCase() }],
    });
    let sc = (await db.query<any>(`select * from public.store_credits where upper(code) = upper($1)`, [code])).rows[0];
    expect(Number(sc.balance_paise)).toBe(2200_00);

    // More than what is left: the whole bill is refused.
    await expectError(
      post(cashier, [{ productId: kurta, unitPricePaise: 2999_00, gstRate: 18 }], { payments: [{ mode: "store_credit", amount_paise: 2999_00, reference: code }] }),
      /has only ₹2200\.00 of store credit left/,
    );
    await expectError(
      post(cashier, [{ productId: tee, unitPricePaise: 799_00, gstRate: 5 }], { payments: [{ mode: "store_credit", amount_paise: 799_00, reference: "NOPE-1" }] }),
      /No store credit found/,
    );

    // Cancelling the bill gives the ₹799 back.
    await asUser(db, owner, (s) => s.rpc("cancel_sales_invoice", { p_invoice_id: used.invoice_id, p_reason: "wrong bill" }));
    sc = (await db.query<any>(`select * from public.store_credits where id = $1`, [sc.id])).rows[0];
    expect(Number(sc.balance_paise)).toBe(2999_00);
    const entries = (await db.query<any>(`select kind, amount_paise from public.store_credit_entries where store_credit_id = $1 order by created_at, kind`, [sc.id])).rows;
    expect(entries.map((e) => [e.kind, Number(e.amount_paise)])).toEqual([
      ["issued", 2999_00],
      ["used", -799_00],
      ["restored", 799_00],
    ]);
    // Balances and the ledger cannot be edited.
    await expectError(db.query(`update public.store_credit_entries set amount_paise = 1 where store_credit_id = $1`, [sc.id]), /append-only/);
    await expectError(db.query(`update public.store_credits set original_paise = 1 where id = $1`, [sc.id]), /Only the balance/);
  });

  it("another business cannot see or use it; RLS on exchanges and store credit", async () => {
    const theirs = await asUser(db, stranger, (s) => s.query(`select * from public.store_credits`));
    expect(theirs).toHaveLength(0);
    expect(await asUser(db, stranger, (s) => s.query(`select * from public.exchanges`))).toHaveLength(0);
    expect(await asUser(db, stranger, (s) => s.query(`select * from public.store_credit_entries`))).toHaveLength(0);
    // Codes are per business: the other shop's bill cannot spend this one.
    const payload = buildInvoicePayload({
      businessId: other.id,
      outletId: other.outletId,
      lines: [{ unitPricePaise: 100_00, gstRate: 18 }],
      payments: [{ mode: "store_credit", amount_paise: 100_00, reference: code }],
    });
    await expectError(asService(db, (s) => s.rpc("post_sales_invoice", { p_actor: stranger, p: JSON.stringify(payload) })), /No store credit found/);
    // And cannot read our bills for a return.
    await expectError(asUser(db, stranger, (s) => s.rpc("find_bills_for_return", { p_business_id: biz.id, p_query: null })), /not allowed/);
    const any = (await db.query<any>(`select id from public.sales_invoices where business_id = $1 limit 1`, [biz.id])).rows[0];
    await expectError(returnBill(stranger, any.id), /Bill not found/);
    // Nor run an exchange against it.
    const [line] = await itemsOf(any.id);
    await expectError(runExchange(stranger, { invoiceId: any.id, lines: [{ invoice_item_id: line.id, quantity: 1 }], business: other }), /not allowed/);
    // Our cashier sees our store credit; writes are server only.
    expect(await asUser(db, cashier, (s) => s.query(`select 1 from public.store_credits`))).not.toHaveLength(0);
    await expectError(asUser(db, owner, (s) => s.query(`update public.store_credits set balance_paise = 0`)), /permission denied/);
  });
});

describe("finding the bill", () => {
  it("by phone, bill number or name, including bills another cashier made", async () => {
    const sale = await post(owner, [{ productId: shirt, unitPricePaise: 1299_00, gstRate: 5 }], { customer: { name: "Meera Sharma", phone: "+919811122233" } });
    // The cashier can only list their own bills, but can find any bill to take a return.
    expect(await asUser(db, cashier, (s) => s.query(`select 1 from public.sales_invoices where id = $1`, [sale.invoice_id]))).toHaveLength(0);
    const byPhone = await asUser(db, cashier, (s) => s.query<any>(`select * from public.find_bills_for_return($1, $2)`, [biz.id, "98111 22233"]));
    expect(byPhone.map((b) => b.id)).toEqual([sale.invoice_id]);
    const byNumber = await asUser(db, cashier, (s) => s.query<any>(`select * from public.find_bills_for_return($1, $2)`, [biz.id, sale.invoice_number.toLowerCase()]));
    expect(byNumber[0].id).toBe(sale.invoice_id);
    const byName = await asUser(db, cashier, (s) => s.query<any>(`select * from public.find_bills_for_return($1, $2)`, [biz.id, "meera"]));
    expect(byName.map((b) => b.id)).toContain(sale.invoice_id);
    const recent = await asUser(db, cashier, (s) => s.query<any>(`select * from public.find_bills_for_return($1, null)`, [biz.id]));
    expect(recent.length).toBeGreaterThan(0);
    const bill = await returnBill(cashier, sale.invoice_id);
    expect(bill.lines).toHaveLength(1);
    expect(bill.invoice.customer_name).toBe("Meera Sharma");
  });

  it("refuses a return of more than is left, and against a cancelled bill", async () => {
    const sale = await post(owner, [{ productId: shirt, description: "Shirt", unitPricePaise: 1299_00, gstRate: 5, quantity: 2 }]);
    const [line] = await itemsOf(sale.invoice_id);
    await expectError(runExchange(owner, { invoiceId: sale.invoice_id, lines: [{ invoice_item_id: line.id, quantity: 3 }] }), /Only 2 of "Shirt"/);
    await expectError(runExchange(owner, { invoiceId: sale.invoice_id, lines: [] }), /at least one item/);
    const cancelled = await post(owner, [{ productId: shirt, unitPricePaise: 1299_00, gstRate: 5 }]);
    const [cl] = await itemsOf(cancelled.invoice_id);
    await asUser(db, owner, (s) => s.rpc("cancel_sales_invoice", { p_invoice_id: cancelled.invoice_id, p_reason: "mistake" }));
    await expectError(runExchange(owner, { invoiceId: cancelled.invoice_id, lines: [{ invoice_item_id: cl.id, quantity: 1 }] }), /cancelled/);
  });
});
