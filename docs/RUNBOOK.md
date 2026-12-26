# Sethly · Runbook

How to set up, run, deploy and operate Sethly. Written so a new developer can go
from a fresh clone to a deployed app.

## 1. What you need

- Node.js 22 LTS or newer (20.9+ works) and pnpm (`npm i -g pnpm`)
- A Supabase account
- Later, for production: Vercel, Resend (email), and optionally a Meta WhatsApp Business account

## 2. First-time setup (about 15 minutes)

### 2.1 Create the Supabase project

1. supabase.com → New project. **Region: Mumbai (ap-south-1).** Keep the database password safe.
2. Wait until the project is ready.

### 2.2 Load the schema

1. Supabase dashboard → **SQL Editor** → New query.
2. Open `supabase/ekdum_schema.sql` from this repo, copy everything, paste, **Run**.
   It runs inside one transaction: if anything fails nothing is applied, and you can fix and re-run.
   Run it **once** on a fresh project.
3. You should see "Success. No rows returned". Check **Table Editor**: about 35 tables, each with the RLS shield on.

> **Already ran the schema before?** Then run only the migration files your project doesn't have yet,
> one at a time and in this order, in the SQL Editor (never re-run the full `ekdum_schema.sql` on a
> project that has it). Each file runs in one go; if one fails, fix the cause and run that file again
> before moving on.
> 1. `supabase/migrations/20261113000100_sale_photos.sql`: photos of items given on a bill
> 2. `supabase/migrations/20261113000200_invoice_format.sql`: shop tagline and signature title on the bill
> 3. `supabase/migrations/20261113000300_quick_items.sql`: quick billing buttons (e.g. Necklace, Finger Ring)
> 4. `supabase/migrations/20261207000100_product_images.sql`: one photo per product (public `product-images` bucket)
> 5. `supabase/migrations/20261207000200_product_codes.sql`: automatic SKU (`P0001`…) and EAN-13 barcode when left blank
> 6. `supabase/migrations/20261208000100_restaurant_core.sql`: cafés and restaurants: outlet mode, menu (sizes, add-ons, veg marks, stations, sold out), tables and QR codes, orders, KOTs, split bills, 9 new permissions, Captain and Kitchen roles
> 7. `supabase/migrations/20261208000200_message_outbox.sql`: WhatsApp / email messages besides receipts (night report, alerts, offers, points) in the outbox
> 8. `supabase/migrations/20261208000300_day_close.sql`: day close with the cash count, and the night report
> 9. `supabase/migrations/20261208000400_guests.sql`: guest list: visits, spend, favourites and groups
> 10. `supabase/migrations/20261208000500_feedback.sql`: guest ratings on the bill link, Google review link, low-rating alert
> 11. `supabase/migrations/20261208000600_campaigns.sql`: WhatsApp offers to guest groups, and the stop-offers link
> 12. `supabase/migrations/20261208000700_loyalty.sql`: reward points and reward dishes
> 13. `supabase/migrations/20261208000800_public_ordering.sql`: guests order from the table QR or the web menu, and "I have paid by UPI"
> 14. `supabase/migrations/20261208000900_recipes.sql`: recipes, ingredients taken out of stock on every bill, wastage, food cost
> 15. `supabase/migrations/20261208001000_menu_insights.sql`: what's selling and what isn't (menu engineering)
> 16. `supabase/migrations/20261208001100_stock_transfers.sql`: stock transfers between outlets
> 17. `supabase/migrations/20261208001300_restaurant_dashboard.sql`: the restaurant home screen
> 18. `supabase/migrations/20261213000100_email_sign_in.sql`: sign-in by email link or code, no passwords
>     (the code from 13 Dec 2026 cannot sign anyone in without it)
> 19. `supabase/migrations/20261213000200_bill_number_formats.sql`: keep your own bill numbering
>     (B/1312/01, A657583 …), with a check that two series can never print the same number
> 20. `supabase/migrations/20261213000300_app_tour.sql`: remembers who has seen the "how Sethly works" tour
>
> `20261208001200_restaurant_scheduler.sql` is not in this list: it needs pg_cron and belongs to the
> scheduler (5.2).
>
> **Run 4–17 before you deploy the code from 8 Dec 2026.** The shop POS now reads
> `products.has_variants`, which comes from file 6: on a database without it the billing screen's
> product list does not load.

