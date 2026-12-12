"use client";

import { useRef, useState } from "react";
import { ImagePlus, Loader2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { MiniInvoicePreview } from "@/components/invoice/mini-preview";
import { Field } from "@/components/shared/field";
import { SubmitButton } from "@/components/shared/submit-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { DocumentType } from "@/lib/gst/config";
import { cropToSquare } from "@/lib/images";
import { BUCKETS, UPLOAD_LIMITS, logoUrl as publicLogoUrl, storagePath } from "@/lib/storage";
import { createClient } from "@/lib/supabase/browser";
import { useAction } from "@/lib/use-action";
import { cn } from "@/lib/utils";
import { saveBrandingSettingsAction } from "@/app/app/(shell)/settings/actions";
import { FormFooter } from "./section";

const SWATCHES = ["#191D3D", "#F9900F", "#0F766E", "#BE123C", "#1D4ED8", "#15803D", "#7E22CE", "#4338CA"];

export interface PreviewBusiness {
  id: string;
  name: string;
  address: string;
  gstin: string | null;
  stateCode: string;
  documentType: DocumentType;
  prefix: string;
  footer: string | null;
  /** The line under the shop name on the bill. */
  tagline?: string | null;
  /** The title under "For {shop}". */
  signatoryLabel?: string | null;
}

export function BrandingForm({
  business,
  initialLogoPath,
  initialColor,
  initialTagline,
}: {
  business: PreviewBusiness;
  initialLogoPath: string | null;
  initialColor: string;
  initialTagline: string | null;
}) {
  const { run, pending } = useAction();
  const fileRef = useRef<HTMLInputElement>(null);
  const [color, setColor] = useState(initialColor);
  const [logoPath, setLogoPath] = useState<string | null>(initialLogoPath);
  const [uploading, setUploading] = useState(false);
  const [tagline, setTagline] = useState(initialTagline ?? "");
  const dirty =
    color.toLowerCase() !== initialColor.toLowerCase() ||
    logoPath !== initialLogoPath ||
    tagline.trim() !== (initialTagline ?? "").trim();

  async function onFile(file: File | undefined) {
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast.error("Choose an image file (PNG, JPG or WebP)");
      return;
    }
    setUploading(true);
    try {
      // Cropped to a square and resized in the browser, so uploads stay small.
      const cropped = await cropToSquare(file, 512);
      if (cropped.size > UPLOAD_LIMITS.logo.maxBytes) throw new Error("That image is too large. Try a smaller one.");
      const path = storagePath(business.id, "logo", cropped.name);
      const { error } = await createClient().storage.from(BUCKETS.logos).upload(path, cropped, {
        contentType: cropped.type,
        cacheControl: "31536000",
      });
      if (error) throw new Error(error.message);
      setLogoPath(path);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not upload the logo");
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        run(() => saveBrandingSettingsAction({ logo_path: logoPath, brand_color: color, invoice_tagline: tagline }), {
          success: "Branding saved",
        });
      }}
    >
      <div className="grid gap-8 lg:grid-cols-2">
        <div className="grid content-start gap-6">
          <Field label="Logo" hint="Square works best. It is cropped to a square and compressed automatically.">
            <div className="flex items-center gap-3">
              <div className="flex size-20 items-center justify-center overflow-hidden rounded-xl border bg-muted">
                {uploading ? (
                  <Loader2 className="size-5 animate-spin text-muted-foreground" aria-label="Uploading" />
                ) : logoPath ? (
                  // eslint-disable-next-line @next/next/no-img-element
                  <img src={publicLogoUrl(logoPath) ?? ""} alt="Your logo" className="size-full object-cover" />
                ) : (
                  <ImagePlus className="size-6 text-muted-foreground" aria-hidden />
                )}
              </div>
              <div className="flex flex-col gap-1.5">
                <input
                  ref={fileRef}
                  type="file"
                  accept="image/png,image/jpeg,image/webp"
                  className="sr-only"
                  id="logo-file"
                  aria-label="Logo image file"
                  tabIndex={-1}
                  onChange={(e) => void onFile(e.target.files?.[0])}
                />
                <Button type="button" variant="outline" size="sm" disabled={uploading} onClick={() => fileRef.current?.click()}>
                  {logoPath ? "Change logo" : "Upload logo"}
                </Button>
                {logoPath ? (
                  <Button type="button" variant="ghost" size="sm" onClick={() => setLogoPath(null)}>
                    <Trash2 aria-hidden /> Remove
                  </Button>
                ) : null}
              </div>
            </div>
          </Field>

          <Field label="Brand colour" hint="Used for headings and lines on your invoice.">
            <div className="flex flex-wrap items-center gap-2">
              {SWATCHES.map((swatch) => (
                <button
                  key={swatch}
                  type="button"
                  onClick={() => setColor(swatch)}
                  aria-label={`Use colour ${swatch}`}
                  aria-pressed={color.toLowerCase() === swatch.toLowerCase()}
                  className={cn(
                    "size-8 rounded-full border-2 border-white outline-none ring-1 ring-border transition-transform focus-visible:ring-2 focus-visible:ring-ring",
                    color.toLowerCase() === swatch.toLowerCase() && "scale-110 ring-2 ring-foreground",
                  )}
                  style={{ backgroundColor: swatch }}
                />
              ))}
              <label className="flex items-center gap-2 rounded-lg border bg-card px-2 py-1 text-xs text-muted-foreground">
                Custom
                <input
                  type="color"
                  value={color}
                  onChange={(e) => setColor(e.target.value.toUpperCase())}
                  className="size-6 cursor-pointer border-0 bg-transparent p-0"
                  aria-label="Pick a custom colour"
                />
              </label>
            </div>
          </Field>
          <Field
            label="Line under your shop name"
            htmlFor="invoice_tagline"
            hint="Optional. What you deal in, printed under the shop name on A4 bills and receipts."
          >
            <Input
              id="invoice_tagline"
              maxLength={120}
              placeholder="e.g. Wholesale & Retail Dealers in Garments"
              value={tagline}
              onChange={(e) => setTagline(e.target.value)}
            />
          </Field>
          <p className="text-xs text-muted-foreground">
            The new logo, colour and line appear on bills you print or send from now on, including reprints of older bills.
          </p>
        </div>

        <div>
          <p className="mb-2 text-sm font-medium">Live preview</p>
          <MiniInvoicePreview
            name={business.name}
            address={business.address}
            gstin={business.gstin}
            stateCode={business.stateCode}
            logoUrl={publicLogoUrl(logoPath)}
            brandColor={color}
            documentType={business.documentType}
            prefix={business.prefix}
            footer={business.footer}
            tagline={tagline}
            signatoryLabel={business.signatoryLabel}
          />
        </div>
      </div>
      <FormFooter>
        <SubmitButton pending={pending} size="lg" disabled={pending || uploading || !dirty}>
          Save branding
        </SubmitButton>
      </FormFooter>
    </form>
  );
}
