import { describe, expect, it } from "vitest";
import { parseExchangeResult, parseReturnBill } from "./parse";

describe("parseReturnBill", () => {
  it("reads the database JSON: numeric quantities as plain strings, decimals allowed for weighed lines", () => {
    const bill = parseReturnBill(
      {
        invoice: {
          id: "b1",
          invoice_number: "A/2627/00001",
          invoice_date: "2026-12-13",
          outlet_id: "o1",
          status: "posted",
          supply_type: "b2c",
          customer_id: null,
          customer_name: "Meera",
          customer_phone: "+919811122233",
          total_paise: 103900,
          round_off_paise: -20,
          amount_due_paise: 0,
        },
        days_since_sale: 6,
        window_days: 7,
        returned_round_off_paise: 0,
        lines: [
          {
            id: "l1",
            line_no: 1,
            product_id: "p1",
            description: "Shirt",
            hsn_code: "6205",
            quantity: 3.0,
            unit_code: "PCS",
            unit_price_paise: 79900,
            discount_paise: 79900,
            gst_rate: 5,
            taxable_paise: 152190,
            cgst_paise: 3805,
            sgst_paise: 3805,
            igst_paise: 0,
            cess_paise: 0,
            total_paise: 159800,
            track_inventory: true,
            returned: { quantity: "1.000", taxable_paise: 50730, cgst_paise: 1268, sgst_paise: 1269, igst_paise: 0, cess_paise: 0 },
          },
          {
            id: "l2",
            line_no: 2,
            description: "Rice",
            quantity: "1.500",
            unit_code: "KGS",
            unit_price_paise: 8000,
            total_paise: 12000,
            returned: null,
          },
        ],
        credit_notes: [{ id: "c1", credit_note_number: "ACN/2627/00001", credit_note_date: "2026-12-19", total_paise: 53300 }],
      },
      new Set(["KGS"]),
    );
    expect(bill.windowDays).toBe(7);
    expect(bill.customer.name).toBe("Meera");
    expect(bill.lines[0].quantity).toBe("3");
    expect(bill.lines[0].returned.quantity).toBe("1");
    expect(bill.lines[0].allowDecimal).toBe(false);
    expect(bill.lines[1].quantity).toBe("1.5");
    expect(bill.lines[1].allowDecimal).toBe(true);
    expect(bill.lines[1].returned.quantity).toBe("0");
    expect(bill.creditNotes[0].number).toBe("ACN/2627/00001");
  });

  it("no window → null", () => {
    const bill = parseReturnBill({ invoice: { id: "b", invoice_number: "X", invoice_date: "2026-12-01", outlet_id: "o" }, window_days: null, lines: [] }, new Set());
    expect(bill.windowDays).toBeNull();
  });
});

describe("parseExchangeResult", () => {
  it("reads the result of post_exchange / exchange_result", () => {
    const r = parseExchangeResult({
      exchange_id: "e",
      credit_note_id: "c",
      credit_note_number: "ACN/2627/00001",
      return_paise: 103900,
      invoice_id: "i",
      invoice_number: "A/2627/00002",
      applied_paise: 103900,
      new_bill_paise: 299900,
      customer_pays_paise: 196000,
      refund_paise: 0,
      refund_mode: null,
      kept_paise: 0,
      store_credit_code: "ACN/2627/00001",
      duplicate: false,
      warnings: [],
    });
    expect(r.customerPaysPaise).toBe(196000);
    expect(r.refundMode).toBeNull();
    expect(r.invoiceNumber).toBe("A/2627/00002");
  });
});
