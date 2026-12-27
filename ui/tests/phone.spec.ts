import path from "node:path";
import { test, expect, fixture, FIRST_IMAGE, type PacsType } from "./pacs";

// The interface on a phone: a finger, no hover, a narrow or a short screen.
type Page = import("@playwright/test").Page;
const ADMIN = { login: "admin", role: "admin", permissions: ["read", "write", "remote", "delete", "users", "modify"] };
const UPRIGHT = { width: 360, height: 640 };
const SIDEWAYS = { width: 844, height: 390 };
test.use({ viewport: UPRIGHT, isMobile: true, hasTouch: true });

/** What is wrong with the page at this size: wider than the screen, text past its edge that
 * nothing scrolls to, or a control too small for a finger (WCAG 2.2, 2.5.8: 24 pixels). */
const faults = (page: Page) =>
  page.evaluate(() => {
    const found: string[] = [];
    const name = (e: Element) => `${e.tagName.toLowerCase()} "${(e.getAttribute("aria-label") || e.textContent || "").slice(0, 40)}"`;
    if (document.documentElement.scrollWidth > innerWidth) found.push(`the page is ${document.documentElement.scrollWidth} wide`);
    for (const e of document.querySelectorAll("body *")) {
      const box = e.getBoundingClientRect();
      if (!box.width || !box.height || e.closest("svg, .sr-only, [aria-hidden=true]") || getComputedStyle(e).visibility === "hidden") continue;
      if (!e.children.length && (box.right > innerWidth + 1 || box.left < -1)) {
        let p = e.parentElement;
        while (p && !/auto|scroll/.test(getComputedStyle(p).overflowX)) p = p.parentElement;
        if (!p) found.push(`${name(e)} runs off the screen`);
      }
      if (e.matches("button, [role=button], [role=checkbox], input, select")) {
        // the part of a control that takes a tap reaches past its box (::after), or is its label
        const after = getComputedStyle(e, "::after");
        const reach = after.content !== "none" && after.position === "absolute" ? -2 * (parseFloat(after.top) || 0) : 0;
        const label = e.closest("label")?.getBoundingClientRect();
        if (Math.max(box.height + reach, label?.height ?? 0) < 24 || Math.max(box.width + reach, label?.width ?? 0) < 24) found.push(`${name(e)} is too small`);
      }
    }
    return found;
  });

function serve(pacs: PacsType) {
  pacs.signedIn(ADMIN);
  const account = (id: string, login: string, active = true) => ({ id, login, role: "read", active, projects: null, created_ms: 1_764_000_000_000 });
  pacs.on("GET", "/users", () => ({ json: [account("1", "admin"), account("2", "a.very.long.login@hospital.example"), account("3", "resident", false)] }));
  pacs.on("GET", "/clients", () => ({ json: [] }));
  pacs.on("GET", "/projects", () => ({ json: [] }));
  pacs.on("GET", "/modalities", () => ({ json: fixture("remote-modalities-managed.json") }));
  pacs.on("POST", /^\/modalities\/[\w-]+\/echo$/, () => ({ json: fixture("remote-echo.json") }));
  pacs.on("GET", "/modalities/hospital/studies", () => ({ json: fixture("remote-studies.json") }));
  const failed = { ...fixture("job-move.json"), StartedMs: Date.UTC(2026, 10, 17, 12), State: "Failure", Error: "The archive refused the association: called AE title not recognized" };
  pacs.on("GET", "/ui/api/jobs", () => ({ json: { Total: 1, Running: 0, Jobs: [failed] } }));
}

const PAGES: [string, string][] = [
  ["#/studies", "Studies"],
  ["#/patients", "Patients"],
  ["#/statistics", "Statistics"],
  ["#/server", "Server"],
  ["#/remote", "Transfers"],
  ["#/jobs", "Transfers"],
  ["#/connections", "Transfers"],
  ...["users", "roles", "tools", "presets", "account", "about"].map((s): [string, string] => [`#/settings/${s}`, "Settings"]),
];
for (const [way, viewport] of [["upright", UPRIGHT], ["on its side", SIDEWAYS]] as const)
  test(`every page fits a phone ${way}`, async ({ page, pacs }) => {
    serve(pacs);
    await page.setViewportSize(viewport);
    for (const [hash, heading] of PAGES) {
      await page.goto(hash);
      await expect(page.getByRole("heading", { level: 1, name: heading })).toBeVisible();
      await expect(page.locator("[data-slot=skeleton]")).toHaveCount(0);
      expect(await faults(page), `${hash} ${way}`).toEqual([]);
    }
    // the last settings tab is brought into view, not left past the edge
    await expect(page.getByRole("link", { name: "About this server" })).toBeInViewport({ ratio: 0.95 });
  });