> `ekdum_schema.sql` is generated from `supabase/migrations/` by `pnpm db:bundle`.
> Never change the database by hand in the dashboard. Add a new migration file, bundle, and run only the new file.
> Run `pnpm db:bundle` before using `ekdum_schema.sql` on a fresh project, so it holds every migration
> (it was last bundled at `20261207000200_product_codes.sql`; the restaurant files are not in it yet).

### 2.3 Environment variables

```bash
cp .env.example .env.local
```

Fill in from Supabase → **Project Settings → API**:

| Variable | Where it comes from |
|---|---|
| `NEXT_PUBLIC_SUPABASE_URL` | Project URL |
| `NEXT_PUBLIC_SUPABASE_ANON_KEY` | "anon" / publishable key |
| `SUPABASE_SERVICE_ROLE_KEY` | "service_role" / secret key. **Server only. Never commit it, never prefix it with `NEXT_PUBLIC_`.** |
| `NEXT_PUBLIC_APP_URL` | `http://localhost:3000` locally; your real URL in production (no trailing slash) |
| `JOBS_SECRET` | Any long random string: `openssl rand -hex 32` |

Leave `EMAIL_PROVIDER=mock` and `WHATSAPP_PROVIDER=mock` for now: receipts and invites are
printed in the terminal running `pnpm dev` instead of being sent.

### 2.4 Auth settings

Supabase → **Authentication → URL Configuration**:

- **Site URL**: your app URL (`http://localhost:3000`, later `https://YOUR-DOMAIN`). Only links
  sent by Supabase itself before 13 Dec 2026 use it; Sethly now sends its own sign-in emails.
- **Redirect URLs**: `https://YOUR-DOMAIN/auth/confirm` (kept for those old links).

**Sign-in has no passwords.** People type their email and get a link plus a 6-digit code from
Sethly's own email (`EMAIL_PROVIDER=resend`, `EMAIL_FROM` on a domain verified in Resend). The
link can be opened on any device: tapping Confirm on a phone signs in the laptop that asked
(it waits on a "Check your email" screen). With `EMAIL_PROVIDER=mock` the link and code are
printed in the `pnpm dev` terminal. Accounts are created through the admin API with the email
already confirmed, so Supabase's "Confirm email" and SMTP settings no longer matter, and
Supabase never sends an email for sign-in.

`NEXT_PUBLIC_APP_URL` must be the public address (`https://sethly.in`): every link in an email is
built from it, never from the request (behind Docker/nginx the request says `0.0.0.0:3000`).

### 2.5 Run

```bash
pnpm install
pnpm dev
```

Open http://localhost:3000.

## 3. First run: what to check by hand

1. **Sign up** at `/signup` (name, email, mobile with country code). Confirm from the email, on
   this computer or on your phone; this screen signs in by itself. Or type the 6-digit code.
2. **Onboarding** (7 steps): business + GST details (try the sample GSTIN `27AAPFU0939F1ZV`:
   it validates and fills state and PAN), branding (upload a logo, pick a colour, watch the preview),
   bank/UPI (the QR appears), first outlet, invoice settings (prefix `A`), invite staff (optional;
   the invite link is printed in the dev terminal and can be copied), add a product or two.
3. **Dashboard** opens with the getting-started checklist.
4. **Products → New**: add a product with HSN, GST rate, price including tax, opening stock.
5. **Billing (POS)**: search or scan, add to cart, F9 to pay, split cash + UPI, post.
6. **Print**: the thermal view opens the print dialog; the A4 PDF downloads.
7. **Sales → the bill**: delivery status, public link `/i/…` (open it in a private window), PDF.
8. **Inventory**: stock went down by what you sold; the ledger shows the sale.
9. **Purchases → New**: enter a vendor bill, attach a photo, post → stock goes up.
10. **Manual item**: in the POS press F6 (or type a name that is not in your list and press Enter), add
   the item with a price and GST rate, take payment, then use "Take photo" on the success panel.
   The bill in Sales shows "Not in product list" on that line and the photo; the Sales list filter
   "Items not in product list" finds it.
