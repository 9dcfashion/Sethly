import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import { addMember, asService, asUser, createBusiness, createDb, createProduct, createUser, expectError, makeRestaurant, type Db, type TestBusiness } from "./harness";
import { buildInvoicePayload, type PayloadLine } from "./payload";

/* eslint-disable @typescript-eslint/no-explicit-any */

// D19 (20261223030000_folio.sql): a café in the firm's own hotel charges room service to the
// guest's room; check-out bills the room nights (SAC 996311, 18 % above ₹7,500 a night) and
// takes the whole folio by card in one go. Money not taken stays owed on the folio.
let db: Db;
let owner: string, leon: string, sneha: string, outsider: string;
let biz: TestBusiness, other: TestBusiness;
let hotel: string;
let club: string, cappuccino: string, plate: string;

function rpc<T = any>(user: string, fn: string, args: Record<string, unknown>): Promise<T> {
  return asUser(db, user, (s) => s.rpc<T>(fn, args));
}

function bill(lines: PayloadLine[], over: { outletId?: string; customerId?: string | null; customer?: Record<string, string | null>; payments?: any[]; meta?: any; clientUuid?: string; supplyType?: "b2b" | "b2c" } = {}) {
  const p: any = buildInvoicePayload({
    businessId: biz.id,
    outletId: over.outletId ?? hotel,
    lines,
    roundOff: true,
    sellerState: "30",
    customerId: over.customerId ?? null,
    customer: over.customer ?? {},
    payments: over.payments,
    clientUuid: over.clientUuid,
    supplyType: over.supplyType,
  });
  if (over.meta) p.meta = over.meta;
  return p;
}

async function post(actor: string, p: any) {
  return asService(db, (s) => s.rpc<any>("post_sales_invoice_trade", { p_actor: actor, p: JSON.stringify(p) }));
}

const clubLine = (qty = 1): PayloadLine => ({ productId: club, description: "Club sandwich", unitPricePaise: 350_00, gstRate: 18, priceIncludesTax: false, quantity: qty, hsnCode: "996331" });

async function checkIn(user: string, room: string, over: Record<string, unknown> = {}) {
  return rpc<any>(user, "folio_check_in", {
    p: JSON.stringify({ outlet_id: hotel, room_no: room, guest_name: "Ankit Shah", guest_phone: "+919812345678", nightly_rate_paise: 8_200_00, ...over }),
  });
}

/** Room service charged to the room: a credit bill in the guest's name with meta.folio_id. */
async function roomService(folio: any, qty = 1) {
  const p = bill([clubLine(qty)], {
    customerId: folio.customer_id,
    customer: { name: folio.guest_name },
    payments: [{ mode: "credit", amount_paise: 413_00 * qty, reference: `Room ${folio.room_no}` }],
    meta: { folio_id: folio.id },
  });
  return post(leon, p);
}

function roomBill(folio: any, nights: number, payments: any[], collect: any[] = []) {
  const p: any = bill(
    [{ productId: null, description: `Room ${folio.room_no} · ${nights} nights`, unitPricePaise: folio.nightly_rate_paise, gstRate: 18, priceIncludesTax: false, quantity: nights, hsnCode: "996311" }],
    { customerId: folio.customer_id, customer: { name: folio.guest_name }, payments, clientUuid: folio.room_client_uuid },
  );
  p.folio = { folio_id: folio.id, nights, collect };
  return p;
}

async function owed(folioId: string): Promise<number> {
  const r = await rpc<any>(leon, "folio_statement", { p_folio_id: folioId });
  return Number(r.owed_paise);
}

