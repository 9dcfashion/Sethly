-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Email sign-in (no passwords)
-- ════════════════════════════════════════════════════════════════════════════
-- One row per "email me a sign-in link" request. The browser that asked keeps
-- a secret (poll token) in an httpOnly cookie and waits; the email carries a
-- second secret (link token) and a 6-digit code. Confirming the link on any
-- device approves the request, and the waiting browser then signs itself in.
-- Only hashes of the secrets are stored. Server only (service role): RLS is on
-- with no policies, and anon/authenticated get no privileges.

create table public.sign_in_requests (
  id                 uuid primary key default gen_random_uuid(),
  email              text not null check (email = lower(email) and length(email) <= 320),
  link_token_hash    text not null unique,
  poll_token_hash    text not null unique,
  code_hash          text not null,
  code_attempts      integer not null default 0,
  next_path          text not null default '/app' check (next_path like '/%' and next_path not like '//%'),
  -- For a new account: {"full_name": "...", "phone": "+91..."}. Null when signing in.
  signup             jsonb,
  requested_ip       text,
  requested_agent    text,
  status             text not null default 'pending'
                     check (status in ('pending', 'approved', 'consumed', 'cancelled')),
  created_at         timestamptz not null default now(),
  expires_at         timestamptz not null default now() + interval '15 minutes',
  approved_at        timestamptz,
  -- The browser that asked signed in.
  consumed_at        timestamptz,
  -- The device that opened the link chose to sign in too.
  link_signed_in_at  timestamptz
);

create index sign_in_requests_email_created_idx on public.sign_in_requests (email, created_at desc);
create index sign_in_requests_expires_idx on public.sign_in_requests (expires_at);

alter table public.sign_in_requests enable row level security; -- no policies: service role only

revoke all on public.sign_in_requests from public, anon, authenticated;
grant all on public.sign_in_requests to service_role;
