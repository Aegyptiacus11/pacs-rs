import path from "node:path";
import { test, expect, FIRST_IMAGE } from "./pacs";

// The viewer and a server that refuses images: too many requests at once from one address
// (429, docs/running.md), as a proxy's visitors get together, each opening a CT.
const HAR = path.join(import.meta.dirname, "fixtures/viewer-dce.har");
const VIEW = "#/view/f75ba115-80e6b64d-1eff1fe8-8e336e6b-895fbe3c/24328825-bd2698af-4128076a-42bea43c-bca04b77";
const SLICES = 10;
const FRAME = /\/frames\/1$/;

test.beforeEach(async ({ page, pacs }) => {
  void pacs;
  await page.routeFromHAR(HAR, { url: /^http:\/\/pacs\.test\/(?!ui\/(?!config\.json|api\/))/, notFound: "fallback" });
});

const refusal = { status: 429, headers: { "Retry-After": "1" }, body: "Too many requests at once from this address: try again\n" };

test("an image refused by a busy server is asked for again, and the series is whole", async ({ page }) => {
  // every image refused the first time it is asked for
  const refused = new Set<string>();
  const served = new Set<string>();
  await page.route(FRAME, (route) => {
    const url = route.request().url();
    if (!refused.has(url)) {
      refused.add(url);
      return route.fulfill(refusal);
    }
    served.add(url);
    return route.fallback();
  });
  await page.goto(VIEW);
  await expect(page.locator(".ov-bl").first()).toContainText("W 1860  L 1070", FIRST_IMAGE);
  // the ones not on screen too, without going to them
  await expect.poll(() => served.size, FIRST_IMAGE).toBe(SLICES);
  expect(refused.size).toBe(SLICES);
  await expect(page.locator(".ov-note").first()).toHaveText("");
});

test("an image the server does not give says so, and is drawn once it does", async ({ page }) => {
  let broken = true;
  await page.route(FRAME, (route) => (broken ? route.fulfill({ status: 500, body: "broken" }) : route.fallback()));
  await page.goto(VIEW);
  const note = page.locator(".ov-note").first();
  await expect(note).toHaveText("This image could not be loaded", FIRST_IMAGE);
  broken = false;
  await page.keyboard.press("ArrowDown");
  await expect(page.locator(".ov-bl").first()).toContainText("Image 7 / 10", FIRST_IMAGE);
  await expect(note).toHaveText("");
  await page.keyboard.press("ArrowUp");
  await expect(page.locator(".ov-bl").first()).toContainText("W 1860  L 1070", FIRST_IMAGE);
  await expect(note).toHaveText("");
});

test("a series is opened as a volume whole, from a server that refuses its images", async ({ page }) => {
  const asked = new Map<string, number>();
  const served = new Set<string>();
  await page.route(FRAME, (route) => {
    const url = route.request().url();
    const times = (asked.get(url) ?? 0) + 1;
    asked.set(url, times);
    // the server's own bound (503) as well as the address's
    if (times < 3) return route.fulfill({ ...refusal, status: times === 1 ? 429 : 503 });
    served.add(url);
    return route.fallback();
  });
  await page.goto(VIEW);
  await expect(page.locator(".ov-bl").first()).toContainText("Image 6 / 10", FIRST_IMAGE);
  await page.keyboard.press("n");
  await expect(page.locator(".ov-tl", { hasText: "Sagittal" })).toBeVisible(FIRST_IMAGE);
  await expect.poll(() => served.size, FIRST_IMAGE).toBe(SLICES);
  for (const note of await page.locator(".ov-note").all()) await expect(note).toHaveText("");
});
