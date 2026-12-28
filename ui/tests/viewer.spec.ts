import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, FIRST_IMAGE } from "./pacs";

// tests/data/prostate-dce, as the viewer asked a pacs-server for it (record-viewer.mjs)
const HAR = path.join(import.meta.dirname, "fixtures/viewer-dce.har");
const VIEW = "#/view/f75ba115-80e6b64d-1eff1fe8-8e336e6b-895fbe3c/24328825-bd2698af-4128076a-42bea43c-bca04b77";

test.beforeEach(async ({ page, pacs }) => {
  // the series' requests from the recording; anything else goes to the stand-in, which fails
  // the test for a request nobody answers
  void pacs;
  await page.routeFromHAR(HAR, { url: /^http:\/\/pacs\.test\/(?!ui\/(?!config\.json|api\/))/, notFound: "fallback" });
});

/** The lines drawn on each viewport's annotation layer. */
const lines = (page: import("@playwright/test").Page) =>
  page.locator(".cs").evaluateAll((cells) => cells.map((c) => c.querySelectorAll("svg line").length));

test("an image that names VOI LUT Function LINEAR is drawn with its own window", async ({ page }) => {
  await page.goto(VIEW);
  // slice 6 of 10, opened in the middle: its Window Center 1070 and Width 1860
  const corner = page.locator(".ov-bl").first();
  await expect(corner).toContainText("Image 6 / 10", FIRST_IMAGE);
  await expect(corner).toContainText("W 1860  L 1070", FIRST_IMAGE);
});

test("the active viewport's plane is drawn on the others, and G takes it away", async ({ page }) => {
  await page.goto(VIEW);
  await expect(page.locator(".ov-bl").first()).toContainText("W 1860", FIRST_IMAGE);
  // a sagittal plane beside the axial images; the new view is the active one
  await page.keyboard.press("n");
  await expect(page.locator(".ov-tl", { hasText: "Sagittal" })).toBeVisible();
  const toggle = page.getByRole("button", { name: "Lines" });
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  // the sagittal plane cuts the axial image along one line
  await expect.poll(async () => (await lines(page))[0]).toBeGreaterThan(0);

  await page.keyboard.press("g");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await lines(page))[0]).toBe(0);

  await toggle.click();
  await expect.poll(async () => (await lines(page))[0]).toBeGreaterThan(0);
});

test("one viewport has no reference lines to show, and no Lines button", async ({ page }) => {
  await page.goto(VIEW);
  await expect(page.locator(".ov-bl").first()).toContainText("W 1860", FIRST_IMAGE);
  await expect(page.getByRole("button", { name: "Lines" })).toHaveCount(0);
});

test("the measurements are one button that takes up the last one chosen", async ({ page }) => {
  await page.goto(VIEW);
  await expect(page.locator(".ov-bl").first()).toContainText("W 1860", FIRST_IMAGE);
  // one button, Length on a first visit, and none of the others on the bar
  await expect(page.getByRole("button", { name: "Length", exact: true })).toHaveAttribute("aria-pressed", "false");
  for (const name of ["Angle", "Cobb", "Bidir.", "Ellipse", "Rectangle", "Value"]) await expect(page.getByRole("button", { name, exact: true })).toHaveCount(0);

  // a key chooses one: the button shows it, pressed
  await page.keyboard.press("a");
  await expect(page.getByRole("button", { name: "Angle", exact: true })).toHaveAttribute("aria-pressed", "true");

  // the menu has them all; one chosen there takes the button
  await page.getByRole("button", { name: "Measurements" }).click();
  for (const name of ["Length", "Angle", "Cobb angle", "Bidirectional", "Ellipse ROI", "Rectangle ROI", "Pixel value"])
    await expect(page.getByRole("menuitem", { name: new RegExp(`^${name}`) })).toBeVisible();
  await page.getByRole("menuitem", { name: /^Bidirectional/ }).click();
  await expect(page.getByRole("button", { name: "Bidir.", exact: true })).toHaveAttribute("aria-pressed", "true");

  // another tool lets it go, and the button keeps the last measurement for next time
  await page.keyboard.press("p");
  await expect(page.getByRole("button", { name: "Bidir.", exact: true })).toHaveAttribute("aria-pressed", "false");
  await page.reload();
  await expect(page.getByRole("button", { name: "Bidir.", exact: true })).toBeVisible();
});

