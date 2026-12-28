import { readFileSync } from "node:fs";
import path from "node:path";
import dicomParser from "dicom-parser";
import { losslessJpeg } from "./lossless-jpeg";
import { test, expect, fixture, type PacsType } from "./pacs";

// A series' preview when the server cannot decode how its images are stored. It then has
// nothing to transcode, and answers 406 to a request for plain pixels.
const STUDY = "478cde9c-3f36815e-7253a722-f52d98c8-d15779eb";
const PLAIN = "1.2.840.10008.1.2.1";
const file = (dir: string, name: string) => path.join(import.meta.dirname, dir, name);
const SHARED = "../../crates/pacs-core/tests/data/pydicom";
const HERE = "data/pydicom";

type Stored = { syntax: string; metadata: Record<string, { Value: unknown[] }>; frame: (n: number) => Buffer };

/** A file as a server has it: its metadata, its transfer syntax, its frames. */
function read(name: string): Stored {
  const bytes = readFileSync(name);
  const data = dicomParser.parseDicom(bytes);
  const number = (tag: string) => data.uint16(tag);
  const text = (tag: string) => data.string(tag)?.split("\\")[0];
  const values: Record<string, unknown> = {
    "00280002": number("x00280002"), "00280004": text("x00280004"), "00280006": number("x00280006"), "00280008": text("x00280008"),
    "00280010": number("x00280010"), "00280011": number("x00280011"), "00280100": number("x00280100"), "00280101": number("x00280101"),
    "00280103": number("x00280103"), "00281050": text("x00281050"), "00281051": text("x00281051"), "00281052": text("x00281052"), "00281053": text("x00281053"),
  };
  const pixels = data.elements.x7fe00010;
  return {
    syntax: data.string("x00020010")!,
    metadata: Object.fromEntries(Object.entries(values).filter(([, v]) => v !== undefined).map(([tag, v]) => [tag, { Value: [v] }])),
    frame: (n) =>
      Buffer.from(
        pixels.fragments
          ? dicomParser.readEncapsulatedPixelDataFromFragments(data, pixels, n - 1)
          : bytes.subarray(pixels.dataOffset, pixels.dataOffset + pixels.length),
      ),
  };
}

/** The study's series is of images stored as `stored` is; what is asked of its frames. */
function serve(pacs: PacsType, stored: Stored) {
  const asked: { frame: number; accept: string }[] = [];
  pacs.on("GET", `/studies/${STUDY}`, () => ({ json: fixture("studies.json").Studies.find((s: any) => s.ID === STUDY) }));
  pacs.on("GET", /^\/instances\/[\w-]+$/, () => ({
    json: { MainDicomTags: { SOPInstanceUID: "1.2.3", NumberOfFrames: String(stored.metadata["00280008"]?.Value[0] ?? 1) } },
  }));
  pacs.on("GET", /^\/dicom-web\/.*\/instances\/[\d.]+\/metadata$/, () => ({ json: [stored.metadata] }));
  pacs.on("GET", /^\/dicom-web\/.*\/instances$/, () => ({ json: [{ "00083002": { Value: [stored.syntax] } }] }));
  pacs.on("GET", /^\/dicom-web\/.*\/frames\/\d+$/, (route, url) => {
    const accept = route.request().headers().accept;
    const frame = Number(url.pathname.split("/").at(-1));
    asked.push({ frame, accept });
    if (accept.includes(PLAIN) && stored.syntax !== PLAIN) return { status: 406, body: `frames are stored in ${stored.syntax}` };
    const type = stored.syntax === PLAIN ? "application/octet-stream" : "image/x";
    return {
      headers: { "content-type": `multipart/related; type="${type}"; boundary=part` },
      body: Buffer.concat([
        Buffer.from(`--part\r\nContent-Type: ${type}; transfer-syntax=${stored.syntax}\r\n\r\n`),
        stored.frame(frame),
        Buffer.from("\r\n--part--"),
      ]),
    };
  });
  return asked;
}

