import type { Metadata } from "next";
import Link from "next/link";
import {
  ArrowRight,
  Award,
  Bike,
  Building2,
  CalendarClock,
  Check,
  ChefHat,
  Coffee,
  CreditCard,
  Croissant,
  ExternalLink,
  Gift,
  MessageCircle,
  Printer,
  QrCode,
  ReceiptText,
  Repeat,
  Smartphone,
  Star,
  Tablet,
  Ticket,
  Tv,
  UserRound,
  Wallet,
  Wifi,
  WifiOff,
  type LucideIcon,
} from "lucide-react";
import { NINE_AGENTS, NineAgentsCredit } from "@/components/nine-agents";
import { CAFE_FAQS } from "@/components/marketing/cafe-faqs";
import { FeedbackMock, GuestMock, NightReportMock, OfferMessageMock, RecipeMock } from "@/components/marketing/cafe-guest-mocks";
import {
  CheckMock,
  KitchenScreenMock,
  KotTicketMock,
  PickupScreenMock,
  QrMenuPhoneMock,
  TableGridMock,
  TokenOrderMock,
} from "@/components/marketing/cafe-mocks";
import { SITE_NAME } from "@/components/marketing/site";
import {
  CONTAINER,
  CTA_ON_DARK,
  CTA_PRIMARY,
  CTA_SECONDARY,
  Chapter,
  Eyebrow,
  FaqList,
  ORANGE_TEXT,
  SectionTitle,
  StatusPill,
  TileBullet,
  type FaqItem,
} from "@/components/marketing/ui";
import { cn } from "@/lib/utils";

const TITLE = "Sethly for cafés and quick-service restaurants";
const DESCRIPTION =
  "Run your café from one panel: counter and table orders, a kitchen screen, a live QR menu, split bills, a night report on WhatsApp, your guest list and reward points. On the phone, tablet or PC you already have.";

export const metadata: Metadata = {
  title: { absolute: "Sethly for cafés & QSR: run your café from one panel" },
  description: DESCRIPTION,
  alternates: { canonical: "/restaurants" },
  openGraph: {
    type: "website",
    url: "/restaurants",
    siteName: SITE_NAME,
    locale: "en_IN",
    title: TITLE,
    description: DESCRIPTION,
  },
  twitter: {
    card: "summary_large_image",
    title: TITLE,
    description: DESCRIPTION,
  },
};

/*
 * The café / QSR page. Everything marked "Works today" is in the product;
 * the "Coming" chapter lists what isn't built yet. Brew & Bun, its guests and
 * every figure on this page are examples.
 */

/** Sign-up links that open onboarding with the café (or shop + café) choice made. */
const SIGNUP_CAFE = "/signup?type=restaurant";
const SIGNUP_BOTH = "/signup?type=both";

/* ------------------------------------------------------------------ Hero */

