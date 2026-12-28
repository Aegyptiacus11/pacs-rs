// The viewer's image requests, a few at a time, those the server refuses asked for again.
//
// Cornerstone hands every image of a series to the loader at once, and the loader's own pool
// gives a request's place back as soon as it is sent, not when its image has come: a CT of 500
// slices was 500 requests. A server bounds how many it serves at once for one address
// (docs/running.md, limits on requests), and an address may be a proxy's, shared by everyone
// behind it: past the bound it answers 429, past its own 503, both with Retry-After. The loader
// never asks again, and those slices stayed blank.
//
// Here a load keeps its place until its image is decoded, or has failed for good.

/** What an image loader gives back for an image (Cornerstone's IImageLoadObject). */
export type Loading<T> = { promise: Promise<T>; cancelFn?: () => void };
export type Loader<T> = (imageId: string, options?: any) => Loading<T>;

/** At once, for one viewer: under half of the 64 a server allows one address by default. */
export const AT_ONCE = 24;
/** Of those, kept for the images on screen: what is loaded ahead never takes them all. */
export const FOR_THE_SCREEN = 4;
/** How many times a refused image is asked for again: over half a minute in all. */
export const AGAIN = 8;

const FIRST_WAIT = 1_000;
const LONGEST_WAIT = 10_000;

/** The HTTP status a load failed with: the loader rejects with its XMLHttpRequest. 0 when no
 * answer came, undefined when the failure is not the request's (an image not decoded). */
export function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null | undefined)?.status;
  return typeof status === "number" ? status : undefined;
}

/** The wait before asking again the `nth` time: what Retry-After says (in seconds, as the
 * server writes it), longer each time. */
export function waitFor(error: unknown, nth: number): number {
  const said = (error as { getResponseHeader?: (name: string) => string | null }).getResponseHeader?.("Retry-After")?.trim();
  const seconds = said ? Number(said) : NaN;
  const wait = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : FIRST_WAIT;
  return Math.min(Math.max(wait, 100) * nth, LONGEST_WAIT);
}

/** The indices 0 to `count` - 1, from `at` outward: at, at + 1, at - 1, at + 2… */
export function outward(count: number, at: number): number[] {
  const all = Array.from({ length: count }, (_, i) => i);
  return all.sort((a, b) => Math.abs(a - at) - Math.abs(b - at) || b - a);
}

type Waiting = { imageId: string; onScreen: boolean; start: () => void };

export class ImageQueue {
  private waiting: Waiting[] = [];
  private loading = 0;

  constructor(
    private atOnce = AT_ONCE,
    private forTheScreen = FOR_THE_SCREEN,
    private sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms)),
  ) {
    if (!(Number.isInteger(atOnce) && Number.isInteger(forTheScreen) && forTheScreen >= 0 && forTheScreen < atOnce))
      throw new RangeError(`image queue: ${atOnce} at once, ${forTheScreen} of them for the screen`);
  }

  /** `load`, through the queue. */
  through<T>(load: Loader<T>): Loader<T> {
    return (imageId, options) => ({ promise: this.run(load, imageId, options) });
  }

  /** These next, in this order, the first as an image on screen: where the reader is now. The
   * ones not waiting are passed over. */
  next(imageIds: string[]) {
    if (!this.waiting.length) return;
    const place = new Map(imageIds.map((id, i) => [id, i]));
    for (const w of this.waiting) if (w.imageId === imageIds[0]) w.onScreen = true;
    const rank = (w: Waiting) => place.get(w.imageId) ?? Infinity;
    // sort keeps the order of equals; Infinity - Infinity is no order
    this.waiting.sort((a, b) => (rank(a) === rank(b) ? 0 : rank(a) - rank(b)));
    this.fill();
  }

  private async run<T>(load: Loader<T>, imageId: string, options?: any): Promise<T> {
    await new Promise<void>((start) => {
      // Cornerstone says what a load is for: "interaction" shows it, "prefetch" is ahead of need
      const onScreen = (options?.requestType ?? "interaction") === "interaction";
      this.waiting.push({ imageId, onScreen, start });
      this.fill();
    });
    try {
      for (let nth = 1; ; nth++) {
        try {
          return await load(imageId, options).promise;
        } catch (error) {
          const status = statusOf(error);
          if ((status !== 429 && status !== 503) || nth > AGAIN) throw error;
          // its place is kept meanwhile: a busy server is asked for less, not for the next one
          await this.sleep(waitFor(error, nth));
        }
      }
    } finally {
      this.loading--;
      this.fill();
    }
  }

  private fill() {
    while (this.loading < this.atOnce) {
      let i = this.waiting.findIndex((w) => w.onScreen);
      if (i < 0 && this.loading < this.atOnce - this.forTheScreen && this.waiting.length) i = 0;
      if (i < 0) return;
      this.loading++;
      this.waiting.splice(i, 1)[0].start();
    }
  }
}