beforeAll(async () => {
  db = await createDb();
  owner = await createUser(db, "folio-owner@test.dev");
  leon = await createUser(db, "folio-leon@test.dev");
  sneha = await createUser(db, "folio-sneha@test.dev");
  outsider = await createUser(db, "folio-outsider@test.dev");
  biz = await createBusiness(db, owner, { name: "Brew Theory Hospitality LLP", gstin: "30AAJFB3031A1ZI", stateCode: "30" });
  other = await createBusiness(db, outsider, { name: "Other Stay", gstin: "30AAJFO3031A1ZI", stateCode: "30", prefix: "O" });
  hotel = (await db.query<{ id: string }>(`insert into public.outlets (business_id, name, state_code) values ($1, 'Assagao Boutique Stay', '30') returning id`, [biz.id])).rows[0].id;
  await db.query(
    `insert into public.invoice_series (business_id, outlet_id, document_type, prefix, financial_year)
     values ($1, $2, 'invoice', 'B', public.financial_year(public.ist_today())), ($1, $2, 'credit_note', 'BCN', public.financial_year(public.ist_today()))`,
    [biz.id, hotel],
  );
  await makeRestaurant(db, biz);
  await makeRestaurant(db, biz, { outletId: hotel });
  await addMember(db, biz, leon, "cashier", { outletIds: [hotel] });
  await addMember(db, biz, sneha, "cashier", { outletIds: [biz.outletId] });
  await rpc(owner, "set_outlet_restaurant_gst", { p_outlet_id: hotel, p_rate: 18 });
  await rpc(owner, "set_outlet_restaurant_gst", { p_outlet_id: biz.outletId, p_rate: 5 });
  club = await createProduct(db, biz, { name: "Club sandwich", gst_rate: 5, hsn_code: "996331", sale_price_paise: 350_00, price_includes_tax: false, track_inventory: false });
  cappuccino = await createProduct(db, biz, { name: "Cappuccino", gst_rate: 5, hsn_code: "996331", sale_price_paise: 200_00, price_includes_tax: false, track_inventory: false });
  plate = await createProduct(db, biz, { name: "Wedding lunch plate (catering)", gst_rate: 5, hsn_code: "996334", sale_price_paise: 600_00, price_includes_tax: false, track_inventory: false });
}, 600_000);

describe("rooms at an outlet", () => {
  it("are off until the owner turns them on; a cashier cannot", async () => {
    await expectError(checkIn(leon, "203"), /Rooms are not turned on/);
    await expectError(rpc(leon, "set_outlet_has_rooms", { p_outlet_id: hotel, p_on: true }), /Only the owner/);
    await expectError(rpc(outsider, "set_outlet_has_rooms", { p_outlet_id: hotel, p_on: true }), /Only the owner/);
    await rpc(owner, "set_outlet_has_rooms", { p_outlet_id: hotel, p_on: true });
    const audit = await db.query(`select 1 from public.audit_log where action = 'settings.outlet_rooms' and business_id = $1`, [biz.id]);
    expect(audit.rows.length).toBe(1);
  });

  it("the room's GST follows its price per night: 18 % above ₹7,500, 5 % up to it", async () => {
    const r = await db.query<any>(`select public.folio_room_gst_rate(820000) as a, public.folio_room_gst_rate(750000) as b, public.folio_room_gst_rate(750001) as c`);
    expect([r.rows[0].a, r.rows[0].b, r.rows[0].c].map(Number)).toEqual([18, 5, 18]);
  });
});

