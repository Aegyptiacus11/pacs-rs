import { readFileSync } from "node:fs";
import path from "node:path";
import { test, expect, fixture, FIRST_IMAGE } from "./pacs";

// A real video and a real ECG (OHIF's test data), as a pacs-server answered for them:
// the horse's eye filmed by an ESCAPE CX-PRIME (H.264 in an MP4, 3360 frames), and an
// anonymous 12-lead ECG. The video's bytes are the file `scripts/fetch-video-sample.sh`
// fetches, named by PACS_TEST_VIDEO; the tests that play it run when it is set.
const VIDEO_STUDY = "13f298d5-b4bbbc79-bf34874a-d0123940-e39a8ef7";
const ECG_STUDY = "5ec98015-bb500ac9-c50dabf8-17ab2f1a-9c1a2035";
const RENDERED = /^\/dicom-web\/studies\/[\d.]+\/series\/[\d.]+\/instances\/[\d.]+\/rendered$/;

/** The MP4 the file's one fragment holds: after the empty offset table, an item of its length. */
function stream(): Buffer | null {
  const path = process.env.PACS_TEST_VIDEO;
  if (!path) return null;
  const file = readFileSync(path);
  const start = file.indexOf("ftyp") - 4;
  const len = file.readUInt32LE(start - 4);
  return file.subarray(start, start + len);
}

