"use client";

import { useEffect, useState } from "react";
import { MoneyInput } from "@/components/shared/field";
import { orderCreditRequestAction, type CreditRequestOrder } from "@/lib/advances/credit-cap-actions";
import { formatINR, rupeesToPaise } from "@/lib/money";

export interface OrderCapChoice {
  orderId: string;
  capPaise: number;
}

/**
 * On the approver's phone, under a cashier's "khata over the limit" request
 * that comes from a sales order (D12): "allow this order up to ₹90,000", so the
 * rest of the order's bills go through without asking again. Blank = only this
 * bill. Shows nothing for requests that are not from an order.
 */
export function OrderCreditCapField({ requestId, askedPaise, onChange }: { requestId: string; askedPaise: number | null; onChange: (choice: OrderCapChoice | null) => void }) {
  const [order, setOrder] = useState<CreditRequestOrder | null>(null);
  const [amount, setAmount] = useState("");

  useEffect(() => {
    let live = true;
    orderCreditRequestAction({ request_id: requestId })
      .then((r) => {
        if (!live || !r.ok || !r.data) return;
        setOrder(r.data);
        if (r.data.capPaise) setAmount(String(r.data.capPaise / 100));
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [requestId]);

  const typed = rupeesToPaise(amount) ?? 0;
  const valid = !!order && typed > Math.max(askedPaise ?? 0, order.limitPaise ?? 0);
  useEffect(() => {
    onChange(valid && order ? { orderId: order.orderId, capPaise: typed } : null);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- report only when the figures change
  }, [valid, typed, order?.orderId]);

  if (!order) return null;
  return (
    <div className="grid gap-1.5 rounded-lg border bg-muted/40 p-3 text-sm">
      <label className="flex flex-wrap items-center gap-2">
        <span className="min-w-0 flex-1">
          Order #{order.orderNo}: allow the khata up to
        </span>
        <MoneyInput className="h-10 w-32" value={amount} onChange={(e) => setAmount(e.target.value)} aria-label={`Order ${order.orderNo}: khata may go up to`} />
      </label>
      <p className="tabular text-xs text-muted-foreground">
        {amount && !valid
          ? `Enter more than ${formatINR(Math.max(askedPaise ?? 0, order.limitPaise ?? 0))}.`
          : `Blank: only this bill. With an amount, every bill of order #${order.orderNo} for ${order.customerName} goes through while the khata stays under it${
              order.limitPaise !== null ? ` (limit ${formatINR(order.limitPaise)})` : ""
            }.`}
      </p>
    </div>
  );
}