test("the studies are ordered and ticked without column headings", async ({ page, pacs }) => {
  serve(pacs);
  await page.goto("#/studies");
  await page.getByRole("button", { name: "Order: Newest first" }).tap();
  await page.getByRole("menuitemradio", { name: "Patient, A to Z" }).tap();
  await expect.poll(() => pacs.asked.some((a) => a.startsWith("GET /ui/api/studies?") && a.includes("sort=patient") && !/desc=(true|1)/.test(a))).toBe(true);

  await page.getByRole("checkbox", { name: "Select study" }).first().tap();
  await page.getByRole("checkbox", { name: "Select study" }).nth(1).tap();
  await expect(page.getByText("2 studies selected")).toBeInViewport();
  for (const name of ["Compare", "Send to", "Label", "Delete"]) await expect(page.locator(".tick-bar").getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
  expect(await faults(page)).toEqual([]);
  await page.getByRole("button", { name: "Clear selection" }).tap();
  await expect(page.getByText("2 studies selected")).toHaveCount(0);
});

test("a study's archives to send to are in its menu, not beside it", async ({ page, pacs }) => {
  serve(pacs);
  let sent: unknown = null;
  pacs.on("POST", "/modalities/hospital/store", (route) => ((sent = route.request().postDataJSON()), { json: fixture("job-send.json") }));
  await page.goto("#/studies");
  await page.getByRole("button", { name: /^Lits Volume 0/ }).tap();
  await page.getByRole("button", { name: "More actions" }).tap();
  await expect(page.getByRole("menuitem", { name: /^hospital/ })).toBeInViewport({ ratio: 1 });
  expect(await faults(page)).toEqual([]);
  await page.getByRole("menuitem", { name: /^hospital/ }).tap();
  await expect(page.getByText("Sending to hospital")).toBeVisible();
  expect(sent).not.toBeNull();
  // the thumbnail of a series not recorded
  pacs.unanswered.splice(0, pacs.unanswered.length, ...pacs.unanswered.filter((u) => !u.startsWith("GET /instances/")));
});

test("a dialog taller than the screen scrolls to its buttons", async ({ page, pacs }) => {
  serve(pacs);
  await page.setViewportSize(SIDEWAYS);
  await page.goto("#/connections");
  await page.getByRole("button", { name: "Connect an archive" }).tap();
  const connect = page.getByRole("dialog").getByRole("button", { name: "Connect" });
  await connect.scrollIntoViewIfNeeded();
  await expect(connect).toBeInViewport({ ratio: 1 });
  await connect.tap();
  await expect(page.getByRole("dialog")).toContainText("Required");
});

test("another archive's studies are cards, ticked and brought in", async ({ page, pacs }) => {
  serve(pacs);
  let body: any = null;
  pacs.on("POST", "/modalities/hospital/move", (route) => ((body = route.request().postDataJSON()), { json: fixture("remote-move-started.json") }));
  await page.goto("#/remote");
  await page.getByRole("button", { name: "Search", exact: true }).tap();
  await page.getByRole("checkbox", { name: /^Tick .* of Lits Volume 0/ }).tap();
  expect(await faults(page)).toEqual([]);
  await page.getByRole("button", { name: "Bring in 1 study" }).tap();
  await expect(page.getByText("Bringing in 1 study from hospital")).toBeVisible();
  expect(body).not.toBeNull();
});

test("a role's permissions are listed under it, and one is ticked", async ({ page, pacs }) => {
  serve(pacs);
  let body: any = null;
  pacs.on("PUT", /^\/roles\/\w+$/, (route) => ((body = route.request().postDataJSON()), { status: 409, json: { error: "Not now" } }));
  await page.goto("#/settings/roles");
  const box = page.getByRole("checkbox", { name: "Reader: Delete" });
  await box.tap();
  await expect.poll(() => body?.permissions).toContain("delete");
  // refused: the tick goes back
  await expect(box).not.toBeChecked();
});

// ---- the viewer ----

const HAR = path.join(import.meta.dirname, "fixtures/viewer-dce.har");
const STUDY = "f75ba115-80e6b64d-1eff1fe8-8e336e6b-895fbe3c";
const VIEW = `#/view/${STUDY}/24328825-bd2698af-4128076a-42bea43c-bca04b77`;

async function openViewer(page: Page, pacs: PacsType) {
  await page.routeFromHAR(HAR, { url: /^http:\/\/pacs\.test\/(?!ui\/(?!config\.json|api\/))/, notFound: "fallback" });
  // the series list is closed on a phone, so the series is asked for on its own, which the
  // recording does not hold
  const recorded = (end: string) => JSON.parse(fixture("viewer-dce.har").log.entries.find((e: any) => e.request.url.endsWith(end)).response.content.text);
  pacs.on("GET", /^\/series\/[\w-]+$/, (_, url) => ({ json: recorded(`/studies/${STUDY}/series`).find((s: any) => url.pathname.endsWith(s.ID)) }));
  pacs.on("GET", /^\/series\/[\w-]+\/study$/, () => ({ json: recorded(`/studies/${STUDY}`) }));
  await page.goto(VIEW);
  await expect(page.locator(".ov-bl").first()).toContainText("Image 6 / 10", FIRST_IMAGE);
}

/** A finger down at `from`, moved to `to`, lifted. */
async function swipe(page: Page, from: [number, number], to: [number, number]) {
  const cdp = await page.context().newCDPSession(page);
  const at = (k: number) => [{ x: from[0] + (to[0] - from[0]) * k, y: from[1] + (to[1] - from[1]) * k }];
  await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: at(0) });
  for (let k = 1; k <= 12; k++) {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: at(k / 12) });
    await page.waitForTimeout(20);
  }
  await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
}