type Page = import("@playwright/test").Page;
/** The preview of the study's one image series, once it is drawn: its RGBA. */
async function preview(page: Page): Promise<number[]> {
  // a new page each time: a series' preview is read once per page
  await page.goto("about:blank");
  await page.goto(`#/studies?open=${STUDY}`);
  const canvas = page.locator("canvas.opacity-100").first();
  await expect(canvas).toBeVisible({ timeout: 10_000 });
  return canvas.evaluate((c: HTMLCanvasElement) => [...c.getContext("2d")!.getImageData(0, 0, c.width, c.height).data]);
}
const grey = (rgba: number[]) => rgba.every((v, i) => i % 4 === 3 || v === rgba[i - (i % 4)]);
const levels = (rgba: number[]) => new Set(rgba.filter((_, i) => i % 4 === 0)).size;

test("a CT in JPEG Lossless has the preview its plain pixels have", async ({ page, pacs }) => {
  const ct = read(file(SHARED, "CT_small.dcm"));
  serve(pacs, ct);
  const plain = await preview(page);
  expect(levels(plain)).toBeGreaterThan(50);

  const raw = ct.frame(1);
  const [columns, rows] = [128, 128];
  const samples = new Uint16Array(columns * rows).map((_, i) => raw.readUInt16LE(i * 2));
  const asked = serve(pacs, { ...ct, syntax: "1.2.840.10008.1.2.4.70", frame: () => losslessJpeg(samples, columns, rows) });
  expect(await preview(page)).toEqual(plain);
  // plain first, which the server gives of all it can decode; then as stored
  expect(asked.map((a) => a.accept.includes(PLAIN))).toEqual([true, false]);
});

test("an MR in JPEG 2000 and in RLE has the preview its plain pixels have", async ({ page, pacs }) => {
  serve(pacs, read(file(SHARED, "MR_small.dcm")));
  const plain = await preview(page);
  expect(levels(plain)).toBeGreaterThan(50);
  for (const name of ["MR_small_jp2klossless.dcm", "MR_small_RLE.dcm"]) {
    serve(pacs, read(file(HERE, name)));
    expect(await preview(page), name).toEqual(plain);
  }
});

test("a 12-bit JPEG has a preview", async ({ page, pacs }) => {
  serve(pacs, read(file(SHARED, "JPEG-lossy.dcm")));
  const image = await preview(page);
  expect(levels(image)).toBeGreaterThan(20);
  expect(grey(image)).toBe(true);
});

test("an ultrasound in color JPEG has its middle frame, in color", async ({ page, pacs }) => {
  const asked = serve(pacs, read(file(HERE, "examples_ybr_color.dcm")));
  const image = await preview(page);
  expect(asked.map((a) => a.frame)).toEqual([15, 15]);
  expect(levels(image)).toBeGreaterThan(50);
  expect(grey(image)).toBe(false);
});

test("an image that cannot be read has no preview, and holds back none after it", async ({ page, pacs }) => {
  const ct = read(file(SHARED, "CT_small.dcm"));
  const none = page.getByText("No preview").first();
  // cut short, in a transfer syntax nobody decodes, and refused both times
  serve(pacs, { ...ct, syntax: "1.2.840.10008.1.2.4.70", frame: () => Buffer.from([0xff, 0xd8, 0xff]) });
  await page.goto(`#/studies?open=${STUDY}`);
  await expect(none).toBeVisible();
  serve(pacs, { ...ct, syntax: "1.2.3.4" });
  await page.goto("about:blank");
  await page.goto(`#/studies?open=${STUDY}`);
  await expect(none).toBeVisible();
  let refused = 0;
  pacs.on("GET", /^\/dicom-web\/.*\/frames\/\d+$/, () => (refused++, { status: 406, body: "no" }));
  await page.goto("about:blank");
  await page.goto(`#/studies?open=${STUDY}`);
  await expect(none).toBeVisible();
  expect(refused).toBe(2);
});

test("the decoder failing to load is no preview, not a wait without end", async ({ page, pacs }) => {
  const ct = read(file(SHARED, "CT_small.dcm"));
  serve(pacs, { ...ct, syntax: "1.2.840.10008.1.2.4.70" });
  await page.route(/decodeImageFrameWorker/, (route) => route.fulfill({ status: 404, body: "gone" }));
  await page.goto(`#/studies?open=${STUDY}`);
  await expect(page.getByText("No preview").first()).toBeVisible();
});
