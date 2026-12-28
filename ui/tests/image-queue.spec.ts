// The viewer's image queue on its own, without a browser.
import { test, expect } from "@playwright/test";
import { AGAIN, AT_ONCE, FOR_THE_SCREEN, ImageQueue, outward, statusOf, waitFor } from "../src/viewer/image-queue";

const ahead = { requestType: "prefetch" };
const shown = { requestType: "interaction" };
const ids = (n: number) => Array.from({ length: n }, (_, i) => `image ${i}`);
const settle = () => new Promise((done) => setTimeout(done, 0));

/** What the loader rejects with: its XMLHttpRequest. */
const answered = (status: number, retryAfter: string | null = "1") => ({
  status,
  getResponseHeader: (name: string) => (name === "Retry-After" ? retryAfter : null),
});

/** A loader whose images come when the test says. */
function byHand() {
  const asked: string[] = [];
  const come = new Map<string, (error?: unknown) => void>();
  const load = (imageId: string) => {
    asked.push(imageId);
    return { promise: new Promise<string>((ok, no) => come.set(imageId, (error) => (error === undefined ? ok(imageId) : no(error)))) };
  };
  return { asked, come, load };
}

test("a place is held until the image has come, and some are kept for the screen", async () => {
  const { asked, come, load } = byHand();
  const through = new ImageQueue().through(load);
  const all = ids(500).map((id) => through(id, ahead).promise);
  await settle();
  expect(asked).toHaveLength(AT_ONCE - FOR_THE_SCREEN);
  // the reader goes to images not asked for yet: they do not wait for the others
  for (const id of ["a", "b", "c", "d", "e"]) void through(id, shown).promise;
  await settle();
  expect(asked.slice(-4)).toEqual(["a", "b", "c", "d"]);
  expect(asked).toHaveLength(AT_ONCE);
  come.get("image 0")!();
  await expect(all[0]).resolves.toBe("image 0");
  await settle();
  expect(asked.at(-1)).toBe("e");
});

test("a load with no purpose given is taken as an image on screen", async () => {
  const { asked, load } = byHand();
  const through = new ImageQueue(2, 1).through(load);
  void through("ahead 1", ahead).promise;
  void through("ahead 2", ahead).promise;
  void through("on screen").promise;
  await settle();
  expect(asked).toEqual(["ahead 1", "on screen"]);
});

test("where the reader goes loads next, even when it was waiting its turn", async () => {
  const { asked, come, load } = byHand();
  const queue = new ImageQueue(3, 1);
  const through = queue.through(load);
  for (const id of ids(10)) void through(id, ahead).promise;
  await settle();
  expect(asked).toEqual(["image 0", "image 1"]);
  // an unknown one, one already loading: passed over
  queue.next(["image 7", "image 8", "elsewhere", "image 0", "image 6"]);
  await settle();
  // the place kept for the screen
  expect(asked).toEqual(["image 0", "image 1", "image 7"]);
  for (const id of ["image 0", "image 1", "image 7"]) come.get(id)!();
  await settle();
  expect(asked.slice(3)).toEqual(["image 8", "image 6"]);
  // then the others as they were
  come.get("image 8")!();
  await settle();
  expect(asked.at(-1)).toBe("image 2");
});

test("every image comes from a server that serves fewer at once than are asked for", async () => {
  let serving = 0, refusals = 0;
  const load = (imageId: string) => ({
    promise: (async () => {
      if (serving >= 10) {
        refusals++;
        throw answered(429);
      }
      serving++;
      await settle();
      serving--;
      return imageId;
    })(),
  });
  // a hundred times faster than the real waits, still much longer than an image takes
  const through = new ImageQueue(AT_ONCE, FOR_THE_SCREEN, (ms) => new Promise((done) => setTimeout(done, ms / 100))).through(load);
  await expect(Promise.all(ids(300).map((id) => through(id, ahead).promise))).resolves.toEqual(ids(300));
  expect(refusals).toBeGreaterThan(0);
});

test("a server busy for good is given up on, and its places come back", async () => {
  const waits: number[] = [];
  let asked = 0;
  const queue = new ImageQueue(1, 0, async (ms) => void waits.push(ms));
  const busy = queue.through(() => {
    asked++;
    return { promise: Promise.reject(answered(503)) };
  });
  await expect(busy("image", shown).promise).rejects.toMatchObject({ status: 503 });
  expect(asked).toBe(AGAIN + 1);
  expect(waits).toEqual([1, 2, 3, 4, 5, 6, 7, 8].map((s) => s * 1000));
  await expect(queue.through(() => ({ promise: Promise.resolve("next") }))("next", shown).promise).resolves.toBe("next");
});

test("any other failure is not asked again, a loader that throws included", async () => {
  const queue = new ImageQueue(1, 0, () => Promise.reject(new Error("waited")));
  for (const error of [answered(404), answered(500), answered(0), new Error("not decoded")]) {
    let asked = 0;
    const load = queue.through(() => {
      asked++;
      return { promise: Promise.reject(error) };
    });
    await expect(load("image", shown).promise).rejects.toBe(error);
    expect(asked).toBe(1);
  }
  const throws = queue.through(() => {
    throw new Error("no such image");
  });
  await expect(throws("image", shown).promise).rejects.toThrow("no such image");
  await expect(queue.through(() => ({ promise: Promise.resolve(1) }))("next", shown).promise).resolves.toBe(1);
});

test("the wait is what the server says, longer each time, within bounds", () => {
  expect(waitFor(answered(429, "2"), 1)).toBe(2000);
  expect(waitFor(answered(429, "2"), 3)).toBe(6000);
  expect(waitFor(answered(429, "600"), 1)).toBe(10_000);
  expect(waitFor(answered(429, "0"), 1)).toBe(100);
  // none, or not in seconds
  for (const said of [null, "", "soon", "-1", "Wed, 21 Oct 2026 07:28:00 GMT"]) expect(waitFor(answered(503, said), 1)).toBe(1000);
  expect(waitFor({ status: 503 }, 1)).toBe(1000);
});

test("a failure's status, when it is the request's", () => {
  expect(statusOf(answered(429))).toBe(429);
  expect(statusOf(answered(0))).toBe(0);
  for (const error of [new Error("no"), undefined, null, "no", { status: "429" }]) expect(statusOf(error)).toBeUndefined();
});

test("outward from an image, to both ends", () => {
  expect(outward(6, 2)).toEqual([2, 3, 1, 4, 0, 5]);
  expect(outward(3, 0)).toEqual([0, 1, 2]);
  expect(outward(1, 0)).toEqual([0]);
  expect(outward(0, 0)).toEqual([]);
});

test("bounds that make no sense are refused", () => {
  for (const [atOnce, screen] of [[0, 0], [4, 4], [2.5, 1], [4, -1]]) expect(() => new ImageQueue(atOnce, screen)).toThrow(RangeError);
});
