// A video in a viewport (Cornerstone's VideoViewport) and the bar under it: play and pause,
// a frame back or forward, the position, the time, the speed, looping or sweeping. What it
// starts from is the file's Cine module (cine.ts): the frames between Start Trim and Stop
// Trim, Preferred Playback Sequencing. The speed is relative to the stream's own timing,
// which drives the decoding (PS3.5 8.2.8: the PTS/DTS of the stream are used).

import type { Types } from "@cornerstonejs/core";
import { clock, type Playback } from "@/viewer/cine";

type VideoViewport = Types.IVideoViewport;

const SPEEDS = [0.25, 0.5, 1, 2, 4];

/** Lucide's icons, as SVG paths (ISC licence), drawn in the bar's own buttons. */
const ICONS = {
  play: '<polygon points="6 3 20 12 6 21 6 3"/>',
  pause: '<rect x="14" y="4" width="4" height="16" rx="1"/><rect x="6" y="4" width="4" height="16" rx="1"/>',
  back: '<polygon points="19 20 9 12 19 4 19 20"/><line x1="5" x2="5" y1="19" y2="5"/>',
  forward: '<polygon points="5 4 15 12 5 20 5 4"/><line x1="19" x2="19" y1="5" y2="19"/>',
};
const icon = (name: keyof typeof ICONS) =>
  `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name]}</svg>`;

export type VideoControl = {
  bar: HTMLDivElement;
  playing(): boolean;
  toggle(on?: boolean): void;
  step(n: number): void;
  frame(): number;
  destroy(): void;
};

/**
 * The bar for `viewport`, which shows a video of `frames` frames played as `playback`
 * says; `changed` is called whenever what the bar shows changes, `failed` when the video
 * cannot be played.
 */
