/** The printed cancel slip for a dish cancelled after its KOT (app/app/orders/[id]/cancel-slip). */
export function cancelSlipUrl(orderId: string, itemId: string): string {
  return `/app/orders/${orderId}/cancel-slip?item=${encodeURIComponent(itemId)}`;
}