11. **Sales → bill → Credit note**: return one item; stock comes back; the note has its own number.
12. **Staff**: invite a cashier, accept the invite in another browser, confirm they only see POS and their own bills.

### Restaurant module: first run

How the café tools fit together is in `docs/RESTAURANTS.md`. To try them end to end:

1. **Switch an outlet to restaurant.** A new café picks "Café or quick-service restaurant" in onboarding
   (`/signup?type=restaurant`). An existing shop: Settings → Business profile → set what you run to café or
   both, then **Settings → Restaurant** → "Make it a restaurant". Choose counter / tables / both, leave the
   service charge off unless the owner wants it, set the FSSAI number, a web address (e.g. `brew-and-bun`),
   switch on the QR menu and choose QR ordering (off, staff accept, or automatic).
2. **Menu**: Menu → Stations (Kitchen, Coffee bar…), Menu → Add-ons, then dishes with a veg mark, sizes,
   add-ons and a station, or "Add a starter menu".
3. **Tables & QR**: add areas and tables, then **Print QR codes** (A4, six per page). Scan one with a phone:
   it opens `/m/<web address>` for that table.
4. **Orders** (`/app/orders`) on the counter tablet: open a table, add a size with an add-on, **Send KOT**.
   Print the KOT from the browser if the kitchen wants paper.
5. **Kitchen** (`/app/kitchen`) on a tablet: sign in with a Kitchen-role login, pick a station, tap once to
   allow sound. Mark the dishes ready.
6. **Pickup** (`/app/pickup`) on a TV, also with a Kitchen-role login: take a counter order and pay first; its
   token shows under Preparing, then Ready, and clears when handed over.
7. **Settle** the table: Print check ("Not a tax invoice"), then Pay. Try a split by dish and cash + UPI. Give
   the guest's mobile with WhatsApp ticked: the bill arrives on WhatsApp (with the mock provider, in the
   server log). Open its `/i/…` link and rate it 2 stars: the manager's low-rating alert is queued.
8. **QR order**: order from the table QR on a phone, accept it on the board, tap "I have paid" on the order
   page, then settle it by UPI at the counter (staff always confirm the money arrived).
9. **Close the day** (`/app/day-close`): count the cash and close. The night report goes to the business
   email and the business mobile on WhatsApp.
10. Optional: Rewards (switch points on, add a reward dish), WhatsApp offers to a group (needs a guest who said
    yes to offers), a recipe and Food cost, Wastage, Transfers (needs a second outlet), the dashboard.

### Demo data (optional)

After signing up: open `supabase/seed.sql`, change the email near the top to your login email,
paste it into the SQL Editor and run it. You get "Sharma General Store (Demo)" in the business
switcher with 50 products, customers, vendors, purchases, five days of sales and shipments.

## 4. Tests

```bash
pnpm typecheck
pnpm lint
pnpm test            # unit + database tests; needs nothing running
pnpm test:coverage
```

The database tests (`supabase/tests`) execute the real migration files in PGlite
(Postgres compiled to WebAssembly) with a small stand-in for Supabase's roles and
`auth.uid()`. They prove tenant isolation, role and outlet restrictions, posting,
numbering, cancellation, credit notes, purchases, stock, the receipt outbox and reports.
PGlite is single-connection, so "concurrent" allocation is exercised with interleaved
transactions; a true multi-connection race test needs a real Postgres.

End-to-end (Playwright) tests need the app running against a real Supabase project
with **Confirm email turned off**:

```bash
pnpm exec playwright install chromium     # once
E2E_BASE_URL=http://localhost:3000 pnpm test:e2e
```

## 5. Deploying

### 5.1 Vercel