test("the measurement button works when the browser refuses storage", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, "localStorage", { get: () => { throw new DOMException("refused", "SecurityError"); } });
  });
  await page.goto(VIEW);
  await expect(page.locator(".ov-bl").first()).toContainText("W 1860", FIRST_IMAGE);
  await page.keyboard.press("c");
  await expect(page.getByRole("button", { name: "Cobb", exact: true })).toHaveAttribute("aria-pressed", "true");
});

test("a slow machine is not taken for one whose WebGL draws blank", async ({ page }) => {
  // On a loaded machine the first image was drawn later than the check's fixed wait of 600 ms:
  // the viewer judged WebGL blank, switched to reading it back and reloaded, mid-test (the
  // parallel suite, 27 November 2026). Rendering a second late stands for that: Cornerstone
  // renders on animation frames.
  await page.addInitScript(() => {
    const frame = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (callback) => frame(() => setTimeout(() => frame(callback), 1000)) as any;
  });
  await page.goto(VIEW);
  await expect(page.locator(".ov-bl").first()).toContainText("W 1860", { timeout: 20_000 });
  await page.waitForTimeout(3000);
  expect(await page.evaluate(() => localStorage.getItem("pacs-rs-rendering-mode"))).toBeNull();
  await expect(page.getByText(/didn't show the WebGL image|draws blank images/)).toHaveCount(0);
});

test("a view added as the first image is drawn is not taken for WebGL drawing blank", async ({ page }) => {
  // A new view makes the others smaller, which empties their canvases until they are drawn
  // again. The check read one just then, judged WebGL blank, and the page reloaded in another
  // drawing mode, kept from then on (the parallel suite, 28 December 2026).
  await page.addInitScript(() => {
    // N pressed as soon as every listener of a drawing has run, until there is a second view
    const view = () => {
      if (document.querySelectorAll(".cell").length !== 1) return;
      setTimeout(() => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "n", bubbles: true })), 0);
    };
    addEventListener("CORNERSTONE_IMAGE_RENDERED", view, true);
  });
  await page.goto(VIEW);
  await expect(page.locator(".ov-tl", { hasText: "Sagittal" })).toBeVisible(FIRST_IMAGE);
  // the page would reload a second and a half later
  await page.waitForTimeout(2500);
  expect(await page.evaluate(() => localStorage.getItem("pacs-rs-rendering-mode"))).toBeNull();
  await expect(page.locator(".ov-tl", { hasText: "Sagittal" })).toBeVisible();
});

test("a browser whose WebGL image never reaches the page is noticed, and read back from then on", async ({ page }) => {
  // as Chrome with ANGLE on Vulkan and Mesa RADV did: WebGL draws, the copy to the page shows nothing
  await page.addInitScript(() => {
    const draw = CanvasRenderingContext2D.prototype.drawImage;
    CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, image: any, ...rest: any[]) {
      if (image instanceof HTMLCanvasElement && (image as any).__webgl) return;
      return (draw as any).call(this, image, ...rest);
    } as any;
    const get = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, ...rest: any[]) {
      if (type.startsWith("webgl")) (this as any).__webgl = true;
      return (get as any).call(this, type, ...rest);
    } as any;
  });
  await page.goto(VIEW);
  await expect.poll(() => page.evaluate(() => localStorage.getItem("pacs-rs-rendering-mode")), { timeout: 15_000 }).toBe("readback");
});

// for a CT, an MR, and every modality
const PRESETS = {
  defaults: [
    { id: "d1", label: "Liver", modality: "CT", width: 160, center: 60 },
    { id: "d2", label: "T1 prostate", modality: "MR", width: 900, center: 450 },
  ],
  mine: [
    { id: "m1", label: "Portal", modality: "CT", width: 350, center: 90 },
    { id: "m2", label: "Wide", modality: null, width: 3000, center: 1500 },
  ],
};