export function videoControl(viewport: VideoViewport, frames: number, playback: Playback, changed: () => void, failed: (why: string) => void): VideoControl {
  const bar = document.createElement("div");
  bar.className = "video-bar";
  bar.addEventListener("pointerdown", (e) => e.stopPropagation());
  bar.addEventListener("dblclick", (e) => e.stopPropagation());
  const button = (name: keyof typeof ICONS, label: string) => {
    const b = Object.assign(document.createElement("button"), { type: "button", className: "video-btn", title: label, innerHTML: icon(name) });
    b.setAttribute("aria-label", label);
    return b;
  };
  const play = button("play", "Play (Space)");
  const back = button("back", "Previous frame (←)");
  const forward = button("forward", "Next frame (→)");
  const scrub = Object.assign(document.createElement("input"), { type: "range", className: "video-scrub", min: String(playback.start), max: String(playback.stop), step: "1" });
  scrub.setAttribute("aria-label", "Frame");
  const time = Object.assign(document.createElement("span"), { className: "video-time tabular" });
  const position = Object.assign(document.createElement("span"), { className: "video-frame tabular" });
  const speed = document.createElement("select");
  speed.setAttribute("aria-label", "Speed");
  speed.append(...SPEEDS.map((s) => Object.assign(document.createElement("option"), { value: String(s), textContent: `${s}×` })));
  speed.value = "1";
  const mode = document.createElement("select");
  mode.setAttribute("aria-label", "Playback");
  mode.append(Object.assign(document.createElement("option"), { value: "loop", textContent: "Loop" }), Object.assign(document.createElement("option"), { value: "sweep", textContent: "Sweep" }));
  mode.value = playback.sweep ? "sweep" : "loop";
  const top = Object.assign(document.createElement("div"), { className: "video-row" });
  top.append(play, back, forward, scrub, time);
  const under = Object.assign(document.createElement("div"), { className: "video-row video-row-info" });
  under.append(position, speed, mode);
  bar.append(top, under);

  // the element Cornerstone decodes with; it draws its frames on a canvas, so it is not in the page
  const video: HTMLVideoElement | undefined = (viewport as any).videoElement;
  let playing = false;
  /** while sweeping back, the timer that steps a frame at a time */
  let sweepTimer: ReturnType<typeof setInterval> | undefined;
  let raf = 0;
  const fps = playback.fps;

  const current = () => Math.max(1, Math.min(frames, Math.round(viewport.getFrameNumber())));
  const show = () => {
    const n = current();
    scrub.value = String(n);
    position.textContent = `frame ${n} / ${frames}${playback.start > 1 || playback.stop < frames ? `  ·  ${playback.start}–${playback.stop}` : ""}`;
    // the stream's own clock (PS3.5 8.2.8), the file's rate until the video says its length
    const length = video && Number.isFinite(video.duration) ? video.duration : frames / fps;
    time.textContent = `${clock(video ? video.currentTime : (n - 1) / fps)} / ${clock(length)}`;
    play.innerHTML = icon(playing ? "pause" : "play");
    play.title = playing ? "Pause (Space)" : "Play (Space)";
    play.setAttribute("aria-label", play.title);
    changed();
  };
  const tick = () => {
    show();
    if (playing) raf = requestAnimationFrame(tick);
  };

  const stopSweep = () => {
    clearInterval(sweepTimer);
    sweepTimer = undefined;
  };
  const sweepBack = () => {
    // a video element does not play backwards: the frames are shown one by one, at the rate
    viewport.pause();
    sweepTimer = setInterval(() => {
      const n = current() - 1;
      if (n <= playback.start) {
        stopSweep();
        void viewport.setFrameNumber(playback.start).then(() => {
          if (playing) void viewport.play();
        });
      } else void viewport.setFrameNumber(n);
    }, 1000 / (fps * Number(speed.value)));
  };

  const toggle = (on = !playing) => {
    playing = on;
    stopSweep();
    cancelAnimationFrame(raf);
    if (on) {
      if (current() >= playback.stop) void viewport.setFrameNumber(playback.start);
      void viewport.play();
      raf = requestAnimationFrame(tick);
    } else viewport.pause();
    show();
  };
  const step = (n: number) => {
    if (playing) toggle(false);
    void viewport.setFrameNumber(Math.max(playback.start, Math.min(playback.stop, current() + n))).then(show);
  };

  play.addEventListener("click", () => toggle());
  back.addEventListener("click", () => step(-1));
  forward.addEventListener("click", () => step(1));
  scrub.addEventListener("input", () => {
    if (playing) toggle(false);
    void viewport.setFrameNumber(Number(scrub.value)).then(show);
  });
  speed.addEventListener("change", () => {
    viewport.setPlaybackRate(Number(speed.value));
    if (sweepTimer) {
      stopSweep();
      sweepBack();
    }
  });
  /** Whether the end of the frames goes back to the first. Cornerstone's setProperties sets
   * the video element's loop alone; its own flag, which decides at the end of the frame
   * range, is set as well. */
  const looping = (on: boolean) => {
    viewport.setProperties({ loop: on });
    (viewport as any).loop = on;
  };
  mode.addEventListener("change", () => looping(mode.value === "loop"));

  // the frames shown and how the end is met
  viewport.setFrameRange([playback.start, playback.stop]);
  looping(!playback.sweep);
  const ended = () => {
    if (!playing) return;
    if (mode.value === "sweep") sweepBack();
    else show();
  };
  video?.addEventListener("ended", ended);
  video?.addEventListener("pause", () => {
    // the end of the frame range: a sweep turns back there
    if (playing && mode.value === "sweep" && !sweepTimer && current() >= playback.stop) sweepBack();
  });
  const error = () => {
    const code = video?.error?.code;
    playing = false;
    failed(
      code === 4
        ? "This browser cannot play this video's coding. H.264 plays in Chrome, Edge, Safari and Firefox; HEVC only where the system decodes it."
        : "The video could not be played.",
    );
  };
  video?.addEventListener("error", error);
  // the position follows the video, also where a hidden page stops animation frames
  video?.addEventListener("timeupdate", show);
  video?.addEventListener("seeked", show);
  show();

  return {
    bar,
    playing: () => playing,
    toggle,
    step,
    frame: current,
    destroy() {
      stopSweep();
      cancelAnimationFrame(raf);
      video?.removeEventListener("ended", ended);
      video?.removeEventListener("error", error);
      video?.removeEventListener("timeupdate", show);
      video?.removeEventListener("seeked", show);
      bar.remove();
    },
  };
}
