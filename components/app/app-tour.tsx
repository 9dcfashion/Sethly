"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, X } from "lucide-react";
import { markTourDoneAction } from "@/app/app/actions";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import type { ShellData } from "./topbar";
import { TOUR_EVENT, TOUR_STORAGE_KEY, tourSteps } from "./tour-steps";

const CARD_WIDTH = 340;
const GAP = 14;
const PAD = 6;

/** The first element for a `data-tour` key that is actually on screen (sidebar, icon rail or bottom bar). */
function findTarget(key: string | undefined): HTMLElement | null {
  if (!key) return null;
  for (const el of document.querySelectorAll<HTMLElement>(`[data-tour="${CSS.escape(key)}"]`)) {
    const r = el.getBoundingClientRect();
    if (r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== "hidden") return el;
  }
  return null;
}

/**
 * "How Sethly works": a short step-by-step overlay that spotlights the real
 * buttons. Opens by itself once per person (until finished or skipped), then
 * only from the account menu. Back, Next, Skip; arrow keys and Esc work too.
 */
export function AppTour({ data, completed }: { data: ShellData; completed: boolean }) {
  const steps = useMemo(
    () =>
      tourSteps({
        permissions: data.permissions,
        outletKind: data.outletKind,
        businessName: data.businessName,
      }),
    [data.permissions, data.outletKind, data.businessName],
  );
  const [open, setOpen] = useState(false);
  const [index, setIndex] = useState(0);
  const [rect, setRect] = useState<DOMRect | null>(null);
  const [viewport, setViewport] = useState({ w: 0, h: 0 });
  const nextRef = useRef<HTMLButtonElement>(null);
  const saved = useRef(completed);

  // First visit: open once, a moment after the page settles.
  useEffect(() => {
    if (completed) return;
    let seen = false;
    try {
      seen = localStorage.getItem(TOUR_STORAGE_KEY) === "done";
    } catch {
      seen = false;
    }
    if (seen) return;
    const timer = setTimeout(() => {
      setIndex(0);
      setOpen(true);
    }, 900);
    return () => clearTimeout(timer);
  }, [completed]);

  // "Show me around" from the account menu.
  useEffect(() => {
    const start = () => {
      setIndex(0);
      setOpen(true);
    };
    window.addEventListener(TOUR_EVENT, start);
    return () => window.removeEventListener(TOUR_EVENT, start);
  }, []);

  const finish = useCallback(() => {
    setOpen(false);
    try {
      localStorage.setItem(TOUR_STORAGE_KEY, "done");
    } catch {
      // Private mode: the server copy still stops it from opening again.
    }
    if (!saved.current) {
      saved.current = true;
      void markTourDoneAction().catch(() => undefined);
    }
  }, []);

  const step = steps[Math.min(index, steps.length - 1)];
  const last = index >= steps.length - 1;
  const next = useCallback(() => (last ? finish() : setIndex((i) => i + 1)), [last, finish]);
  const back = useCallback(() => setIndex((i) => Math.max(0, i - 1)), []);

  // Follow the highlighted button as the page scrolls or resizes.
  useEffect(() => {
    if (!open) return;
    const el = findTarget(step?.target);
    el?.scrollIntoView({ block: "nearest", inline: "nearest" });
    let frame = 0;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        setViewport({ w: window.innerWidth, h: window.innerHeight });
        setRect(el && el.isConnected ? el.getBoundingClientRect() : null);
      });
    };
    measure();
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    return () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [open, step]);

  useEffect(() => {
    if (!open) return;
    nextRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") finish();
      else if (e.key === "ArrowRight") next();
      else if (e.key === "ArrowLeft") back();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, index, next, back, finish]);

  if (!open || !step || viewport.w === 0) return null;

  const width = Math.min(CARD_WIDTH, viewport.w - 24);
  let cardStyle: React.CSSProperties;
  if (!rect) {
    cardStyle = { left: (viewport.w - width) / 2, top: Math.max(24, viewport.h / 2 - 140) };
  } else if (rect.right + GAP + width <= viewport.w - 12) {
    // Beside the sidebar item.
    cardStyle = {
      left: rect.right + GAP,
      top: Math.min(Math.max(12, rect.top - 12), viewport.h - 260),
    };
  } else {
    const left = Math.min(
      Math.max(12, rect.left + rect.width / 2 - width / 2),
      viewport.w - width - 12,
    );
    cardStyle =
      rect.bottom + GAP + 240 <= viewport.h
        ? { left, top: rect.bottom + GAP }
        : { left, bottom: viewport.h - rect.top + GAP };
  }
  const Icon = step.icon;

  return (
    <div
      className="no-print fixed inset-0 z-[100]"
      role="dialog"
      aria-modal="true"
      aria-labelledby="tour-title"
      aria-describedby="tour-body"
    >
      {rect ? (
        <div
          aria-hidden
          className="ring-saffron pointer-events-none absolute rounded-xl ring-2 transition-all duration-300 ease-out"
          style={{
            left: rect.left - PAD,
            top: rect.top - PAD,
            width: rect.width + PAD * 2,
            height: rect.height + PAD * 2,
            boxShadow: "0 0 0 9999px rgb(13 16 38 / 0.55)",
          }}
        />
      ) : (
        <div aria-hidden className="absolute inset-0 bg-[rgb(13_16_38/0.55)]" />
      )}
      {/* Clicks outside the card do nothing, so nobody leaves the page halfway through by accident. */}
      <div className="absolute inset-0" />

      <div
        className="bg-background absolute rounded-2xl border p-5 shadow-2xl transition-[left,top,bottom] duration-300 ease-out"
        style={{ ...cardStyle, width }}
      >
        <div className="flex items-start gap-3">
          <span
            className="bg-saffron/20 text-navy flex size-10 shrink-0 items-center justify-center rounded-xl"
            aria-hidden
          >
            <Icon className="size-5" />
          </span>
          <div className="min-w-0 flex-1">
            <p className="text-muted-foreground tabular text-xs font-semibold">
              Step {index + 1} of {steps.length}
            </p>
            <h2 id="tour-title" className="text-lg leading-snug font-bold">
              {step.title}
            </h2>
          </div>
          <button
            type="button"
            onClick={finish}
            className="text-muted-foreground hover:bg-muted hover:text-foreground -mt-1 -mr-1 rounded-md p-1"
            aria-label="Close the tour"
          >
            <X className="size-4" />
          </button>
        </div>
        <p id="tour-body" className="text-muted-foreground mt-3 text-sm leading-relaxed">
          {step.body}
        </p>

        <div className="mt-4 flex items-center gap-1.5" aria-hidden>
          {steps.map((s, i) => (
            <span
              key={s.key}
              className={cn(
                "h-1.5 rounded-full transition-all",
                i === index ? "bg-saffron w-6" : i < index ? "bg-navy/60 w-1.5" : "bg-muted w-1.5",
              )}
            />
          ))}
        </div>

        <div className="mt-4 flex items-center gap-2">
          {!last ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={finish}
              className="text-muted-foreground -ml-2"
            >
              Skip tour
            </Button>
          ) : null}
          <div className="ml-auto flex gap-2">
            {index > 0 ? (
              <Button type="button" variant="outline" size="sm" onClick={back}>
                <ArrowLeft aria-hidden /> Back
              </Button>
            ) : null}
            <Button ref={nextRef} type="button" size="sm" onClick={next}>
              {index === 0 ? "Show me" : last ? "Done" : "Next"}
              {!last ? <ArrowRight aria-hidden /> : null}
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
