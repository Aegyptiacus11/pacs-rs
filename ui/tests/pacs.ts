// A pacs-server stand-in for the browser tests. Every request of the page goes to
// http://pacs.test and is answered here: /ui/ from the built interface (dist/), the REST API
// from the answers a test gives, by default the ones recorded in fixtures/ (record.mjs).
// A request nobody answers fails the test, so a page that starts asking for something new
// is noticed.
import { readFileSync, readdirSync, existsSync } from "node:fs";
import path from "node:path";
import { test as base, expect, type Page, type Route } from "@playwright/test";

export const ORIGIN = "http://pacs.test";
const DIST = path.resolve(import.meta.dirname, "../dist");
const FIXTURES = path.resolve(import.meta.dirname, "fixtures");

export function fixture(name: string): any {
  return JSON.parse(readFileSync(path.join(FIXTURES, name), "utf8"));
}

/** Every instance the recordings hold, by ID: from the series' instance lists recorded in
 * fixtures/ and in the viewer recordings, as `/instances/{id}` answers each. */
const INSTANCES: Map<string, unknown> = (() => {
  const found = new Map<string, unknown>();
  const add = (list: any[]) => list.forEach((i) => found.set(i.ID, i));
  for (const name of readdirSync(FIXTURES)) {
    if (/^series-[\w-]+-instances\.json$/.test(name)) add(fixture(name));
    if (name.endsWith(".har")) {
      for (const entry of fixture(name).log.entries) {
        if (/\/series\/[\w-]+\/instances$/.test(entry.request.url) && entry.response.status === 200) {
          add(JSON.parse(entry.response.content.text));
        }
      }
    }
  }
  return found;
})();

const TYPES: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".wasm": "application/wasm",
  ".json": "application/json",
  ".woff2": "font/woff2",
};

type Answer = { status?: number; json?: unknown; body?: string | Buffer; headers?: Record<string, string> };
type Handler = (route: Route, url: URL) => Answer | Promise<Answer>;

export class Pacs {
  private handlers: { method: string; path: string | RegExp; handler: Handler }[] = [];
  /** Requests nobody answered: the test fails if any is left. */
  readonly unanswered: string[] = [];
  /** Every API request answered, as `METHOD /path?query`. */
  readonly asked: string[] = [];

  constructor() {
    this.on("GET", "/ui/config.json", () => ({ json: fixture("config.json") }));
    this.on("GET", "/healthz", () => ({ body: "ok" }));
    this.on("GET", "/ui/api/studies", (_, url) =>
      ({ json: url.searchParams.get("summary") === "true" ? fixture("studies-summary.json") : fixture("studies.json") }));
    this.on("GET", "/ui/api/studies/facets", () => ({ json: fixture("studies-facets.json") }));
    this.on("GET", "/ui/api/statistics", () => ({ json: fixture("statistics.json") }));
    // nothing brought in or sent, and none of another archive's studies here
    this.on("GET", "/ui/api/jobs", () => ({ json: { Total: 0, Running: 0, Jobs: [] } }));
    this.on("GET", "/ui/api/studies/known", () => ({ json: [] }));
    this.on("GET", "/ui/api/connection", () => ({ json: fixture("remote-connection.json") }));
    this.on("GET", "/ui/api/patients", () => ({ json: fixture("patients.json") }));
    this.on("GET", "/ui/api/patients/facets", () => ({ json: fixture("patients-facets.json") }));
    this.on("GET", "/ui/api/server", () => ({ json: fixture("server.json") }));
    // the window presets a new server starts with (crates/pacs-index/migrations), none of one's own
    this.on("GET", "/ui/api/window-presets", () => ({
      json: {
        defaults: [
          { id: "default-soft-tissue", label: "Soft tissue", modality: "CT", width: 400, center: 40 },
          { id: "default-liver", label: "Liver", modality: "CT", width: 160, center: 60 },
          { id: "default-lung", label: "Lung", modality: "CT", width: 1500, center: -600 },
          { id: "default-bone", label: "Bone", modality: "CT", width: 1800, center: 400 },
          { id: "default-brain", label: "Brain", modality: "CT", width: 80, center: 40 },
        ],
        mine: [],
      },
    }));
    // the remote archives, which a study's Send to asks for when its menu opens
    this.on("GET", "/modalities", () => ({ json: fixture("remote-modalities.json") }));
    // the search for a series' instances the viewer makes for their transfer syntaxes, which
    // the recordings predate: no answer is no video
    this.on("GET", /^\/dicom-web\/studies\/[\d.]+\/series\/[\d.]+\/instances$/, () => ({ json: [] }));
    // a series' middle instance, which its thumbnail reads; one not recorded stays unanswered
    this.on("GET", /^\/instances\/[\w-]+$/, (_, url) => {
      const instance = INSTANCES.get(url.pathname.split("/")[2]);
      if (instance) return { json: instance };
      this.unanswered.push(`GET ${url.pathname}`);
      return { status: 599, body: "no answer in the test" };
    });
    this.on("GET", /^\/studies\/[\w-]+\/(series|statistics)$/, (_, url) => {
      const [, , id, what] = url.pathname.split("/");
      return { json: fixture(`study-${id}-${what}.json`) };
    });
  }

