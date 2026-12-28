// What the paged lists share: the footer, the filters' counts, the columns that sort, and the
// actions on what is ticked.
import { test, expect, fixture, type Pacs } from "./pacs";

/** An archive of `total` studies: every page is the recorded one. */
function many(pacs: Pacs, total: number) {
  pacs.on("GET", "/ui/api/studies", (_, url) => ({ json: url.searchParams.get("summary") ? fixture("studies-summary.json") : { ...fixture("studies.json"), Total: total } }));
}

test("the footer has the rows a page, the page numbers and a page to type", async ({ page, pacs }) => {
  many(pacs, 1234);
  await page.goto("#/studies");
  const pages = page.getByRole("navigation", { name: "Pages" });
  await expect(page.getByText("1–50 of 1,234 studies")).toBeVisible();
  await expect(pages.getByRole("button", { name: "Page 1", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(pages.getByRole("button", { name: "Previous page" })).toBeDisabled();
  await pages.getByRole("button", { name: "Last page" }).click();
  await expect(page.getByText("1,201–1,234 of 1,234 studies")).toBeVisible();
  await expect.poll(() => pacs.asked.some((a) => a.includes("offset=1200"))).toBe(true);
  await pages.getByLabel("Go to page (1 to 25)").fill("7");
  await page.keyboard.press("Enter");
  await expect(page.getByText("301–350 of 1,234 studies")).toBeVisible();
  // more rows a page: back to the first
  await page.getByRole("combobox", { name: "Rows a page" }).click();
  await page.getByRole("option", { name: "200" }).click();
  await expect(page.getByText("1–200 of 1,234 studies")).toBeVisible();
  await expect.poll(() => pacs.asked.some((a) => a.includes("limit=200"))).toBe(true);
});

test("a list of one page has the same footer", async ({ page, pacs }) => {
  many(pacs, 3);
  await page.goto("#/studies");
  await expect(page.getByRole("combobox", { name: "Rows a page" })).toBeVisible();
  const pages = page.getByRole("navigation", { name: "Pages" });
  await expect(pages.getByRole("button", { name: "Page 1", exact: true })).toBeVisible();
  await expect(pages.getByRole("button", { name: "Next page" })).toBeDisabled();
});

test("the filters' counts are asked with the other filters on", async ({ page, pacs }) => {
  await page.goto("#/studies");
  await page.getByPlaceholder("Name, ID, accession…").fill("lits");
  await expect.poll(() => pacs.asked).toContain("GET /ui/api/studies/facets?q=lits");
});

test("a filter chosen stays there to take off when the others leave nothing of it", async ({ page, pacs }) => {
  await page.goto("#/studies");
  await page.getByRole("button", { name: "Label", exact: true }).click();
  await page.getByRole("option", { name: /teaching/ }).click();
  await page.keyboard.press("Escape");
  pacs.on("GET", "/ui/api/studies/facets", () => ({ json: { Modalities: {}, Sexes: {}, Dates: {}, Ages: {}, Labels: {} } }));
  await page.getByPlaceholder("Name, ID, accession…").fill("nobody");
  await expect.poll(() => pacs.asked.some((a) => a.startsWith("GET /ui/api/studies/facets?q=nobody"))).toBe(true);
  await page.getByRole("button", { name: "Remove teaching", exact: true }).click();
  await expect.poll(() => pacs.asked).toContain("GET /ui/api/studies/facets?q=nobody");
});

test("two studies of one patient are compared from the list; others are not", async ({ page, pacs }) => {
  await page.goto("#/studies");
  const ticks = page.getByRole("checkbox", { name: "Select study" });
  const compare = page.getByRole("button", { name: "Compare" });
  await ticks.nth(0).click();
  await expect(compare).toBeDisabled();
  await ticks.nth(1).click();
  // two patients: why it cannot is said
  await expect(compare).toBeDisabled();
  await compare.locator("..").hover();
  await expect(page.getByRole("tooltip")).toContainText("Tick two studies of one patient");

  const list = fixture("studies.json");
  list.Studies[1].ParentPatient = list.Studies[0].ParentPatient;
  const summary = fixture("studies-summary.json");
  summary.Summary.Recent = [];
  pacs.on("GET", "/ui/api/studies", (_, url) => ({ json: url.searchParams.get("summary") ? summary : list }));
  await page.reload();
  await ticks.nth(0).click();
  await ticks.nth(1).click();
  await expect(compare).toBeEnabled();
});

test("the patients are sorted by their columns", async ({ page, pacs }) => {
  await page.goto("#/patients");
  await expect.poll(() => pacs.asked).toContain("GET /ui/api/patients?sort=last&order=desc&limit=50");
  await page.getByRole("button", { name: "Sort by Patient" }).click();
  await expect.poll(() => pacs.asked).toContain("GET /ui/api/patients?sort=name&order=asc&limit=50");
  await page.getByRole("button", { name: "Sort by Patient" }).click();
  await expect.poll(() => pacs.asked).toContain("GET /ui/api/patients?sort=name&order=desc&limit=50");
  await page.getByRole("button", { name: "Sort by Studies" }).click();
  await expect.poll(() => pacs.asked).toContain("GET /ui/api/patients?sort=studies&order=desc&limit=50");
});

test("the patients are filtered by the server, by who they are and by their studies", async ({ page, pacs }) => {
  const now = new Date();
  const today = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, "0")}${String(now.getDate()).padStart(2, "0")}`;
  pacs.on("GET", "/ui/api/patients/facets", () => ({
    json: { Modalities: { CT: 2, MR: 1 }, Sexes: { F: 1, O: 2 }, Dates: { "20040826": 1 }, Ages: { "15": 1, "41": 1, "63": 2 }, Labels: { teaching: 2 } },
  }));
  await page.goto("#/patients");
  const pick = async (filter: string, option: RegExp) => {
    await page.getByRole("button", { name: filter, exact: true }).click();
    await page.getByRole("option", { name: option }).click();
    await page.keyboard.press("Escape");
  };
  const asked = (query: string) => expect.poll(() => pacs.asked).toContain(`GET /ui/api/patients?${query}&sort=last&order=desc&limit=50`);

  // a band of ages holds every age in it
  await page.getByRole("button", { name: "Age", exact: true }).click();
  await expect(page.getByRole("option", { name: /40–64/ })).toContainText("3");
  await page.getByRole("option", { name: /40–64/ }).click();
  await page.keyboard.press("Escape");
  await asked("age=40-64");
  await pick("Sex", /Female/);
  await asked("sex=F&age=40-64");
  await pick("Modality", /^MR/);
  await asked("modality=MR&sex=F&age=40-64");
  await pick("Label", /teaching/);
  await asked("modality=MR&sex=F&age=40-64&label=teaching");
  await page.getByRole("button", { name: "Study date" }).click();
  await page.getByRole("button", { name: /^Today/ }).click();
  await asked(`from=${today}&to=${today}&modality=MR&sex=F&age=40-64&label=teaching`);
  // the choices are asked with the same filters
  await expect.poll(() => pacs.asked).toContain(`GET /ui/api/patients/facets?from=${today}&to=${today}&modality=MR&sex=F&age=40-64&label=teaching`);
  await expect(page.getByText("3 patients match")).toBeVisible();

  // none left: said, with the way back
  pacs.on("GET", "/ui/api/patients", (_, url) => ({ json: url.searchParams.get("sex") ? { Total: 0, Patients: [] } : fixture("patients.json") }));
  await page.getByPlaceholder("Name or patient ID…").fill("zz");
  await expect(page.getByText("No patient matches")).toBeVisible();
  await page.getByRole("button", { name: "Reset" }).click();
  await expect(page.getByRole("paragraph").filter({ hasText: /^3 patients$/ })).toBeVisible();
  await expect(page.getByRole("button", { name: "Reset" })).toHaveCount(0);
  await expect(page.getByPlaceholder("Name or patient ID…")).toHaveValue("");
});
