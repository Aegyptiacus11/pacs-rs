// Browser tests (tests/*.spec.ts): the built interface (dist/) in Chromium, every request
// answered by tests/pacs.ts, so no pacs-server is needed. `npm test` builds first.
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "tests",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: "http://pacs.test/ui/", trace: "retain-on-failure" },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        // the full Chromium, headless: the headless shell ignores the secure-origin flag below and
        // has no service workers on pacs.test
        channel: "chromium",
        viewport: { width: 1440, height: 900 },
        // WebGL in software, so the viewer draws the same on any machine, CI's included
        // pacs.test as a secure origin, as an HTTPS deployment is: the service worker that signs
        // video requests registers only on one (video.spec.ts)
        launchOptions: { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--unsafely-treat-insecure-origin-as-secure=http://pacs.test"] },
      },
    },
  ],
});