test.beforeEach(({ pacs }) => {
  for (const id of [VIDEO_STUDY, ECG_STUDY]) {
    pacs.on("GET", `/studies/${id}`, () => ({ json: fixture(`study-${id}.json`) }));
    const study = fixture(`study-${id}.json`);
    pacs.on("GET", `/patients/${study.ParentPatient}/studies`, () => ({ json: [study] }));
  }
  pacs.on("GET", /^\/series\/[\w-]+\/instances$/, (_, url) => ({ json: fixture(`series-${url.pathname.split("/")[2]}-instances.json`) }));
  pacs.on("GET", "/ui/api/protocols", () => ({ json: [] }));
  pacs.on("GET", /^\/ui\/api\/annotations\//, () => ({ json: {} }));
  pacs.on("GET", /^\/dicom-web\/studies\/[\d.]+\/series\/[\d.]+\/metadata$/, () => ({ json: fixture("video-metadata.json") }));
  pacs.on("GET", /^\/dicom-web\/studies\/[\d.]+\/series\/[\d.]+\/instances\/[\d.]+\/metadata$/, () => ({ json: fixture("video-metadata.json") }));
  // the search the viewer and the thumbnail make, with Available Transfer Syntax UID
  pacs.on("GET", /^\/dicom-web\/studies\/[\d.]+\/series\/[\d.]+\/instances$/, () => ({ json: fixture("video-instances.json") }));
  // the study's key images: none
  pacs.on("GET", /^\/dicom-web\/studies\/[\d.]+\/instances$/, () => ({ json: [] }));
});

test("a video is told by its transfer syntax, shown as one, and no frame of it is asked for", async ({ page, pacs }) => {
  const body = stream();
  test.skip(!body, "PACS_TEST_VIDEO not set (scripts/fetch-video-sample.sh)");
  const asked: { accept?: string }[] = [];
  pacs.on("GET", RENDERED, (route) => {
    asked.push({ accept: route.request().headers()["accept"] });
    return { status: 200, headers: { "content-type": "video/mp4", "accept-ranges": "bytes" }, body: body! };
  });
  await page.goto(`#/view/${VIDEO_STUDY}`);
  const cell = page.locator('.cell[data-kind="video"]');
  // the viewer and the series load as slowly as the first image of other series do
  await expect(cell).toBeVisible(FIRST_IMAGE);
  await expect(cell.locator(".ov-tl")).toContainText("1920 × 1080  ·  video");
  // the series list shows an icon, not a frame: a video's frames are a stream
  await expect(page.getByTitle("A video")).toBeVisible();
  await expect.poll(() => asked.length).toBeGreaterThan(0);

  // a browser that decodes H.264 plays it with the bar under it; one that does not says so
  const plays = await page.evaluate(() => document.createElement("video").canPlayType('video/mp4; codecs="avc1.640029"') !== "");
  if (plays) {
    await expect(cell.locator(".video-frame")).toHaveText("frame 1 / 3360");
    await page.keyboard.press("ArrowRight");
    await expect(cell.locator(".video-frame")).toHaveText("frame 2 / 3360");
  } else {
    await expect(cell.locator(".ov-note")).toContainText("This browser cannot play this video's coding");
  }
  expect(pacs.asked.some((a) => a.includes("/frames/"))).toBe(false);
});

test("a video the server does not render says why", async ({ page, pacs }) => {
  // as pacs-rs answers for H.264 in an MPEG-2 transport stream
  pacs.on("GET", RENDERED, () => ({ status: 406, json: { error: "the video is stored as H264 in TransportStream" } }));
  await page.goto(`#/view/${VIDEO_STUDY}`);
  await expect(page.locator('.cell[data-kind="video"] .ov-note')).toContainText("stored in a form the server does not send as a video", FIRST_IMAGE);
});

test("a study of a waveform alone says so, and lists it with its file", async ({ page }) => {
  await page.goto(`#/view/${ECG_STUDY}`);
  await expect(page.locator(".ov-note").first()).toHaveText("Nothing in this study is shown in the viewer: the series list says what each series is");
  await expect(page.getByText("A waveform (ECG), not shown here.")).toBeVisible();
  const download = page.getByRole("link", { name: "Download the file" });
  const instance = fixture(`series-${fixture(`study-${ECG_STUDY}-series.json`)[0].ID}-instances.json`)[0].ID;
  await expect(download).toHaveAttribute("href", `http://pacs.test/instances/${instance}/file`);
});

test("with a login, the video's requests carry the token, added by the page's service worker", async ({ page, pacs }) => {
  const body = stream();
  test.skip(!body, "PACS_TEST_VIDEO not set (scripts/fetch-video-sample.sh)");
  pacs.signedIn({ login: "admin", role: "admin", permissions: ["read", "write", "users"] });
  const authorizations: (string | undefined)[] = [];
  // the worker's script, and the worker's requests, are the browser context's, not the page's
  await page.context().route("http://pacs.test/ui/media-auth.js?*", (route) =>
    route.fulfill({ path: path.join(import.meta.dirname, "../dist/media-auth.js"), contentType: "text/javascript" }),
  );
  await page.context().route(/\/rendered$/, (route) => {
    authorizations.push(route.request().headers()["authorization"]);
    return route.fulfill({ status: 200, headers: { "content-type": "video/mp4", "accept-ranges": "bytes" }, body: body! });
  });
  await page.goto(`#/view/${VIDEO_STUDY}`);
  await expect(page.locator('.cell[data-kind="video"]')).toBeVisible(FIRST_IMAGE);
  await expect.poll(() => authorizations.length, FIRST_IMAGE).toBeGreaterThan(0);
  expect(authorizations.every((a) => a?.startsWith("Bearer e30."))).toBe(true);
  expect(await page.evaluate(() => navigator.serviceWorker.controller?.scriptURL)).toContain("media-auth.js?web=%2Fdicom-web%2F");
});

test("the Cine module decides how frames are played (PS3.3 C.7.6.5)", async () => {
  const { playback, clock } = await import("../src/viewer/cine.ts");
  const ds = (v: unknown) => ({ Value: [v] });
  // the recorded video: Frame Time 16.17 ms and Cine Rate 60; no recommended rate
  const video = fixture("video-metadata.json")[0];
  expect(playback(video, 3360)).toMatchObject({ fps: 1000 / 16.17, source: "frame time", start: 1, stop: 3360, sweep: false });
  // the rate recommended for display comes first, then the real times, then the acquisition rate
  expect(playback({ "00082144": ds(25), "00181063": ds(10), "00180040": ds(60) }, 10).fps).toBe(25);
  expect(playback({ "00180040": ds(30) }, 10)).toMatchObject({ fps: 30, source: "cine rate" });
  expect(playback({}, 10)).toMatchObject({ fps: 15, source: "default" });
  // a Frame Time Vector of one value a frame, the first 0
  const vector = playback({ "00181065": { Value: [0, 40, 40, 40] } }, 4);
  expect(vector).toMatchObject({ fps: 25, frameTimeVector: [0, 40, 40, 40], source: "frame time vector" });
  expect(playback({ "00181065": { Value: [0, 40] } }, 4).frameTimeVector).toBeNull();
  // Start and Stop Trim, Preferred Playback Sequencing 1 (sweeping)
  expect(playback({ "00082142": ds(3), "00082143": ds(8), "00181244": ds(1) }, 10)).toMatchObject({ start: 3, stop: 8, sweep: true });
  // trims outside the frames, or the wrong way round, are not taken
  expect(playback({ "00082142": ds(0), "00082143": ds(99) }, 10)).toMatchObject({ start: 1, stop: 10 });
  expect(playback({ "00082142": ds(8), "00082143": ds(3) }, 10)).toMatchObject({ start: 1, stop: 10 });
  expect(clock(83.25)).toBe("1:23.3");
  expect(clock(Number.NaN)).toBe("0:00.0");
});