test("the viewer's tools are under the images, and a finger scrolls the series", async ({ page, pacs }) => {
  await openViewer(page, pacs);
  const tools = page.getByRole("navigation", { name: "Tools" });
  await expect(tools).toBeInViewport({ ratio: 1 });
  for (const name of ["Series", "Scroll", "Window", "Length"]) await expect(tools.getByRole("button", { name, exact: true })).toBeInViewport({ ratio: 1 });
  expect(await faults(page)).toEqual([]);

  await swipe(page, [180, 220], [180, 400]);
  await expect(page.locator(".ov-bl").first()).not.toContainText("Image 6 / 10");

  // the window's own drag, then a preset from its menu
  const corner = page.locator(".ov-bl").first();
  await tools.getByRole("button", { name: "Window", exact: true }).tap();
  const before = await corner.textContent();
  await swipe(page, [120, 300], [240, 340]);
  await expect(corner).not.toHaveText(before!);
  await tools.getByRole("button", { name: "Window presets" }).tap();
  await expect(page.getByRole("menuitem", { name: "Full range" })).toBeInViewport({ ratio: 1 });
  await page.getByRole("menuitem", { name: "Full range" }).tap();
  await expect(page.getByRole("menu")).toHaveCount(0);
});

test("the series list lies over the images, and a tap beside it puts it away", async ({ page, pacs }) => {
  await openViewer(page, pacs);
  const series = page.getByRole("button", { name: "Series", exact: true });
  await series.tap();
  await expect(page.getByText("Current")).toBeVisible();
  await page.getByRole("button", { name: "Close the series" }).tap({ position: { x: 340, y: 200 } });
  await expect(page.getByText("Current")).toHaveCount(0);
});

test("two viewports go one over the other, and each one's menus open with its button", async ({ page, pacs }) => {
  await openViewer(page, pacs);
  await page.getByRole("button", { name: /^Views:/ }).tap();
  await page.getByRole("menuitem", { name: "This series, sagittal" }).tap();
  const cells = page.locator(".viewer-grid .cell");
  await expect(cells).toHaveCount(2);
  await expect(page.locator(".ov-tl", { hasText: "Sagittal" })).toBeVisible();
  const [a, b] = [await cells.first().boundingBox(), await cells.nth(1).boundingBox()];
  expect(b!.y).toBeGreaterThan(a!.y + a!.height - 1);
  expect(b!.x).toBe(a!.x);

  // hidden, the menus take no tap; the button shows them, and one is used
  const plane = cells.nth(1).getByRole("combobox", { name: "Plane" });
  await expect(plane).toBeHidden();
  await cells.nth(1).getByRole("button", { name: "This view: plane, window" }).tap();
  await expect(plane).toBeVisible();
  await plane.selectOption("Coronal");
  await expect(page.locator(".ov-tl", { hasText: "Coronal" })).toBeVisible();
});

test("on its side the viewer has one line of tools, and gestures instead of keys", async ({ page, pacs }) => {
  await page.setViewportSize(SIDEWAYS);
  await openViewer(page, pacs);
  await expect(page.getByRole("navigation", { name: "Tools" })).toHaveCount(0);
  expect((await page.locator("header").boundingBox())!.height).toBeLessThanOrEqual(48);
  await expect(page.getByRole("button", { name: "Scroll", exact: true })).toBeInViewport({ ratio: 1 });
  expect(await faults(page)).toEqual([]);
  await page.getByRole("button", { name: /^More:/ }).tap();
  await page.getByRole("menuitem", { name: "Touch gestures" }).tap();
  await expect(page.getByRole("dialog")).toContainText("Pinch to zoom");
});
