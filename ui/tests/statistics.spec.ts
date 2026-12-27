import { test, expect, fixture } from "./pacs";

const panel = (page: import("@playwright/test").Page, name: string) => page.getByRole("region", { name });

test("the statistics chart what the archive holds", async ({ page, pacs }) => {
  await page.goto("#/statistics");
  const s = fixture("statistics.json");
  await expect(page.getByText(`Every study of the archive: ${s.Studies}`)).toBeVisible();
  // a ring's parts: named, counted and shared out, what is not recorded last
  const sex = panel(page, "Patients by sex");
  await expect(sex.getByRole("img")).toHaveAccessibleName("Female: 1, Other: 1, Not recorded: 1");
  await expect(sex.getByRole("listitem").last()).toContainText("Not recorded");
  await expect(sex.locator("path")).toHaveCount(3);
  await expect(panel(page, "Storage by modality").getByRole("listitem").first()).toContainText("CT");
  await expect(panel(page, "Studies by modality").getByRole("listitem")).toHaveCount(2);
  // the years between the first and the last, those with nothing too
  await expect(panel(page, "Study year").getByRole("img")).toHaveAccessibleName(/^2004: 2, 2005: 0, .*, 2026: 1$/);
  // no age is recorded: said, not drawn as nothing
  await expect(panel(page, "Age at the study")).toContainText("No study records an age.");
  await expect(panel(page, "Studies by manufacturer")).toContainText("1 study without one");
  expect(pacs.asked).toContain("GET /ui/api/statistics");
});

test("a filter asks the server again, and its choices count the others", async ({ page, pacs }) => {
  await page.goto("#/statistics");
  await page.getByRole("button", { name: "Modality", exact: true }).click();
  await page.getByRole("option", { name: /^CT/ }).click();
  await page.keyboard.press("Escape");
  await expect.poll(() => pacs.asked).toContain("GET /ui/api/statistics?modality=CT");
  await expect.poll(() => pacs.asked).toContain("GET /ui/api/studies/facets?modality=CT");
  await page.getByRole("button", { name: "Reset" }).click();
  await expect(page.getByRole("button", { name: "Reset" })).toHaveCount(0);
});

test("a large archive's parts are six colours at most, the rest together", async ({ page, pacs }) => {
  const names = ["CT", "MR", "PT", "US", "MG", "CR", "DX", "XA"];
  const Modalities = names.map((Modality, i) => ({ Modality, Studies: 100 - i, Instances: 1000, Bytes: (10 - i) * 2 ** 30 }));
  pacs.on("GET", "/ui/api/statistics", () => ({ json: { ...fixture("statistics.json"), Modalities, Ages: [["", 2], ["34", 1], ["39", 2], ["61", 5]] } }));
  await page.goto("#/statistics");
  const parts = panel(page, "Storage by modality").getByRole("listitem");
  await expect(parts).toHaveCount(6);
  await expect(parts.last()).toContainText("Other (3)");
  await expect(panel(page, "Studies by modality")).toContainText("the first 7 of 8");
  await expect(panel(page, "Age at the study").getByRole("img")).toHaveAccessibleName("30 to 39 years: 3, 40 to 49 years: 0, 50 to 59 years: 0, 60 to 69 years: 5");
  await expect(panel(page, "Age at the study")).toContainText("2 studies without an age");
});

test("statistics that fail say why, and an empty archive says so", async ({ page, pacs }) => {
  pacs.on("GET", "/ui/api/statistics", () => ({ status: 500, json: { Message: "the index cannot be read" } }));
  await page.goto("#/statistics");
  await expect(page.getByRole("alert")).toContainText("the index cannot be read", { timeout: 15_000 });
  const none = { ...fixture("statistics.json"), Patients: 0, Studies: 0, Series: 0, Instances: 0, Bytes: 0, Sexes: [], Ages: [], Years: [], Manufacturers: [], Modalities: [], Received: [] };
  pacs.on("GET", "/ui/api/statistics", () => ({ json: none }));
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("No studies yet")).toBeVisible();
});
