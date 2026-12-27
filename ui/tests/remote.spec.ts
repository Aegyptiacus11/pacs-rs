import { test, expect, fixture, type Pacs } from "./pacs";

type Page = import("@playwright/test").Page;

const LITS = "2.25.3100000";

/** The remote routes answered as the two recorded servers answered: "hospital" works, "lab"
 * does not exist. */
function remotes(pacs: Pacs) {
  pacs.on("GET", "/modalities", () => ({ json: fixture("remote-modalities.json") }));
  pacs.on("POST", "/modalities/hospital/echo", () => ({ json: fixture("remote-echo.json") }));
  pacs.on("POST", "/modalities/lab/echo", () => ({ status: 502, json: fixture("remote-echo-failed.json") }));
  pacs.on("GET", "/modalities/hospital/studies", () => ({ json: fixture("remote-studies.json") }));
  pacs.on("GET", "/modalities/lab/studies", () => ({ status: 502, json: fixture("remote-studies-failed.json") }));
}

/** One of the choices of a select, by its label. */
async function choose(page: Page, label: string, option: string | RegExp) {
  await page.getByRole("combobox", { name: label }).click();
  await page.getByRole("option", { name: option }).click();
}

test("the archive chosen is tested, and says why when it does not answer", async ({ page, pacs }) => {
  remotes(pacs);
  await page.goto("#/remote");
  await expect(page.getByRole("heading", { name: "Transfers" })).toBeVisible();
  await expect(page.getByText("HOSPITAL · remote:11112")).toBeVisible();
  await expect(page.getByText(/Answers in \d+ ms/)).toBeVisible();
  await choose(page, "Archive", "lab");
  await expect(page).toHaveURL(/#\/remote\?open=lab$/);
  await expect(page.getByTitle(/C-ECHO to lab failed: no association with LAB@nowhere:11112/)).toHaveText("Does not answer");
});

test("the studies already here are marked", async ({ page, pacs }) => {
  remotes(pacs);
  let asked = "";
  pacs.on("GET", "/ui/api/studies/known", (_, url) => {
    asked = url.searchParams.get("uid") ?? "";
    return { json: [LITS] };
  });
  await page.goto("#/remote?open=hospital");
  await page.getByRole("button", { name: "Search" }).click();
  const rows = page.getByRole("table", { name: "Studies of hospital" }).getByRole("row");
  await expect(rows.filter({ hasText: "Three slices of LiTS volume 0" })).toContainText("Already here");
  await expect(page.getByText("Already here", { exact: true })).toHaveCount(1);
  await expect(page.getByText("3 studies found, 1 already here")).toBeVisible();
  expect(asked.split(",")).toHaveLength(3);
});

test("a day's studies are one click away, and Clear starts over", async ({ page, pacs }) => {
  remotes(pacs);
  await page.goto("#/remote?open=hospital");
  await page.getByRole("button", { name: "Today" }).click();
  await expect.poll(() => pacs.asked.some((a) => /^GET \/modalities\/hospital\/studies\?StudyDate=\d{8}&limit=200$/.test(a))).toBe(true);
  await expect(page.getByLabel("From")).not.toHaveValue("");
  await page.getByRole("button", { name: "Clear the search" }).click();
  await expect(page.getByLabel("From")).toHaveValue("");
  await expect(page.getByText("Nothing is copied yet.")).toBeVisible();
});

test("a remote archive's studies are searched and the ticked ones pulled", async ({ page, pacs }) => {
  remotes(pacs);
  let body: any = null;
  pacs.on("POST", "/modalities/hospital/move", (route) => {
    body = route.request().postDataJSON();
    return { status: 202, json: fixture("remote-move-started.json") };
  });
  await page.goto("#/remote?open=hospital");
  await page.getByLabel("Patient name").fill("volume");
  await page.getByRole("button", { name: "Search" }).click();
  await expect.poll(() => pacs.asked).toContain("GET /modalities/hospital/studies?PatientName=volume*&limit=200");

  const studies = page.getByRole("table", { name: "Studies of hospital" });
  await expect(studies.getByRole("row")).toHaveCount(4); // the header and three studies
  await expect(page.getByRole("button", { name: "Bring in" })).toBeDisabled();
  await studies.getByRole("row").filter({ hasText: "Three slices of LiTS volume 0" }).click();
  await page.getByRole("button", { name: "Bring in 1 study" }).click();

  await expect(page.getByText("Bringing in 1 study from hospital")).toBeVisible();
  // with its Patient ID, which an archive in Patient Root only needs
  expect(body).toEqual({ PatientID: "LITS-0", StudyInstanceUID: [LITS], Asynchronous: true });
});

test("a search the remote archive fails says why", async ({ page, pacs }) => {
  remotes(pacs);
  await page.goto("#/remote?open=lab");
  await page.getByRole("button", { name: "Search" }).click();
  const alert = page.getByRole("alert");
  await expect(alert).toContainText("lab could not be searched");
  await expect(alert).toContainText("C-FIND to lab failed: no association with LAB@nowhere:11112: could not connect to server");
});

test("a pull the server refuses says why", async ({ page, pacs }) => {
  remotes(pacs);
  pacs.on("POST", "/modalities/hospital/move", () => ({
    status: 400,
    json: { Message: "Bad request", Details: "the body names no valid Study Instance UID" },
  }));
  await page.goto("#/remote?open=hospital");
  await page.getByRole("button", { name: "Search" }).click();
  await page.getByRole("checkbox", { name: "Tick every study shown" }).click();
  await page.getByRole("button", { name: "Bring in 3 studies" }).click();
  await expect(page.getByText("Nothing was brought in from hospital")).toBeVisible();
  await expect(page.getByText("Bad request: the body names no valid Study Instance UID")).toBeVisible();
});

test("without remote archives the page says how to add one", async ({ page, pacs }) => {
  pacs.on("GET", "/modalities", () => ({ json: {} }));
  await page.goto("#/remote");
  await expect(page.getByText("No other archive is connected yet")).toBeVisible();
  // connected by whoever manages them (without a login, anyone)
  await page.getByRole("link", { name: "Connect an archive" }).click();
  await expect(page).toHaveURL(/#\/connections$/);
});

test("a remote list that fails says why", async ({ page, pacs }) => {
  pacs.on("GET", "/modalities", () => ({ status: 403, json: { Message: "Forbidden", Details: "the role may not use remote archives" } }));
  await page.goto("#/remote");
  await expect(page.getByRole("alert")).toContainText("Forbidden: the role may not use remote archives");
});

function jobs(pacs: Pacs, change: object = {}) {
  const move = { ...fixture("job-move.json"), StartedMs: Date.UTC(2026, 10, 17, 12), Project: null, ...change };
  const sent = { ...fixture("job-send.json"), StartedMs: Date.UTC(2026, 10, 17, 13), Project: null };
  const running = move.State === "Running" ? 1 : 0;
  pacs.on("GET", "/ui/api/jobs", () => ({ json: { Total: 2, Running: running, Jobs: [sent, move] } }));
  return { move, sent };
}
const RUNNING = { State: "Running", Progress: 40, Remaining: 3, Completed: 2 };
const history = (page: Page) => page.getByRole("table", { name: "History" }).getByRole("row");

test("the history lists what was brought in and sent, newest first", async ({ page, pacs }) => {
  jobs(pacs);
  await page.goto("#/jobs");
  const rows = history(page);
  await expect(rows).toHaveCount(3);
  await expect(rows.nth(1)).toContainText("Send");
  await expect(rows.nth(1)).toContainText("C-STORE");
  await expect(rows.nth(2)).toContainText("Bring in");
  await expect(rows.nth(2)).toContainText("from hospital");
  await expect(rows.nth(2)).toContainText("Done");
  await expect(rows.nth(2)).toContainText("3 images");
  await expect(rows.nth(2).getByRole("button", { name: "Try again" })).toHaveCount(0);
  await expect(page.getByText("2 transfers")).toBeVisible();
});

test("a running transfer is counted on the tab, shown with its progress, and can be stopped", async ({ page, pacs }) => {
  const { move } = jobs(pacs, RUNNING);
  let cancelled = false;
  pacs.on("POST", `/jobs/${move.ID}/cancel`, () => {
    cancelled = true;
    return { status: 202, json: move };
  });
  await page.goto("#/jobs");
  await expect(page.getByLabel("1 transfer running")).toHaveText("1");
  await expect(page.getByRole("progressbar", { name: `Job ${move.ID}` })).toHaveAttribute("aria-valuenow", "40");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByText("Asked to stop")).toBeVisible();
  expect(cancelled).toBe(true);
});

test("a transfer that cannot be stopped says why", async ({ page, pacs }) => {
  const { move } = jobs(pacs, RUNNING);
  pacs.on("POST", `/jobs/${move.ID}/cancel`, () => ({ status: 409, json: { Message: "Conflict", Details: "the job is over already" } }));
  await page.goto("#/jobs");
  await page.getByRole("button", { name: "Stop" }).click();
  await expect(page.getByText("It could not be stopped")).toBeVisible();
  await expect(page.getByText("Conflict: the job is over already")).toBeVisible();
});

test("one that failed is tried again, into the project it was for", async ({ page, pacs }) => {
  jobs(pacs, { State: "Failure", Error: "no association with HOSPITAL@remote:11112", PatientID: "LITS-0", Project: "liver" });
  let body: any = null;
  pacs.on("POST", "/modalities/hospital/move", (route) => {
    body = route.request().postDataJSON();
    return { status: 202, json: fixture("remote-move-started.json") };
  });
  await page.goto("#/jobs");
  const row = history(page).nth(2);
  await expect(row).toContainText("Failed");
  await expect(row).toContainText("into project liver, de-identified");
  await expect(row).toContainText("Patient LITS-0");
  await row.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("Started again")).toBeVisible();
  // never into the archive itself, identified, when it was for a project
  expect(body).toEqual({ PatientID: "LITS-0", StudyInstanceUID: [LITS], Asynchronous: true, Project: "liver" });
});

