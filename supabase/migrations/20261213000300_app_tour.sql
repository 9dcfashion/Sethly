-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · First-run tour
-- ════════════════════════════════════════════════════════════════════════════
-- When the person finished or skipped the "how Sethly works" tour. It opens by
-- itself only while this is empty; after that, only from the account menu.
-- Per person (not per browser), so a new phone does not show it again.
-- Updated by the person themselves (profiles_update RLS: own row only).

alter table public.profiles add column tour_completed_at timestamptz;
