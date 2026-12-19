"use client";

import { useEffect, useRef, useState } from "react";
import { Camera, ImagePlus, Loader2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { compressPhoto } from "@/lib/images";
import { BUCKETS } from "@/lib/storage";
import { createClient } from "@/lib/supabase/browser";

const TYPES = ["image/png", "image/jpeg", "image/webp"];
const MAX_BYTES = 5 * 1024 * 1024;

/** order-photos/{business}/{order request id}/{file}: the folder exists before the order is saved. */
function photoPath(businessId: string, folder: string, filename: string): string {
  const safe = filename.toLowerCase().replace(/[^a-z0-9.]+/g, "-").replace(/^-+|-+$/g, "").slice(-40) || "photo.jpg";
  return `${businessId}/${folder}/${Date.now().toString(36)}-${safe}`;
}

/**
 * The design photo of a custom order (a cake design sent on WhatsApp). Taken with
 * the camera or picked from the gallery, shrunk in the browser and uploaded to
 * private storage at once, so saving the order only records its path.
 */
export function OrderPhotoField({
  businessId,
  folder,
  value,
  previewUrl,
  onChange,
}: {
  businessId: string;
  /** The order's request id (its photo folder). */
  folder: string;
  value: string | null;
  /** Signed URL of the saved photo (editing an order). */
  previewUrl: string | null;
  onChange: (path: string | null) => void;
}) {
  const cameraRef = useRef<HTMLInputElement>(null);
  const galleryRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [local, setLocal] = useState<string | null>(null);

  useEffect(() => () => void (local && URL.revokeObjectURL(local)), [local]);

  async function pick(files: FileList | null) {
    const file = files?.[0];
    if (cameraRef.current) cameraRef.current.value = "";
    if (galleryRef.current) galleryRef.current.value = "";
    if (!file) return;
    setError(null);
    setBusy(true);
    try {
      const small = await compressPhoto(file, { maxSizeMB: 0.6, maxDimension: 1600 });
      if (!TYPES.includes(small.type)) throw new Error("Use a JPG, PNG or WebP photo");
      if (small.size > MAX_BYTES) throw new Error("The photo is too large (max 5 MB)");
      const path = photoPath(businessId, folder, small.name);
      const { error: uploadError } = await createClient().storage.from(BUCKETS.orderPhotos).upload(path, small, { contentType: small.type, upsert: false });
      if (uploadError) {
        throw new Error(uploadError.message.includes("row-level security") ? "Your role cannot add photos" : "Upload failed. Check your connection.");
      }
      setLocal(URL.createObjectURL(small));
      onChange(path);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Could not add the photo");
    } finally {
      setBusy(false);
    }
  }

  const shown = value ? (local ?? previewUrl) : null;

  return (
    <div className="grid gap-2">
      {shown ? (
        <div className="relative w-fit">
          {/* eslint-disable-next-line @next/next/no-img-element -- a signed, short-lived storage URL */}
          <img src={shown} alt="Design photo" className="h-32 w-32 rounded-lg border object-cover" />
          <Button
            type="button"
            size="icon-xs"
            variant="secondary"
            className="absolute -top-2 -right-2 rounded-full shadow"
            aria-label="Remove the photo"
            onClick={() => {
              setLocal(null);
              onChange(null);
            }}
          >
            <X aria-hidden />
          </Button>
        </div>
      ) : value ? (
        <p className="text-sm text-muted-foreground">Photo added.</p>
      ) : null}
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className="h-11" disabled={busy} onClick={() => cameraRef.current?.click()}>
          {busy ? <Loader2 className="animate-spin" aria-hidden /> : <Camera aria-hidden />}
          {value ? "New photo" : "Take photo"}
        </Button>
        <Button type="button" variant="outline" className="h-11" disabled={busy} onClick={() => galleryRef.current?.click()}>
          <ImagePlus aria-hidden /> From gallery
        </Button>
      </div>
      <input ref={cameraRef} type="file" accept="image/*" capture="environment" className="sr-only" tabIndex={-1} onChange={(e) => void pick(e.target.files)} />
      <input ref={galleryRef} type="file" accept="image/*" className="sr-only" tabIndex={-1} onChange={(e) => void pick(e.target.files)} />
      {error ? (
        <p className="text-xs text-destructive" role="alert">
          {error}
        </p>
      ) : null}
    </div>
  );
}