test("another try the server refuses says why", async ({ page, pacs }) => {
  jobs(pacs, { State: "Failure", Error: "no association with HOSPITAL@remote:11112" });
  pacs.on("POST", "/modalities/hospital/move", () => ({ status: 404, json: { Message: "Unknown resource", Details: "no remote AE hospital" } }));
  await page.goto("#/jobs");
  await page.getByRole("button", { name: "Try again" }).click();
  await expect(page.getByText("It did not start again")).toBeVisible();
  await expect(page.getByText("Unknown resource: no remote AE hospital")).toBeVisible();
});

test("a history that fails says why", async ({ page, pacs }) => {
  pacs.on("GET", "/ui/api/jobs", () => ({ status: 500, json: { Message: "the index cannot be read" } }));
  await page.goto("#/jobs");
  await expect(page.getByRole("alert")).toContainText("the index cannot be read");
});

test("the studies ticked are sent together, as one job", async ({ page, pacs }) => {
  remotes(pacs);
  let body: any = null;
  pacs.on("POST", "/modalities/hospital/store", (route) => {
    body = route.request().postDataJSON();
    return { status: 202, json: { ID: "3", Path: "/jobs/3" } };
  });
  await page.goto("#/studies");
  await page.getByRole("checkbox", { name: "Select all shown" }).click();
  await page.getByRole("button", { name: "Send to" }).click();
  await page.getByRole("menuitem", { name: /hospital/ }).click();
  await expect(page.getByText("Sending to hospital")).toBeVisible();
  expect(body.StudyInstanceUID).toHaveLength(3);
});