1. Push the repository to GitHub (the owner does this; see section 9) and import it in Vercel.
2. Framework preset: Next.js. Build command `pnpm build`. Node 22.
3. Add **all** variables from `.env.example` under Project → Settings → Environment Variables.
   `NEXT_PUBLIC_APP_URL` must be the production URL. `SUPABASE_SERVICE_ROLE_KEY`, `JOBS_SECRET`,
   `RESEND_API_KEY`, `META_WA_ACCESS_TOKEN` are secrets: mark them Sensitive.
4. Deploy. Region: choose **Mumbai (bom1)** for functions so the app sits next to the database.
5. In Supabase Auth → URL Configuration, set the Site URL to the production URL and add
   `https://YOUR-DOMAIN/auth/confirm` to the redirect URLs.

### 5.2 Receipt retries (pg_cron + pg_net)

Receipts are sent right after a bill is posted. Failed sends are retried by a database
schedule that calls the app every minute. Set it up **after** the app is deployed:

1. Supabase → Database → Extensions: enable **pg_cron** and **pg_net** (the script also tries to).
2. SQL Editor, run once, with your real values:
   ```sql
   select vault.create_secret('https://YOUR-DOMAIN', 'ekdum_app_url');
   select vault.create_secret('THE_SAME_VALUE_AS_JOBS_SECRET', 'ekdum_jobs_secret');
   ```
3. Run `supabase/ekdum_scheduler.sql`.
4. Check: `select jobname, schedule, active from cron.job;` shows `ekdum-notification-outbox`,
   `ekdum-rate-limit-cleanup` and `ekdum-night-report`.
   Until both secrets exist the outbox job does nothing, so the order of steps 2 and 3 does not matter.

Retries back off 2, 4, 8, 16 minutes and stop after 5 attempts. Failed jobs are shown on the
bill's page (with Resend) and counted on the dashboard.

The scheduler bundle also contains `20261208001200_restaurant_scheduler.sql` (after `pnpm db:bundle`;
until then run that file on its own after `ekdum_scheduler.sql`, once the day-close migration is in). Every
night at **23:45 IST** (`15 18 * * *` UTC) it sends an automatic night report, marked "not counted yet", for
every active restaurant outlet that made a bill that day but was not closed. Closing the day later still
sends the full report with the cash count, so the owner can get both. The same every-minute outbox job
delivers it.

**Daily sales report for shops** (`20261226010000_shop_daily_report.sql`, then
`20261226010100_shop_daily_report_scheduler.sql`): every night at **23:00 IST** (`30 17 * * *` UTC) every
business with a WhatsApp number for reports (Settings → Notifications, `businesses.report_whatsapp`) gets the
day's sales of its active shop outlets: total, B2B (bills with the buyer's GSTIN) and B2C, money received by
mode, sales on credit, returns, discounts, top items and the month so far. A day without bills is skipped.
The night report after Day close goes to that number too (else the business phone). Changing the number is
audited and the old number gets a WhatsApp saying so. To send a past day by hand (service role):
`select public.queue_shop_daily_report('<business id>', '2026-12-25', null, true);` then call the manual
trigger below. Meta provider only: it needs a template named in `META_WA_DAILY_SALES_TEMPLATE_NAME`.

The scheduler matters more for restaurants: a big offer goes out 20 messages at once and the rest through
the every-minute job, a low-rating alert without a note is sent by the first run after its two-minute wait,
and failed messages are retried. Without pg_cron these wait until the next bill starts the sender.

Manual trigger (useful for debugging):

```bash
curl -X POST https://YOUR-DOMAIN/api/jobs/notifications -H "Authorization: Bearer $JOBS_SECRET"
```

### 5.3 Email (Resend)

1. resend.com → add and verify your sending domain (DNS records).
2. Create an API key.
3. Set `EMAIL_PROVIDER=resend`, `RESEND_API_KEY=…`, `EMAIL_FROM="Sethly <bills@your-domain>"`.
4. Post a bill with an email address and check the delivery status on the bill page.

### 5.4 WhatsApp (Meta Cloud API)

This takes days, not minutes, because Meta reviews the business and the template.

