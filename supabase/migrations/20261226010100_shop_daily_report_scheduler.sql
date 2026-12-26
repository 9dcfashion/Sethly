-- ════════════════════════════════════════════════════════════════════════════
-- Sethly · Scheduler: daily sales report for shops
-- ════════════════════════════════════════════════════════════════════════════
-- Optional, like the night report job (20261208001200_restaurant_scheduler.sql):
-- it needs pg_cron, so "pnpm db:bundle" puts it in supabase/ekdum_scheduler.sql
-- and the test database skips it. Run it after 20261226010000_shop_daily_report.sql.
--
-- Every night at 23:00 IST (17:30 UTC; pg_cron runs in UTC) every business with
-- a WhatsApp number for reports gets the day's shop sales
-- (public.queue_daily_shop_reports). The every-minute outbox job
-- (ekdum-notification-outbox) then sends it.

create extension if not exists pg_cron;

-- cron.schedule with an existing name replaces that job, so this is safe to run again.
select cron.schedule('ekdum-shop-daily-report', '30 17 * * *', $$select public.queue_daily_shop_reports()$$);
