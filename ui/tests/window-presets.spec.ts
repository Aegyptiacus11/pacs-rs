import { test, expect } from "./pacs";

// the window presets in the settings: one's own for everyone signed in, the server's defaults
// for an administrator (or anyone, without a login)
const ADMIN = { login: "admin", role: "admin", permissions: ["read", "write", "remote", "delete", "users"] };
const READER = { login: "reader", role: "reader", permissions: ["read"] };
type Page = import("@playwright/test").Page;

const section = (page: Page, name: string) => page.getByRole("region", { name });
const dialog = (page: Page) => page.getByRole("dialog");

test("a reader keeps their own and only sees the defaults", async ({ page, pacs }) => {
  pacs.signedIn(READER);
  let body: any = null;
  pacs.on("POST", "/ui/api/window-presets/mine", (route) => {
    body = route.request().postDataJSON();
    return { status: 201, json: { id: "p1", ...body } };
  });
  await page.goto("#/settings/presets");
  const defaults = section(page, "Server defaults");
  await expect(defaults.getByRole("row", { name: /Liver/ })).toContainText("160");
  await expect(defaults.getByRole("button", { name: "Add a preset" })).toHaveCount(0);
  await expect(defaults.getByRole("button", { name: "Remove" })).toHaveCount(0);

  const mine = section(page, "Your presets");
  await mine.getByRole("button", { name: "Add a preset" }).click();
  // nothing sent while a value cannot be right
  await dialog(page).getByLabel("Name").fill("  ");
  await dialog(page).getByLabel("Width").fill("350");
  await dialog(page).getByLabel("Level").fill("90");
  await dialog(page).getByRole("button", { name: "Save" }).click();
  await expect(dialog(page)).toContainText("A preset needs a name");
  await dialog(page).getByLabel("Name").fill("Portal");
  await dialog(page).getByLabel("Width").fill("0");
  await dialog(page).getByRole("button", { name: "Save" }).click();
  await expect(dialog(page)).toContainText("The width is 1 or more");
  expect(body).toBeNull();

  await dialog(page).getByLabel("Width").fill("350");
  await dialog(page).getByRole("button", { name: "Save" }).click();
  await expect(dialog(page)).toBeHidden();
  expect(body).toEqual({ label: "Portal", width: 350, center: 90 });
});

test("the server's refusal is shown and the dialog stays", async ({ page, pacs }) => {
  pacs.signedIn(READER);
  pacs.on("POST", "/ui/api/window-presets/mine", () => ({ status: 409, json: { Message: "The list already has a preset named portal" } }));
  await page.goto("#/settings/presets");
  await section(page, "Your presets").getByRole("button", { name: "Add a preset" }).click();
  await dialog(page).getByLabel("Name").fill("portal");
  await dialog(page).getByLabel("Width").fill("350");
  await dialog(page).getByLabel("Level").fill("90");
  await dialog(page).getByRole("button", { name: "Save" }).click();
  await expect(page.getByText("The list already has a preset named portal")).toBeVisible();
  await expect(dialog(page)).toBeVisible();
});

test("an administrator orders and removes the defaults", async ({ page, pacs }) => {
  pacs.signedIn(ADMIN);
  let order: any = null;
  let removed = "";
  pacs.on("PUT", "/ui/api/window-presets/defaults/order", (route) => {
    order = route.request().postDataJSON();
    return { status: 204 };
  });
  pacs.on("DELETE", /^\/ui\/api\/window-presets\/defaults\/[\w-]+$/, (_, url) => {
    removed = url.pathname.split("/").pop()!;
    return { status: 204 };
  });
  await page.goto("#/settings/presets");
  const defaults = section(page, "Server defaults");
  await defaults.getByRole("row", { name: /Liver/ }).getByRole("button", { name: "Move up" }).click();
  await expect.poll(() => order).toEqual({ ids: ["default-liver", "default-soft-tissue", "default-lung", "default-bone", "default-brain"] });
  await defaults.getByRole("row", { name: /Brain/ }).getByRole("button", { name: "Remove" }).click();
  await page.getByRole("alertdialog").getByRole("button", { name: "Remove" }).click();
  await expect.poll(() => removed).toBe("default-brain");
});

test("without a login the defaults are the only list, and anyone's", async ({ page, pacs }) => {
  void pacs;
  await page.goto("#/settings/presets");
  await expect(section(page, "Server defaults").getByRole("button", { name: "Add a preset" })).toBeVisible();
  await expect(section(page, "Your presets")).toHaveCount(0);
});
