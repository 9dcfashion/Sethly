import {
  BarChart3,
  Boxes,
  CalendarCheck,
  ChefHat,
  ClipboardList,
  ClipboardPlus,
  Compass,
  Package,
  ScanBarcode,
  Sparkles,
  UsersRound,
  UtensilsCrossed,
  type LucideIcon,
} from "lucide-react";
import { NEW_ORDER, allowedItems, primaryActionFor, secondaryActionFor, type NavMode } from "./nav";

/**
 * The "how Sethly works" tour: one idea per step, one or two short sentences,
 * 5 to 7 steps. Each step points at the real button (`data-tour` on the nav)
 * when it is on screen; otherwise the card sits in the middle.
 */
export interface TourStep {
  key: string;
  /** `data-tour` value of the element to spotlight; none = centred card. */
  target?: string;
  icon: LucideIcon;
  title: string;
  body: string;
}

export const TOUR_EVENT = "sethly:start-tour";
export const TOUR_STORAGE_KEY = "sethly.tour.v1";

/** Open the tour from anywhere (the account menu's "Show me around"). */
export function startAppTour() {
  window.dispatchEvent(new Event(TOUR_EVENT));
}

export function tourSteps(input: {
  permissions: string[];
  outletKind: NavMode;
  businessName: string;
}): TourStep[] {
  const allowed = new Set(allowedItems(input.permissions, input.outletKind).map((i) => i.href));
  const action = primaryActionFor(input.permissions, input.outletKind);
  const second = secondaryActionFor(input.permissions, input.outletKind);
  // A shop-and-café counter ("both") gets the café steps and the stock steps.
  const food = input.outletKind !== "shop";
  const goods = input.outletKind !== "restaurant";
  const shopOnly = input.outletKind === "shop";
  const has = (href: string) => allowed.has(href);

  const steps: Array<TourStep | false> = [
    {
      key: "welcome",
      icon: Sparkles,
      title: `Welcome to Sethly`,
      body: `A quick look at what you will use most at ${input.businessName}. About a minute, and you can skip any time.`,
    },
    action === NEW_ORDER
      ? {
          key: "new-order",
          target: "primary-action",
          icon: ClipboardPlus,
          title: "Take an order",
          body: "Tap New order, pick a table or the counter and add dishes. The kitchen gets the ticket straight away.",
        }
      : !!action && {
          key: "new-bill",
          target: "primary-action",
          icon: ScanBarcode,
          title: "Make a bill",
          body: "Tap New bill, search or scan an item and take cash, UPI or card. Billing keeps working even when the internet is down.",
        },
    !!second && {
      key: "new-order",
      target: "second-action",
      icon: ClipboardPlus,
      title: "Take a café order",
      body: "Tap New order for a table, the counter or takeaway. The kitchen gets the ticket straight away. Packed goods still go through New bill.",
    },
    food &&
      has("/app/orders") && {
        key: "orders",
        target: "/app/orders",
        icon: ClipboardList,
        title: "Running orders",
        body: "Every open table and takeaway is here. Tap one to add items, print the bill or take payment.",
      },
    food &&
      has("/app/kitchen") && {
        key: "kitchen",
        target: "/app/kitchen",
        icon: ChefHat,
        title: "Kitchen screen",
        body: "Cooks see new tickets here and tap Ready. Keep it open on a tablet in the kitchen.",
      },
    food &&
      has("/app/menu") && {
        key: "menu",
        target: "/app/menu",
        icon: UtensilsCrossed,
        title: "Your menu",
        body: "Dishes, sizes, add-ons and prices. Mark a dish sold out in one tap.",
      },
    goods &&
      has("/app/products") && {
        key: "products",
        target: "/app/products",
        icon: Package,
        title: "Products",
        body: "Add what you sell with its price and GST, one at a time or all at once from an Excel (CSV) file.",
      },
    goods &&
      has("/app/inventory") && {
        key: "stock",
        target: "/app/inventory",
        icon: Boxes,
        title: "Stock",
        body: "Stock goes down with every bill and up with every purchase, so you always know what is left.",
      },
    shopOnly &&
      has("/app/customers") && {
        key: "customers",
        target: "/app/customers",
        icon: UsersRound,
        title: "Customers",
        body: "Keep your regulars' details, send bills on WhatsApp and see who still owes you money.",
      },
    food &&
      has("/app/day-close") && {
        key: "day-close",
        target: "/app/day-close",
        icon: CalendarCheck,
        title: "Close the day",
        body: "Count the cash at night. The owner gets the day's report on WhatsApp.",
      },
    shopOnly &&
      has("/app/reports") && {
        key: "reports",
        target: "/app/reports",
        icon: BarChart3,
        title: "Reports",
        body: "GST and sales reports, ready to download and send to your CA.",
      },
    {
      key: "help",
      target: "user-menu",
      icon: Compass,
      title: "You are all set",
      body: "Want this tour again? Open your account menu here and tap Show me around.",
    },
  ];
  return steps.filter((s): s is TourStep => !!s);
}