test("a study is sent to a remote archive from the study list", async ({ page, pacs }) => {
  remotes(pacs);
  let body: any = null;
  pacs.on("POST", "/modalities/hospital/store", (route) => {
    body = route.request().postDataJSON();
    return { status: 202, json: { ID: "3", Path: "/jobs/3" } };
  });
  pacs.on("GET", "/ui/api/studies", (_, url) => ({ json: fixture(url.searchParams.get("summary") ? "studies-summary.json" : "studies.json") }));
  await page.goto("#/studies");
  await page.getByRole("row").filter({ hasText: "Three slices of LiTS volume 0" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Send to" }).hover();
  await page.getByRole("menuitem", { name: /hospital/ }).click();
  await expect(page.getByText("Sending to hospital")).toBeVisible();
  expect(body).toEqual({ StudyInstanceUID: [LITS], Asynchronous: true });
});

test("a send the server refuses says why", async ({ page, pacs }) => {
  remotes(pacs);
  pacs.on("POST", "/modalities/lab/store", () => ({ status: 409, json: fixture("remote-send-refused.json") }));
  await page.goto("#/studies");
  await page.getByRole("row").filter({ hasText: "Three slices of LiTS volume 0" }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Send to" }).hover();
  await page.getByRole("menuitem", { name: /lab/ }).click();
  await expect(page.getByText("Not sent to lab")).toBeVisible();
  await expect(page.getByText("lab is not an AE instances are sent to: list lab in PACS_DIMSE_MOVE_DESTINATIONS to send it studies")).toBeVisible();
});

test("an administrator pulls into a project, de-identified", async ({ page, pacs }) => {
  pacs.signedIn({ login: "admin", role: "admin", permissions: ["read", "write", "remote", "delete", "users"] });
  remotes(pacs);
  pacs.on("GET", "/projects", () => ({ json: ["liver"] }));
  let body: any = null;
  pacs.on("POST", "/modalities/hospital/move", (route) => {
    body = route.request().postDataJSON();
    return { status: 202, json: fixture("remote-move-started.json") };
  });
  await page.goto("#/remote?open=hospital");
  await page.getByRole("button", { name: "Search" }).click();
  await page.getByRole("row").filter({ hasText: "Three slices of LiTS volume 0" }).click();
  await choose(page, "Into", /project liver/);
  await page.getByRole("button", { name: "Bring in 1 study" }).click();
  await expect(page.getByText("Into project liver, de-identified.")).toBeVisible();
  expect(body).toEqual({ PatientID: "LITS-0", StudyInstanceUID: [LITS], Asynchronous: true, Project: "liver" });
});

test("studies of several patients are pulled one patient at a time", async ({ page, pacs }) => {
  remotes(pacs);
  const bodies: any[] = [];
  pacs.on("POST", "/modalities/hospital/move", (route) => {
    bodies.push(route.request().postDataJSON());
    return { status: 202, json: fixture("remote-move-started.json") };
  });
  await page.goto("#/remote?open=hospital");
  await page.getByRole("button", { name: "Search" }).click();
  await page.getByRole("checkbox", { name: "Tick every study shown" }).click();
  await page.getByRole("button", { name: "Bring in 3 studies" }).click();
  await expect(page.getByText("Bringing in 3 studies from hospital")).toBeVisible();
  expect(bodies.map((b) => b.PatientID).sort()).toEqual(["1CT1", "4MR1", "LITS-0"]);
  expect(bodies.every((b) => b.StudyInstanceUID.length === 1)).toBe(true);
});

test("an account limited to projects pulls into its own, never into the archive", async ({ page, pacs }) => {
  pacs.signedIn({ login: "liver-reader", role: "radiologist", permissions: ["read", "remote"], projects: ["liver", "lung"] });
  remotes(pacs);
  let body: any = null;
  pacs.on("POST", "/modalities/hospital/move", (route) => {
    body = route.request().postDataJSON();
    return { status: 202, json: fixture("remote-move-started.json") };
  });
  await page.goto("#/remote?open=hospital");
  await page.getByRole("button", { name: "Search" }).click();
  await page.getByRole("row").filter({ hasText: "Three slices of LiTS volume 0" }).click();
  // its projects only: the archive itself is not offered, and GET /projects is never asked
  await page.getByRole("combobox", { name: "Into" }).click();
  await expect(page.getByRole("option")).toHaveText(["project liver (de-identified)", "project lung (de-identified)"]);
  await page.getByRole("option", { name: /lung/ }).click();
  await page.getByRole("button", { name: "Bring in 1 study" }).click();
  await expect(page.getByText("Into project lung, de-identified.")).toBeVisible();
  expect(body.Project).toBe("lung");
  expect(pacs.asked.filter((a) => a.startsWith("GET /projects"))).toEqual([]);
});

test("a search stays with its archive: another one chosen is not searched", async ({ page, pacs }) => {
  remotes(pacs);
  await page.goto("#/remote?open=hospital");
  await page.getByLabel("Patient name").fill("smith");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByRole("table", { name: "Studies of hospital" })).toBeVisible();
  await choose(page, "Archive", "lab");
  await expect(page.getByText("Ask lab for a patient")).toBeVisible();
  // nor is the name typed for the other kept in the form
  await expect(page.getByLabel("Patient name")).toHaveValue("");
  await page.waitForTimeout(500);
  expect(pacs.asked.filter((a) => a.startsWith("GET /modalities/lab/studies"))).toEqual([]);
});

test("each warning of the archive is shown on its own", async ({ page, pacs }) => {
  remotes(pacs);
  pacs.on("GET", "/modalities/hospital/studies", () => ({
    json: fixture("remote-studies.json"),
    headers: { Warning: '299 pacs-rs "more studies match than the limit of 200", 299 pacs-rs "the archive did not match on every key"' },
  }));
  await page.goto("#/remote?open=hospital");
  await page.getByRole("button", { name: "Search" }).click();
  await expect(page.getByRole("status").filter({ hasText: "limit" })).toHaveText("more studies match than the limit of 200");
  await expect(page.getByRole("status").filter({ hasText: "every key" })).toHaveText("the archive did not match on every key");
});

test("an archive that does not exist is said so", async ({ page, pacs }) => {
  remotes(pacs);
  await page.goto("#/remote?open=typo");
  await expect(page.getByRole("status")).toContainText("No archive is called typo: hospital is shown.");
});

test("a role without remote archives has no Transfers page in the rail", async ({ page, pacs }) => {
  pacs.signedIn({ login: "reader", role: "reader", permissions: ["read"] });
  await page.goto("#/studies");
  const rail = page.getByRole("navigation", { name: "Main" });
  await expect(rail.getByRole("link", { name: "Studies", exact: true })).toBeVisible();
  await expect(rail.getByRole("link", { name: "Transfers", exact: true })).toHaveCount(0);
});
