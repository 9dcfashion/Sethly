import { env } from "@/lib/env";

export const BUCKETS = {
  logos: "logos",
  purchaseAttachments: "purchase-attachments",
  shipmentReceipts: "shipment-receipts",
  invoicePdfs: "invoice-pdfs",
  salePhotos: "sale-photos",
  productImages: "product-images",
  orderPhotos: "order-photos",
} as const;

function publicUrl(bucket: string, path: string | null | undefined): string | null {
  if (!path || !env.supabaseUrl) return null;
  return `${env.supabaseUrl}/storage/v1/object/public/${bucket}/${path.split("/").map(encodeURIComponent).join("/")}`;
}

/** Public URL of a business logo (the `logos` bucket is public-read). */
export function logoUrl(path: string | null | undefined): string | null {
  return publicUrl(BUCKETS.logos, path);
}

/** Public URL of a product photo (the `product-images` bucket is public-read). */
export function productImageUrl(path: string | null | undefined): string | null {
  return publicUrl(BUCKETS.productImages, path);
}

/** Folder inside the business's own prefix that product photos live in. */
export const PRODUCT_IMAGE_FOLDER = "products";

/** True when a product photo path belongs to this business (the database checks the same rule). */
export function isOwnProductImagePath(businessId: string, path: string): boolean {
  return path.startsWith(`${businessId}/${PRODUCT_IMAGE_FOLDER}/`) && !path.includes("..") && path.length <= 300;
}

/** Object paths always start with the business id, which the storage policies check. */
export function storagePath(businessId: string, folder: string, filename: string): string {
  const safe = filename
    .toLowerCase()
    .replace(/[^a-z0-9.]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(-60);
  const unique = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  return `${businessId}/${folder}/${unique}-${safe || "file"}`;
}

export const UPLOAD_LIMITS = {
  logo: { maxBytes: 1024 * 1024, types: ["image/png", "image/jpeg", "image/webp"] },
  purchaseAttachment: { maxBytes: 10 * 1024 * 1024, types: ["image/png", "image/jpeg", "image/webp", "application/pdf"] },
  shipmentReceipt: { maxBytes: 5 * 1024 * 1024, types: ["image/png", "image/jpeg", "image/webp"] },
  salePhoto: { maxBytes: 5 * 1024 * 1024, types: ["image/png", "image/jpeg", "image/webp"], maxPerBill: 10 },
  productImage: { maxBytes: 2 * 1024 * 1024, types: ["image/png", "image/jpeg", "image/webp"] },
} as const;

/** Photos of goods handed over live under the bill's own folder; the storage policies check both ids. */
export function salePhotoPath(businessId: string, invoiceId: string, filename: string): string {
  const safe = filename.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "").slice(-40) || "photo.jpg";
  return `${businessId}/${invoiceId}/${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}-${safe}`;
}