  /** The login on, and this user signed in (a session restored from its refresh cookie). */
  signedIn(user: { login: string; role: string; permissions: string[]; projects?: string[] | null }) {
    // a token whose payload says it runs for an hour
    const payload = Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString("base64url");
    this.on("GET", "/ui/config.json", () => ({ json: { ...fixture("config.json"), auth: true } }));
    this.on("POST", "/auth/refresh", () => ({ json: { access_token: `e30.${payload}.sig`, token_type: "Bearer" } }));
    this.on("GET", "/auth/me", () => ({ json: { ...fixture("me-admin.json"), ...user } }));
    this.on("GET", "/roles", () => ({ json: fixture("roles.json") }));
    return this;
  }

  /** Answers `method path` this way from now on; the latest one given wins. */
  on(method: string, path: string | RegExp, handler: Handler) {
    this.handlers.unshift({ method, path, handler });
    return this;
  }

  async attach(page: Page) {
    await page.route(`${ORIGIN}/**`, async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      const file = this.file(url.pathname);
      if (request.method() === "GET" && file) {
        return route.fulfill({ path: file, contentType: TYPES[path.extname(file)] ?? "application/octet-stream" });
      }
      const match = this.handlers.find(
        (h) => h.method === request.method() && (typeof h.path === "string" ? h.path === url.pathname : h.path.test(url.pathname)),
      );
      if (!match) {
        this.unanswered.push(`${request.method()} ${url.pathname}${url.search}`);
        return route.fulfill({ status: 599, body: "no answer in the test" });
      }
      this.asked.push(`${request.method()} ${url.pathname}${url.search}`);
      const answer = await match.handler(route, url);
      return route.fulfill({
        status: answer.status ?? 200,
        headers: answer.headers,
        contentType: answer.json !== undefined ? "application/json" : (answer.headers?.["content-type"] ?? "text/plain"),
        body: answer.json !== undefined ? JSON.stringify(answer.json) : (answer.body ?? ""),
      });
    });
  }

  /** The built interface's file for a path under /ui/, if there is one. */
  private file(pathname: string) {
    if (!pathname.startsWith("/ui/")) return null;
    const rel = pathname.slice("/ui/".length) || "index.html";
    if (rel === "config.json") return null;
    const full = path.join(DIST, rel);
    return full.startsWith(DIST) && existsSync(full) ? full : null;
  }
}

export const test = base.extend<{ pacs: Pacs }>({
  pacs: async ({ page }, use) => {
    if (!existsSync(path.join(DIST, "index.html"))) throw new Error("dist/ is missing: run `npm run build` first");
    const pacs = new Pacs();
    await pacs.attach(page);
    await use(pacs);
    expect(pacs.unanswered, "requests no test answered").toEqual([]);
  },
});

/** How long the first image of a viewer may take: decoded and drawn through software WebGL,
 * with the other tests' viewers doing the same on the machine's cores. */
export const FIRST_IMAGE = { timeout: 20_000 };

export { expect };
export type { Pacs as PacsType };
