import { devices, expect, test, type Browser, type Page } from "@playwright/test";
import { signInWithCode, testInbox, waitForSignInEmail } from "./email-sign-in";

/**
 * The main journey from the spec: signup → onboarding → add product → POS bill →
 * PDF and print view → dashboard updated → purchase increases stock.
 *
 * Needs the app running against a real Supabase project, sending email through
 * Resend (EMAIL_PROVIDER=resend), and RESEND_API_KEY here to read those emails.
 * Each run signs up new users (delivered+…@resend.dev), so it leaves test
 * businesses behind in that project. Skipped unless E2E_BASE_URL is set.
 * E2E_SCREENSHOTS=<folder> saves a full-page picture of each screen.
 */
test.skip(!process.env.E2E_BASE_URL, "Set E2E_BASE_URL to run end-to-end tests");
test.describe.configure({ mode: "serial" });

const stamp = Date.now().toString(36);
const email = testInbox(`e2e-${stamp}`);
const productName = `E2E Shirt ${stamp}`;
const tourStep = /Step \d+ of \d+/;

const snap = async (p: Page, name: string, fullPage = true) => {
  if (process.env.E2E_SCREENSHOTS) {
    await p.screenshot({ path: `${process.env.E2E_SCREENSHOTS}/${name}.png`, fullPage });
  }
};

/**
 * Sign-up as people do it now: no password. The confirm link is opened on a
 * phone (a separate browser with none of this one's cookies), and the page that
 * asked signs itself in.
 */
async function signUpConfirmingOnPhone(browser: Browser, p: Page, name: string, address: string) {
  await p.getByLabel("Your name").fill(name);
  await p.getByLabel("Email").fill(address);
  const sentAt = Date.now();
  await p.getByRole("button", { name: "Create account" }).click();
  await expect(p.getByText("Check your email")).toBeVisible();
  await snap(p, `${name}-1-check-email`);

  const mail = await waitForSignInEmail(address, sentAt);
  expect(mail.from).toMatch(/sethly@nineagents\.in/);
  // The link points at the app's real address (never the container's 0.0.0.0:port).
  expect(new URL(mail.link).origin).toBe(new URL(process.env.E2E_BASE_URL!).origin);
  const phone = await browser.newContext({ ...devices["Pixel 7"] });
  const phonePage = await phone.newPage();
  await phonePage.goto(mail.link);
  await expect(phonePage.getByRole("button", { name: "Confirm email" })).toBeVisible();
  await snap(phonePage, `${name}-2-phone-confirm`);
  await phonePage.getByRole("button", { name: "Confirm email" }).click();
  await expect(phonePage.getByRole("heading", { name: "Email confirmed" })).toBeVisible();
  await snap(phonePage, `${name}-3-phone-confirmed`);
  await phone.close();

  await expect(p).toHaveURL(/\/onboarding/, { timeout: 20_000 });
}

let page: Page;

test.beforeAll(async ({ browser }) => {
  page = await (await browser.newContext()).newPage(); // a context, so the print view can open a tab
});
test.afterAll(async () => {
  await page.context().close();
});

test("sign up without a password, confirming on another device", async ({ browser }) => {
  await page.goto("/signup");
  // A number pasted with its country code picks the country by itself.
  const mobile = page.getByLabel("Mobile number");
  await mobile.fill("+44 7911 123456");
  await mobile.blur();
  await expect(page.getByRole("button", { name: /Country code \+44/ })).toBeVisible();
  await snap(page, "E2E Owner-0-signup");
  await signUpConfirmingOnPhone(browser, page, "E2E Owner", email);
});

