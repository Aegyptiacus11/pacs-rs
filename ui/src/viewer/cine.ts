// How a multi-frame image or a video is played, from its Cine module (PS3.3 C.7.6.5): the
// rate, the real time between frames, the frames to show, looping or sweeping. The module
// says what a frame's time is, not how a viewer is to weigh its attributes; the order here:
// the rate recommended for display, else the real times (Frame Time Vector, Frame Time),
// else the acquisition rate (Cine Rate), else 15 frames a second.

/** The first value of a DICOM JSON attribute. */
function first(meta: any, tag: string): any {
  return meta?.[tag]?.Value?.[0];
}

function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export type Playback = {
  /** frames a second */
  fps: number;
  /** the time before each frame in ms, the first 0 (C.7.6.5.1.2), when the file gives it */
  frameTimeVector: number[] | null;
  /** Preferred Playback Sequencing (0018,1244) 1: 1,2,…n,n-1,…2,1,…; else looping */
  sweep: boolean;
  /** Start Trim (0008,2142) and Stop Trim (0008,2143): the first and last frame shown, from 1 */
  start: number;
  stop: number;
  /** what the rate comes from, as said under the video */
  source: "recommended" | "frame time vector" | "frame time" | "cine rate" | "default";
};

export const DEFAULT_FPS = 15;

export function playback(meta: any, frames: number): Playback {
  const recommended = positive(first(meta, "00082144"));
  const vector = (meta?.["00181065"]?.Value as unknown[] | undefined)?.map(Number);
  const frameTime = positive(first(meta, "00181063"));
  const cineRate = positive(first(meta, "00180040"));
  const usableVector = vector && vector.length === frames && vector.every((v) => Number.isFinite(v) && v >= 0) ? vector : null;
  const vectorMean = usableVector && usableVector.length > 1 ? usableVector.slice(1).reduce((a, b) => a + b, 0) / (usableVector.length - 1) : null;
  const [fps, source]: [number, Playback["source"]] = recommended
    ? [recommended, "recommended"]
    : vectorMean
      ? [1000 / vectorMean, "frame time vector"]
      : frameTime
        ? [1000 / frameTime, "frame time"]
        : cineRate
          ? [cineRate, "cine rate"]
          : [DEFAULT_FPS, "default"];
  const trim = (tag: string, fallback: number) => {
    const n = Math.round(Number(first(meta, tag)));
    return Number.isFinite(n) && n >= 1 && n <= frames ? n : fallback;
  };
  let start = trim("00082142", 1);
  let stop = trim("00082143", frames);
  if (start > stop) [start, stop] = [1, frames];
  return {
    fps,
    frameTimeVector: recommended ? null : usableVector,
    sweep: Number(first(meta, "00181244")) === 1,
    start,
    stop,
    source,
  };
}

/** `seconds` as m:ss.d */
export function clock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return "0:00.0";
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}