1. **Meta Business account** at business.facebook.com. Complete **Business Verification**
   (Security Centre): legal name, address, GST certificate or other proof.
2. **Create an app** at developers.facebook.com (type: Business) and add the **WhatsApp** product.
3. **Add a phone number** that is not already on WhatsApp (or migrate it), verify it by OTP,
   set the display name (Meta reviews it).
4. **Create the message template** in WhatsApp Manager → Message templates:
   - Category: **Utility**. Language: English (`en`). Name: e.g. `invoice_receipt`.
   - **Header**: Document.
   - **Body** (four variables, in this order):
     `Hi {{1}}, thank you for shopping at {{2}}. Your bill {{3}} for {{4}} is attached.`
   - **Button**: Visit website, **Dynamic URL**: `https://YOUR-DOMAIN/i/{{1}}`
   - Submit and wait for approval.
5. **Permanent access token**: Business Settings → System users → create a system user, assign the
   app and the WhatsApp account, generate a token with `whatsapp_business_messaging` and
   `whatsapp_business_management`.
6. Set:
   ```
   WHATSAPP_PROVIDER=meta
   META_WA_PHONE_NUMBER_ID=…        # from WhatsApp → API setup (the ID, not the phone number)
   META_WA_ACCESS_TOKEN=…           # the system-user token
   META_WA_INVOICE_TEMPLATE_NAME=invoice_receipt
   META_WA_TEMPLATE_LANGUAGE=en
   ```
   `META_GRAPH_VERSION` is optional; set it when Meta retires the default version.
7. Messages go only to customers with the WhatsApp opt-in ticked. The PDF in the header is fetched
   by Meta from `https://YOUR-DOMAIN/api/invoices/{id}/pdf?token=…`, so it only works on a public URL
   (not localhost).
8. **One more approved template per restaurant message.** Meta only delivers a business-initiated
   message as an approved template, so on Meta Sethly sends the template and its parameters, never the
   plain text. Create each template below (language as `META_WA_TEMPLATE_LANGUAGE`, body parameters only:
   no header, no buttons), wait for approval, and put its name in the variable. Without it, that kind of
   message fails for good with "No approved WhatsApp template is set up for this message"; receipts and
   everything else keep working.

   | Variable | Category | Body parameters | Suggested body |
   |---|---|---|---|
   | `META_WA_NIGHT_REPORT_TEMPLATE_NAME` | Utility | 11: place, date, sales, bills, cash, UPI, card, cash drawer, cancelled after KOT, discounts, free dishes | `Night report for {{1}}, {{2}}. Sales {{3}} from {{4}} bills. Cash {{5}}, UPI {{6}}, Card {{7}}. Cash drawer: {{8}}. Cancelled after KOT: {{9}}. Discounts: {{10}}. Free dishes: {{11}}.` |
   | `META_WA_FEEDBACK_ALERT_TEMPLATE_NAME` | Utility | 5: outlet, table and bill, stars, note, guest | `Low rating at {{1}}: {{2}} rated {{3}} stars. Note: {{4}}. Guest: {{5}}. See every rating in Sethly → Feedback.` |
   | `META_WA_LOYALTY_TEMPLATE_NAME` | Utility | 6: first name, business, points earned, bill amount, balance, reward line | `Hi {{1}}, thanks for coming in to {{2}}! You earned {{3}} points on your bill of {{4}}. Balance: {{5}} points. {{6}}` |
   | `META_WA_CAMPAIGN_TEMPLATE_NAME` | **Marketing** | 3: first name, the offer (one line), the stop link | `Hi {{1}}! {{2}} To stop offers: {{3}}` |

   The night report goes to the business mobile (Settings → Business profile; landlines are skipped) and the
   business email. The low-rating alert goes to the outlet phone, else the business phone, and the business
   email. Points messages go only to guests with the WhatsApp opt-in; offers only to guests who said yes to
   offers. Meta's body limit is 1,024 characters once filled in, so a very long offer can fail on Meta (the New
   offer screen warns above 850 characters). `META_WA_ORDER_READY_TEMPLATE_NAME` is reserved: nothing sends
   "your order is ready" yet. `META_WA_INVOICE_TEMPLATE_NAME` must still be set for the Meta provider to be used
   at all.