test("complete onboarding", async () => {
  // 1. Business
  await page.getByLabel("Legal name").fill("E2E Traders");
  await page.getByLabel("GSTIN").fill("27AAPFU0939F1ZV");
  await expect(page.getByText(/Valid GSTIN/)).toBeVisible();
  await expect(page.getByLabel("State")).toHaveValue("27"); // filled from the GSTIN
  // Pasted the way it is often copied: country code and dashes.
  const phone = page.getByLabel("Business phone");
  await phone.fill("+91-98765-43210");
  await phone.blur();
  await expect(phone).toHaveValue(/98765\s?43210/);
  await expect(page.getByRole("button", { name: /Country code \+91/ }).first()).toBeVisible();
  await page.getByLabel("City").fill("Mumbai");
  await page.getByLabel("PIN code").fill("400001");
  await snap(page, "onboarding-1-business");
  await page.getByRole("button", { name: "Save and continue" }).click();

  // 2. Branding, 3. Payments: accept defaults
  for (const heading of ["Branding", "Payments"]) {
    await expect(page.getByRole("heading", { name: heading })).toBeVisible();
    await page.getByRole("button", { name: "Save and continue" }).click();
  }

  // 4. Outlet: the business address and phone are not asked again
  await expect(page.getByRole("heading", { name: "Outlet" })).toBeVisible();
  await expect(page.getByLabel("Same address and phone as the business")).toBeChecked();
  await expect(page.getByLabel("Address line 1")).toBeHidden();
  await snap(page, "onboarding-4-outlet");
  await page.getByRole("button", { name: "Save and continue" }).click();

  // 5. Invoices: carry on from the shop's own bill book
  await expect(page.getByRole("heading", { name: "Invoices" })).toBeVisible();
  await expect(page.getByText(/A\/\d{4}\/00001/).first()).toBeVisible();
  await page.getByRole("radio", { name: /Continue my current numbering/ }).check();
  await page.getByLabel("Last bill number you issued").fill("B/1312/01");
  await expect(page.getByText("B/1312/02").first()).toBeVisible();
  await snap(page, "onboarding-5-invoices");
  await page.getByRole("button", { name: "Save and continue" }).click();

  // 6. Staff: a role that is not in the list, with billing access
  await expect(page.getByRole("heading", { name: "Staff" })).toBeVisible();
  await page.getByLabel("Name").fill("E2E Tailor");
  await page.getByLabel("Email").fill(testInbox(`e2e-staff-${stamp}`));
  await page.getByRole("radio", { name: /Other role/ }).click();
  await page.getByPlaceholder("e.g. Tailor, Supervisor, Delivery").fill("Tailor");
  await page.getByRole("radio", { name: /^Billing/ }).click();
  await snap(page, "onboarding-6-staff");
  await page.getByRole("button", { name: "Send invite" }).click();
  await expect(page.getByText(/Invite (sent to|created for)/).first()).toBeVisible();
  await page.getByRole("button", { name: "Continue" }).click();

  // 7. Products: a clothing shop picks two common items; they become products with stock
  await expect(page.getByText("What do you sell? (optional)")).toBeVisible();
  await page.getByRole("button", { name: "Clothing", exact: true }).click();
  await expect(page.getByRole("radio", { name: /Products with stock/ })).toBeChecked();
  await expect(page.getByLabel("GST rate for these items")).toHaveValue("5");
  await page.getByRole("button", { name: "Untick all" }).click();
  for (const [item, price, stock] of [["Shirt", "799", "12"], ["Jeans", "1299", ""]]) {
    await page.getByRole("checkbox", { name: item, exact: true }).check();
    await page.getByLabel(`${item} price`, { exact: true }).fill(price);
    if (stock) await page.getByLabel(`${item} stock`, { exact: true }).fill(stock);
  }
  await snap(page, "onboarding-7-products");
  await page.getByRole("button", { name: "Add 2 products" }).click();
  await expect(page.getByRole("status")).toContainText("2 products added to Products and Stock");
  await snap(page, "onboarding-7-products-added");
  await page.getByRole("button", { name: "Finish setup" }).click();
  await expect(page).toHaveURL(/\/app\/dashboard/);
  await expect(page.getByText("Set up your shop")).toBeVisible();
});

test("the first-run tour shows once, and again only when asked", async () => {
  await expect(page.getByText("Step 1 of", { exact: false })).toBeVisible({ timeout: 10_000 });
  await snap(page, "tour-1", false);
  await page.getByRole("button", { name: "Show me" }).click();
  await expect(page.getByText(/Step 2 of/)).toBeVisible();
  // The highlight sits on the real "New bill" button once it has glided there.
  await page.waitForTimeout(600);
  const offset = await page.evaluate(() => {
    const ring = document.querySelector<HTMLElement>('[aria-labelledby="tour-title"] > div[aria-hidden]');
    const button = [...document.querySelectorAll<HTMLElement>('[data-tour="primary-action"]')].find(
      (el) => el.getBoundingClientRect().width > 0,
    );
    if (!ring || !button) return null;
    const a = ring.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    return Math.max(Math.abs(a.left + 6 - b.left), Math.abs(a.top + 6 - b.top), Math.abs(a.width - 12 - b.width));
  });
  expect(offset).not.toBeNull();
  expect(offset!).toBeLessThan(3);
  await snap(page, "tour-2", false);
  const next = page.getByRole("button", { name: "Next", exact: true });
  while (await next.isVisible()) await next.click();
  await page.getByRole("button", { name: "Done", exact: true }).click();
  await expect(page.getByText(tourStep)).toBeHidden();

  await page.reload();
  await page.waitForTimeout(2_000); // it would open after ~1 s
  await expect(page.getByText(tourStep)).toBeHidden();

  await page.locator('[data-tour="user-menu"]').first().click();
  await page.getByRole("menuitem", { name: "Show me around" }).click();
  await expect(page.getByText(/Step 1 of/)).toBeVisible();
  await page.getByRole("button", { name: "Skip tour" }).click();
  await expect(page.getByText(tourStep)).toBeHidden();
});