describe("D19: room 203, room service on the folio, check-out by card", () => {
  let folio: any;
  let serviceInvoice: string;

  it("check-in: one tap from the front desk saves the guest and the folio", async () => {
    folio = await checkIn(leon, "203");
    expect(folio.room_no).toBe("203");
    expect(folio.status).toBe("open");
    expect(Number(folio.nightly_rate_paise)).toBe(8_200_00);
    const customer = (await db.query<any>(`select name, phone from public.customers where id = $1`, [folio.customer_id])).rows[0];
    expect(customer).toEqual({ name: "Ankit Shah", phone: "+919812345678" });
    await expectError(checkIn(leon, " 203 "), /Room 203 already has a guest/);
    await expectError(rpc(sneha, "folio_check_in", { p: JSON.stringify({ outlet_id: hotel, room_no: "204", guest_name: "X", nightly_rate_paise: 100000 }) }), /not allowed/);
    await expectError(checkIn(leon, "205", { guest_gstin: "30AAJFB3031A1ZI" }), /company name/);
  });

  it("room service: ₹350 + 18 % = ₹413, charged to room 203, nothing paid at the café", async () => {
    const r = await roomService(folio);
    serviceInvoice = r.invoice_id;
    const inv = (await db.query<any>(`select taxable_paise, cgst_paise, sgst_paise, total_paise, amount_due_paise, customer_id from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect([inv.taxable_paise, inv.cgst_paise, inv.sgst_paise, inv.total_paise, inv.amount_due_paise].map(Number)).toEqual([350_00, 31_50, 31_50, 413_00, 413_00]);
    const link = (await db.query<any>(`select kind, charged_paise from public.folio_bills where invoice_id = $1`, [r.invoice_id])).rows[0];
    expect([link.kind, Number(link.charged_paise)]).toEqual(["charge", 413_00]);
    expect(await owed(folio.id)).toBe(413_00);
    // No cash came in: the only payment row is "to be paid".
    const pays = (await db.query<any>(`select mode, is_collection from public.sales_payments where invoice_id = $1`, [r.invoice_id])).rows;
    expect(pays).toEqual([{ mode: "credit", is_collection: false }]);
  });

  it("refuses a room bill in someone else's name, a made-up room, or a room-nights bill from the till", async () => {
    const stranger = (await db.query<any>(`insert into public.customers (business_id, name) values ($1, 'Walk-in') returning id`, [biz.id])).rows[0].id;
    await expectError(
      post(leon, bill([clubLine()], { customerId: stranger, payments: [{ mode: "credit", amount_paise: 413_00 }], meta: { folio_id: folio.id } })),
      /must be in the name of its guest/,
    );
    await expectError(
      post(leon, bill([clubLine()], { customerId: folio.customer_id, payments: [{ mode: "credit", amount_paise: 413_00 }], meta: { folio_id: randomUUID() } })),
      /room on this bill was not found/,
    );
    await expectError(
      post(leon, bill([clubLine()], { customerId: folio.customer_id, payments: [{ mode: "credit", amount_paise: 413_00 }], meta: { folio_id: folio.id, folio_room: true } })),
      /made at check-out/,
    );
    await expectError(
      post(leon, bill([clubLine()], { customerId: folio.customer_id, payments: [{ mode: "cash", amount_paise: 413_00 }], meta: { folio_id: folio.id } })),
      /Nothing on this bill is charged/,
    );
  });

  it("another business cannot see or touch the folio", async () => {
    await expectError(rpc(outsider, "folio_statement", { p_folio_id: folio.id }), /not allowed/);
    await expectError(rpc(outsider, "folio_list", { p_business_id: biz.id, p_outlet_id: null }), /not allowed/);
    await expectError(rpc(outsider, "folio_collect", { p_folio_id: folio.id, p_payments: JSON.stringify([{ mode: "cash", amount_paise: 100 }]), p_client_uuid: randomUUID(), p_check_out: false }), /not allowed/);
    const rows = await asUser(db, outsider, (s) => s.query(`select id from public.folios`));
    expect(rows).toEqual([]);
    const mine = await asUser(db, leon, (s) => s.query(`select id from public.folios`));
    expect(mine.length).toBe(1);
    // A cashier of the other outlet does not see the hotel's rooms either.
    const theirs = await asUser(db, sneha, (s) => s.query(`select id from public.folios`));
    expect(theirs).toEqual([]);
    expect(other.id).toBeTruthy();
  });

  it("the list shows room 203 in use, owing ₹413", async () => {
    const list = await rpc<any[]>(leon, "folio_list", { p_business_id: biz.id, p_outlet_id: hotel });
    expect(list.map((f) => [f.room_no, f.status, Number(f.owed_paise), Number(f.bill_count)])).toEqual([["203", "open", 413_00, 1]]);
  });

  it("check-out: 2 nights × ₹8,200 + 18 % = ₹19,352, plus room service ₹413: ₹19,765 on card in one go", async () => {
    const p = roomBill(folio, 2, [{ mode: "card", amount_paise: 19_352_00, reference: "4242" }], [{ mode: "card", amount_paise: 413_00, reference: "4242" }]);
    expect([p.taxable_paise, p.cgst_paise, p.sgst_paise, p.total_paise]).toEqual([16_400_00, 1_476_00, 1_476_00, 19_352_00]);
    const r = await asService(db, (s) => s.rpc<any>("folio_check_out", { p_actor: leon, p: JSON.stringify(p) }));
    expect(r.duplicate).toBe(false);
    const room = (await db.query<any>(`select total_paise, amount_due_paise, meta, customer_id from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect([Number(room.total_paise), Number(room.amount_due_paise)]).toEqual([19_352_00, 0]);
    expect(room.meta).toEqual({ folio_id: folio.id, folio_room: true });
    const item = (await db.query<any>(`select hsn_code, gst_rate, quantity from public.sales_invoice_items where invoice_id = $1`, [r.invoice_id])).rows[0];
    expect([item.hsn_code, Number(item.gst_rate), Number(item.quantity)]).toEqual(["996311", 18, 2]);

    const st = await rpc<any>(leon, "folio_statement", { p_folio_id: folio.id });
    expect(st.folio.status).toBe("checked_out");
    expect(Number(st.folio.nights)).toBe(2);
    expect(Number(st.owed_paise)).toBe(0);
    // Each SAC separately: 996331 (room service) and 996311 (room).
    expect(st.bills.map((b: any) => [b.kind, b.lines[0].hsn_code, Number(b.total_paise)])).toEqual([
      ["charge", "996331", 413_00],
      ["room", "996311", 19_352_00],
    ]);
    const paid = st.payments.reduce((sum: number, x: any) => sum + Number(x.amount_paise), 0);
    expect(paid).toBe(19_765_00);
    expect(st.payments.every((x: any) => x.mode === "card" && x.at_check_out)).toBe(true);
    // The room-service bill's money came in at check-out: a collection by card.
    const coll = (await db.query<any>(`select mode, amount_paise, is_collection from public.sales_payments where invoice_id = $1 and is_collection`, [serviceInvoice])).rows;
    expect(coll.map((c: any) => [c.mode, Number(c.amount_paise)])).toEqual([["card", 413_00]]);
    const audit = await db.query(`select 1 from public.audit_log where action = 'folio.check_out' and entity_id = $1`, [folio.id]);
    expect(audit.rows.length).toBe(1);
  });

  it("a retried check-out gives the same bill back and takes nothing twice", async () => {
    const p = roomBill(folio, 2, [{ mode: "card", amount_paise: 19_352_00 }], [{ mode: "card", amount_paise: 413_00 }]);
    const r = await asService(db, (s) => s.rpc<any>("folio_check_out", { p_actor: leon, p: JSON.stringify(p) }));
    expect(r.duplicate).toBe(true);
    const n = await db.query<any>(
      `select count(*)::int as n from public.sales_payments sp join public.folio_bills fb on fb.invoice_id = sp.invoice_id where fb.folio_id = $1 and sp.mode = 'card'`,
      [folio.id],
    );
    expect(n.rows[0].n).toBe(2);
  });

  it("after check-out the room is free, and nothing more can be charged to the old stay", async () => {
    await expectError(roomService(folio), /Room 203 has checked out/);
    const next = await checkIn(leon, "203", { guest_name: "Meera Iyer", guest_phone: "+919800000001" });
    expect(next.folio_no).toBe(folio.folio_no + 1);
  });
});

describe("checked out, not paid; paid later; a credit note on the folio", () => {
  let folio: any;

  it("a company stay with a GSTIN: bills go on the company's record", async () => {
    folio = await checkIn(leon, "204", { guest_name: "Rahul Verma", guest_gstin: "27AAACB1234C1Z5", guest_company: "Bluefin Systems Pvt Ltd", nightly_rate_paise: 6_000_00 });
    const c = (await db.query<any>(`select name, gstin, state_code from public.customers where id = $1`, [folio.customer_id])).rows[0];
    expect(c).toEqual({ name: "Bluefin Systems Pvt Ltd", gstin: "27AAACB1234C1Z5", state_code: "27" });
  });

  it("a room up to ₹7,500 is 5 %: the server refuses 18 % on it", async () => {
    await roomService(folio, 2);
    const p = roomBill(folio, 1, [{ mode: "credit", amount_paise: 7_080_00 }]);
    await expectError(asService(db, (s) => s.rpc("folio_check_out", { p_actor: leon, p: JSON.stringify(p) })), /does not match the room's price/);
  });

  it("checked out with nothing paid: the folio shows as owed", async () => {
    const p: any = bill(
      [{ productId: null, description: "Room 204 · 1 night", unitPricePaise: 6_000_00, gstRate: 5, priceIncludesTax: false, quantity: 1, hsnCode: "996311" }],
      {
        customerId: folio.customer_id,
        customer: { name: "Bluefin Systems Pvt Ltd", gstin: "27AAACB1234C1Z5" },
        supplyType: "b2b",
        payments: [{ mode: "credit", amount_paise: 6_300_00 }],
        clientUuid: folio.room_client_uuid,
      },
    );
    // A hotel stay is taxed where the hotel is (IGST Act s.12(3)): CGST + SGST for a Maharashtra company.
    p.pos_override_reason = "Hotel stay: place of supply is the hotel";
    p.folio = { folio_id: folio.id, nights: 1, collect: [] };
    await asService(db, (s) => s.rpc("folio_check_out", { p_actor: leon, p: JSON.stringify(p) }));
    expect(await owed(folio.id)).toBe(826_00 + 6_300_00);
    const list = await rpc<any[]>(leon, "folio_list", { p_business_id: biz.id, p_outlet_id: hotel });
    const row = list.find((f) => f.id === folio.id);
    expect([row.status, Number(row.owed_paise)]).toEqual(["checked_out", 7_126_00]);
  });

  it("a credit note on its room-service bill takes it off what is owed", async () => {
    const st = await rpc<any>(leon, "folio_statement", { p_folio_id: folio.id });
    const service = st.bills.find((b: any) => b.kind === "charge");
    const items = (await db.query<any>(`select id from public.sales_invoice_items where invoice_id = $1`, [service.invoice_id])).rows;
    await rpc(owner, "create_credit_note", {
      p_invoice_id: service.invoice_id,
      p_items: JSON.stringify([{ invoice_item_id: items[0].id, quantity: 1 }]),
      p_reason: "One sandwich sent back",
      p_restock: false,
      p_refund_mode: "cash",
    });
    expect(await owed(folio.id)).toBe(413_00 + 6_300_00);
  });

  it("taking the money later: part by UPI, the rest by cash; more than owed is refused; a retry takes nothing twice", async () => {
    const tap = randomUUID();
    const r = await rpc<any>(leon, "folio_collect", { p_folio_id: folio.id, p_payments: JSON.stringify([{ mode: "upi", amount_paise: 5_000_00 }]), p_client_uuid: tap, p_check_out: false });
    expect(Number(r.owed_paise)).toBe(1_713_00);
    const again = await rpc<any>(leon, "folio_collect", { p_folio_id: folio.id, p_payments: JSON.stringify([{ mode: "upi", amount_paise: 5_000_00 }]), p_client_uuid: tap, p_check_out: false });
    expect([again.duplicate, Number(again.owed_paise)]).toEqual([true, 1_713_00]);
    await expectError(
      rpc(leon, "folio_collect", { p_folio_id: folio.id, p_payments: JSON.stringify([{ mode: "cash", amount_paise: 2_000_00 }]), p_client_uuid: randomUUID(), p_check_out: false }),
      /Only ₹1713.00 is owed/,
    );
    await expectError(
      rpc(leon, "folio_collect", { p_folio_id: folio.id, p_payments: JSON.stringify([{ mode: "credit", amount_paise: 100 }]), p_client_uuid: randomUUID(), p_check_out: false }),
      /cash, UPI, card or bank transfer/,
    );
    await rpc(leon, "folio_collect", { p_folio_id: folio.id, p_payments: JSON.stringify([{ mode: "cash", amount_paise: 1_713_00 }]), p_client_uuid: randomUUID(), p_check_out: false });
    expect(await owed(folio.id)).toBe(0);
  });
});

describe("cancel a stay, turn rooms off, catering stays 5 %", () => {
  it("a stay with no bills can be cancelled; with bills it cannot", async () => {
    const empty = await checkIn(leon, "101", { guest_name: "Wrong room" });
    await rpc(leon, "folio_cancel", { p_folio_id: empty.id, p_reason: "Typed the wrong room" });
    const withBill = await checkIn(leon, "102", { guest_name: "Neha", guest_phone: "+919800000002" });
    await roomService(withBill);
    await expectError(rpc(leon, "folio_cancel", { p_folio_id: withBill.id, p_reason: null }), /has bills on it/);
    await expectError(rpc(owner, "set_outlet_has_rooms", { p_outlet_id: hotel, p_on: false }), /still checked in/);
    // Checked out with no night (day use): the room service is paid and the room is freed.
    await rpc(leon, "folio_collect", { p_folio_id: withBill.id, p_payments: JSON.stringify([{ mode: "cash", amount_paise: 413_00 }]), p_client_uuid: randomUUID(), p_check_out: true });
    const st = await rpc<any>(leon, "folio_statement", { p_folio_id: withBill.id });
    expect([st.folio.status, Number(st.folio.nights), Number(st.owed_paise)]).toEqual(["checked_out", 0, 0]);
  });

  it("catering billed from the hotel outlet keeps 5 %: 120 plates × ₹600 = ₹72,000 + ₹1,800 + ₹1,800 = ₹75,600", async () => {
    const r = await post(owner, bill([{ productId: plate, description: "Wedding lunch plate", unitPricePaise: 600_00, gstRate: 5, priceIncludesTax: false, quantity: 120, hsnCode: "996334" }], {
      customer: { name: "Fernandes family", address: "Margao", state_code: "30" },
    }));
    const inv = (await db.query<any>(`select taxable_paise, cgst_paise, sgst_paise, total_paise from public.sales_invoices where id = $1`, [r.invoice_id])).rows[0];
    expect([inv.taxable_paise, inv.cgst_paise, inv.sgst_paise, inv.total_paise].map(Number)).toEqual([72_000_00, 1_800_00, 1_800_00, 75_600_00]);
    expect(cappuccino).toBeTruthy();
  });
});