### 5.5 WhatsApp (Evolution API, self-hosted)

Sends receipts from an ordinary WhatsApp number linked to an
[Evolution API](https://github.com/evolution-foundation/evolution-api) instance. There's no Meta
review and no template, so it works in minutes.

1. In the Evolution manager (`https://YOUR-EVOLUTION-HOST/manager`), create an instance
   (integration `WHATSAPP-BAILEYS`) and scan its QR code with the shop's phone (WhatsApp →
   Linked devices).
2. Copy the **instance token** from the instance card. It only works for that instance, so it's
   safer than the server's global key.
3. Set:
   ```
   WHATSAPP_PROVIDER=evolution
   EVOLUTION_API_URL=https://evolution.nineagents.in   # no trailing slash
   EVOLUTION_INSTANCE=…                                # the instance name
   EVOLUTION_API_KEY=…                                 # the instance token
   ```
4. Restart the app. **Settings → Notifications** should show "Evolution API (self-hosted)".
   Post a bill for an opted-in customer and check the delivery status on the bill page.

How it differs from Meta:
- The PDF is rendered by Sethly and uploaded with the message as a document, captioned
  "Hi {name}, thank you for shopping at {shop}. Your bill {number} for {amount} is attached."
  It works from `localhost` too. The "View bill" link is added to the caption only when
  `NEXT_PUBLIC_APP_URL` is a public address.
- Consent rules are unchanged: only customers with the WhatsApp opt-in get messages.
- A number without WhatsApp fails at once and isn't retried. Other errors (phone offline,
  session logged out, server down) are retried up to 5 times with backoff.
- Every other message (night report, low-rating alert, points, offers) is sent as **plain text** with
  `/message/sendText/{instance}`. No templates are needed, and the Meta template variables are ignored.
  That call follows the Evolution v2 docs but has not yet been tried against a live gateway: after
  switching, close a test day and check that the night report arrives.
- This is an unofficial gateway that links as a WhatsApp Web device. Use a dedicated shop number:
  WhatsApp can ban numbers that get spam reports, and the phone must stay connected. Offers are the
  riskiest: send them only to guests who said yes (Sethly enforces this) and keep them few.

A BSP (Gupshup, Interakt, AiSensy …) can be used instead by adding another class that
implements `WhatsAppProvider` in `lib/providers/whatsapp.ts`.

### 5.6 WhatsApp offers to guests (any provider)

Offers (`/app/campaigns`) reach only guests who said yes to offers (`customers.marketing_opt_in`) and have
a mobile number. Every message ends with the business name and a personal stop link
(`https://YOUR-DOMAIN/u/<token>`); opening it changes nothing until the guest taps the button, and bills on
WhatsApp are not affected. Consent is checked again just before each message is sent. Limits: 3 offers per
business per day, 1,000 guests per offer, one offer per guest per 24 hours. In production, sending is refused
while `NEXT_PUBLIC_APP_URL` is not a public address, because the stop link must work. Replying STOP on
WhatsApp is not handled (no incoming-message webhook).

```
WHATSAPP_MARKETING_FEE_PAISE=88   # WhatsApp's fee per marketing message, in paise
```

Set it to Meta's current rate for India; the New offer screen then shows an estimate of the fee for the
group. Leave it blank to hide the estimate. Evolution sends offers as plain text with no Meta fee, but
mind the ban risk in 5.5.

## 6. Operating

### Printers

Thermal printing uses the browser's print dialog. On the billing computer: install the
printer's driver, then in the print dialog choose the thermal printer, paper width 80 mm
(or 58 mm), margins **None**, and turn off headers and footers. In Chrome you can start it
with `--kiosk-printing` to skip the dialog. Barcode scanners need no setup: they behave like a keyboard.

### POS devices and offline billing