test("items picked in step 7 are real products", async () => {
  await page.goto("/app/products?q=Shirt");
  await expect(page.getByRole("link", { name: "Shirt", exact: true }).first()).toBeVisible();
  await expect(page.getByRole("row", { name: /Shirt/ }).first()).toContainText("12");
});

test("add a product with opening stock", async () => {
  await page.goto("/app/products/new");
  await page.getByLabel("Product name").fill(productName);
  await page.getByLabel("SKU").fill(`E2E-${stamp}`);
  await page.getByLabel("HSN code").fill("6109");
  await page.getByRole("textbox", { name: "Selling price" }).fill("499");
  await page.getByRole("combobox", { name: "GST rate" }).selectOption("5"); // clothing up to ₹2,500
  await page.getByLabel(/Main Shop/).fill("10"); // opening stock for the first outlet
  await page.getByRole("button", { name: "Add product" }).click();
  // The form goes to the product list once the product is saved (/app/products/new matches /app/products too).
  await expect(page).toHaveURL(/\/app\/products$/);
  await page.goto(`/app/products?q=${encodeURIComponent(productName)}`);
  await expect(page.getByRole("link", { name: productName }).first()).toBeVisible();
});

let invoiceUrl = "";

test("bill it at the POS", async () => {
  await page.goto("/app/pos");
  const search = page.getByLabel("Search or scan an item");
  await search.fill(`E2E-${stamp}`);
  await search.press("Enter"); // exact SKU match adds the item, like a barcode scan
  await expect(page.getByText(productName).first()).toBeVisible();
  await page.keyboard.press("F9");
  await page.getByRole("button", { name: "Exact cash" }).click();
  await page.getByRole("button", { name: /Save bill/ }).click();
  await expect(page.getByText("B/1312/02").first()).toBeVisible(); // continues the bill book
  await snap(page, "pos-bill-saved");
  await page.getByRole("button", { name: /New bill/ }).click();
});

test("the bill is in Sales, with a PDF and a print view", async () => {
  await page.goto("/app/sales");
  await page.getByRole("link", { name: /B\/1312\/02/ }).first().click();
  await expect(page).toHaveURL(/\/app\/sales\/[0-9a-f-]{36}/);
  invoiceUrl = page.url();
  const id = invoiceUrl.split("/").pop()!;

  const pdf = await page.request.get(`/api/invoices/${id}/pdf`);
  expect(pdf.status()).toBe(200);
  expect(pdf.headers()["content-type"]).toContain("application/pdf");
  expect((await pdf.body()).subarray(0, 4).toString()).toBe("%PDF");

  const print = await page.context().newPage();
  await print.goto(`/app/sales/${id}/print?format=thermal_80&print=0`);
  await expect(print.getByText("Tax Invoice", { exact: false })).toBeVisible();
  await expect(print.getByText(/27AAPFU0939F1ZV/)).toBeVisible();
  await print.close();
});

test("stock went down and the dashboard shows the sale", async () => {
  await page.goto(`/app/products?q=${encodeURIComponent(productName)}`);
  await expect(page.getByRole("row", { name: new RegExp(productName) })).toContainText("9");
  await page.goto("/app/dashboard");
  await expect(page.getByText("₹499.00").first()).toBeVisible();
});


test("a shop that also runs a café: choosing Both is enough", async () => {
  await page.goto("/app/settings");
  await page.getByRole("radio", { name: /^Both/ }).check();
  await expect(page.getByText(/your outlets take café orders too/)).toBeVisible();
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText(/now takes café orders as well as bills/)).toBeVisible();
  // One counter does both: no second switch, no switching per order.
  await page.goto("/app/dashboard");
  for (const name of ["Orders", "Kitchen", "Menu", "Products", "Stock", "Shipments"]) {
    await expect(page.getByRole("link", { name: new RegExp(`^${name}`) }).first()).toBeVisible();
  }
  await expect(page.getByRole("link", { name: "New bill" }).first()).toBeVisible();
  await expect(page.getByRole("link", { name: "New order" }).first()).toBeVisible();
  await snap(page, "both-one-counter", false);
  await page.goto("/app/settings/restaurant");
  await expect(page.getByRole("radio", { name: /^Shop and café/ })).toHaveAttribute("aria-checked", "true");
  await snap(page, "both-restaurant-tab", false);
});

test("the bill page is private: a signed-out visitor is sent to login", async ({ browser }) => {
  const anonymous = await browser.newContext();
  const visitor = await anonymous.newPage();
  await visitor.goto(invoiceUrl);
  expect(visitor.url()).toContain("/login");
  await anonymous.close();
});