test("an MR is offered its own window, automatic ones and the presets that fit it, not a CT's", async ({ page, pacs }) => {
  pacs.on("GET", "/ui/api/window-presets", () => ({ json: PRESETS }));
  let body: any = null;
  // without a login the server's list is the one saved to
  pacs.on("POST", "/ui/api/window-presets/defaults", (route) => {
    body = route.request().postDataJSON();
    return { status: 201, json: { id: "d3", ...body } };
  });
  await page.goto(VIEW);
  const corner = page.locator(".ov-bl").first();
  await expect(corner).toContainText("W 1860  L 1070", FIRST_IMAGE);
  await expect(page.getByLabel("Window preset", { exact: true }).first().getByRole("option")).toHaveText(["Default", "Auto", "Auto, high contrast", "Full range", "T1 prostate", "Wide"]);

  // the automatic ones come from the image: the higher the contrast, the narrower
  const width = async () => Number(/W (\d+)/.exec((await corner.textContent())!)![1]);
  const widths: number[] = [];
  for (const key of ["3", "2", "4"]) {
    const before = await corner.textContent();
    await page.keyboard.press(key);
    await expect(corner).not.toHaveText(before!);
    widths.push(await width());
  }
  expect(widths[0]).toBeGreaterThan(1);
  expect(widths[0]).toBeLessThan(widths[1]);
  expect(widths[1]).toBeLessThan(widths[2]);
  // the menu says which one the image is in
  await expect(page.getByLabel("Window preset", { exact: true }).first()).toHaveValue("3");
  await page.keyboard.press("5");
  await expect(corner).toContainText("W 900  L 450");

  await page.getByRole("button", { name: "Window presets" }).click();
  const menu = page.getByRole("menu");
  await expect(menu).toContainText("Window presets for MR");
  await expect(menu).toContainText("Server defaults");
  await expect(menu).toContainText("Mine");
  await expect(menu.getByRole("menuitem", { name: /Liver|Portal/ })).toHaveCount(0);
  await expect(menu.getByRole("menuitem", { name: /T1 prostate/ })).toContainText("900/450");
  await menu.getByRole("menuitem", { name: "Save current window…" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("Width 900, level 450");
  await dialog.getByLabel("Preset name").fill("My T1");
  // for the modality on screen unless told otherwise
  await expect(dialog.getByRole("checkbox", { name: /Only for MR/ })).toBeChecked();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  expect(body).toEqual({ label: "My T1", modality: "MR", width: 900, center: 450 });

  await page.getByRole("button", { name: "Window presets" }).click();
  await page.getByRole("menuitem", { name: "Save current window…" }).click();
  await dialog.getByLabel("Preset name").fill("Anywhere");
  await dialog.getByRole("checkbox", { name: /Only for MR/ }).click();
  await dialog.getByRole("button", { name: "Save" }).click();
  await expect(dialog).toBeHidden();
  expect(body.modality).toBeNull();
});

/** The recorded images with their metadata changed. */
async function altered(page: import("@playwright/test").Page, change: (meta: any) => void) {
  await page.route("**/dicom-web/studies/*/series/*/metadata", async (route) => {
    const har = JSON.parse(readFileSync(HAR, "utf8"));
    const entry = har.log.entries.find((e: any) => new URL(e.request.url).pathname === new URL(route.request().url()).pathname);
    const list = JSON.parse(entry.response.content.text);
    list.forEach(change);
    await route.fulfill({ json: list });
  });
}

test("a CT is offered the presets of a CT, and no automatic window", async ({ page, pacs }) => {
  pacs.on("GET", "/ui/api/window-presets", () => ({ json: PRESETS }));
  await altered(page, (meta) => (meta["00080060"] = { vr: "CS", Value: ["CT"] }));
  await page.goto(VIEW);
  await expect(page.locator(".ov-bl").first()).toContainText("W 1860  L 1070", FIRST_IMAGE);
  await expect(page.getByLabel("Window preset", { exact: true }).first().getByRole("option")).toHaveText(["Default", "Liver", "Portal", "Wide"]);
  await page.keyboard.press("2");
  await expect(page.locator(".ov-bl").first()).toContainText("W 160  L 60");
  // past the menu's end: nothing
  await page.keyboard.press("9");
  await expect(page.locator(".ov-bl").first()).toContainText("W 160  L 60");
});

test("the other windows of a file are offered by their names; a width it must not give is not", async ({ page }) => {
  await altered(page, (meta) => {
    meta["00281050"] = { vr: "DS", Value: [1070, 600, 40, 800] };
    meta["00281051"] = { vr: "DS", Value: [1860, 1200, 0, 1600] };
    meta["00281055"] = { vr: "LO", Value: ["WINDOW1", "Soft"] };
  });
  await page.goto(VIEW);
  const corner = page.locator(".ov-bl").first();
  await expect(corner).toContainText("W 1860  L 1070", FIRST_IMAGE);
  await expect(page.getByLabel("Window preset", { exact: true }).first().getByRole("option")).toHaveText(["Default", "Soft", "File window 4", "Auto", "Auto, high contrast", "Full range"]);
  await page.keyboard.press("2");
  await expect(corner).toContainText("W 1200  L 600");
});

