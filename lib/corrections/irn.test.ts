import { describe, expect, it } from "vitest";
import { irnCancelLeft, irnCancelOpen, irpDateToIso, parseIrpResponse } from "./irn";

const IRN = "a5c12dca80e743321740b001fd70953e8738d109865d28ba4013750f2046f229";
const QR = "eyJhbGciOiJSUzI1NiIsImtpZCI6IjQ0NDQwNUM3ODFFNDgyNTA3MkIzNENBNEY4QkRDNjA2Qzg2QjU3MjAiLCJ0eXAiOiJKV1QifQ.e30.c2ln";

describe("parseIrpResponse", () => {
  it("reads the IRP's own reply", () => {
    const r = parseIrpResponse(JSON.stringify({ AckNo: 112010036563310, AckDt: "2026-12-20 20:15:00", Irn: IRN, SignedQRCode: QR, Status: "ACT" }));
    expect(r).toEqual({ ok: true, value: { irn: IRN, ackNo: "112010036563310", ackDate: "2026-12-20T20:15:00+05:30", signedQr: QR } });
  });

  it("unwraps a GSP envelope with the data as a string", () => {
    const inner = JSON.stringify({ AckNo: "1120100365", AckDt: "20/12/2026 08:15:00 PM", Irn: IRN.toUpperCase() });
    const r = parseIrpResponse(JSON.stringify({ Status: 1, Data: inner }));
    expect(r.ok && r.value).toMatchObject({ irn: IRN, ackNo: "1120100365", ackDate: "2026-12-20T20:15:00+05:30", signedQr: null });
  });

  it("finds it nested in other shapes", () => {
    const r = parseIrpResponse(JSON.stringify({ results: { message: { irn: IRN, ackno: 5, ackdt: "2026-12-20T09:05:00" } } }));
    expect(r.ok && r.value.ackDate).toBe("2026-12-20T09:05:00+05:30");
  });

  it("says what is wrong", () => {
    expect(parseIrpResponse("not json")).toMatchObject({ ok: false, error: expect.stringMatching(/not a JSON/) });
    expect(parseIrpResponse("{}")).toMatchObject({ ok: false, error: expect.stringMatching(/No IRN/) });
    expect(parseIrpResponse(JSON.stringify({ Irn: "abc", AckNo: 1, AckDt: "2026-12-20 10:00:00" }))).toMatchObject({ ok: false, error: expect.stringMatching(/64/) });
    expect(parseIrpResponse(JSON.stringify({ Irn: IRN, AckDt: "2026-12-20 10:00:00" }))).toMatchObject({ ok: false, error: expect.stringMatching(/AckNo/) });
    expect(parseIrpResponse(JSON.stringify({ Irn: IRN, AckNo: 1 }))).toMatchObject({ ok: false, error: expect.stringMatching(/AckDt/) });
  });
});

describe("irpDateToIso", () => {
  it("handles 12 AM / PM and ISO with an offset", () => {
    expect(irpDateToIso("20-12-2026 12:30 AM")).toBe("2026-12-20T00:30:00+05:30");
    expect(irpDateToIso("2026-12-20T14:45:00.000Z")).toBe("2026-12-20T14:45:00.000Z");
    expect(irpDateToIso("yesterday")).toBeNull();
    expect(irpDateToIso("2026-13-01 10:00:00")).toBeNull();
  });
});

describe("the 24-hour cancel window", () => {
  const ack = "2026-12-20T20:15:00+05:30";
  it("is open for 24 hours after the acknowledgement", () => {
    expect(irnCancelOpen(ack, new Date("2026-12-21T09:30:00+05:30"))).toBe(true);
    expect(irnCancelOpen(ack, new Date("2026-12-21T20:16:00+05:30"))).toBe(false);
    expect(irnCancelLeft(ack, new Date("2026-12-21T09:30:00+05:30"))).toBe("10 h 45 min left");
    expect(irnCancelLeft(ack, new Date("2026-12-22T09:30:00+05:30"))).toBeNull();
  });
});