/**
 * The café journey: /signup?type=restaurant preselects the café setup, the outlet
 * gets tables and a kitchen, a starter menu goes in with one tap, and setup ends
 * on the orders screen. A second account, so the shop journey above is untouched.
 */
test.describe("café onboarding", () => {
  const cafeEmail = testInbox(`e2e-cafe-${stamp}`);
  let cafe: Page;

  test.beforeAll(async ({ browser }) => {
    cafe = await browser.newPage();
  });
  test.afterAll(async () => {
    await cafe.close();
  });

  test("sign up from the café page", async ({ browser }) => {
    await cafe.goto("/signup?type=restaurant");
    await expect(cafe.getByRole("heading", { name: "Start your café on Sethly" })).toBeVisible();
    await signUpConfirmingOnPhone(browser, cafe, "E2E Café Owner", cafeEmail);
  });

  test("set up the café", async () => {
    // 1. Business: the café choice comes from the sign-up link.
    await expect(cafe.getByLabel(/Café or quick-service restaurant/)).toBeChecked();
    await cafe.getByLabel("Legal name").fill("E2E Brew and Bun");
    await cafe.getByLabel("Café / restaurant name").fill("Brew & Bun");
    await cafe.getByLabel("Not registered under GST").check();
    await cafe.getByLabel("State").selectOption("27");
    await cafe.getByLabel("FSSAI licence number").fill("11521999000012");
    await cafe.getByRole("button", { name: "Save and continue" }).click();

    // 2. Branding, 3. Payments: accept defaults
    for (const heading of ["Branding", "Payments"]) {
      await expect(cafe.getByRole("heading", { name: heading })).toBeVisible();
      await cafe.getByRole("button", { name: "Save and continue" }).click();
    }

    // 4. Outlet: a café with four tables
    await expect(cafe.getByRole("heading", { name: "Outlet" })).toBeVisible();
    await expect(cafe.getByLabel("Outlet name")).toHaveValue("Main Café");
    await cafe.getByLabel(/At tables/).check();
    await cafe.getByLabel("How many tables?").fill("4");
    await cafe.getByRole("button", { name: "Save and continue" }).click();

    // 5. Invoices: the café footer
    await expect(cafe.getByRole("heading", { name: "Invoices" })).toBeVisible();
    await expect(cafe.getByLabel("Footer note")).toHaveValue("Thank you for dining with us!");
    await cafe.getByRole("button", { name: "Save and continue" }).click();

    // 6. Staff: a café's first hire defaults to Captain
    await expect(cafe.getByRole("heading", { name: "Staff" })).toBeVisible();
    await expect(cafe.getByRole("radio", { name: /^Captain/ })).toHaveAttribute("aria-checked", "true");
    await cafe.getByRole("button", { name: "Skip for now" }).click();

    // 7. Menu: the café starter menu and one dish of our own
    // exact: "Start with a ready menu" is a heading on this step too.
    await expect(cafe.getByRole("heading", { name: "Menu", exact: true })).toBeVisible();
    const cafePack = cafe.getByRole("listitem").filter({ hasText: "Coffee, tea, coolers" });
    await cafePack.getByRole("button", { name: /Add \d+ dishes/ }).click();
    await expect(cafePack.getByText("Added")).toBeVisible();
    await cafe.getByLabel("Dish name").fill(`House Special ${stamp}`);
    await cafe.getByLabel("Price").fill("180");
    await cafe.getByRole("button", { name: "Add dish" }).click();
    await expect(cafe.getByText(/dishes on\s+your menu/)).toBeVisible();
    await cafe.getByRole("button", { name: "Finish setup" }).click();
    await expect(cafe).toHaveURL(/\/app\/orders/);
  });
});

/** Signing in again: the code from the email works too, and nothing is asked twice. */
test.describe("email sign-in", () => {
  test("sign in on a new device with the 6-digit code", async ({ browser }) => {
    const laptop = await browser.newContext();
    const p = await laptop.newPage();
    await signInWithCode(p, email);
    await expect(p).toHaveURL(/\/app\//);
    await p.waitForTimeout(2_000);
    await expect(p.getByText(tourStep)).toBeHidden(); // the tour was done on the first device
    await laptop.close();
  });

  test("an email with no account is offered sign-up", async ({ browser }) => {
    const visitor = await browser.newContext();
    const p = await visitor.newPage();
    await p.goto("/login");
    await p.getByLabel("Email").fill(testInbox(`e2e-nobody-${stamp}`));
    await p.getByRole("button", { name: "Email me a sign-in link" }).click();
    await expect(p.getByRole("link", { name: /sign up|create/i }).first()).toBeVisible();
    await snap(p, "login-no-account");
    await visitor.close();
  });
});
