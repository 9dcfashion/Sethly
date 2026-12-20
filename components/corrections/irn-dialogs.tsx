"use client";

import { useState } from "react";
import { useRouter } from "next/navigation";
import { FileUp, QrCode, XCircle } from "lucide-react";
import { Field, NativeSelect } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cancelIrnAction, saveIrnAction } from "@/lib/corrections/actions";
import { IRN_CANCEL_REASONS, irnCancelLeft, parseIrpResponse } from "@/lib/corrections/irn";
import { useAction } from "@/lib/use-action";

/** "2026-12-20T20:15" in IST for a datetime-local box. */
function istLocal(date: Date): string {
  return new Date(date.getTime() + 330 * 60_000).toISOString().slice(0, 16);
}

/**
 * Add the IRN of an e-invoice: upload the IRP's reply (one tap) or type the IRN, ack no and
 * ack date. The IRP itself is not called from Sethly (that needs a GSP account).
 */
export function AddIrnDialog({ invoiceId, invoiceNumber }: { invoiceId: string; invoiceNumber: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [irn, setIrn] = useState("");
  const [ackNo, setAckNo] = useState("");
  const [ackDate, setAckDate] = useState("");
  const [qr, setQr] = useState<string | null>(null);
  const [source, setSource] = useState<"manual" | "irp_json">("manual");
  const [error, setError] = useState<string | null>(null);

  async function readFile(file: File | undefined) {
    if (!file) return;
    if (file.size > 2_000_000) return setError("This file is too big for an IRP reply");
    const parsed = parseIrpResponse(await file.text());
    if (!parsed.ok) return setError(parsed.error);
    setError(null);
    setIrn(parsed.value.irn);
    setAckNo(parsed.value.ackNo);
    setAckDate(istLocal(new Date(parsed.value.ackDate)));
    setQr(parsed.value.signedQr);
    setSource("irp_json");
  }

  function save() {
    setError(null);
    if (!ackDate) return setError("Enter the acknowledgement date and time");
    run(
      () =>
        saveIrnAction({
          invoice_id: invoiceId,
          irn,
          ack_no: ackNo,
          // The box shows IST; send it with the offset.
          ack_date: `${ackDate}:00+05:30`,
          signed_qr: qr,
          source,
        }),
      {
        success: "IRN saved. It prints on the bill.",
        silentError: true,
        onError: (message) => setError(message),
        onSuccess: () => {
          setOpen(false);
          router.refresh();
        },
      },
    );
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        setOpen(next);
        if (next) {
          setIrn("");
          setAckNo("");
          setAckDate(istLocal(new Date()));
          setQr(null);
          setSource("manual");
          setError(null);
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="outline">
          <QrCode aria-hidden /> Add IRN
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>E-invoice IRN for {invoiceNumber}</DialogTitle>
          <DialogDescription>Upload the reply the IRP gave for this bill, or type its numbers. The IRN and its QR code then print on the bill.</DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            save();
          }}
        >
          <label className="flex cursor-pointer items-center justify-center gap-2 rounded-lg border border-dashed px-3 py-4 text-sm font-medium hover:bg-muted">
            <FileUp className="size-4" aria-hidden /> Upload the IRP reply (.json)
            <input type="file" accept="application/json,.json,.txt" className="sr-only" onChange={(e) => void readFile(e.target.files?.[0])} />
          </label>
          <Field label="IRN" htmlFor="irn-irn" required hint="64 letters and digits">
            <Input id="irn-irn" value={irn} onChange={(e) => setIrn(e.target.value.trim())} className="font-mono text-xs" autoComplete="off" />
          </Field>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field label="Ack no." htmlFor="irn-ack" required>
              <Input id="irn-ack" value={ackNo} inputMode="numeric" onChange={(e) => setAckNo(e.target.value)} className="tabular" />
            </Field>
            <Field label="Ack date and time" htmlFor="irn-date" required>
              <Input id="irn-date" type="datetime-local" value={ackDate} onChange={(e) => setAckDate(e.target.value)} />
            </Field>
          </div>
          <Field label="Signed QR code" htmlFor="irn-qr" hint={qr ? "Read from the file" : "Optional: paste SignedQRCode to print the e-invoice QR"}>
            <Textarea id="irn-qr" rows={2} value={qr ?? ""} onChange={(e) => setQr(e.target.value.trim() || null)} className="font-mono text-xs" />
          </Field>
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Close
            </Button>
            <SubmitButton pending={pending} pendingText="Saving…">
              Save IRN
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** Record that the IRN was cancelled on the IRP. Offered only inside the 24-hour window. */
export function CancelIrnDialog({ invoiceId, ackDate, label = "Mark IRN cancelled" }: { invoiceId: string; ackDate: string; label?: string }) {
  const router = useRouter();
  const { run, pending } = useAction();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState(2);
  const [remark, setRemark] = useState("");
  const [error, setError] = useState<string | null>(null);
  const left = irnCancelLeft(ackDate);

  return (
    <Dialog open={open} onOpenChange={(next) => !pending && setOpen(next)}>
      <DialogTrigger asChild>
        <Button variant="outline">
          <XCircle aria-hidden /> {label}
        </Button>
      </DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>IRN cancelled on the IRP?</DialogTitle>
          <DialogDescription>
            Cancel it on the e-invoice portal first, with the same reason, then save it here. {left ? `${left} to cancel.` : "The 24 hours are over."}
          </DialogDescription>
        </DialogHeader>
        <form
          noValidate
          className="grid gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            run(() => cancelIrnAction({ invoice_id: invoiceId, reason_code: code, remark: remark.trim() || null }), {
              success: "IRN marked cancelled",
              silentError: true,
              onError: (message) => setError(message),
              onSuccess: () => {
                setOpen(false);
                router.refresh();
              },
            });
          }}
        >
          <Field label="Reason" htmlFor="irn-reason">
            <NativeSelect id="irn-reason" value={code} onChange={(e) => setCode(Number(e.target.value))}>
              {IRN_CANCEL_REASONS.map((r) => (
                <option key={r.code} value={r.code}>
                  {r.label}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field label="Remark" htmlFor="irn-remark">
            <Input id="irn-remark" maxLength={100} value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="e.g. Wrong GSTIN, reissued" />
          </Field>
          {error ? (
            <p className="text-sm text-destructive" role="alert">
              {error}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)} disabled={pending}>
              Close
            </Button>
            <SubmitButton variant="destructive" pending={pending} pendingText="Saving…">
              Mark cancelled
            </SubmitButton>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