Settings → POS devices → "Register this device" gives that browser its own bill number
prefix (for example `C1`). Only registered devices can bill offline. Bills made offline are
queued on the device and sync when the connection returns. **Do not clear the browser's site
data on a billing device while it shows pending bills**: unsynced bills live only there.

### Adding a new financial year

Nothing to do. On 1 April (IST) each series rolls over automatically and numbering restarts at 1.

### Changing the schema

1. Add `supabase/migrations/<timestamp>_<name>.sql`. New tables need `enable row level security`,
   policies, and grants (see the grants migration: every new function must explicitly
   `revoke execute … from public, anon, authenticated` and then grant only what is needed, because
   Postgres lets PUBLIC execute new functions by default).
2. `pnpm test` (the migration test fails if a table has no RLS, a foreign key has no index, or a
   security-definer function has no fixed `search_path`).
3. Run the new file in the SQL Editor (or `supabase db push` if you adopt the Supabase CLI), then `pnpm db:bundle`.
4. Types: `lib/types/db.ts` is hand-written. With the CLI you can generate types instead:
   `pnpm dlx supabase gen types typescript --project-id <ref> > lib/types/database.ts`.

### Backups

Supabase takes daily backups on paid plans; enable Point-in-Time Recovery for production.
Owners can export their own data as CSV from Settings → Data export.

## 7. Security checklist before going live

- [ ] Supabase project is in Mumbai; RLS shield shows on every table.
- [ ] `SUPABASE_SERVICE_ROLE_KEY` exists only in server environment variables.
- [ ] "Confirm email" is on; custom SMTP is configured; leaked-password protection is on (Auth settings).
- [ ] `JOBS_SECRET` is long and random; the scheduler's Vault secret matches it.
- [ ] Site URL and redirect URLs in Supabase Auth list only your domains.
- [ ] `NEXT_PUBLIC_APP_URL` is the HTTPS production URL.
- [ ] A CA has reviewed `docs/COMPLIANCE_NOTES.md`.
- [ ] Legal pages (privacy, terms) have been replaced with reviewed text.

## 8. Troubleshooting

| Symptom | Likely cause |
|---|---|
| Every page redirects to `/setup` | `.env.local` keys missing or the dev server was not restarted |
| "permission denied for table …" in the browser | The schema script did not finish, or a later migration is missing its grants |
| Signup works but no email arrives | Supabase's built-in mailer is rate limited; check Auth → Logs, or turn "Confirm email" off locally |
| Confirmation link says it expired | The redirect URL is not in the allow list, or the link was opened twice |
| "No invoice number series is set up for this outlet" | Add a series in Settings → Invoice series |
| Bill posts but no receipt | Provider is `mock` (look in the server log), or the customer has not opted in to WhatsApp |
| Receipts never retry | The scheduler is not set up (5.2) or the Vault secrets are wrong |
| Logo does not show | The `logos` bucket must be public (the schema script creates it that way) |
| PDF shows "Rs." instead of ₹ | Intended: the built-in PDF font has no rupee glyph |
| Billing screen shows no products after an update | The restaurant migrations (2.2, files 6 onwards) were not run before the new code went live |
| No "Restaurant" tab in Settings | The business profile says shop: set what you run to café or both |
| Table QR opens a "not available" menu | Settings → Restaurant: set the web address and switch the QR menu on |
| Cashier sees "Ask a manager to take this payment" | The order has a discount above the cashier's limit; the limit of whoever settles the bill applies |
| Night report, rating alert, points or offers fail on Meta | That message's template variable is missing or not approved (5.4, step 8) |
| Night report never arrives on its own | The restaurant scheduler (5.2) is not installed; closing the day still sends it |

## 9. Source control

This working tree is not a git repository yet, by the owner's choice. To connect GitHub:

```bash
git init
git add .
git commit -m "Sethly Phase 1"
git branch -M main
git remote add origin git@github.com:YOUR-ORG/ekdum.git
git push -u origin main
```

`.gitignore` already excludes `.env*` (except `.env.example`), `node_modules` and build output.
Check `git status` before the first commit to be sure no secret file is staged.