function Hero() {
  return (
    <section aria-labelledby="hero-title" className="relative overflow-hidden bg-gradient-to-b from-[#fff7ec] via-white to-white">
      <div className={cn(CONTAINER, "grid items-center gap-12 pt-10 pb-16 sm:pt-14 lg:grid-cols-[minmax(0,1.05fr)_minmax(0,0.95fr)] lg:gap-8 lg:pt-20 lg:pb-24")}>
        <div className="text-center lg:text-left">
          <p className="inline-flex items-center gap-2 rounded-full border border-saffron/30 bg-white px-3.5 py-1.5 text-sm font-semibold text-navy shadow-xs">
            <Coffee className="size-4 text-[#b85f00]" aria-hidden />
            For cafés &amp; quick-service restaurants
          </p>
          <h1 id="hero-title" className="mt-5 text-[2.5rem] leading-[1.04] font-extrabold tracking-tight text-balance sm:text-6xl lg:text-[4.1rem]">
            Run your café from <span className="text-saffron">one panel.</span>
          </h1>
          <p className="mx-auto mt-5 max-w-xl text-lg leading-relaxed text-muted-foreground lg:mx-0">
            Counter and table orders, a kitchen screen, a live QR menu, bills on WhatsApp, your guest list and reward points.
            On the phone, tablet or PC you already have.
          </p>
          <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:justify-center lg:justify-start">
            <Link href={SIGNUP_CAFE} className={CTA_PRIMARY}>
              Start free <ArrowRight className="size-5" aria-hidden />
            </Link>
            <Link href="#loop" className={CTA_SECONDARY}>
              See how it works
            </Link>
          </div>
          <ul className="mt-7 flex flex-wrap justify-center gap-x-5 gap-y-2 text-sm font-medium text-navy/80 lg:justify-start">
            {["Free while in beta", "No app for your guests", "Counter bills even offline"].map((item) => (
              <li key={item} className="flex items-center gap-1.5">
                <Check className="size-4 text-success" strokeWidth={3} aria-hidden /> {item}
              </li>
            ))}
          </ul>
        </div>

        <figure className="relative mx-auto w-full">
          <div aria-hidden className="absolute inset-x-10 top-10 bottom-0 rounded-[3rem] bg-saffron/15 blur-2xl" />
          <div className="relative flex items-end justify-center gap-4 lg:gap-0">
            <KotTicketMock className="relative z-10 hidden shrink-0 translate-y-6 -rotate-6 sm:block lg:-mr-12" />
            <QrMenuPhoneMock className="shrink-0" />
            <div
              aria-hidden
              className="absolute -top-3 right-0 hidden rotate-2 items-center gap-2 rounded-xl bg-white px-3 py-2 text-xs font-semibold text-navy shadow-lg sm:flex lg:-right-4"
            >
              <span className="flex size-6 items-center justify-center rounded-full bg-mint/20 text-[#0b7f76]">
                <MessageCircle className="size-3.5" />
              </span>
              Bill sent on WhatsApp
            </div>
          </div>
          <figcaption className="mt-10 text-center text-xs text-muted-foreground lg:mt-12">
            Brew &amp; Bun, Udaipur is an example café. Names and figures are made up.
          </figcaption>
        </figure>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------- Fact strip */

const FACTS = [
  { icon: ReceiptText, label: "GST bills with your FSSAI no." },
  { icon: QrCode, label: "No app for your guests" },
  { icon: WifiOff, label: "Counter bills even offline" },
  { icon: Smartphone, label: "Phone, tablet, PC or TV" },
];

function FactStrip() {
  return (
    <section aria-label="Highlights" className="border-y bg-white">
      <ul className={cn(CONTAINER, "grid grid-cols-2 gap-x-4 gap-y-4 py-6 md:grid-cols-4")}>
        {FACTS.map((f) => (
          <li key={f.label} className="flex items-center gap-3 text-sm font-semibold sm:text-[15px]">
            <span className="flex size-10 shrink-0 items-center justify-center rounded-xl bg-navy text-white">
              <f.icon className="size-5" aria-hidden />
            </span>
            {f.label}
          </li>
        ))}
      </ul>
    </section>
  );
}

/* ------------------------------------------------- Chapter 1: the problem */

const PROBLEMS = [
  {
    stat: "4",
    title: "places orders arrive",
    body: "The counter, the captain's pad and two delivery tablets. Someone types the app orders into billing again.",
  },
  {
    stat: "0",
    title: "regulars you can message",
    body: "Names live in a notebook or in one captain's head. When he leaves, so do they.",
  },
  {
    stat: "3",
    title: "totals to match at closing",
    body: "The cash drawer, the UPI app and the card machine. A short amount is found at midnight, if at all.",
  },
  {
    stat: "?",
    title: "tonight's food cost",
    body: "Stock is counted at month end, so wastage and heavy portions show up weeks late.",
  },
];

function Problem() {
  return (
    <section id="problem" aria-labelledby="problem-title" className="scroll-mt-20 bg-canvas py-16 lg:py-24">
      <div className={cn(CONTAINER, "grid items-center gap-10 lg:grid-cols-[minmax(0,0.9fr)_minmax(0,1.1fr)] lg:gap-14")}>
        <div className="reveal">
          <Chapter n={1}>The Friday-night problem</Chapter>
          <SectionTitle id="problem-title">Friday, 8:40 PM. Everything is beeping at once.</SectionTitle>
          <p className="mt-4 text-lg leading-relaxed text-muted-foreground">
            Most cafés already have a billing machine. The trouble is everything around it: orders arrive in four places,
            the kitchen works off paper slips, and the guests who keep you in business are remembered by one captain.
          </p>
          <p className="mt-4 text-lg leading-relaxed text-muted-foreground">
            Orders, payments and guests sit in different places, and none of them talk to each other.
          </p>
        </div>
        <ul className="reveal grid gap-3 sm:grid-cols-2 sm:gap-4">
          {PROBLEMS.map((p) => (
            <li key={p.title} className="rounded-3xl border bg-white p-5 sm:p-6">
              <p className="flex items-baseline gap-2">
                <span className="tabular text-5xl leading-none font-extrabold text-saffron">{p.stat}</span>
                <span className="text-lg leading-tight font-bold">{p.title}</span>
              </p>
              <p className="mt-3 text-[15px] leading-relaxed text-muted-foreground">{p.body}</p>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}

/* --------------------------------------------------- Chapter 2: the loop */

const LOOP: Array<{ time: string; icon: LucideIcon; title: string; body: string }> = [
  {
    time: "8:14 PM",
    icon: QrCode,
    title: "Order at the table",
    body: "Rohan scans the QR on table 7 and orders two cold coffees and a paneer wrap in his phone's browser. No app to download. A captain could have taken it too.",
  },
  {
    time: "8:14 PM",
    icon: ChefHat,
    title: "The kitchen gets it",
    body: "The coffee bar and the grill each see their part on the kitchen screen. No paper slips, no running to the kitchen.",
  },
  {
    time: "8:52 PM",
    icon: MessageCircle,
    title: "Paid, and the bill is on WhatsApp",
    body: "He pays ₹412 by UPI from his own phone and the cashier confirms it. The GST bill reaches his WhatsApp before he reaches the door.",
  },
  {
    time: "8:52 PM",
    icon: UserRound,
    title: "Guest saved",
    body: "Visit 14. His favourites: cold coffee and the paneer wrap. He usually comes on Friday evenings.",
  },
  {
    time: "8:52 PM",
    icon: Gift,
    title: "Points added",
    body: "The bill adds 82 points and takes him to 1,000. A free brownie with ice cream waits for his next visit.",
  },
  {
    time: "A month later",
    icon: Repeat,
    title: "He comes back",
    body: "No visit in 30 days puts him in your “slipping away” group. He said yes to offers, so your weekend offer reaches his WhatsApp: “Your cold coffee is on us.” He comes with two friends.",
  },
];

function Loop() {
  return (
    <section id="loop" aria-labelledby="loop-title" className="scroll-mt-20 overflow-hidden bg-navy py-16 text-white lg:py-24">
      <div className={CONTAINER}>
        <div className="reveal max-w-3xl">
          <Chapter n={2} tone="light">
            One loop
          </Chapter>
          <SectionTitle id="loop-title">From the table to the next visit.</SectionTitle>
          <p className="mt-4 text-lg leading-relaxed text-white/75">
            In Sethly every order leaves something useful behind: a kitchen ticket, a paid bill, a saved guest and a reason to
            come back. Here is one table at Brew &amp; Bun, an example café in Udaipur.
          </p>
        </div>

        <ol className="mt-10 grid gap-3 md:grid-cols-2 lg:mt-12 lg:grid-cols-3 lg:gap-4">
          {LOOP.map((step, i) => (
            <li key={step.title} className="reveal flex flex-col rounded-2xl bg-white/[0.06] p-5 ring-1 ring-white/10">
              <div className="flex items-center justify-between gap-3">
                <span className="flex size-10 items-center justify-center rounded-xl bg-saffron text-navy">
                  <step.icon className="size-5" aria-hidden />
                </span>
                <StatusPill status="live" tone="light">
                  Works today
                </StatusPill>
              </div>
              <p className="mt-4 font-mono text-sm font-semibold text-saffron">
                {String(i + 1).padStart(2, "0")} · {step.time}
              </p>
              <h3 className="mt-1 text-lg leading-snug font-bold">
                <span className="sr-only">Step {i + 1}: </span>
                {step.title}
              </h3>
              <p className="mt-1.5 text-[15px] leading-relaxed text-white/70">{step.body}</p>
            </li>
          ))}
        </ol>

        <p className="reveal mt-8 flex items-start gap-3 text-lg leading-relaxed font-semibold text-white/90">
          <Repeat className="mt-1 size-5 shrink-0 text-saffron" aria-hidden />
          And round again. A ₹412 table became a guest you can reach, and a full table the next weekend.
        </p>
      </div>
    </section>
  );
}

/* --------------------------------------------------------- Feature blocks */

type Point = { title: string; body: string };

function Feature({
  id,
  eyebrow,
  title,
  body,
  points,
  art,
  flip,
  tone = "white",
}: {
  id: string;
  eyebrow: string;
  title: string;
  body: string;
  points: Point[];
  art: React.ReactNode;
  flip?: boolean;
  tone?: "white" | "canvas";
}) {
  return (
    <section
      id={id}
      aria-labelledby={`${id}-title`}
      className={cn("scroll-mt-20 overflow-hidden py-16 lg:py-24", tone === "canvas" ? "bg-canvas" : "bg-white")}
    >
      <div className={cn(CONTAINER, "grid items-center gap-10 lg:grid-cols-2 lg:gap-16")}>
        <div className={cn("reveal", flip && "lg:order-2")}>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <Eyebrow>{eyebrow}</Eyebrow>
            <StatusPill status="live">Works today</StatusPill>
          </div>
          <SectionTitle id={`${id}-title`}>{title}</SectionTitle>
          <p className="mt-4 text-lg leading-relaxed text-muted-foreground">{body}</p>
          <ul className="mt-6 space-y-3 text-[15px] leading-relaxed">
            {points.map((point) => (
              <li key={point.title} className="flex gap-3">
                <TileBullet />
                <span>
                  <span className="font-bold text-navy">{point.title}.</span>{" "}
                  <span className="text-muted-foreground">{point.body}</span>
                </span>
              </li>
            ))}
          </ul>
        </div>
        <div className={cn("reveal mx-auto w-full max-w-md", flip && "lg:order-1")}>{art}</div>
      </div>
    </section>
  );
}

const COUNTER_POINTS: Point[] = [
  { title: "A token on every order", body: "Numbers start again each day, so they stay short and easy to call out." },
  {
    title: "Pickup screen",
    body: "Any TV or tablet with a browser shows what's being made and what's ready. A token clears when the order is handed over.",
  },
  { title: "Takeaway and phone orders", body: "Typed in once, they go to the kitchen and into the same day's numbers." },
  { title: "Made for a counter tablet", body: "Big buttons, dishes by category, quick search and a veg mark on every dish." },
];

const TABLE_POINTS: Point[] = [
  {
    title: "Send only what's new",
    body: "Each KOT (kitchen order ticket) carries just the newly added dishes, so the kitchen never makes one twice.",
  },
  {
    title: "QR orders, your way",
    body: "Guests can order from the QR on their table. Staff accept each order first, or you let it go straight to the kitchen.",
  },
  { title: "Move and merge", body: "Guests changed tables? Move the order. Two tables pushed together? Merge them." },
  {
    title: "Cancel or give free, with a reason",
    body: "Once a dish has gone to the kitchen, only staff you allow can cancel it or give it free, and the reason is saved.",
  },
];

const MENU_POINTS: Point[] = [
  {
    title: "Sold out in one tap",
    body: "From the menu or straight from the kitchen screen. The dish stops selling on the order screens and the QR menu of all your outlets, and comes back on its own the next day.",
  },
  { title: "Sizes and add-ons", body: "Regular or large, an extra shot, extra cheese, each with its own price, and limits like “pick up to 2”." },
  { title: "Veg marks, photos and descriptions", body: "Guests see the green or brown mark on every dish." },
  { title: "Works on any phone", body: "The menu opens in the browser. Nothing to download, old phones welcome." },
];

const KITCHEN_POINTS: Point[] = [
  {
    title: "Late tickets stand out",
    body: "A ticket waiting longer than you allow turns orange, so the table that has waited longest is served first.",
  },
  { title: "Ready, served, or back", body: "Mark one dish or the whole ticket ready. Tapped too soon? Bring it back." },
  {
    title: "Paper when you want it",
    body: "Print a KOT from the browser on a 58 or 80 mm printer. Printing straight to each station's printer is coming.",
  },
  { title: "Live, with a safety net", body: "Screens update by themselves, and keep checking if the connection blips." },
];

const PAY_POINTS: Point[] = [
  { title: "Split by dish", body: "Choose which dishes go on which bill. Each bill can be paid its own way, even part cash and part UPI." },
  {
    title: "UPI link at the table",
    body: "Guests pay your own UPI ID from their phone, with the amount filled in, and staff confirm the money arrived. A payment gateway that confirms on its own is coming.",
  },
  { title: "Tabs for regulars and offices", body: "Put a bill on the guest's tab and collect later, just like udhaar in a shop." },
  {
    title: "Service charge only if you want it",
    body: "Off by default. If you switch it on, it applies to dine-in only, shows as its own line, and staff remove it in one tap. It must stay the guest's choice.",
  },
  {
    title: "FSSAI on your bills",
    body: "Your 14-digit licence number prints on the bill, the PDF and the bill link, with CGST and SGST shown separately.",
  },
];

const CLOSE_POINTS: Point[] = [
  { title: "Every cancellation has a name", body: "Who cancelled what after the KOT, who gave a dish free, and why." },
  {
    title: "The day at a glance",
    body: "Your home screen shows sales against the same day last week, the orders running now, late kitchen tickets and today's top dishes.",
  },
  {
    title: "Staff with their own limits",
    body: "Captain, cashier, kitchen and manager logins. You decide who can give a discount, and how much.",
  },
  { title: "Even when you're away", body: "The report reaches the owner's phone at closing, wherever the owner is." },
];

const GUEST_POINTS: Point[] = [
  {
    title: "Offers only to guests who said yes",
    body: "Every offer carries a link to stop offers, and Sethly never sends one to a guest who said no. That follows WhatsApp's rules and keeps your number from being blocked.",
  },
  {
    title: "You see the cost before you send",
    body: "How many guests the offer will reach, and an estimate of WhatsApp's fee for those messages.",
  },
  { title: "Groups made for you", body: "Slipping away, new this month, regulars, big spenders and birthdays this week." },
  {
    title: "Reward points",
    body: "Guests earn points on their café bills and spend them on rewards you choose: real dishes from your menu, like a free cold coffee.",
  },
];

const FEEDBACK_POINTS: Point[] = [
  {
    title: "We ask every guest",
    body: "Never only the happy ones. Google's rules don't allow choosing who gets asked, and it keeps your rating one people trust.",
  },
  { title: "Bad nights, in minutes", body: "A rating of 3 stars or less alerts the manager, with the guest's comment." },
  { title: "Every rating in one place", body: "See all ratings and comments in Sethly, not scattered across chats." },
];

const STOCK_POINTS: Point[] = [
  { title: "Food cost per dish", body: "Worked out from the recipe and what you paid your supplier." },
  {
    title: "What's selling and what isn't",
    body: "How often each dish sells and what it keeps after the cost of making it: your stars, the slow dishes worth pushing, and the busy ones that earn too little.",
  },
  { title: "Wastage with a reason", body: "Spilt milk, burnt bread: logged with the reason, and with what it cost." },
  {
    title: "Transfers between outlets",
    body: "Send paneer or gravy base from the central kitchen to an outlet, and both stocks update.",
  },
  { title: "Supplier bills update stock", body: "Enter the purchase once, and stock and what you owe both update." },
];

/* -------------------------------------------------------------- Devices */

const SETUP: Array<{ icon: LucideIcon; title: string; body: string }> = [
  { icon: Tablet, title: "At the counter", body: "A tablet or PC for billing, orders and tokens." },
  { icon: Smartphone, title: "With captains", body: "Their own phones, to take orders at the table." },
  { icon: Tv, title: "In the kitchen", body: "Any tablet or TV with a browser, one per station if you like." },
  { icon: Printer, title: "Bill printer", body: "58 or 80 mm thermal, if you print. KOTs too." },
];

function Devices() {
  return (
    <section id="devices" aria-labelledby="devices-title" className="scroll-mt-20 bg-canvas py-16 lg:py-24">
      <div className={CONTAINER}>
        <div className="reveal mx-auto max-w-2xl text-center">
          <Eyebrow>No new machine needed</Eyebrow>
          <SectionTitle id="devices-title">Works on the phone, tablet or PC you have.</SectionTitle>
          <p className="mt-4 text-lg text-muted-foreground">
            Sethly runs in the browser. Nothing to install, and every screen sees the same orders.
          </p>
        </div>
        <ul className="reveal mt-10 grid gap-3 sm:grid-cols-2 lg:mt-12 lg:grid-cols-4 lg:gap-4">
          {SETUP.map((d) => (
            <li key={d.title} className="flex items-start gap-4 rounded-3xl border bg-white p-5 lg:block lg:p-6">
              <span className="flex size-12 shrink-0 items-center justify-center rounded-2xl bg-navy text-white">
                <d.icon className="size-6" aria-hidden />
              </span>
              <div className="min-w-0">
                <h3 className="text-lg font-bold lg:mt-4">{d.title}</h3>
                <p className="mt-1 text-muted-foreground">{d.body}</p>
              </div>
            </li>
          ))}
        </ul>
        <div className="reveal mt-4 grid gap-3 md:grid-cols-2 lg:gap-4">
          <div className="flex gap-4 rounded-3xl border bg-white p-5 sm:p-6">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-mint/15 text-[#0b7f76]">
              <WifiOff className="size-5" aria-hidden />
            </span>
            <div>
              <h3 className="text-lg font-bold">The counter keeps billing offline</h3>
              <p className="mt-1 text-muted-foreground">
                When the internet drops, the billing counter keeps making bills on the device and syncs them when the
                connection is back.
              </p>
            </div>
          </div>
          <div className="flex gap-4 rounded-3xl border bg-white p-5 sm:p-6">
            <span className="flex size-11 shrink-0 items-center justify-center rounded-2xl bg-saffron/15 text-[#b85f00]">
              <Wifi className="size-5" aria-hidden />
            </span>
            <div>
              <h3 className="text-lg font-bold">Orders and screens need internet</h3>
              <p className="mt-1 text-muted-foreground">
                Table orders, the kitchen screen and the QR menu need a connection. If it drops, they say so clearly instead
                of guessing.
              </p>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}

/* ---------------------------------------------------------- Who it's for */

const WHO: Array<{
  id?: string;
  icon: LucideIcon;
  kicker: string;
  name: string;
  detail: string;
  items: string[];
  setup: string;
  signup?: { href: string; label: string };
}> = [
  {
    icon: Coffee,
    kicker: "The café · 1 outlet",
    name: "Brew & Bun, Udaipur",
    detail: "8 tables and a counter",
    items: ["Counter billing on a tablet", "A QR on every table", "Bills on WhatsApp and a guest list", "Weekend offers to regulars"],
    setup: "One Android tablet and a bill printer.",
  },
  {
    icon: Ticket,
    kicker: "Quick service",
    name: "A counter with tokens",
    detail: "Order and pay first, collect by token",
    items: ["Counter billing with tokens", "Pickup screen on a TV", "Kitchen screen by station", "Takeaway and phone orders"],
    setup: "A counter tablet, a kitchen tablet and any TV.",
  },
  {
    id: "both",
    icon: Croissant,
    kicker: "Shop + café",
    name: "A bakery or sweet shop",
    detail: "Packed goods next to fresh food",
    items: [
      "Packed cakes and cookies with barcodes and stock",
      "Coffee and snacks from the menu",
      "Both on one GST bill, each at its own rate",
      "Pick “both” when you set up",
    ],
    setup: "Sethly's shop billing and café tools, in one account.",
    signup: { href: SIGNUP_BOTH, label: "Start as shop + café" },
  },
  {
    icon: Building2,
    kicker: "Small chain",
    name: "2 to 10 outlets",
    detail: "One menu, every outlet",
    items: [
      "One menu for every outlet",
      "Each outlet with its own tables and bill series",
      "Stock transfers from a central kitchen",
      "Each outlet's sales on your phone",
    ],
    setup: "Sethly at each counter, the owner on a phone.",
  },
];

function Who() {
  return (
    <section id="who" aria-labelledby="who-title" className="scroll-mt-20 bg-white py-16 lg:py-24">
      <div className={CONTAINER}>
        <div className="reveal mx-auto max-w-2xl text-center">
          <Eyebrow>Who it&apos;s for</Eyebrow>
          <SectionTitle id="who-title">Starts on one tablet. Grows with you.</SectionTitle>
          <p className="mt-4 text-lg text-muted-foreground">The same app at every size. You switch on what you need.</p>
        </div>
        <ul className="mt-10 grid gap-4 md:grid-cols-2 lg:mt-12 lg:grid-cols-4">
          {WHO.map((w) => (
            <li
              key={w.kicker}
              id={w.id}
              className={cn(
                "reveal flex scroll-mt-24 flex-col rounded-3xl border bg-white p-5 sm:p-6",
                w.id === "both" && "border-2 border-saffron/50 bg-[#fffaf2]",
              )}
            >
              <span className="flex size-11 items-center justify-center rounded-2xl bg-saffron/15 text-[#b85f00]">
                <w.icon className="size-5" aria-hidden />
              </span>
              <p className={cn("mt-4 text-xs font-bold tracking-wide uppercase", ORANGE_TEXT)}>{w.kicker}</p>
              <h3 className="mt-1 text-xl leading-snug font-bold">{w.name}</h3>
              <p className="text-sm text-muted-foreground">{w.detail}</p>
              <ul className="mt-4 flex-1 space-y-2 text-[15px] leading-snug">
                {w.items.map((item) => (
                  <li key={item} className="flex gap-2">
                    <Check className="mt-0.5 size-4 shrink-0 text-success" strokeWidth={3} aria-hidden />
                    {item}
                  </li>
                ))}
              </ul>
              <p className="mt-5 border-t pt-4 text-sm text-muted-foreground">
                <span className="font-semibold text-navy">Set-up:</span> {w.setup}
              </p>
              {w.signup ? (
                <Link href={w.signup.href} className={cn(CTA_PRIMARY, "mt-4 h-auto min-h-13 w-full px-4 py-2 text-center text-[15px]")}>
                  {w.signup.label} <ArrowRight className="size-5" aria-hidden />
                </Link>
              ) : null}
            </li>
          ))}
        </ul>
        <p className="mt-6 text-center text-sm text-muted-foreground">
          Also a good fit: juice bars, ice-cream parlours, tea and snack counters, and food-court stalls.
        </p>
      </div>
    </section>
  );
}

/* -------------------------------------------------------------- Coming */

const COMING: Array<{ icon: LucideIcon; title: string; today: string; next: string; label?: string }> = [
  {
    icon: CreditCard,
    title: "Payments that match themselves",
    today: "Guests pay by a UPI link to your own UPI ID, and staff confirm the payment.",
    next: "A payment gateway that marks the bill paid on its own.",
  },
  {
    icon: Bike,
    title: "Swiggy and Zomato orders",
    today: "Keep their tablets for now.",
    next: "Their orders in the same queue as your tables, once Swiggy and Zomato approve Sethly.",
    label: "After their approval",
  },
  {
    icon: Star,
    title: "Replying to Google reviews",
    today: "Every guest gets your Google review link, and low ratings alert the manager.",
    next: "Read and reply to your Google reviews from inside Sethly.",
  },
  {
    icon: Printer,
    title: "Kitchen printers, without a click",
    today: "Kitchen screens, or print the KOT from the browser.",
    next: "Each station's tickets print on its own printer, automatically.",
  },
  {
    icon: CalendarClock,
    title: "Table bookings",
    today: "Walk-ins, with every table on the tables screen.",
    next: "Guests book a table ahead, and the booking shows on your floor.",
  },
  {
    icon: Wallet,
    title: "Prepaid wallet",
    today: "Tabs for regulars and offices, collected later.",
    next: "Guests top up in advance and pay from their balance on later visits.",
  },
  {
    icon: Award,
    title: "Reward levels and referrals",
    today: "Reward points on café bills, spent on dishes you choose.",
    next: "Silver and Gold levels for your best guests, and points for bringing a friend.",
  },
];

function Coming() {
  return (
    <section id="coming" aria-labelledby="coming-title" className="scroll-mt-20 bg-navy py-16 text-white lg:py-24">
      <div className={CONTAINER}>
        <div className="reveal grid gap-6 lg:grid-cols-[minmax(0,1fr)_minmax(0,21rem)] lg:items-end lg:gap-16">
          <div>
            <Eyebrow tone="light">What&apos;s coming</Eyebrow>
            <SectionTitle id="coming-title">What works today, and what&apos;s coming.</SectionTitle>
            <p className="mt-4 max-w-2xl text-lg leading-relaxed text-white/75">
              Everything above works today. These don&apos;t yet. We&apos;d rather you know exactly what you&apos;re getting.
            </p>
          </div>
          <p className="rounded-2xl border border-dashed border-white/25 p-4 text-sm leading-relaxed text-white/75">
            <span className="font-bold text-white">&ldquo;Coming&rdquo; means it isn&apos;t built yet.</span> We&apos;ll share
            dates once each piece is ready. Swiggy and Zomato also need to approve Sethly before we can switch them on.
          </p>
        </div>
        <ul className="mt-10 grid gap-4 md:grid-cols-2 lg:mt-12 lg:grid-cols-3">
          {COMING.map((c) => (
            <li key={c.title} className="reveal flex flex-col rounded-3xl bg-white p-5 text-navy sm:p-6">
              <div className="flex items-center justify-between gap-3">
                <span className="flex size-10 items-center justify-center rounded-xl bg-navy/[0.06] text-navy">
                  <c.icon className="size-5" aria-hidden />
                </span>
                <StatusPill status="coming">{c.label ?? "Coming"}</StatusPill>
              </div>
              <h3 className="mt-4 text-xl leading-snug font-bold">{c.title}</h3>
              <dl className="mt-3 space-y-2 text-[15px] leading-relaxed">
                <div>
                  <dt className="inline font-semibold">Today: </dt>
                  <dd className="inline text-muted-foreground">{c.today}</dd>
                </div>
                <div>
                  <dt className="inline font-semibold">Next: </dt>
                  <dd className="inline text-muted-foreground">{c.next}</dd>
                </div>
              </dl>
            </li>
          ))}
          <li className="reveal flex flex-col justify-between gap-5 rounded-3xl border border-dashed border-white/30 p-5 sm:p-6">
            <div>
              <h3 className="text-xl leading-snug font-bold">Need something else?</h3>
              <p className="mt-2 text-[15px] leading-relaxed text-white/75">
                Tell us what your café runs on. What our first cafés ask for most gets built first.
              </p>
            </div>
            <a href={NINE_AGENTS.url} target="_blank" rel="noopener" className={cn(CTA_ON_DARK, "w-full")}>
              Talk to the team <ExternalLink className="size-4" aria-hidden />
            </a>
          </li>
        </ul>
      </div>
    </section>
  );
}

/* -------------------------------------------------------- Get started */

const START_STEPS = [
  { title: "Sign up free", body: "Your name and email. No password, no card." },
  {
    title: "Tell us about your café",
    body: "Choose café, or shop and café, then add your GST and FSSAI details and how your bill should look.",
  },
  {
    title: "Send us a photo of your menu card",
    body: "We'll load the dishes, tables and staff logins with you. Or add the dishes yourself in a few minutes.",
  },
  { title: "Print the table QRs", body: "Print the QR sheet, put one on each table and take your first order." },
];

function Start() {
  return (
    <section id="start" aria-labelledby="start-title" className="scroll-mt-20 bg-canvas py-16 lg:py-24">
      <div className={cn(CONTAINER, "grid items-center gap-10 lg:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)] lg:gap-16")}>
        <div className="reveal">
          <Eyebrow>Getting started</Eyebrow>
          <SectionTitle id="start-title">Be one of our first cafés.</SectionTitle>
          <ol className="mt-8 space-y-3">
            {START_STEPS.map((step, index) => (
              <li key={step.title} className="flex gap-4 rounded-3xl border bg-white p-5">
                <span aria-hidden className="w-8 shrink-0 text-4xl leading-none font-extrabold text-saffron">
                  {index + 1}
                </span>
                <div className="min-w-0">
                  <h3 className="text-lg font-bold">
                    <span className="sr-only">Step {index + 1}: </span>
                    {step.title}
                  </h3>
                  <p className="mt-1 text-muted-foreground">{step.body}</p>
                </div>
              </li>
            ))}
          </ol>
        </div>

        <div className="reveal rounded-[2rem] border bg-white p-6 text-center shadow-sm sm:p-10">
          <Eyebrow>Pricing</Eyebrow>
          <h2 className="mt-2 text-3xl font-extrabold tracking-tight">Free while we&apos;re in beta.</h2>
          <p className="mt-4 text-muted-foreground">
            The café tools are free during the beta, like the rest of Sethly. Paid plans have not been decided yet; they will
            be announced before anyone is charged.
          </p>
          <p className="mt-8 text-6xl font-extrabold tracking-tight">
            ₹0
            <span className="ml-1 text-lg font-semibold text-muted-foreground">during beta</span>
          </p>
          <Link href={SIGNUP_CAFE} className={cn(CTA_PRIMARY, "mt-8 w-full")}>
            Start free <ArrowRight className="size-5" aria-hidden />
          </Link>
          <a href={NINE_AGENTS.url} target="_blank" rel="noopener" className={cn(CTA_SECONDARY, "mt-3 w-full")}>
            Talk to the team <ExternalLink className="size-4" aria-hidden />
          </a>
          <p className="mt-3 text-sm text-muted-foreground">No card needed to sign up.</p>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------ FAQ */

const MORE_FAQS: FaqItem[] = [
  {
    q: "Can captains still take orders the usual way?",
    a: "Yes. Captains take orders on their own phones and send the KOT with one tap. Their orders reach the same kitchen screen as counter and QR orders.",
  },
  {
    q: "Can I print KOTs?",
    a: "Yes. The phone, tablet or PC that sends the order can print the KOT through the browser on a 58 mm or 80 mm printer. Many cafés use the kitchen screen instead. Printing straight to each station's printer, without a click, is coming.",
  },
  {
    q: "How do guests pay at the table?",
    a: "With a UPI link to your own UPI ID, with the amount filled in. The guest pays from their phone and taps “I have paid”, and your staff check that the money arrived before marking the bill paid. Cash and card work as usual. A payment gateway that confirms payments on its own is coming.",
  },
  {
    q: "Can I keep using Swiggy and Zomato?",
    a: "Yes, keep their tablets for now. Bringing their orders into Sethly needs Swiggy's and Zomato's approval. Once they approve, their orders will arrive in the same queue as your tables.",
  },
  {
    q: "Who gets WhatsApp offers?",
    a: "Only guests who said yes to offers. Every offer has a link to stop them, and once a guest stops, Sethly sends them no more offers. Their bills still reach them as before. WhatsApp's business service charges a small fee for each offer message, and Sethly shows an estimate before you send.",
  },
  {
    q: "Do I need to reprint the QR codes when the menu changes?",
    a: "No. The QR code on the table stays the same. The menu behind it changes the moment you save: a new dish, a new price, today's special or something sold out.",
  },
  {
    q: "What does it cost?",
    a: "Sethly is free while it's in beta, café tools included. Paid plans have not been decided yet, and we'll announce them before anyone is charged.",
  },
];

function Faq() {
  return (
    <section id="faq" aria-labelledby="faq-title" className="scroll-mt-20 bg-white py-16 lg:py-24">
      <div className={cn(CONTAINER, "max-w-3xl")}>
        <div className="text-center">
          <Eyebrow>Questions</Eyebrow>
          <SectionTitle id="faq-title">Questions café owners ask.</SectionTitle>
          <p className="mt-4 text-muted-foreground">Straight answers, including what Sethly doesn&apos;t do yet.</p>
        </div>
        <FaqList faqs={[...CAFE_FAQS, ...MORE_FAQS]} className="mt-10" />
      </div>
    </section>
  );
}

/* ------------------------------------------------------------ Final CTA */

function FinalCta() {
  return (
    <section aria-labelledby="cta-title" className="bg-white pb-16 lg:pb-24">
      <div className={CONTAINER}>
        <div className="relative overflow-hidden rounded-[2rem] bg-navy px-6 py-12 text-center text-white sm:px-12 lg:py-16">
          <div aria-hidden className="pointer-events-none absolute -right-8 -bottom-8 grid grid-cols-3 gap-2 opacity-90">
            {["bg-saffron", "bg-saffron", "bg-saffron", "bg-saffron", "bg-white/10", "bg-mint", "bg-white/10", "bg-white/10", "bg-white/10"].map((c, i) => (
              <span key={i} className={cn("size-10 rounded-xl sm:size-14", c)} />
            ))}
          </div>
          <h2 id="cta-title" className="relative text-4xl leading-[1.05] font-extrabold tracking-tight text-balance sm:text-5xl">
            Your café, on <span className="text-saffron">one panel.</span>
          </h2>
          <p className="relative mx-auto mt-5 max-w-xl text-lg text-white/75">
            Start free, load your menu and take your first order. Free while Sethly is in beta.
          </p>
          <div className="relative mt-8 flex flex-col justify-center gap-3 sm:flex-row">
            <Link href={SIGNUP_CAFE} className={CTA_PRIMARY}>
              Start free <ArrowRight className="size-5" aria-hidden />
            </Link>
            <Link href="/" className={CTA_ON_DARK}>
              Sethly for shops
            </Link>
          </div>
          <p className="relative mt-6 flex flex-wrap items-center justify-center gap-x-4 gap-y-2 text-sm text-white/60">
            <span>All cafés, guests and figures on this page are examples.</span>
            <NineAgentsCredit className="text-white/70" />
          </p>
        </div>
      </div>
    </section>
  );
}

/* ------------------------------------------------------------------- Page */

export default function RestaurantsPage() {
  return (
    <>
      <Hero />
      <FactStrip />
      <Problem />
      <Loop />
      <Feature
        id="counter"
        eyebrow="Counter & tokens"
        title="Order at the counter. Collect by token."
        body="For a quick-service counter or a busy café: take the order and the money, and the guest gets a token number. The kitchen gets the order at once, and a TV by the counter shows when each token is ready."
        points={COUNTER_POINTS}
        art={
          <div className="space-y-6">
            <PickupScreenMock />
            <TokenOrderMock className="mx-auto max-w-sm" />
          </div>
        }
      />
      <Feature
        id="tables"
        tone="canvas"
        flip
        eyebrow="Tables & captains"
        title="Captains, tables and a QR on every table."
        body="Set up your areas and tables once. Captains take orders on their phones, and each table's running order is shared by the captain, the counter and the kitchen. One table, one running order, however many rounds."
        points={TABLE_POINTS}
        art={<TableGridMock />}
      />
      <Feature
        id="menu"
        eyebrow="Live QR menu"
        title="Change the menu at noon. The next guest who scans sees it."
        body="The QR menu is a live page, not a printed PDF. Add today's special, change a price or mark a dish sold out, and the next scan shows it. The QR codes on your tables never need reprinting."
        points={MENU_POINTS}
        art={<QrMenuPhoneMock className="mx-auto" />}
      />
      <Feature
        id="kitchen"
        tone="canvas"
        flip
        eyebrow="Kitchen screen"
        title="Each station sees its own tickets."
        body="Put a tablet or a TV at each station: the coffee bar, the grill, the tandoor. Orders appear the moment they're sent, and a dish with no station shows on every screen, so nothing is missed. The cook taps a dish when it's ready, and the counter and the captain see it straight away."
        points={KITCHEN_POINTS}
        art={
          <div>
            <KitchenScreenMock />
            <KotTicketMock className="relative z-10 mr-2 -mt-3 ml-auto rotate-3 sm:-mr-6" />
          </div>
        }
      />
      <Feature
        id="pay"
        eyebrow="Bills & payments"
        title="Split bills, tabs and UPI at the table."
        body="Print a check for the table, marked “not a tax invoice”, while guests decide how to pay. Then split the bill, take cash, card or UPI, and the GST bill goes out on WhatsApp."
        points={PAY_POINTS}
        art={<CheckMock />}
      />
      <Feature
        id="close"
        tone="canvas"
        flip
        eyebrow="Day close & night report"
        title="Close the day in minutes. The report reaches your WhatsApp."
        body="At closing, count the cash drawer and Sethly shows whether it matches. Then the night report goes to the owner's WhatsApp: sales, cash, UPI and card, cancellations, free dishes and discounts, each with a name on it."
        points={CLOSE_POINTS}
        art={<NightReportMock />}
      />
      <Feature
        id="guests"
        eyebrow="Guests, offers & rewards"
        title="Every bill grows a guest list you own."
        body="Add the guest's phone number to the bill and Sethly remembers them: how often they come, what they order and when they stopped coming. It sorts them into groups, so you can invite the right people back with one WhatsApp message."
        points={GUEST_POINTS}
        art={
          <div className="space-y-4">
            <GuestMock />
            <OfferMessageMock className="ml-auto max-w-sm" />
          </div>
        }
      />
      <Feature
        id="feedback"
        tone="canvas"
        flip
        eyebrow="Feedback & Google reviews"
        title="Ask every guest how it went."
        body="The bill you send on WhatsApp or email lets the guest rate the visit in one tap, and every guest gets your Google review link, whatever they rated. A low rating reaches the manager within minutes, often while the guest is still at the table."
        points={FEEDBACK_POINTS}
        art={<FeedbackMock />}
      />
      <Feature
        id="stock"
        eyebrow="Recipes & kitchen stock"
        title="Know tonight's food cost tonight."
        body="Give a dish a recipe and every bill takes the right amount of milk, coffee and paneer out of stock. You see what each dish costs to make and what was wasted the same night, not at month end."
        points={STOCK_POINTS}
        art={<RecipeMock />}
      />
      <Devices />
      <Who />
      <Coming />
      <Start />
      <Faq />
      <FinalCta />
    </>
  );
}
