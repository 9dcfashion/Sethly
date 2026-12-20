import { describe, expect, it } from "vitest";
import { activeSettingsHref, settingsNavItems, showRestaurantSettings } from "./nav";

const RESTAURANT = "/app/settings/restaurant";
const hrefs = (items: Array<{ href: string }>) => items.map((i) => i.href);

describe("settings tabs", () => {
  it("shows the Restaurant tab to businesses that run a restaurant", () => {
    expect(showRestaurantSettings("restaurant", [])).toBe(true);
    expect(showRestaurantSettings("both", ["shop"])).toBe(true);
    expect(showRestaurantSettings("retail", ["shop", "restaurant"])).toBe(true);
    expect(showRestaurantSettings("retail", ["shop"])).toBe(false);
    expect(showRestaurantSettings(undefined, [undefined])).toBe(false);
  });

  it("hides it from shops unless that page is open", () => {
    expect(hrefs(settingsNavItems({ restaurant: true }))).toContain(RESTAURANT);
    expect(hrefs(settingsNavItems({ restaurant: false }))).not.toContain(RESTAURANT);
    expect(hrefs(settingsNavItems({ restaurant: false, activeHref: RESTAURANT }))).toContain(RESTAURANT);
    expect(settingsNavItems({ restaurant: false })).toHaveLength(14); // + Stock (wave 2 stock)
  });

  it("matches the restaurant page and its sub-pages", () => {
    expect(activeSettingsHref(RESTAURANT)).toBe(RESTAURANT);
    expect(activeSettingsHref(`${RESTAURANT}/printers`)).toBe(RESTAURANT);
    expect(activeSettingsHref("/app/settings")).toBe("/app/settings");
  });
});
