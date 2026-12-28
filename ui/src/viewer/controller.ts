// The viewer's engine: a grid of Cornerstone3D viewports with no UI of its own beyond what sits
// on each image (text, orientation letters, the position bar, the preset and slab menus, the
// scale). The React toolbar drives it and redraws from the state it reports.
//
// Two modes. Stack: one to four viewports, each showing any series of the patient (priors
// included). MPR: the series as a volume, axial, sagittal and coronal with crosshairs, and a
// fourth view, a full-thickness coronal MIP.
//
// Measurements are kept on the server per study: they come back when a study is opened again.
//
// Frames come over WADO-RS in the transfer syntax they are stored in (JPEG-LS by default) and
// are decoded in web workers by dicom-image-loader's codecs; each series' metadata is fetched
// once and handed to the loader, so no image needs a request of its own for it.

import {
  init as coreInit,
  getShouldUseCPURendering,
  setUseCPURendering,
  RenderingEngine,
  Enums,
  eventTarget,
  utilities,
  volumeLoader,
  cornerstoneStreamingImageVolumeLoader,
  setVolumesForViewports,
  cache,
  imageLoader,
  type Types,
} from "@cornerstonejs/core";
import { init as loaderInit, wadors } from "@cornerstonejs/dicom-image-loader";
import {
  init as toolsInit,
  addTool,
  cancelActiveManipulations,
  ToolGroupManager,
  WindowLevelTool,
  PanTool,
  ZoomTool,
  StackScrollTool,
  MagnifyTool,
  CrosshairsTool,
  ReferenceLinesTool,
  TrackballRotateTool,
  LengthTool,
  ProbeTool,
  AngleTool,
  CobbAngleTool,
  BidirectionalTool,
  EllipticalROITool,
  RectangleROITool,
  ArrowAnnotateTool,
  annotation,
  segmentation,
  Enums as ToolEnums,
  utilities as toolUtilities,
} from "@cornerstonejs/tools";
import { matches, TOUCH } from "@/lib/media";
import { api, formatDate, formatTime, HttpError, personName, sexAge, WEB } from "@/lib/api";
import { first, num, tag } from "@/lib/pixels";
import { authFetch, authHeaders, videosReady } from "@/lib/session";
import { playback } from "@/viewer/cine";
import { ImageQueue, outward, statusOf } from "@/viewer/image-queue";
import { IMAGE_WINDOW, presetMenu, samePreset, spreadOf, type Preset, type PresetLists } from "@/lib/window-presets";
import { videoControl, type VideoControl } from "@/viewer/video-cell";
import { fetchAnnotations, saveAnnotations } from "@/viewer/annotations";
import { contourCut, OverlayError, readOverlay, segOnImages, topSegments, type Layer, type Plane as ImagePlane, type Rgb, type Roi } from "@/viewer/segmentation";
import { PRODUCT } from "@/lib/product";

/** Cornerstone holds a quick click for 400 ms, in case a second one makes it a double click,
 * before it acts on it; what a tap began is there to be dropped after that. */
const TAP_SETTLED_MS = 450;

/** A drag across this many pixels takes the window through the image's whole range. */
const WINDOW_SWEEP = 1000;

// Cornerstone's window tool changes the width and the level by a fixed amount a pixel, set
// from the image's range so that about 1000 pixels cover it: right on a monitor, far too
// slow on a phone, where the viewport is some 375 pixels wide and the same change takes
// three swipes. Here a drag across the viewport covers the range whatever its size; on a
// viewport of 1000 pixels or more nothing changes.
class SizedWindowLevelTool extends WindowLevelTool {
  getNewRange(args: any) {
    const smaller = Math.min(args.viewport?.element?.clientWidth || WINDOW_SWEEP, args.viewport?.element?.clientHeight || WINDOW_SWEEP);
    const gain = Math.max(1, WINDOW_SWEEP / Math.max(smaller, 1));
    const [dx, dy] = args.deltaPointsCanvas;
    return super.getNewRange({ ...args, deltaPointsCanvas: [dx * gain, dy * gain] });
  }
}

export const TOOLS = {
  // through the images: always on the wheel, and on the left button or one finger when chosen
  scroll: StackScrollTool,
  windowLevel: SizedWindowLevelTool,
  pan: PanTool,
  zoom: ZoomTool,
  magnify: MagnifyTool,
  crosshairs: CrosshairsTool,
  length: LengthTool,
  probe: ProbeTool,
  angle: AngleTool,
  cobb: CobbAngleTool,
  bidirectional: BidirectionalTool,
  ellipse: EllipticalROITool,
  rectangle: RectangleROITool,
  arrow: ArrowAnnotateTool,
} as const;
export type ToolName = keyof typeof TOOLS;


/** Slabs of an MPR view: thin, or a maximum intensity projection this thick (mm). */
export const SLABS = [
  { name: "Thin", mm: 0 },
  { name: "MIP 5 mm", mm: 5 },
  { name: "MIP 10 mm", mm: 10 },
  { name: "MIP 20 mm", mm: 20 },
  { name: "MIP full", mm: 10_000 },
] as const;

/** The plane a viewport shows: the images as acquired, one of the volume's, or the volume
 * rendered in 3D. */
export const PLANES = [
  { plane: "original", name: "Original" },
  { plane: "axial", name: "Axial" },
  { plane: "sagittal", name: "Sagittal" },
  { plane: "coronal", name: "Coronal" },
  { plane: "3d", name: "3D" },
] as const;
export type Plane = (typeof PLANES)[number]["plane"];

/** How a 3D view renders the volume: Cornerstone's transfer functions, by modality. */
export const RENDERS = {
  CT: [
    { name: "Bone", preset: "CT-Bones" },
    { name: "Muscle and bone", preset: "CT-Muscle" },
    { name: "Vessels", preset: "CT-Chest-Contrast-Enhanced" },
    { name: "Lung", preset: "CT-Lung" },
    { name: "Skin", preset: "CT-Soft-Tissue" },
    { name: "MIP", preset: "CT-MIP" },
  ],
  MR: [
    { name: "Default", preset: "MR-Default" },
    { name: "Angio", preset: "MR-Angio" },
    { name: "T2 brain", preset: "MR-T2-Brain" },
    { name: "MIP", preset: "MR-MIP" },
  ],
} as const;
const rendersOf = (data: Loaded | null) => (data?.series.MainDicomTags.Modality === "CT" ? RENDERS.CT : RENDERS.MR);

export const LAYOUTS = [
  { name: "1 × 1", cols: 1, rows: 1 },
  { name: "1 × 2", cols: 2, rows: 1 },
  { name: "2 × 1", cols: 1, rows: 2 },
  { name: "2 × 2", cols: 2, rows: 2 },
  { name: "1 × 3", cols: 3, rows: 1 },
  { name: "2 × 3", cols: 3, rows: 2 },
] as const;

const ENGINE = PRODUCT;
const STACK_GROUP = `${PRODUCT}-stack`;
const MPR_GROUP = `${PRODUCT}-mpr`;
const VR_GROUP = `${PRODUCT}-3d`;
const PLANE_COLOR: Record<string, string> = { axial: "rgb(232, 84, 84)", sagittal: "rgb(92, 196, 120)", coronal: "rgb(96, 150, 255)" };

// How images are drawn. "gpu": WebGL, the image copied to the page as usual. "readback":
// WebGL, the image read out of WebGL and written into the page's canvas, for browsers where
// the usual copy draws nothing (Chrome with ANGLE on Vulkan and Mesa RADV: "invalid mailbox
// name", "texture is not a shared image"). "cpu": no WebGL at all, so no MPR. Kept in this
// browser; the viewer moves one step down by itself when an image comes out blank.
export type RenderingMode = "gpu" | "readback" | "cpu";
const RENDER_KEY = `${PRODUCT}-rendering-mode`;
export function renderingMode(): RenderingMode {
  try {
    const m = localStorage.getItem(RENDER_KEY);
    return m === "readback" || m === "cpu" ? m : "gpu";
  } catch {
    return "gpu";
  }
}
export function setRenderingMode(mode: RenderingMode) {
  try {
    if (mode === "gpu") localStorage.removeItem(RENDER_KEY);
    else localStorage.setItem(RENDER_KEY, mode);
    // the first version's flag, which went straight to the CPU
    localStorage.removeItem(`${PRODUCT}-rendering`);
  } catch {}
}
try {
  localStorage.removeItem(`${PRODUCT}-rendering`);
} catch {}

// Which canvases have a WebGL context: those are the ones Cornerstone renders on, off screen.
const webgl = new WeakMap<HTMLCanvasElement, WebGLRenderingContext | WebGL2RenderingContext>();
const getContext = HTMLCanvasElement.prototype.getContext;
HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, type: string, options?: any) {
  // the page's own canvases keep their pixels in memory: the blank check reads them
  if (type === "2d" && this.closest(".viewer-grid")) options = { ...options, willReadFrequently: true };
  const context = (getContext as any).call(this, type, options);
  if (context && (type === "webgl" || type === "webgl2")) webgl.set(this, context);
  return context;
} as any;

// "readback": a WebGL canvas drawn into a 2D one is read with readPixels (right after
// rendering, while its buffer still holds the image) and put in with putImageData.
const drawImage = CanvasRenderingContext2D.prototype.drawImage;
CanvasRenderingContext2D.prototype.drawImage = function (this: CanvasRenderingContext2D, image: any, ...args: number[]) {
  const gl = renderingMode() === "readback" && image instanceof HTMLCanvasElement ? webgl.get(image) : undefined;
  if (!gl) return (drawImage as any).call(this, image, ...args);
  let [sx, sy, sw, sh, dx, dy, dw, dh] = args.length >= 8 ? args : [0, 0, image.width, image.height, ...(args.length === 4 ? args : [args[0], args[1], image.width, image.height])];
  sx = Math.round(sx);
  sy = Math.round(sy);
  sw = Math.round(sw);
  sh = Math.round(sh);
  if (sw <= 0 || sh <= 0) return;
  const pixels = new Uint8ClampedArray(sw * sh * 4);
  gl.readPixels(sx, image.height - sy - sh, sw, sh, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
  // WebGL rows go bottom up
  const out = new ImageData(sw, sh);
  const row = sw * 4;
  for (let y = 0; y < sh; y++) out.data.set(pixels.subarray((sh - 1 - y) * row, (sh - y) * row), y * row);
  if (Math.round(dw) === sw && Math.round(dh) === sh) this.putImageData(out, Math.round(dx), Math.round(dy));
  else {
    const scratch = new OffscreenCanvas(sw, sh);
    scratch.getContext("2d")!.putImageData(out, 0, 0);
    (drawImage as any).call(this, scratch, 0, 0, sw, sh, dx, dy, dw, dh);
  }
} as any;

const NOT_LOADED = "This image could not be loaded";
const NOT_DECODED = "This image could not be decoded";

/** Every image the viewer asks the server for goes through it. */
const imageQueue = new ImageQueue();

let ready: Promise<void> | null = null;
export function initCornerstone() {
  ready ??= (async () => {
    await coreInit();
    // the GPU whenever there is WebGL2, even a weak or software one: MPR needs it, and
    // Cornerstone's own check would fall back to the CPU on such machines; the CPU when this
    // browser was told to (or found WebGL drawing blank)
    try {
      if (renderingMode() === "cpu") setUseCPURendering(true);
      else if (document.createElement("canvas").getContext("webgl2")) setUseCPURendering(false);
    } catch {}
    loaderInit({
      maxWebWorkers: Math.max(1, Math.min(4, navigator.hardwareConcurrency || 1)),
      // every frame request carries the session's token, when the server asks for a login
      beforeSend: async () => authHeaders(),
    });
    // the loader's own, registered by its init, behind the queue
    imageLoader.registerImageLoader("wadors", imageQueue.through(wadors.loadImage as any) as any);
    volumeLoader.registerUnknownVolumeLoader(cornerstoneStreamingImageVolumeLoader as any);
    volumeLoader.registerVolumeLoader("cornerstoneStreamingImageVolume", cornerstoneStreamingImageVolumeLoader as any);
    toolsInit();
    // measurements in amber, white while being moved: readable on any image
    const amber = "rgb(255, 196, 70)", white = "rgb(244, 245, 247)";
    const defaults = annotation.config.style.getDefaultToolStyles();
    annotation.config.style.setDefaultToolStyles({
      ...defaults,
      global: {
        ...defaults.global,
        color: amber,
        colorHighlighted: white,
        colorSelected: white,
        textBoxColor: amber,
        textBoxColorHighlighted: white,
        textBoxColorSelected: white,
        textBoxFontFamily: '"Inter Variable", system-ui, sans-serif',
        textBoxFontSize: "12px",
        textBoxBackground: "rgba(0, 0, 0, 0.65)",
      },
    });
    for (const tool of [StackScrollTool, TrackballRotateTool, ReferenceLinesTool, ...Object.values(TOOLS)]) addTool(tool);
  })();
  return ready;
}

// orientation markers: where each edge of the screen points in the patient, measured by
// projecting the patient axes (DICOM LPS) through the viewport, so rotation and flips count
const AXES: [Types.Point3, string, string][] = [
  [[1, 0, 0], "L", "R"],
  [[0, 1, 0], "P", "A"],
  [[0, 0, 1], "H", "F"],
];
function markers(viewport: Types.IViewport) {
  const f = viewport.getCamera().focalPoint!;
  const c = viewport.worldToCanvas(f);
  const deltas = AXES.map(([axis]) => {
    const q = viewport.worldToCanvas(f.map((x, i) => x + axis[i] * 100) as Types.Point3);
    return [q[0] - c[0], q[1] - c[1]];
  });
  const edge = (u: number[]) => {
    const scores = deltas.map((d) => d[0] * u[0] + d[1] * u[1]);
    const top = Math.max(...scores.map(Math.abs));
    return AXES.map((a, i) => [scores[i], a] as const)
      .filter(([x]) => top > 0 && Math.abs(x) > 0.25 * top)
      .sort((a, b) => Math.abs(b[0]) - Math.abs(a[0]))
      .slice(0, 2)
      .map(([x, [, plus, minus]]) => (x > 0 ? plus : minus))
      .join("");
  };
  return { or: edge([1, 0]), ol: edge([-1, 0]), ot: edge([0, -1]), ob: edge([0, 1]) };
}
const cross = (a: number[], b: number[]) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a: number[], b: number[]) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];

type Slot = { imageId: string; instance: any; meta: any; frame: number; frames: number };
/** `video`: the series is a video, a slot an instance (PS3.5 8.2.5 to 8.2.11), its transfer
 * syntax in Available Transfer Syntax UID (0008,3002) from the search (PS3.18 10.6.3.3.3) */
type Loaded = { study: any; series: any; slots: Slot[]; video: boolean };
type Orientation = "axial" | "sagittal" | "coronal";
type Cell = {
  i: number;
  id: string;
  /** "3d": the volume rendered, turned with the mouse; "video": a video played */
  kind: "stack" | "mpr" | "3d" | "video";
  orientation: Orientation | null;
  element: HTMLDivElement;
  wrap: HTMLDivElement;
  ov: Record<"tl" | "tr" | "bl" | "br" | "ol" | "or" | "ot" | "ob", HTMLDivElement>;
  note: HTMLDivElement;
  bar: HTMLDivElement;
  dot: HTMLDivElement;
  scale: HTMLDivElement;
  /** a SEG's segments on the image of a stack viewport, a pixel of it an image pixel */
  masks: HTMLCanvasElement;
  /** what the masks canvas holds now: a camera change that keeps it only moves the canvas */
  masksDrawn?: string;
  /** an RTSTRUCT's contours, drawn over the image */
  contours: SVGSVGElement;
  presetSelect: HTMLSelectElement;
  slabSelect: HTMLSelectElement;
  planeSelect: HTMLSelectElement;
  /** the tool group: "mpr" for the three crosshair views, "3d" for a 3D view, "stack" for
   * every other viewport, planes of a volume included */
  group: "stack" | "mpr" | "3d";
  viewport: Types.IViewport;
  seriesId: string | null;
  data: Loaded | null;
  index: number;
  count: number;
  /** the windows its menu offers (lib/window-presets.ts), the image's own first */
  presets: Preset[];
  /** the one it is shown in, its place in the menu; -1 for none of them */
  preset: number;
  /** the two ends that one put the window at, to see it leave them */
  presetRange: { lower: number; upper: number } | null;
  slab: number;
  invert: boolean;
  rotation: number;
  fitZoom: number | null;
  /** the images that failed, each with what the viewport says of it */
  failed: Map<string, string>;
  playing: boolean;
  /** the bar of a video viewport, once its video is loaded */
  video?: VideoControl;
};

/** A segmentation laid over the series it was drawn on: a SEG's segments or an RTSTRUCT's
 * regions, each shown or hidden. */
type Overlay = {
  seriesId: string;
  kind: "SEG" | "RTSTRUCT";
  label: string;
  /** the series it is drawn on */
  target: string;
  visible: boolean;
  items: { index: number; label: string; color: Rgb; visible: boolean }[];
  /** SEG frames on images that are not in the series as stored here */
  missed: number;
  rois: Roi[];
  /** a SEG's segment masks on each image of its series, in the series' order */
  layers: (Layer[] | null)[];
  /** whether Cornerstone has it as a labelmap, for MPR */
  labelmap: boolean;
};
/** An image marked as key: by SOP Instance UID and frame (0: every frame), with where to find
 * it. Saved ones come from the study's Key Object Selections. */
type KeyMark = {
  id: string;
  study: string;
  sop: string;
  frame: number;
  instance: string | null;
  seriesUid: string;
  seriesId: string | null;
  label: string;
  saved: boolean;
};
export type KeyState = Pick<KeyMark, "id" | "label" | "saved">;

export type OverlayState = Omit<Overlay, "rois" | "target" | "layers" | "labelmap"> & { targetShown: boolean };

/** Why the video at `url` (a rendered resource) did not play, as its server and this browser
 * tell: a form the server does not render, a refusal, or a coding the browser does not decode. */
async function whyNoVideo(url: string): Promise<string> {
  try {
    const response = await authFetch(url, { headers: { Accept: "video/*", Range: "bytes=0-0" } });
    if (response.status === 406)
      return "This video is stored in a form the server does not send as a video (H.264 or HEVC in an MPEG-2 transport stream). Download its file from the series list.";
    if (response.status === 401 || response.status === 403) return "This video may not be read with this account.";
    if (!response.ok) return `The video could not be loaded (HTTP ${response.status}).`;
    const type = response.headers.get("content-type") ?? "";
    return type.startsWith("video/mpeg")
      ? "Browsers do not play MPEG-2 video. Download its file from the series list."
      : "This browser cannot play this video's coding. H.264 plays in Chrome, Edge, Safari and Firefox; HEVC only where the system decodes it.";
  } catch {
    return "The video could not be loaded: the server did not answer.";
  }
}

export type CellState = { seriesId: string | null; studyId: string | null; kind: Cell["kind"]; orientation: Orientation | null };
const planeOf = (c: Cell): Plane => (c.kind === "3d" ? "3d" : (c.orientation ?? "original"));
export type ViewerState = {
  mode: "stack" | "mpr";
  layout: number;
  active: number;
  cells: CellState[];
  tool: ToolName;
  linked: boolean;
  /** where the active viewport's image cuts the others, in stack mode with two or more */
  referenceLines: boolean;
  overlays: boolean;
  preset: number;
  /** what the active image can be shown in, in its menu's order */
  presets: Preset[];
  invert: boolean;
  playing: boolean;
  index: number;
  count: number;
  instanceFile: string | null;
  /** how many measurements are selected */
  selected: number;
  meta: any;
  canMpr: boolean;
  canAdd: boolean;
  /** why MPR can't run here, when it can't */
  mprBlocked: string | null;
  loadingVolume: boolean;
  /** the segmentations laid over the images, and how opaque their fill is */
  segmentations: OverlayState[];
  fill: number;
  /** whether the active viewport's image is a key image, saved or not yet */
  key: "saved" | "pending" | null;
  keys: KeyState[];
};

/** VOI LUT Function LINEAR, as a data set gives it, taken out: it is the default when absent
 * (PS3.3 C.11.2.1.3.2), and dicom-image-loader 5.14 reads the value as a list and keeps its
 * first character, "L", which no window then applies to (fixed upstream in 5.22). An image
 * that names LINEAR, as Philips MR images do, was drawn with no window at all. */
export function linearByDefault(meta: any) {
  const fn = meta?.["00281056"]?.Value;
  if (Array.isArray(fn) && fn.length === 1 && String(fn[0]).trim() === "LINEAR") delete meta["00281056"];
}

export class Viewer {
  private engine: RenderingEngine;
  private stackGroup: NonNullable<ReturnType<typeof ToolGroupManager.createToolGroup>>;
  private mprGroup: NonNullable<ReturnType<typeof ToolGroupManager.createToolGroup>>;
  private vrGroup: NonNullable<ReturnType<typeof ToolGroupManager.createToolGroup>>;
  private cells: Cell[] = [];
  /** The window presets the server keeps, of which each image offers those that fit it. */
  private presets: PresetLists | undefined;
  private current = 0;
  private layout = 0;
  private mode: "stack" | "mpr" = "stack";
  private linked = false;
  private referenceLinesOn = true;
  /** the source the reference lines were last drawn from, "" when they are off */
  private referenceSource = "";
  private syncing = false;
  private overlaysOn = true;
  private segs: Overlay[] = [];
  private keyMarks = new Map<string, KeyMark>();
  private keysOf = new Map<string, Promise<void>>();
  private savingKeys = false;
  /** Called when a study's key images could not be read. */
  onKeysFailed: ((message: string) => void) | null = null;
  /** Asks for an arrow's words; resolves to null when cancelled. The page sets it. */
  askText: (initial: string) => Promise<string | null> = async (initial) => prompt("The arrow's label", initial);
  private fill = 0.35;
  // with a finger there is no wheel: going through the images is the tool one starts with
  private tool: ToolName = matchMedia("(pointer: coarse)").matches ? "scroll" : "windowLevel";
  private loadingVolume = false;
  private stackLayout = 0;
  private stackSeries: string[] = [];
  private loaded = new Map<string, Promise<Loaded>>();
  private resize: ResizeObserver;
  // measurements: the study each belongs to, the studies whose ones are loaded, saves waiting
  private studyOfAnnotation = new Map<string, string>();
  private annotationsOf = new Map<string, Promise<void>>();
  private annotationsIn = new Set<string>();
  private closed = false;
  private saves = new Map<string, ReturnType<typeof setTimeout>>();
  // arrows whose label is being asked: not measurements yet, Cancel may still drop them
  private unlabelled = new Set<string>();
  /** Called once when measurements could not be saved. */
  onSaveFailed: ((message: string) => void) | null = null;
  private saveFailed = false;
  /** The measurements that were finished: one being drawn is not among them yet. */
  private drawn = new Set<string>();
  private onDrawn = (e: any) => {
    const a = e.detail?.annotation;
    const uid = a?.annotationUID;
    if (!uid) return;
    // A tap with a measuring tool chosen makes a measurement a few pixels across, which then
    // sits on the image, almost invisible, and is what gets selected and deleted in place
    // of the one meant. A drawing that small was not meant as one.
    if (!this.drawn.has(uid) && this.tooSmall(a)) {
      annotation.state.removeAnnotation(uid);
      this.cells.forEach((c) => c.viewport.render());
      return;
    }
    this.drawn.add(uid);
  };

  /** Whether a measurement with two points or more spans less than a tap does on screen. */
  private tooSmall(a: any) {
    const viewport: any = this.cells[this.current]?.viewport;
    const points: number[][] = a.data?.handles?.points ?? [];
    if (!viewport?.worldToCanvas || points.length < 2) return false;
    const on = points.map((p) => viewport.worldToCanvas(p));
    let span = 0;
    for (const p of on) for (const q of on) span = Math.max(span, Math.hypot(p[0] - q[0], p[1] - q[1]));
    return span < 8;
  }

  // ---- a tap or a click, on top of what Cornerstone does with it ----
  // Cornerstone selects a measurement when the pointer comes down on its outline. A finger
  // rarely lands on a line one pixel wide, so a tap anywhere inside a rectangle or an ellipse
  // selects it too (the smallest one, when they overlap), and a tap on nothing lets go of the
  // selection.
  //
  // Cornerstone also starts a measurement on a click without a drag: the shape then follows
  // the mouse until the next click. A finger has nothing to follow, so on a touch screen a
  // tap with a measuring tool left a shape waiting for its end, which the next tap anywhere
  // gave it. There a tap starts nothing: a measurement is drawn by dragging.
  private down = { x: 0, y: 0, at: 0, selected: "", drawing: false, finger: false };
  private unfinished() {
    return annotation.state.getAllAnnotations().filter((a: any) => !this.drawn.has(a.annotationUID));
  }
  private onPointerDown = (e: PointerEvent) => {
    this.down = {
      x: e.clientX,
      y: e.clientY,
      at: performance.now(),
      selected: annotation.selection.getAnnotationsSelected().join(),
      drawing: this.unfinished().length > 0,
      finger: e.pointerType === "touch" || matchMedia("(pointer: coarse)").matches,
    };
  };
  private onPointerUp = (e: PointerEvent) => {
    if (Math.hypot(e.clientX - this.down.x, e.clientY - this.down.y) > 8 || performance.now() - this.down.at > 500) return;
    const cell = this.cells.find((c) => c.element.contains(e.target as Node));
    if (!cell || cell.kind === "3d") return;
    const { selected: before, drawing, finger } = this.down;
    this.tapped(cell, e.clientX, e.clientY, before);
    if (!finger || drawing) return;
    // what the tap selected or let go of, before a shape it begins takes the selection
    const wanted = annotation.selection.getAnnotationsSelected();
    setTimeout(() => this.dropBegun(wanted), TAP_SETTLED_MS);
  };
  /** What a tap began, if anything, goes: Cornerstone has started it by now. A tap that ends
   * an angle's second arm began nothing and is not looked at here. */
  private dropBegun(wanted: string[]) {
    if (this.closed) return;
    const begun = this.unfinished();
    if (!begun.length) return;
    for (const c of this.cells) cancelActiveManipulations(c.element);
    for (const a of begun as any[]) {
      this.drawn.delete(a.annotationUID);
      annotation.state.removeAnnotation(a.annotationUID);
    }
    annotation.selection.deselectAnnotation();
    for (const uid of wanted) if (annotation.state.getAnnotation(uid)) annotation.selection.setAnnotationSelected(uid, true, true);
    this.cells.forEach((c) => c.viewport.render());
    this.emit();
  }
  private tapped(cell: Cell, clientX: number, clientY: number, before: string) {
    if (this.closed || !this.cells.includes(cell)) return;
    const box = cell.element.getBoundingClientRect();
    const at: [number, number] = [clientX - box.left, clientY - box.top];
    const viewport: any = cell.viewport;
    const shown = (name: ToolName): any[] => {
      const tool: any = this.stackGroup.getToolInstance(TOOLS[name].toolName);
      const all = annotation.state.getAnnotations(TOOLS[name].toolName, cell.element) ?? [];
      return tool?.filterInteractableAnnotationsForElement?.(cell.element, all) ?? [];
    };
    let inside: { uid: string; area: number } | null = null;
    for (const name of ["rectangle", "ellipse"] as const) {
      for (const a of shown(name)) {
        const on: number[][] = (a.data?.handles?.points ?? []).map((p: any) => viewport.worldToCanvas(p));
        if (on.length < 2) continue;
        const xs = on.map((p) => p[0]), ys = on.map((p) => p[1]);
        const [x0, x1, y0, y1] = [Math.min(...xs), Math.max(...xs), Math.min(...ys), Math.max(...ys)];
        if (at[0] < x0 || at[0] > x1 || at[1] < y0 || at[1] > y1) continue;
        const area = (x1 - x0) * (y1 - y0);
        if (!inside || area < inside.area) inside = { uid: a.annotationUID, area };
      }
    }
    const now = annotation.selection.getAnnotationsSelected();
    if (inside) {
      if (now.length === 1 && now[0] === inside.uid) return;
      annotation.selection.setAnnotationSelected(inside.uid, true, false);
    } else if (now.length && now.join() === before) {
      // the tap changed nothing: it was on nothing, unless it was on the outline of what is
      // selected already
      const onSelected = now.some((uid) => {
        const a: any = annotation.state.getAnnotation(uid);
        const tool: any = a && this.stackGroup.getToolInstance(a.metadata?.toolName);
        return !!tool?.isPointNearTool?.(cell.element, a, at, 24, "touch");
      });
      if (onSelected) return;
      annotation.selection.deselectAnnotation();
    } else return;
    this.cells.forEach((c) => c.viewport.render());
    this.emit();
  }
  private onSelection = () => this.emit();
  private onAnnotation = (e: any) => {
    const a = e.detail?.annotation;
    // statistics worked out again on drawing are no change
    if (!a?.annotationUID || e.detail.changeType === ToolEnums.ChangeTypes.StatsUpdated) return;
    const study = this.studyOf(a);
    if (study) this.saveSoon(study);
  };
  private onLoadFailed = (e: any) => {
    const id = e.detail?.imageId;
    for (const cell of this.cells)
      if (cell.data?.slots.some((s) => s.imageId === id)) {
        // a request that failed has a status; an image that came and could not be read has none
        cell.failed.set(id, statusOf(e.detail.error) === undefined ? NOT_DECODED : NOT_LOADED);
        this.overlays(cell);
      }
  };

  constructor(
    private grid: HTMLDivElement,
    private onChange: (state: ViewerState) => void,
    /** where a series of the patient comes from: its study and REST series object */
    private resolve: (seriesId: string) => Promise<{ study: any; series: any }>,
  ) {
    for (const g of [STACK_GROUP, MPR_GROUP, VR_GROUP]) ToolGroupManager.destroyToolGroup(g);
    this.engine = new RenderingEngine(ENGINE);
    this.stackGroup = ToolGroupManager.createToolGroup(STACK_GROUP)!;
    this.mprGroup = ToolGroupManager.createToolGroup(MPR_GROUP)!;
    for (const group of [this.stackGroup, this.mprGroup]) {
      for (const tool of Object.values(TOOLS)) {
        if (tool === CrosshairsTool && group === this.stackGroup) continue;
        if (tool === CrosshairsTool)
          group.addTool(tool.toolName, {
            getReferenceLineColor: (viewportId: string) => PLANE_COLOR[this.cells.find((c) => c.id === viewportId)?.orientation ?? "axial"],
            getReferenceLineControllable: () => true,
            getReferenceLineDraggableRotatable: () => true,
            getReferenceLineSlabThicknessControlsOn: () => false,
          });
        else if (tool === ArrowAnnotateTool)
          group.addTool(tool.toolName, {
            // the label is asked in the page, not with the browser's prompt; an arrow given no
            // words keeps a blank one, Cancel drops it; until then it is not saved
            getTextCallback: (done: (text: string | null) => void) => {
              const drawn = group.getToolInstance(tool.toolName)?.editData?.annotation?.annotationUID;
              if (drawn) this.unlabelled.add(drawn);
              return this.askText("").then((t) => {
                if (drawn) this.unlabelled.delete(drawn);
                done(t === null ? null : t || " ");
              });
            },
            changeTextCallback: (a: any, _: unknown, done: (text: string | null) => void) =>
              this.askText(a?.data?.label?.trim() ?? "").then((t) => t !== null && done(t || " ")),
          });
        else group.addTool(tool.toolName);
      }
    }
    // a 3D view has its own mouse, whatever tool is chosen: left turns it, middle or
    // shift-left pans, right or the wheel zooms
    const { MouseBindings, KeyboardBindings } = ToolEnums;
    // reference lines: the active viewport's image plane, drawn on every other stack viewport
    // of the same frame of reference (the tool leaves the others alone)
    this.stackGroup.addTool(ReferenceLinesTool.toolName, { sourceViewportId: "", enforceSameFrameOfReference: true, showFullDimension: false });
    this.vrGroup = ToolGroupManager.createToolGroup(VR_GROUP)!;
    for (const tool of [TrackballRotateTool, PanTool, ZoomTool]) this.vrGroup.addTool(tool.toolName);
    // on a touch screen: one finger turns it (one touch is the left button), two pinch to zoom
    this.vrGroup.setToolActive(TrackballRotateTool.toolName, { bindings: [{ mouseButton: MouseBindings.Primary }] });
    this.vrGroup.setToolActive(PanTool.toolName, {
      bindings: [{ mouseButton: MouseBindings.Auxiliary }, { mouseButton: MouseBindings.Primary, modifierKey: KeyboardBindings.Shift }],
    });
    this.vrGroup.setToolActive(ZoomTool.toolName, {
      bindings: [{ mouseButton: MouseBindings.Secondary }, { mouseButton: MouseBindings.Wheel }, { numTouchPoints: 2 }],
    });
    this.applyTool(null, this.tool);
    this.grid.dataset.tool = this.tool;
    // what another viewing left; this one's come from the server, study by study
    annotation.state.removeAllAnnotations();
    eventTarget.addEventListener(Enums.Events.IMAGE_LOAD_FAILED, this.onLoadFailed);
    for (const event of [ToolEnums.Events.ANNOTATION_COMPLETED, ToolEnums.Events.ANNOTATION_MODIFIED, ToolEnums.Events.ANNOTATION_REMOVED])
      eventTarget.addEventListener(event, this.onAnnotation);
    eventTarget.addEventListener(ToolEnums.Events.ANNOTATION_COMPLETED, this.onDrawn);
    eventTarget.addEventListener(ToolEnums.Events.ANNOTATION_SELECTION_CHANGE, this.onSelection);
    grid.addEventListener("pointerdown", this.onPointerDown, true);
    grid.addEventListener("pointerup", this.onPointerUp, true);
    this.resize = new ResizeObserver(() => this.refit());
    this.resize.observe(grid);
  }

  async start(seriesId: string | null | undefined) {
    this.setGrid(1, 1);
    this.cells.push(this.makeCell(0, "stack", null));
    this.refit();
    // a study of nothing this viewer shows (a report, a waveform): the series list says what
    if (seriesId) await this.show(this.cells[0], seriesId);
    else this.cells[0].note.textContent = "Nothing in this study is shown in the viewer: the series list says what each series is";
    this.cells[0].wrap.focus();
  }

  destroy() {
    eventTarget.removeEventListener(Enums.Events.IMAGE_LOAD_FAILED, this.onLoadFailed);
    for (const event of [ToolEnums.Events.ANNOTATION_COMPLETED, ToolEnums.Events.ANNOTATION_MODIFIED, ToolEnums.Events.ANNOTATION_REMOVED])
      eventTarget.removeEventListener(event, this.onAnnotation);
    eventTarget.removeEventListener(ToolEnums.Events.ANNOTATION_COMPLETED, this.onDrawn);
    eventTarget.removeEventListener(ToolEnums.Events.ANNOTATION_SELECTION_CHANGE, this.onSelection);
    this.grid.removeEventListener("pointerdown", this.onPointerDown, true);
    this.grid.removeEventListener("pointerup", this.onPointerUp, true);
    // what is waiting goes now
    for (const [study, timer] of this.saves) {
      clearTimeout(timer);
      this.save(study);
    }
    this.closed = true;
    this.resize.disconnect();
    for (const cell of this.cells) this.dropCell(cell, false);
    // Cornerstone keeps them for the page, not the viewer
    for (const o of this.segs) if (o.labelmap) segmentation.removeSegmentation(o.seriesId);
    for (const g of [STACK_GROUP, MPR_GROUP, VR_GROUP]) ToolGroupManager.destroyToolGroup(g);
    this.engine.destroy();
  }

  // ---- measurements on the server ----

  /** The study a measurement belongs to: known for those loaded or drawn here, else read from
   * the image or volume it was drawn on, else the active viewport's. */
  private studyOf(a: any): string | null {
    const known = this.studyOfAnnotation.get(a.annotationUID);
    if (known) return known;
    const m = a.metadata ?? {};
    let study: string | null = (m.referencedImageId ?? "").match(/\/studies\/([0-9.]+)\/series\//)?.[1] ?? null;
    if (!study && typeof m.volumeId === "string")
      study = this.cells.find((c) => m.volumeId.endsWith(`:${c.data?.series.ID}`))?.data?.study.MainDicomTags.StudyInstanceUID ?? null;
    study ??= this.active()?.data?.study.MainDicomTags.StudyInstanceUID ?? null;
    if (study) this.studyOfAnnotation.set(a.annotationUID, study);
    return study;
  }

  private loadAnnotations(study: string) {
    if (!study || this.annotationsOf.has(study)) return;
    this.annotationsOf.set(
      study,
      fetchAnnotations(study)
        .then((list) => {
          for (const a of list) {
            if (annotation.state.getAnnotation(a.annotationUID)) continue;
            this.studyOfAnnotation.set(a.annotationUID, study);
            a.invalidated = true;
            annotation.state.addAnnotation(a, undefined as any);
            this.drawn.add(a.annotationUID);
          }
          this.annotationsIn.add(study);
          if (list.length) this.engine.render();
        })
        .catch(() => {}),
    );
  }

  private saveSoon(study: string) {
    clearTimeout(this.saves.get(study));
    this.saves.set(
      study,
      setTimeout(() => this.save(study), 700),
    );
  }

  private async save(study: string) {
    this.saves.delete(study);
    // never over what the server has before it has been read
    if (!this.annotationsIn.has(study)) {
      await this.annotationsOf.get(study);
      if (this.closed || !this.annotationsIn.has(study)) return;
    }
    // read now, not after a wait: once the viewer is closed the next one clears them
    const list = annotation.state.getAllAnnotations().filter((a: any) => this.studyOf(a) === study && !this.unlabelled.has(a.annotationUID));
    try {
      await saveAnnotations(study, list);
    } catch (e: any) {
      if (!this.saveFailed) this.onSaveFailed?.(e?.message || "The server did not answer");
      this.saveFailed = true;
    }
  }

  // ---- state for the toolbar ----

  /** Draws the reference lines from the active viewport, or takes them away, when that changed. */
  private updateReferenceLines() {
    const source = this.active();
    const want = this.referenceLinesOn && this.mode === "stack" && this.cells.length > 1 && !!source?.data ? source.id : "";
    if (want === this.referenceSource) return;
    this.referenceSource = want;
    if (want) {
      this.stackGroup.setToolConfiguration(ReferenceLinesTool.toolName, { sourceViewportId: want });
      this.stackGroup.setToolEnabled(ReferenceLinesTool.toolName);
    } else this.stackGroup.setToolDisabled(ReferenceLinesTool.toolName);
    this.engine.render();
  }

  setReferenceLines(on: boolean) {
    this.referenceLinesOn = on;
    this.updateReferenceLines();
    this.emit();
  }

  private emit() {
    this.updateReferenceLines();
    const cell = this.cells[this.current];
    const slot = cell?.kind === "stack" ? cell.data?.slots[cell.index] : cell?.data?.slots[Math.floor((cell?.data?.slots.length ?? 1) / 2)];
    this.onChange({
      mode: this.mode,
      layout: this.layout,
      active: this.current,
      cells: this.cells.map((c) => ({ seriesId: c.seriesId, studyId: c.data?.study.ID ?? null, kind: c.kind, orientation: c.orientation })),
      tool: this.tool,
      linked: this.linked,
      referenceLines: this.referenceLinesOn,
      overlays: this.overlaysOn,
      preset: cell?.preset ?? 0,
      presets: cell?.kind === "3d" ? rendersOf(cell.data).map((r) => ({ name: r.name, window: null, group: null })) : (cell?.presets ?? [IMAGE_WINDOW]),
      invert: cell?.invert ?? false,
      playing: cell?.playing ?? false,
      index: cell?.index ?? 0,
      count: cell?.count ?? 0,
      instanceFile: slot ? `instances/${slot.instance.ID}/file` : null,
      selected: annotation.selection.getAnnotationsSelected().length,
      meta: slot?.meta ?? null,
      canMpr: this.planesPossible(cell?.data ?? null),
      canAdd: this.cells.length < 6,
      mprBlocked: getShouldUseCPURendering()
        ? "MPR needs WebGL, which this browser doesn't offer"
        : cell?.data && cell.data.slots.length < 8
          ? "MPR needs a series of at least 8 slices"
          : null,
      loadingVolume: this.loadingVolume,
      segmentations: this.segs.map(({ seriesId, kind, label, visible, items, missed, target }) => ({ seriesId, kind, label, visible, items, missed, targetShown: this.cells.some((c) => c.data?.series.ID === target) })),
      fill: this.fill,
      key: this.keyOfSlot(slot ?? null)?.saved ? "saved" : this.keyOfSlot(slot ?? null) ? "pending" : null,
      keys: [...this.keyMarks.values()].map(({ id, label, saved }) => ({ id, label, saved })),
    });
  }

  // ---- series and cells ----

  private loadSeries(id: string) {
    if (!this.loaded.has(id)) {
      this.loaded.set(
        id,
        (async () => {
          const { study, series } = await this.resolve(id);
          this.loadAnnotations(study.MainDicomTags.StudyInstanceUID);
          this.loadKeys(study);
          const base = new URL(`studies/${study.MainDicomTags.StudyInstanceUID}/series/${series.MainDicomTags.SeriesInstanceUID}/`, WEB);
          const [instances, metadata, found] = await Promise.all([
            api<any[]>(`series/${id}/instances`),
            api<any[]>("metadata", {}, base),
            // how each can be retrieved: the metadata leaves out the File Meta group (PS3.18 10.4.1.1.2)
            api<any[]>("instances?includefield=00083002", {}, base),
          ]);
          metadata.forEach(linearByDefault);
          const syntaxOf = new Map(found.map((f) => [first(f, "00080018"), f["00083002"]]));
          const byUid = new Map(metadata.map((m) => [first(m, "00080018"), m]));
          const slots: Slot[] = [];
          let video = false;
          for (const instance of instances) {
            const uid = instance.MainDicomTags.SOPInstanceUID;
            const meta = byUid.get(uid);
            if (!meta) continue;
            const syntax = syntaxOf.get(uid);
            if (syntax) meta["00083002"] = syntax;
            const frames = Math.max(1, num(meta, "00280008", 1));
            if (utilities.isVideoTransferSyntax(first(meta, "00083002"))) {
              // a video is played whole: one slot, its first frame naming it
              video = true;
              const imageId = `wadors:${base}instances/${uid}/frames/1`;
              wadors.metaDataManager.add(imageId, meta);
              slots.push({ imageId, instance, meta, frame: 1, frames });
              continue;
            }
            for (let f = 1; f <= frames; f++) {
              const imageId = `wadors:${base}instances/${uid}/frames/${f}`;
              wadors.metaDataManager.add(imageId, meta);
              slots.push({ imageId, instance, meta, frame: f, frames });
            }
          }
          return { study, series, slots, video };
        })().catch((e) => {
          this.loaded.delete(id);
          throw e;
        }),
      );
    }
    return this.loaded.get(id)!;
  }

  private cellIds = 0;

  private groupOf(cell: Pick<Cell, "group">) {
    // a video viewport takes no image tools: it is in no group (makeCell)
    return cell.group === "stack" ? this.stackGroup : cell.group === "mpr" ? this.mprGroup : this.vrGroup;
  }

  private makeCell(i: number, kind: Cell["kind"], orientation: Orientation | null, group: Cell["group"] = kind === "mpr" ? "mpr" : kind === "video" ? "stack" : kind, before?: HTMLElement): Cell {
    const div = (cls: string) => Object.assign(document.createElement("div"), { className: cls });
    const element = div("cs absolute inset-0") as HTMLDivElement;
    const ov = Object.fromEntries((["tl", "tr", "bl", "br", "ol", "or", "ot", "ob"] as const).map((k) => [k, div(`ov ov-${k}`)])) as Cell["ov"];
    const note = div("ov-note");
    const scale = div("ov ov-scale");
    // the position in the series, a line along the top
    const bar = div("cell-bar");
    const dotEl = div("cell-bar-dot");
    bar.append(dotEl);
    // a small bar of menus at the bottom: window preset, and the slab of an MPR view
    const menus = div("cell-menus");
    const select = (options: string[], label: string) => {
      const s = document.createElement("select");
      s.setAttribute("aria-label", label);
      s.append(...options.map((o, j) => Object.assign(document.createElement("option"), { value: String(j), textContent: o })));
      return s;
    };
    // in a 3D view, how the volume is rendered (the CT list until the series is known)
    const presetSelect = kind === "3d" ? select(RENDERS.CT.map((r) => r.name), "Rendering") : select([IMAGE_WINDOW.name], "Window preset");
    const slabSelect = select(SLABS.map((s) => s.name), "Slab");
    // the plane any viewport outside MPR shows: the images as acquired, or a plane of the volume
    const planeSelect = select(PLANES.map((p) => p.name), "Plane");
    planeSelect.value = String(PLANES.findIndex((p) => p.plane === (kind === "3d" ? "3d" : (orientation ?? "original"))));
    const remove = Object.assign(document.createElement("button"), { type: "button", className: "cell-close", textContent: "×", title: "Remove this view" });
    remove.setAttribute("aria-label", "Remove this view");
    // a video has no planes and no window: its bar is under it
    if (group !== "mpr" && kind !== "video") menus.append(planeSelect);
    if (kind !== "video") menus.append(presetSelect);
    if (kind === "mpr") menus.append(slabSelect);
    const wrap = div("cell") as HTMLDivElement;
    wrap.tabIndex = 0;
    if (orientation) wrap.dataset.plane = orientation;
    if (kind === "3d" || kind === "video") wrap.dataset.kind = kind;
    const contours = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    contours.setAttribute("class", "cell-contours");
    contours.setAttribute("aria-hidden", "true");
    const masks = Object.assign(document.createElement("canvas"), { className: "cell-masks" });
    wrap.append(element, masks, contours, bar, ...Object.values(ov), scale, note, menus);
    if (group !== "mpr") menus.append(remove);
    // a finger does not hover: on a touch screen this shows them, and puts them away
    const more = Object.assign(document.createElement("button"), { type: "button", className: "cell-more", textContent: "⋯" });
    more.setAttribute("aria-label", "This view: plane, window");
    more.setAttribute("aria-expanded", "false");
    more.addEventListener("click", () => more.setAttribute("aria-expanded", String(wrap.classList.toggle("menus-open"))));
    if (menus.childElementCount) wrap.append(more);
    this.grid.insertBefore(wrap, before ?? null);
    const id = `vp${++this.cellIds}-${kind}${orientation ? `-${orientation}` : ""}`;
    this.engine.enableElement({
      viewportId: id,
      type:
        kind === "stack"
          ? Enums.ViewportType.STACK
          : kind === "3d"
            ? Enums.ViewportType.VOLUME_3D
            : kind === "video"
              ? Enums.ViewportType.VIDEO
              : Enums.ViewportType.ORTHOGRAPHIC,
      element,
      defaultOptions: {
        background: [0, 0, 0],
        // a 3D view starts from the front, as the patient faces you
        ...(kind === "3d" ? { orientation: Enums.OrientationAxis.CORONAL } : orientation ? { orientation: orientation as Enums.OrientationAxis } : {}),
      },
    });
    if (kind !== "video") this.groupOf({ group }).addViewport(id, ENGINE);
    const cell: Cell = {
      i, id, kind, orientation, group, element, wrap, ov, note, bar, dot: dotEl, scale, masks, contours, presetSelect, slabSelect, planeSelect,
      viewport: this.engine.getViewport(id),
      seriesId: null, data: null, index: 0, count: 0, presets: [IMAGE_WINDOW], preset: 0, presetRange: null, slab: 0, invert: false, rotation: 0, fitZoom: null, failed: new Map(), playing: false,
    };
    presetSelect.addEventListener("change", () => this.setPreset(Number(presetSelect.value), cell));
    slabSelect.addEventListener("change", () => this.setSlab(Number(slabSelect.value), cell));
    planeSelect.addEventListener("change", () => this.setPlane(PLANES[Number(planeSelect.value)].plane, cell));
    remove.addEventListener("click", () => this.removeView(cell));
    for (const s of [presetSelect, slabSelect, planeSelect, remove, more]) s.addEventListener("pointerdown", (e) => e.stopPropagation());
    wrap.addEventListener("pointerdown", () => this.activate(cell.i), true);
    this.lens(cell);
    wrap.addEventListener("contextmenu", (e) => e.preventDefault());
    wrap.addEventListener("dblclick", (e) => !(e.target as HTMLElement).closest("select, button") && this.reset(cell));
    // a series dropped from the study browser
    wrap.addEventListener("dragover", (e) => {
      if (e.dataTransfer?.types.includes("application/x-pacs-series")) {
        e.preventDefault();
        wrap.classList.add("drop");
      }
    });
    wrap.addEventListener("dragleave", () => wrap.classList.remove("drop"));
    wrap.addEventListener("drop", (e) => {
      const id = e.dataTransfer?.getData("application/x-pacs-series");
      wrap.classList.remove("drop");
      if (!id) return;
      e.preventDefault();
      e.stopPropagation();
      this.activate(cell.i);
      if (this.mode === "mpr") this.exitMpr().then(() => this.showSeries(id));
      else this.show(cell, id);
    });
    // the wheel, a drag or cine is going there: that image next, then the ones around it
    element.addEventListener(Enums.Events.STACK_VIEWPORT_SCROLL, ((e: any) => this.loadAround(cell, e.detail.newImageIdIndex)) as EventListener);
    element.addEventListener(Enums.Events.STACK_NEW_IMAGE, ((e: any) => {
      cell.index = e.detail.imageIdIndex;
      // drawn, so it loaded, whatever became of it before
      cell.failed.delete(e.detail.imageId);
      this.overlays(cell);
      if (this.linked && !this.syncing && cell === this.active()) this.syncFrom(cell);
      if (cell === this.active()) this.emit();
    }) as EventListener);
    element.addEventListener(Enums.Events.VOLUME_NEW_IMAGE, (() => {
      this.overlays(cell);
      if (cell === this.active()) this.emit();
    }) as EventListener);
    element.addEventListener(Enums.Events.VOI_MODIFIED, () => {
      const want = cell.presetRange;
      if (want) {
        const voi = (cell.viewport as any).getProperties()?.voiRange;
        if (voi && (Math.abs(voi.lower - want.lower) > 0.5 || Math.abs(voi.upper - want.upper) > 0.5)) {
          cell.preset = -1;
          cell.presetRange = null;
          cell.presetSelect.value = "";
          if (cell === this.active()) this.emit();
        }
      }
      this.overlays(cell);
    });
    element.addEventListener(Enums.Events.CAMERA_MODIFIED, () => this.overlays(cell));
    return cell;
  }

  /** Called with a message when WebGL drew nothing; the page then reloads drawing on the CPU. */
  onBlank: ((message: string) => void) | null = null;
  private checkedDrawing = false;

  // once per page, after the first image: if WebGL left the viewport's canvas empty while the
  // image has content, this browser can't show WebGL output, so draw on the CPU from now on
  private checkDrawn(cell: Cell) {
    if (this.checkedDrawing || getShouldUseCPURendering()) return;
    this.checkedDrawing = true;
    // read once the image has been drawn, however long that took, not after a fixed wait: a
    // slow or busy machine is not one whose WebGL draws blank. And at once: the image is on the
    // page's canvas when the event comes, and a frame later a view being added may have made the
    // canvas smaller, which empties it until the next drawing
    const rendered = () => {
      cell.element.removeEventListener(Enums.Events.IMAGE_RENDERED, rendered);
      check();
    };
    cell.element.addEventListener(Enums.Events.IMAGE_RENDERED, rendered);
    const check = () => {
      const canvas = cell.element.querySelector("canvas");
      const image = (cell.viewport as any).getImageData?.();
      if (!canvas || !image) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      const { width, height } = canvas;
      const pixels = ctx.getImageData(0, 0, width, height).data;
      let lit = 0;
      for (let i = 0; i < pixels.length; i += 4 * 97) if (pixels[i] | pixels[i + 1] | pixels[i + 2]) lit++;
      const range = image.scalarData ? image.imageData?.getPointData?.().getScalars?.().getRange?.() : null;
      const flat = range && range[0] === range[1];
      if (lit === 0 && !flat) {
        // one step down: the read back keeps WebGL (and MPR); only if that is blank too, the CPU
        if (renderingMode() === "gpu") {
          setRenderingMode("readback");
          this.onBlank?.("This browser didn't show the WebGL image; the viewer now reads it out of WebGL itself.");
        } else {
          setRenderingMode("cpu");
          this.onBlank?.("This browser's WebGL draws blank images, so the viewer now draws on the CPU. 3 planes and other planes need WebGL and are off.");
        }
      }
    };
  }

  // the magnifying glass: while the left button is held, a round lens over the pointer shows
  // what is under it larger, from the image as drawn (any viewport, any plane); the wheel
  // changes how much, 1.5 to 8 times
  private lensZoom = 3;
  private lens(cell: Cell) {
    const SIZE = 240;
    let lens: HTMLCanvasElement | null = null;
    const draw = (e: PointerEvent) => {
      const source = cell.element.querySelector("canvas");
      if (!lens || !source) return;
      const box = cell.wrap.getBoundingClientRect();
      const x = e.clientX - box.left, y = e.clientY - box.top;
      lens.style.left = `${x - SIZE / 2}px`;
      lens.style.top = `${y - SIZE / 2}px`;
      const dpr = source.width / Math.max(source.clientWidth, 1);
      const ctx = lens.getContext("2d")!;
      const out = lens.width;
      const span = (SIZE / this.lensZoom) * dpr;
      ctx.fillStyle = "#000";
      ctx.fillRect(0, 0, out, out);
      ctx.imageSmoothingEnabled = this.lensZoom < 4;
      ctx.drawImage(source, x * dpr - span / 2, y * dpr - span / 2, span, span, 0, 0, out, out);
      lens.dataset.zoom = `${this.lensZoom.toFixed(1).replace(/\.0$/, "")}×`;
    };
    cell.wrap.addEventListener("pointerdown", (e) => {
      if (this.tool !== "magnify" || e.button !== 0 || e.shiftKey || (e.target as HTMLElement).closest("select, button")) return;
      lens = document.createElement("canvas");
      lens.className = "lens";
      lens.width = lens.height = Math.round(SIZE * (devicePixelRatio || 1));
      lens.style.width = lens.style.height = `${SIZE}px`;
      cell.wrap.append(lens);
      cell.wrap.setPointerCapture(e.pointerId);
      draw(e);
    });
    cell.wrap.addEventListener("pointermove", (e) => lens && draw(e));
    const end = () => {
      lens?.remove();
      lens = null;
    };
    cell.wrap.addEventListener("pointerup", end);
    cell.wrap.addEventListener("pointercancel", end);
    let last: PointerEvent | null = null;
    cell.wrap.addEventListener("pointermove", (e) => (last = e));
    cell.wrap.addEventListener(
      "wheel",
      (e) => {
        if (!lens) return;
        // while the lens is out, the wheel is its magnification, not the next image
        e.preventDefault();
        e.stopPropagation();
        this.lensZoom = Math.max(1.5, Math.min(8, this.lensZoom * (e.deltaY < 0 ? 1.25 : 0.8)));
        if (last) draw(last);
      },
      { capture: true, passive: false },
    );
  }

  private dropCell(cell: Cell, remove = true) {
    if (cell.playing) this.cine(false, cell);
    cell.video?.destroy();
    cell.video = undefined;
    // the segmentations laid on it (none taken away from a viewport that had none)
    segmentation.removeSegmentationRepresentations(cell.id, {}, true);
    try {
      toolUtilities.stackPrefetch.disable(cell.element);
    } catch {}
    if (cell.kind !== "video") this.groupOf(cell).removeViewports(ENGINE, cell.id);
    if (remove) {
      this.engine.disableElement(cell.id);
      cell.wrap.remove();
    }
  }

  private async show(cell: Cell, id: string, at: number | null = null): Promise<void> {
    if (cell.playing) this.cine(false, cell);
    cell.seriesId = id;
    cell.note.textContent = "Loading…";
    this.emit();
    let data: Loaded;
    try {
      data = await this.loadSeries(id);
    } catch {
      cell.note.textContent = "This series could not be loaded";
      return;
    }
    if (cell.seriesId !== id) return;
    // a video goes in a video viewport, images in a stack one: the cell is made again for it
    if (data.video !== (cell.kind === "video")) {
      const next = this.makeCell(cell.i, data.video ? "video" : "stack", null, "stack", cell.wrap);
      next.invert = cell.invert;
      this.dropCell(cell);
      this.cells[cell.i] = next;
      this.frame();
      this.refit();
      return this.show(next, id, at);
    }
    if (data.video) return this.showVideo(cell, data);
    Object.assign(cell, { data, failed: new Map(), preset: 0, presetRange: null, rotation: 0, count: data.slots.length });
    this.offer(cell);
    if (!data.slots.length) {
      cell.note.textContent = "This series has no images";
      return this.emit();
    }
    cell.index = at ?? Math.floor(data.slots.length / 2);
    const viewport = cell.viewport as Types.IStackViewport;
    try {
      await viewport.setStack(
        data.slots.map((s) => s.imageId),
        cell.index,
      );
      if (cell.invert) viewport.setProperties({ invert: true });
    } catch {
      const { imageId } = data.slots[cell.index];
      if (!cell.failed.has(imageId)) cell.failed.set(imageId, NOT_DECODED);
    }
    viewport.render();
    this.measureFit(cell);
    this.checkDrawn(cell);
    toolUtilities.stackPrefetch.enable(cell.element);
    this.loadAround(cell, cell.index);
    await this.attachSegmentations(cell);
    this.overlays(cell);
    this.emit();
  }

  /** The images of a cell's series load from this one outward, before any other series'. */
  private loadAround(cell: Cell, index: number) {
    const slots = cell.data?.slots;
    if (slots?.length) imageQueue.next(outward(slots.length, index).map((i) => slots[i].imageId));
  }

  /** A video series: its first video in the cell's video viewport, and the bar under it. */
  private async showVideo(cell: Cell, data: Loaded) {
    Object.assign(cell, { data, failed: new Map(), preset: 0, rotation: 0, count: 1, index: 0 });
    const slot = data.slots[0];
    if (!slot) {
      cell.note.textContent = "This series has no video";
      return this.emit();
    }
    const id = data.series.ID;
    try {
      // with a login, the request is signed by the page's service worker (lib/session.ts)
      await videosReady();
    } catch (e) {
      cell.note.textContent = (e as Error).message;
      return this.emit();
    }
    if (cell.seriesId !== id) return;
    const viewport = cell.viewport as unknown as Types.IVideoViewport;
    const cine = playback(slot.meta, slot.frames);
    // Cornerstone's setVideo waits for the video's metadata and never hears of a failure: the
    // element's error ends the wait
    const element: HTMLVideoElement = (viewport as any).videoElement;
    const failed = new Promise<never>((_, reject) => element.addEventListener("error", () => reject(new Error("no video")), { once: true }));
    try {
      await Promise.race([viewport.setVideo(slot.imageId, cine.start), failed]);
      // it starts by itself: stopped at its first frame, which a seek draws
      viewport.pause();
      await viewport.setFrameNumber(cine.start);
    } catch {
      if (cell.seriesId !== id) return;
      cell.note.textContent = await whyNoVideo(slot.imageId.slice("wadors:".length).replace(/\/frames\/1$/, "/rendered"));
      return this.emit();
    }
    if (cell.seriesId !== id) return;
    cell.note.textContent = "";
    cell.video?.destroy();
    cell.video = videoControl(
      viewport,
      slot.frames,
      cine,
      () => {
        if (cell.playing !== cell.video?.playing()) {
          cell.playing = !!cell.video?.playing();
          this.emit();
        }
      },
      (why) => {
        cell.note.textContent = why;
        cell.playing = false;
        this.emit();
      },
    );
    cell.wrap.append(cell.video.bar);
    this.overlays(cell);
    this.emit();
  }

  // the cm scale on the image: the tool can only start once an image is drawn
  private measureFit(cell: Cell) {
    try {
      cell.fitZoom = (cell.viewport as any).getZoom();
    } catch {}
  }

  private overlays(cell: Cell) {
    const { ov, data } = cell;
    if (!data?.slots.length) return;
    const p = data.study.PatientMainDicomTags, t = data.study.MainDicomTags, st = data.series.MainDicomTags;
    if (cell.kind === "video") {
      // a video: who and what, and its size; no window, plane or scale (its bar says where it is)
      const slot = data.slots[0];
      ov.tl.textContent = [`${st.Modality || ""} ${st.SeriesNumber ?? ""}  ${st.SeriesDescription || ""}`.trim(), `${num(slot.meta, "00280011", 0)} × ${num(slot.meta, "00280010", 0)}  ·  video`].join("\n");
      ov.tr.textContent = `${personName(p.PatientName)}\n${[p.PatientID, sexAge(p.PatientSex, p.PatientBirthDate, t.StudyDate)].filter(Boolean).join("  ·  ")}\n${t.StudyDescription || ""}\n${formatDate(t.StudyDate)} ${formatTime(t.StudyTime)}`;
      for (const k of ["bl", "br", "ol", "or", "ot", "ob"] as const) ov[k].textContent = "";
      cell.scale.innerHTML = "";
      return;
    }
    let slot: Slot, index: number, count: number;
    if (cell.kind === "3d") {
      slot = data.slots[Math.floor(data.slots.length / 2)];
      index = 0;
      count = 1;
    } else if (cell.kind === "stack") {
      slot = data.slots[cell.index];
      index = cell.index;
      count = data.slots.length;
    } else {
      const vp = cell.viewport as Types.IVolumeViewport;
      index = vp.getSliceIndex?.() ?? 0;
      count = vp.getNumberOfSlices?.() ?? 1;
      slot = data.slots[Math.floor(data.slots.length / 2)];
    }
    cell.index = index;
    cell.count = count;
    const pos = cell.kind === "stack" ? tag(slot.meta, "00200032") : null;
    const thickness = num(slot.meta, "00180050", NaN);
    const columns = num(slot.meta, "00280011", 0), rows = num(slot.meta, "00280010", 0);
    const voi = (cell.viewport as any).getProperties?.()?.voiRange;
    let zoom = 1;
    try {
      if (cell.fitZoom) zoom = (cell.viewport as any).getZoom() / cell.fitZoom;
    } catch {}
    const wl = voi ? utilities.windowLevel.toWindowLevel(voi.lower, voi.upper) : null;
    const key = cell.kind === "stack" ? this.keyOfSlot(slot) : null;
    ov.tl.textContent = [
      key ? (key.saved ? "★ Key image" : "★ Key image, not saved") : "",
      `${st.Modality || ""} ${st.SeriesNumber ?? ""}  ${st.SeriesDescription || ""}`.trim(),
      cell.kind === "3d" ? `3D  ·  ${rendersOf(data)[cell.preset]?.name ?? ""}` : cell.orientation ? `${cell.orientation[0].toUpperCase()}${cell.orientation.slice(1)}${SLABS[cell.slab].mm ? `  ·  ${SLABS[cell.slab].name}` : ""}` : rows ? `${columns} × ${rows}` : "",
    ].filter(Boolean).join("\n");
    ov.tr.textContent = `${personName(p.PatientName)}\n${[p.PatientID, sexAge(p.PatientSex, p.PatientBirthDate, t.StudyDate)].filter(Boolean).join("  ·  ")}\n${t.StudyDescription || ""}\n${formatDate(t.StudyDate)} ${formatTime(t.StudyTime)}`;
    ov.bl.textContent = cell.kind === "3d" ? `Zoom ${Math.round(zoom * 100)}%` : [
      `Image ${index + 1} / ${count}${slot.frames > 1 ? `  ·  frame ${slot.frame}` : ""}`,
      wl ? `W ${Math.round(wl.windowWidth)}  L ${Math.round(wl.windowCenter)}` : "",
      `Zoom ${Math.round(zoom * 100)}%`,
    ].filter(Boolean).join("\n");
    ov.br.textContent = [pos ? `Z ${Number(pos[2]).toFixed(1)} mm` : null, isFinite(thickness) && cell.kind === "stack" ? `Thickness ${thickness} mm` : null].filter(Boolean).join("\n");
    try {
      for (const [k, v] of Object.entries(markers(cell.viewport))) ov[k as keyof Cell["ov"]].textContent = v;
    } catch {}
    cell.dot.style.left = count > 1 ? `${(100 * index) / (count - 1)}%` : "50%";
    // a rendering has no one scale: what is near and far differ
    if (cell.kind === "3d") cell.scale.innerHTML = "";
    else this.drawScale(cell);
    cell.note.textContent = (cell.kind === "stack" && cell.failed.get(slot.imageId)) || "";
    this.drawMasks(cell);
    this.drawContours(cell);
  }

  // a ruler along the right edge, as on film: the longest round length that fits in 40% of
  // the viewport's height, a tick per centimetre
  private drawScale(cell: Cell) {
    try {
      const vp = cell.viewport;
      const { focalPoint, viewUp } = vp.getCamera();
      const a = vp.worldToCanvas(focalPoint!);
      const b = vp.worldToCanvas(focalPoint!.map((x, i) => x + viewUp![i] * 10) as Types.Point3);
      const perCm = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const room = cell.wrap.clientHeight * 0.4;
      const cm = [50, 20, 10, 5, 2, 1].find((n) => n * perCm <= room);
      if (!cm || !isFinite(perCm) || perCm <= 0) return void (cell.scale.innerHTML = "");
      const h = Math.round(cm * perCm);
      const every = perCm >= 6 ? 1 : 5;
      const ticks = Array.from({ length: Math.floor(cm / every) + 1 }, (_, i) => {
        const y = Math.round(i * every * perCm) + 0.5;
        const long = i === 0 || i * every === cm || (i * every) % 5 === 0;
        return `<line x1="${long ? 0 : 4}" x2="10" y1="${y}" y2="${y}"/>`;
      }).join("");
      cell.scale.innerHTML = `<svg width="11" height="${h + 1}" viewBox="0 0 11 ${h + 1}"><line x1="10" x2="10" y1="0" y2="${h + 1}"/>${ticks}</svg><span>${cm} cm</span>`;
    } catch {
      cell.scale.innerHTML = "";
    }
  }

  private active() {
    return this.cells[this.current];
  }

  private activate(i: number) {
    if (i === this.current) return;
    this.current = i;
    this.frame();
    this.emit();
  }

  private frame() {
    this.cells.forEach((c) => c.wrap.classList.toggle("active", c.i === this.current && this.cells.length > 1));
  }

  private upright() {
    return this.grid.clientHeight > this.grid.clientWidth * 1.2;
  }

  private setGrid(cols: number, rows: number) {
    // three across a screen held upright would be slivers: three down it
    if (cols === 3 && this.upright()) [cols, rows] = [rows, cols];
    this.grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
    this.grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  }

  // a resize fits each image again: zoom is shown relative to that fit
  private refit() {
    this.engine.resize(true, false);
    for (const cell of this.cells) {
      this.measureFit(cell);
      this.overlays(cell);
    }
  }

  // linked scrolling: the slice of each other viewport nearest to this one's, along its normal
  private syncFrom(source: Cell) {
    if (source.kind !== "stack" || !source.data?.slots.length) return;
    const slot = source.data.slots[source.index];
    const frameOfReference = first(slot.meta, "00200052", null);
    const pos = tag(slot.meta, "00200032");
    if (!pos) return;
    this.syncing = true;
    for (const cell of this.cells) {
      if (cell === source || cell.kind !== "stack" || !cell.data?.slots.length) continue;
      if (frameOfReference && first(cell.data.slots[0].meta, "00200052", null) !== frameOfReference) continue;
      const iop = (tag(cell.data.slots[0].meta, "00200037") || [1, 0, 0, 0, 1, 0]).map(Number);
      const normal = cross(iop.slice(0, 3), iop.slice(3, 6));
      const target = dot(pos.map(Number), normal);
      let best = cell.index, bestDistance = Infinity;
      cell.data.slots.forEach((s, j) => {
        const q = tag(s.meta, "00200032");
        if (!q) return;
        const d = Math.abs(dot(q.map(Number), normal) - target);
        if (d < bestDistance) [best, bestDistance] = [j, d];
      });
      if (best !== cell.index) {
        this.loadAround(cell, best);
        (cell.viewport as Types.IStackViewport).setImageIdIndex(best);
      }
    }
    this.syncing = false;
  }

  // the left button runs the chosen tool; pan stays on the middle button and shift-drag,
  // zoom on the right button, scrolling on the wheel, whatever is chosen. On a touch screen
  // one finger runs the chosen tool (Cornerstone takes one touch for the left button), and
  // two zoom by pinching and pan by dragging (the zoom tool does both).
  private bindings(name: ToolName, left: boolean) {
    const { MouseBindings, KeyboardBindings } = ToolEnums;
    const b: any[] = [];
    // the magnifying glass is ours (see `lens`), not Cornerstone's: no binding for it
    if (name === "magnify") return b;
    if (left) b.push({ mouseButton: MouseBindings.Primary });
    if (name === "scroll") b.push({ mouseButton: MouseBindings.Wheel });
    if (name === "pan") b.push({ mouseButton: MouseBindings.Auxiliary }, { mouseButton: MouseBindings.Primary, modifierKey: KeyboardBindings.Shift });
    if (name === "zoom") b.push({ mouseButton: MouseBindings.Secondary }, { numTouchPoints: 2 });
    return b;
  }
  private applyTool(from: ToolName | null, to: ToolName) {
    for (const group of [this.stackGroup, this.mprGroup]) {
      for (const name of Object.keys(TOOLS) as ToolName[]) {
        // crosshairs need the three MPR views in place: enterMpr turns them on
        if (name === "crosshairs" && (group === this.stackGroup || this.mode !== "mpr")) continue;
        if (from && name !== from && name !== to && name !== "pan" && name !== "zoom" && name !== "scroll") continue;
        const b = this.bindings(name, name === to);
        const toolName = TOOLS[name].toolName;
        if (!b.length && name === "crosshairs") {
          group.setToolEnabled(toolName);
          continue;
        }
        // Cornerstone adds the bindings it is given to the ones a tool already has, so a tool
        // that keeps one whatever is chosen (scroll its wheel, pan, zoom) would also keep the
        // left button from when it was the chosen one, and run together with the next tool.
        // Start each from none.
        group.setToolPassive(toolName, { removeAllBindings: true });
        if (b.length) group.setToolActive(toolName, { bindings: b });
      }
    }
  }

  // ---- what the toolbar calls ----

  useTool(name: ToolName) {
    if (name === this.tool) return;
    if (name === "crosshairs" && this.mode !== "mpr") return;
    this.applyTool(this.tool, name);
    this.tool = name;
    this.grid.dataset.tool = name;
    this.emit();
  }

  async setLayout(i: number, fill = true) {
    if (this.mode === "mpr") await this.exitMpr();
    const { cols, rows } = LAYOUTS[i];
    this.layout = i;
    this.setGrid(cols, rows);
    const n = cols * rows;
    while (this.cells.length > n) this.dropCell(this.cells.pop()!);
    const fresh: Cell[] = [];
    while (this.cells.length < n) {
      const cell = this.makeCell(this.cells.length, "stack", null);
      this.cells.push(cell);
      fresh.push(cell);
    }
    this.refit();
    if (this.current >= this.cells.length) this.current = 0;
    this.frame();
    if (!fill) return this.emit();
    // new viewports show the series after the first one's, in its study
    const firstData = this.cells[0].data;
    const siblings: string[] = firstData ? (await this.seriesOfStudy(firstData.study.ID)) : [];
    const start = Math.max(0, siblings.indexOf(this.cells[0].seriesId ?? ""));
    await Promise.all(fresh.map((cell) => (siblings.length ? this.show(cell, siblings[(start + cell.i) % siblings.length]) : null)));
    if (this.linked) this.syncFrom(this.active());
    this.emit();
  }

  private seriesOfStudyCache = new Map<string, Promise<string[]>>();
  private seriesOfStudy(studyId: string) {
    if (!this.seriesOfStudyCache.has(studyId))
      this.seriesOfStudyCache.set(
        studyId,
        api<any[]>(`studies/${studyId}/series`).then((list) =>
          list.sort((a, b) => Number(a.MainDicomTags.SeriesNumber ?? 1e9) - Number(b.MainDicomTags.SeriesNumber ?? 1e9)).map((s) => s.ID),
        ),
      );
    return this.seriesOfStudyCache.get(studyId)!;
  }

  /** A hanging protocol's plan: this layout, these series in these viewports. */
  async hang(layout: number, series: (string | null)[], linked: boolean, mpr = false) {
    if (this.mode === "mpr") await this.exitMpr();
    // viewports keep nothing of the previous arrangement
    for (const cell of this.cells) this.dropCell(cell);
    this.cells = [];
    this.current = 0;
    // two side by side go one over the other on a screen held upright
    if (LAYOUTS[layout].cols === 2 && LAYOUTS[layout].rows === 1 && this.upright()) layout = LAYOUTS.findIndex((l) => l.cols === 1 && l.rows === 2);
    await this.setLayout(layout, false);
    await Promise.all(this.cells.map((cell, i) => (series[i] ? this.show(cell, series[i]!) : null)));
    for (const cell of this.cells) if (!series[cell.i]) cell.note.textContent = matches(TOUCH) ? "Tap here, then choose a series" : "Drop a series here";
    this.setLinked(linked);
    if (mpr) await this.enterMpr();
    this.cells[0]?.wrap.focus();
  }

  async showSeries(id: string) {
    if (this.mode === "mpr") await this.exitMpr();
    return this.show(this.active(), id);
  }
  async nextSeries(step: number) {
    const cell = this.active();
    if (!cell.data || this.mode === "mpr") return;
    const list = await this.seriesOfStudy(cell.data.study.ID);
    const next = list[list.indexOf(cell.seriesId!) + step];
    if (next) return this.show(cell, next);
  }

  // ---- segmentations: SEG and RTSTRUCT laid over their series ----

  /** The plane an image lies in, from its metadata; null when it does not say. */
  private planeOf(meta: any): ImagePlane | null {
    const origin = tag(meta, "00200032")?.map(Number), cosines = tag(meta, "00200037")?.map(Number), spacing = tag(meta, "00280030")?.map(Number);
    if (origin?.length !== 3 || cosines?.length !== 6 || spacing?.length !== 2) return null;
    const row = cosines.slice(0, 3), column = cosines.slice(3);
    return { origin, row, column, spacing: [spacing[0], spacing[1]], normal: cross(row, column), rows: num(meta, "00280010", 0), columns: num(meta, "00280011", 0) };
  }

  /**
   * Lays a SEG or RTSTRUCT series over the series it was drawn on: shown in the active
   * viewport first if no viewport shows it. Resolves to null, or to why it could not.
   */
  async addSegmentation(id: string): Promise<string | null> {
    const known = this.segs.find((o) => o.seriesId === id);
    if (known) {
      this.setSegmentationVisible(id, true);
      return null;
    }
    try {
      const { study, series } = await this.resolve(id);
      const kind = series.MainDicomTags.Modality;
      if (kind !== "SEG" && kind !== "RTSTRUCT") return `a ${kind || "series"} is not a segmentation`;
      const [instance] = await api<any[]>(`series/${id}/instances`);
      if (!instance) return "this series has no file";
      const response: Response = await api(`instances/${instance.ID}/file`);
      const overlay = readOverlay(await response.arrayBuffer());
      // the series it names, as this archive has it
      const list = await api<any[]>(`studies/${study.ID}/series`);
      const target = list.find((s) => overlay.referencedSeries.includes(s.MainDicomTags.SeriesInstanceUID));
      if (!target) return "the series it was drawn on is not in this study";
      const data = await this.loadSeries(target.ID);
      const entry: Overlay = {
        seriesId: id,
        kind: overlay.kind,
        label: series.MainDicomTags.SeriesDescription || (overlay.kind === "SEG" ? "Segmentation" : overlay.label || "Structure set"),
        target: target.ID,
        visible: true,
        items: [],
        missed: 0,
        rois: [],
        layers: [],
        labelmap: false,
      };
      if (overlay.kind === "SEG") {
        const { layers, missed } = segOnImages(
          overlay,
          data.slots.map((s) => ({ sop: s.instance.MainDicomTags.SOPInstanceUID, frame: s.frame, plane: this.planeOf(s.meta) })),
        );
        if (layers.every((m) => !m)) return "none of its frames lies on an image of the series";
        entry.layers = layers;
        // a color for each segment number (up to 65535), transparent where there is none: for MPR
        const top = Math.max(255, ...overlay.segments.map((sg) => sg.number));
        const lut: Types.ColorLUT = Array.from({ length: top + 1 }, () => [0, 0, 0, 0]);
        for (const sg of overlay.segments) if (sg.number > 0) lut[sg.number] = [...sg.color, 255];
        this.luts.set(id, segmentation.config.color.addColorLUT(lut));
        entry.items = overlay.segments.map((sg) => ({ index: sg.number, label: sg.label, color: sg.color, visible: true }));
        entry.missed = missed;
      } else {
        entry.rois = overlay.rois.filter((r) => r.contours.length);
        if (!entry.rois.length) return "it has no contour";
        entry.items = entry.rois.map((r) => ({ index: r.number, label: r.name, color: r.color, visible: true }));
      }
      this.segs.push(entry);
      if (!this.cells.some((c) => c.data?.series.ID === target.ID)) {
        if (this.mode === "mpr") await this.exitMpr();
        await this.show(this.active(), target.ID);
      } else for (const cell of this.cells) await this.attachSegmentations(cell);
      this.emit();
      return null;
    } catch (e) {
      // what a person can act on: the file, or the server; anything else is a bug and goes on
      if (e instanceof OverlayError || e instanceof HttpError) return e.message;
      throw e;
    }
  }

  private luts = new Map<string, number>();

  /** A SEG as Cornerstone's labelmap, made once: what MPR views show it with. */
  private labelmapOf(o: Overlay, data: Loaded) {
    if (o.labelmap) return;
    const images = imageLoader.createAndCacheDerivedLabelmapImages(data.slots.map((s) => s.imageId));
    images.forEach((image, i) => {
      const layers = o.layers[i];
      if (!layers) return;
      const pixels = image.voxelManager?.getScalarData() ?? image.getPixelData();
      pixels.set(topSegments(layers, pixels.length));
    });
    segmentation.addSegmentations([
      {
        segmentationId: o.seriesId,
        representation: { type: ToolEnums.SegmentationRepresentations.Labelmap, data: { imageIds: images.map((im) => im.imageId) } },
        config: { label: o.label, segments: Object.fromEntries(o.items.map((it) => [it.index, { segmentIndex: it.index, label: it.label }])) },
      },
    ]);
    o.labelmap = true;
  }

  /** The SEGs and RTSTRUCTs drawn on the series a viewport shows, laid on it: a stack
   * viewport draws them itself (on the CPU as on the GPU), an MPR view through Cornerstone's
   * labelmap. */
  private async attachSegmentations(cell: Cell) {
    const id = cell.data?.series.ID;
    this.drawMasks(cell);
    this.drawContours(cell);
    if (!id || cell.kind !== "mpr") return;
    for (const o of this.segs) {
      if (o.kind !== "SEG" || o.target !== id) continue;
      this.labelmapOf(o, cell.data!);
      const type = ToolEnums.SegmentationRepresentations.Labelmap;
      if (!segmentation.state.getSegmentationRepresentations(cell.id, { segmentationId: o.seriesId }).length)
        await segmentation.addLabelmapRepresentationToViewport(cell.id, [{ segmentationId: o.seriesId, config: { colorLUTOrIndex: this.luts.get(o.seriesId) } }]);
      segmentation.config.visibility.setSegmentationRepresentationVisibility(cell.id, { segmentationId: o.seriesId, type }, o.visible);
      for (const item of o.items) segmentation.config.visibility.setSegmentIndexVisibility(cell.id, { segmentationId: o.seriesId, type }, item.index, item.visible);
    }
  }

  /** The SEG masks on a stack viewport's image: filled, their edges solid, laid exactly over
   * the image's pixels whatever the zoom, pan, rotation or flip (a CSS transform from three of
   * its corners as the viewport places them). */
  private drawMasks(cell: Cell) {
    const canvas = cell.masks;
    const data = cell.data;
    const slot = data?.slots[cell.index];
    const shown = cell.kind === "stack" && slot ? this.segs.filter((o) => o.kind === "SEG" && o.visible && o.target === data!.series.ID && o.layers[cell.index]) : [];
    const plane = shown.length ? this.planeOf(slot!.meta) : null;
    if (!plane) {
      canvas.hidden = true;
      cell.masksDrawn = undefined;
      return;
    }
    const { rows, columns } = plane;
    // the pixels only when what they show changed: a pan or a zoom moves the canvas alone
    const drawn = [data!.series.ID, cell.index, this.fill, ...shown.map((o) => `${o.seriesId}:${o.items.filter((it) => it.visible).map((it) => it.index)}`)].join("|");
    if (cell.masksDrawn !== drawn) {
      if (canvas.width !== columns || canvas.height !== rows) Object.assign(canvas, { width: columns, height: rows });
      const out = new ImageData(columns, rows);
      const fill = Math.round(this.fill * 255);
      for (const o of shown) {
        const color = new Map(o.items.filter((it) => it.visible).map((it) => [it.index, it.color]));
        // rising number: where visible segments overlap, the higher one is drawn last, on top;
        // a hidden one leaves the one under it showing
        for (const { segment, mask } of o.layers[cell.index]!) {
          const c = color.get(segment);
          if (!c) continue;
          for (let y = 0, p = 0; y < rows; y++)
            for (let x = 0; x < columns; x++, p++) {
              if (!mask[p]) continue;
              // an edge: a neighbour outside the segment, or the image's border
              const edge = x === 0 || y === 0 || x === columns - 1 || y === rows - 1 || !mask[p - 1] || !mask[p + 1] || !mask[p - columns] || !mask[p + columns];
              const q = p * 4;
              out.data[q] = c[0];
              out.data[q + 1] = c[1];
              out.data[q + 2] = c[2];
              out.data[q + 3] = edge ? 255 : fill;
            }
        }
      }
      canvas.getContext("2d")!.putImageData(out, 0, 0);
      cell.masksDrawn = drawn;
    }
    // image pixel (u, v), its corner, in the patient, then on the screen
    const at = (u: number, v: number) => {
      const w = [0, 1, 2].map((k) => plane.origin[k] + (u - 0.5) * plane.spacing[1] * plane.row[k] + (v - 0.5) * plane.spacing[0] * plane.column[k]);
      return (cell.viewport as any).worldToCanvas(w) as number[];
    };
    const [a, b, c] = [at(0, 0), at(columns, 0), at(0, rows)];
    canvas.style.transform = `matrix(${(b[0] - a[0]) / columns}, ${(b[1] - a[1]) / columns}, ${(c[0] - a[0]) / rows}, ${(c[1] - a[1]) / rows}, ${a[0]}, ${a[1]})`;
    canvas.hidden = false;
  }

  /** The contours of the RTSTRUCTs drawn on the series a viewport shows, where its plane cuts
   * them: whole on their own slice, as lines across them in another plane. */
  private drawContours(cell: Cell) {
    const svg = cell.contours;
    const id = cell.data?.series.ID;
    const shown = this.segs.filter((o) => o.kind === "RTSTRUCT" && o.visible && o.target === id);
    if (!shown.length || cell.kind === "3d") {
      if (svg.childElementCount) svg.replaceChildren();
      return;
    }
    const viewport = cell.viewport as any;
    const camera = viewport.getCamera();
    const normal = camera.viewPlaneNormal as number[];
    const slot = cell.data!.slots[cell.kind === "stack" ? cell.index : 0];
    // a contour belongs to the slice it lies within: half the slice thickness either way
    const thickness = cell.kind === "stack" ? num(slot?.meta, "00180050", 1) || 1 : Math.max(1, SLABS[cell.slab].mm || num(slot?.meta, "00180050", 1));
    const point = cell.kind === "stack" ? (tag(slot.meta, "00200032")?.map(Number) ?? camera.focalPoint) : camera.focalPoint;
    const at = (p: number[]) => viewport.worldToCanvas(p).map((v: number) => v.toFixed(1)).join(",");
    const parts: string[] = [];
    for (const o of shown)
      for (const roi of o.rois) {
        const item = o.items.find((it) => it.index === roi.number);
        if (!item?.visible) continue;
        const color = `rgb(${roi.color.join(",")})`;
        for (const contour of roi.contours) {
          const { polygon, segments } = contourCut(contour, point, normal, thickness);
          if (polygon) parts.push(`<${contour.closed ? "polygon" : "polyline"} points="${polygon.map(at).join(" ")}" stroke="${color}" fill="${contour.closed ? color : "none"}" fill-opacity="${(this.fill / 3).toFixed(2)}"/>`);
          for (const [a, b] of segments) parts.push(`<polyline points="${at(a)} ${at(b)}" stroke="${color}" fill="none"/>`);
        }
      }
    svg.innerHTML = parts.join("");
  }

  setSegmentationVisible(id: string, visible: boolean, index?: number) {
    const o = this.segs.find((x) => x.seriesId === id);
    if (!o) return;
    if (index === undefined) o.visible = visible;
    else for (const item of o.items) if (item.index === index) item.visible = visible;
    for (const cell of this.cells) {
      if (cell.data?.series.ID !== o.target) continue;
      if (o.kind === "SEG" && cell.kind === "mpr" && o.labelmap) {
        const spec = { segmentationId: id, type: ToolEnums.SegmentationRepresentations.Labelmap };
        if (index === undefined) segmentation.config.visibility.setSegmentationRepresentationVisibility(cell.id, spec, visible);
        else segmentation.config.visibility.setSegmentIndexVisibility(cell.id, spec, index, visible);
      }
      this.drawMasks(cell);
      this.drawContours(cell);
    }
    this.engine.render();
    this.emit();
  }

  /** How opaque segments are filled, 0 to 1; outlines stay. */
  setFill(fill: number) {
    this.fill = Math.min(1, Math.max(0, fill));
    segmentation.config.style.setStyle({ type: ToolEnums.SegmentationRepresentations.Labelmap }, { fillAlpha: this.fill, fillAlphaInactive: this.fill, renderOutline: true, outlineWidth: 1 });
    for (const cell of this.cells) {
      this.drawMasks(cell);
      this.drawContours(cell);
    }
    this.engine.render();
    this.emit();
  }

  removeSegmentation(id: string) {
    const o = this.segs.find((x) => x.seriesId === id);
    if (!o) return;
    this.segs = this.segs.filter((x) => x !== o);
    if (o.labelmap) {
      for (const cell of this.cells) segmentation.removeSegmentationRepresentations(cell.id, { segmentationId: id }, true);
      segmentation.removeSegmentation(id);
    }
    for (const cell of this.cells) {
      this.drawMasks(cell);
      this.drawContours(cell);
    }
    this.engine.render();
    this.emit();
  }

  // ---- key images: marked here, saved as a Key Object Selection of their study ----

  private keyOfSlot(slot: Slot | null) {
    if (!slot) return undefined;
    const sop = slot.instance.MainDicomTags.SOPInstanceUID;
    return this.keyMarks.get(`${sop}/${slot.frame}`) ?? this.keyMarks.get(`${sop}/0`);
  }

  /** The key images the study's Key Object Selections name, read once. */
  private loadKeys(study: any) {
    if (this.keysOf.has(study.ID)) return;
    this.keysOf.set(
      study.ID,
      (async () => {
        const list = await api<any[]>(`studies/${study.ID}/series`);
        const label = (uid: string) => {
          const s = list.find((x) => x.MainDicomTags.SeriesInstanceUID === uid);
          return s ? `${s.MainDicomTags.Modality || ""} ${s.MainDicomTags.SeriesNumber ?? ""} ${s.MainDicomTags.SeriesDescription || ""}`.trim() : "Another series";
        };
        for (const ko of list.filter((x) => x.MainDicomTags.Modality === "KO")) {
          const base = new URL(`studies/${study.MainDicomTags.StudyInstanceUID}/series/${ko.MainDicomTags.SeriesInstanceUID}/`, WEB);
          for (const meta of await api<any[]>("metadata", {}, base)) {
            const seriesOf = new Map<string, string>();
            for (const ev of tag(meta, "0040A375") ?? [])
              for (const se of tag(ev, "00081115") ?? []) for (const sop of tag(se, "00081199") ?? []) seriesOf.set(first(sop, "00081155"), first(se, "0020000E"));
            for (const item of tag(meta, "0040A730") ?? []) {
              if (first(item, "0040A040") !== "IMAGE") continue;
              const ref = (tag(item, "00081199") ?? [])[0];
              const sop = ref && first(ref, "00081155");
              if (!sop) continue;
              const frame = num(ref, "00081160", 0);
              const seriesUid = seriesOf.get(sop) ?? "";
              const id = `${sop}/${frame}`;
              const known = this.keyMarks.get(id);
              // marked here before the saved ones arrived: it is saved already, not saved again
              if (known) known.saved = true;
              else
                this.keyMarks.set(id, {
                  id, study: study.ID, sop, frame, instance: null, seriesUid, label: label(seriesUid), saved: true,
                  seriesId: list.find((x) => x.MainDicomTags.SeriesInstanceUID === seriesUid)?.ID ?? null,
                });
            }
          }
        }
        this.cells.forEach((c) => this.overlays(c));
        this.emit();
      })().catch((e: Error) => {
        // the study is shown without them, the page says so, and they are asked again later
        this.keysOf.delete(study.ID);
        this.onKeysFailed?.(e.message);
      }),
    );
  }

  /**
   * Marks the active viewport's image as a key image, or takes a mark not saved yet off.
   * Resolves to why it did nothing, if it did nothing.
   */
  toggleKey(): string | null {
    const cell = this.active();
    const slot = cell?.kind === "stack" ? cell.data?.slots[cell.index] : null;
    if (!cell?.data || !slot) return "Key images are marked on an image as acquired, not in a reformatted plane";
    const known = this.keyOfSlot(slot);
    if (known?.saved) return "This key image is saved in the study: delete its key image series to take it off";
    if (known) this.keyMarks.delete(known.id);
    else {
      const sop = slot.instance.MainDicomTags.SOPInstanceUID;
      const st = cell.data.series.MainDicomTags;
      const id = `${sop}/${slot.frames > 1 ? slot.frame : 0}`;
      this.keyMarks.set(id, {
        id, study: cell.data.study.ID, sop, frame: slot.frames > 1 ? slot.frame : 0, instance: slot.instance.ID,
        seriesUid: st.SeriesInstanceUID, seriesId: cell.data.series.ID, saved: false,
        label: `${`${st.Modality || ""} ${st.SeriesNumber ?? ""} ${st.SeriesDescription || ""}`.trim()} · image ${cell.index + 1}${slot.frames > 1 ? `, frame ${slot.frame}` : ""}`,
      });
    }
    this.overlays(cell);
    this.emit();
    return null;
  }

  /** Takes off a mark not saved yet. */
  unmarkKey(id: string) {
    if (this.keyMarks.get(id)?.saved !== false) return;
    this.keyMarks.delete(id);
    this.cells.forEach((c) => this.overlays(c));
    this.emit();
  }

  /** The marks not saved yet, saved as one Key Object Selection a study, with this
   * description. Resolves to how many were saved, or to why not (the marks then stay, not
   * saved). A mark the study's saved ones already hold is not saved again. */
  async saveKeys(description: string): Promise<{ saved: number } | { why: string }> {
    if (this.savingKeys) return { why: "The key images are being saved" };
    this.savingKeys = true;
    try {
      return await this.saveKeysNow(description);
    } finally {
      this.savingKeys = false;
    }
  }

  private async saveKeysNow(description: string): Promise<{ saved: number } | { why: string }> {
    // the saved ones read first: a mark made before they arrived may be one of them
    const marked = new Set([...this.keyMarks.values()].filter((k) => !k.saved).map((k) => k.study));
    await Promise.all([...marked].map((study) => this.keysOf.get(study)));
    const pending = [...this.keyMarks.values()].filter((k) => !k.saved);
    const studies = [...new Set(pending.map((k) => k.study))];
    let saved = 0;
    for (const study of studies) {
      const mine = pending.filter((k) => k.study === study);
      try {
        await api(`studies/${study}/key-images`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ Images: mine.map((k) => (k.frame ? { ID: k.instance, Frame: k.frame } : k.instance)), Description: description.trim() }),
        });
      } catch (e) {
        if (e instanceof HttpError) return { why: e.message };
        throw e;
      }
      for (const k of mine) k.saved = true;
      saved += mine.length;
    }
    this.cells.forEach((c) => this.overlays(c));
    this.emit();
    return { saved };
  }

  /** Shows a key image in the active viewport. */
  async goToKey(id: string) {
    const k = this.keyMarks.get(id);
    if (!k?.seriesId) return;
    if (this.mode === "mpr") await this.exitMpr();
    const data = await this.loadSeries(k.seriesId);
    const at = data.slots.findIndex((s) => s.instance.MainDicomTags.SOPInstanceUID === k.sop && (!k.frame || s.frame === k.frame));
    if (at < 0) return;
    const cell = this.active();
    if (cell.seriesId === k.seriesId && cell.kind === "stack") this.go(at);
    else await this.show(cell, k.seriesId, at);
  }

  // ---- MPR ----

  /** The series as a volume, made and loading once. */
  private async volumeOf(data: Loaded) {
    const volumeId = `cornerstoneStreamingImageVolume:${data.series.ID}`;
    if (!cache.getVolume(volumeId)) {
      const volume = await volumeLoader.createAndCacheVolume(volumeId, { imageIds: data.slots.map((s) => s.imageId) });
      (volume as any).load?.();
      imageQueue.next(outward(data.slots.length, data.slots.length >> 1).map((i) => data.slots[i].imageId));
    }
    return volumeId;
  }

  /** Whether a series can be shown in other planes: enough slices, WebGL. */
  private planesPossible(data: Loaded | null) {
    return !getShouldUseCPURendering() && !!data && data.slots.length >= 8 && data.slots.every((s) => s.frames === 1);
  }

  // ---- viewports: their plane, adding and removing them ----

  /** One viewport's plane: its series as acquired, or a plane of its volume. */
  async setPlane(plane: Plane, cell = this.active()) {
    if (this.mode === "mpr" || !cell.data) return;
    if (plane !== "original" && !this.planesPossible(cell.data)) {
      cell.planeSelect.value = String(PLANES.findIndex((p) => p.plane === planeOf(cell)));
      cell.note.textContent = getShouldUseCPURendering() ? "Other planes need WebGL" : "Other planes need a series of at least 8 slices";
      setTimeout(() => (cell.note.textContent = ""), 2500);
      return;
    }
    const data = cell.data;
    const next =
      plane === "original"
        ? this.makeCell(cell.i, "stack", null, "stack", cell.wrap)
        : plane === "3d"
          ? this.makeCell(cell.i, "3d", null, "3d", cell.wrap)
          : this.makeCell(cell.i, "mpr", plane, "stack", cell.wrap);
    next.invert = cell.invert;
    this.dropCell(cell);
    this.cells[cell.i] = next;
    this.frame();
    this.refit();
    if (plane === "original") await this.show(next, data.series.ID);
    else {
      Object.assign(next, { seriesId: data.series.ID, data, count: 1 });
      this.offer(next);
      next.note.textContent = "Loading the volume…";
      this.emit();
      try {
        const volumeId = await this.volumeOf(data);
        await (next.viewport as Types.IVolumeViewport).setVolumes([{ volumeId }]);
        next.note.textContent = "";
        if (plane === "3d") {
          const renders = rendersOf(data);
          next.presetSelect.replaceChildren(...renders.map((r, j) => Object.assign(document.createElement("option"), { value: String(j), textContent: r.name })));
          this.setPreset(0, next);
        } else if (next.invert) (next.viewport as any).setProperties({ invert: true });
        next.viewport.render();
        this.measureFit(next);
      } catch {
        next.note.textContent = "This series can't be shown in that plane";
      }
    }
    this.overlays(next);
    this.emit();
  }

  private layoutFor(n: number) {
    return n <= 1 ? 0 : n === 2 ? 1 : n === 3 ? 4 : n === 4 ? 3 : 5;
  }

  /** One more viewport: the active series in `plane`, or the study's next series not yet
   * shown. Without a choice, the next plane of the active series not yet on screen (sagittal,
   * coronal, axial) if it has the slices for it, else the next series. */
  async addView(choice: { plane?: Exclude<Plane, "original">; nextSeries?: boolean } = {}) {
    if (this.mode === "mpr") await this.exitMpr();
    if (this.cells.length >= 6) return;
    const active = this.active();
    const keep = this.cells.map((c) => ({ seriesId: c.seriesId, plane: planeOf(c) }));
    let seriesId = active.seriesId;
    let plane: Exclude<Plane, "original"> | null = choice.plane ?? null;
    if (!plane && !choice.nextSeries && this.planesPossible(active.data)) {
      const onScreen = this.cells.filter((c) => c.seriesId === active.seriesId).map((c) => c.orientation);
      plane = (["sagittal", "coronal", "axial"] as const).find((p) => !onScreen.includes(p)) ?? null;
    }
    if (!plane) {
      const shown = this.cells.map((c) => c.seriesId);
      const studyId = active.data?.study.ID;
      const list = studyId ? await this.seriesOfStudy(studyId) : [];
      const after = list.indexOf(active.seriesId ?? "");
      seriesId = [...list.slice(after + 1), ...list.slice(0, after + 1)].find((id) => !shown.includes(id)) ?? active.seriesId;
    }
    await this.hang(this.layoutFor(keep.length + 1), [...keep.map((k) => k.seriesId), seriesId], this.linked);
    // the planes the viewports had stay as they were
    for (const [i, k] of keep.entries()) if (k.plane !== "original") await this.setPlane(k.plane, this.cells[i]);
    const added = this.cells[this.cells.length - 1];
    if (plane && added) await this.setPlane(plane, added);
    this.activate(this.cells.length - 1);
  }

  /** Remove a viewport; the others close up. */
  async removeView(cell: Cell) {
    if (this.cells.length <= 1) return;
    const keep = this.cells.filter((c) => c !== cell).map((c) => ({ seriesId: c.seriesId, plane: planeOf(c) }));
    await this.hang(this.layoutFor(keep.length), keep.map((k) => k.seriesId), this.linked);
    for (const [i, k] of keep.entries()) if (k.plane !== "original") await this.setPlane(k.plane, this.cells[i]);
  }

  /** Into MPR; if the volume can't be built, back to the stacks as they were. */
  async enterMpr(): Promise<string | null> {
    try {
      await this.buildMpr();
      return null;
    } catch (e: any) {
      this.loadingVolume = false;
      await this.exitMpr();
      return e?.message || "MPR failed";
    }
  }

  private async buildMpr() {
    const source = this.active();
    if (this.mode === "mpr" || !source.data || source.data.slots.length < 8 || getShouldUseCPURendering()) return;
    const data = source.data;
    this.stackLayout = this.layout;
    this.stackSeries = this.cells.map((c) => c.seriesId ?? "");
    this.loadingVolume = true;
    this.emit();
    for (const cell of this.cells) this.dropCell(cell);
    this.cells = [];
    this.mode = "mpr";
    this.setGrid(2, 2);
    const planes: Orientation[] = ["axial", "sagittal", "coronal", "coronal"];
    this.cells = planes.map((o, i) => this.makeCell(i, "mpr", o));
    this.current = 0;
    this.frame();
    this.refit();
    const volumeId = await this.volumeOf(data);
    for (const cell of this.cells) {
      Object.assign(cell, { seriesId: data.series.ID, data, count: 1 });
      this.offer(cell);
    }
    await setVolumesForViewports(this.engine, [{ volumeId }], this.cells.map((c) => c.id));
    // the fourth view: the whole volume as a coronal MIP, like a radiograph
    this.setSlab(SLABS.length - 1, this.cells[3]);
    // crosshairs first, on the left button: moving them is what MPR is for
    this.applyTool(this.tool, "crosshairs");
    this.tool = "crosshairs";
    this.grid.dataset.tool = "crosshairs";
    this.loadingVolume = false;
    for (const cell of this.cells) await this.attachSegmentations(cell);
    this.engine.render();
    this.refit();
    this.emit();
  }

  async exitMpr() {
    if (this.mode !== "mpr") return;
    this.mprGroup.setToolDisabled(CrosshairsTool.toolName);
    for (const cell of this.cells) this.dropCell(cell);
    this.cells = [];
    this.mode = "stack";
    if (this.tool === "crosshairs") {
      this.tool = "windowLevel";
      this.applyTool(null, "windowLevel");
    }
    const { cols, rows } = LAYOUTS[this.stackLayout];
    this.layout = this.stackLayout;
    this.setGrid(cols, rows);
    this.cells = Array.from({ length: cols * rows }, (_, i) => this.makeCell(i, "stack", null));
    this.current = 0;
    this.frame();
    this.refit();
    await Promise.all(this.cells.map((cell, i) => (this.stackSeries[i] ? this.show(cell, this.stackSeries[i]) : null)));
    this.emit();
  }

  setSlab(i: number, cell = this.active()) {
    if (cell.kind !== "mpr") return;
    const vp = cell.viewport as Types.IVolumeViewport;
    cell.slab = i;
    cell.slabSelect.value = String(i);
    const mm = SLABS[i].mm;
    vp.setBlendMode(mm ? Enums.BlendModes.MAXIMUM_INTENSITY_BLEND : Enums.BlendModes.COMPOSITE);
    if (mm) vp.setSlabThickness(mm);
    else vp.resetSlabThickness();
    vp.render();
    this.overlays(cell);
  }

  // ---- image ----

  go(i: number) {
    const cell = this.active();
    if (cell.kind !== "stack" || !cell.data) return;
    const n = Math.max(0, Math.min(cell.data.slots.length - 1, i));
    const vp = cell.viewport as Types.IStackViewport;
    if (n === vp.getCurrentImageIdIndex()) return;
    this.loadAround(cell, n);
    vp.setImageIdIndex(n);
  }
  step(n: number) {
    const cell = this.active();
    if (cell.kind === "3d") return;
    if (cell.kind === "video") return cell.video?.step(n);
    if (cell.kind === "stack") this.go(cell.index + n);
    else utilities.scroll(cell.viewport as any, { delta: n });
  }
  first() {
    this.go(0);
  }
  last() {
    this.go(this.active().count - 1);
  }

  setPreset(i: number, cell = this.active()) {
    if (cell.kind === "3d") {
      const render = rendersOf(cell.data)[i];
      if (!render) return;
      cell.preset = i;
      cell.presetSelect.value = String(i);
      (cell.viewport as any).setProperties({ preset: render.preset });
      cell.viewport.render();
      this.overlays(cell);
      return this.emit();
    }
    const preset = cell.presets[i];
    if (!preset || cell.kind === "video") return;
    const w = preset.window;
    const range = w ? utilities.windowLevel.toLowHighRange(w.width, w.center) : preset.spread ? spreadOf(this.valuesOn(cell), preset.spread) : null;
    if (preset.spread && !range) {
      // the menu goes back to what the image is shown in
      cell.presetSelect.value = cell.preset >= 0 ? String(cell.preset) : "";
      cell.note.textContent = "The image has no range of values to spread yet";
      setTimeout(() => (cell.note.textContent = ""), 2500);
      return;
    }
    cell.preset = i;
    cell.presetRange = range;
    cell.presetSelect.value = String(i);
    const vp = cell.viewport as any;
    if (range) vp.setProperties({ voiRange: range });
    else {
      vp.resetProperties();
      vp.setProperties({ invert: cell.invert });
    }
    vp.render();
    this.emit();
  }
  /** The window presets the server keeps, read or changed: each image offers those that fit it
   * (lib/window-presets.ts). */
  setPresets(lists: PresetLists | undefined) {
    this.presets = lists;
    for (const cell of this.cells) this.offer(cell);
    this.emit();
  }
  /** Fills an image's preset menu for what it shows. One shown in a preset that is gone keeps
   * its window, as one of none. */
  private offer(cell: Cell) {
    if (cell.kind === "3d" || cell.kind === "video") return;
    const slots = cell.data?.slots ?? [];
    const next = slots.length ? presetMenu(this.presets, slots[Math.min(cell.index, slots.length - 1)].meta) : [IMAGE_WINDOW];
    if (cell.preset > 0) {
      cell.preset = next.findIndex((p) => samePreset(p, cell.presets[cell.preset]));
      if (cell.preset < 0) cell.presetRange = null;
    }
    // the same menu again: nothing to draw
    if (next.length !== cell.presets.length || !next.every((p, i) => samePreset(p, cell.presets[i])))
      cell.presetSelect.replaceChildren(...next.map((p, j) => Object.assign(document.createElement("option"), { value: String(j), textContent: p.name })));
    cell.presets = next;
    cell.presetSelect.value = cell.preset >= 0 ? String(cell.preset) : "";
  }
  /** Values of what a viewport shows, some 100,000 of them, spread over it: the image on screen,
   * or for a plane of a volume the slices of it that are loaded. */
  private valuesOn(cell: Cell): Float64Array {
    const images: Types.IImage[] =
      cell.kind === "stack"
        ? [(cell.viewport as Types.IStackViewport).getCornerstoneImage()].filter(Boolean)
        : (cell.data?.slots ?? []).map((s) => cache.getImage(s.imageId)).filter((x): x is Types.IImage => !!x);
    // 24 slices tell a volume's values as well as every one
    const taken = images.filter((_, i) => i % Math.ceil(images.length / 24) === 0);
    const each = 100_000 / Math.max(1, taken.length);
    const out: number[] = [];
    for (const image of taken) {
      const values = image.getPixelData();
      // values as the window takes them: after the modality rescale, which the loader applies
      const [slope, intercept] = image.isPreScaled ? [1, 0] : [image.slope ?? 1, image.intercept ?? 0];
      // pixels that fill the image where nothing was measured (PS3.3 C.7.5.1.1.2)
      const meta = cell.data?.slots.find((s) => s.imageId === image.imageId)?.meta;
      const padding = meta?.["00280120"]?.Value?.[0];
      const fill = padding == null ? NaN : Number(padding) * num(meta, "00281053", 1) + num(meta, "00281052", 0);
      const step = Math.max(1, Math.floor(values.length / each));
      for (let i = 0; i < values.length; i += step) {
        const v = values[i] * slope + intercept;
        if (Number.isFinite(v) && v !== fill) out.push(v);
      }
    }
    return Float64Array.from(out);
  }
  /** The active image's window as it is now, rounded; null when it has none. */
  currentWindow(cell = this.active()): { width: number; center: number } | null {
    if (!cell || cell.kind === "3d" || cell.kind === "video") return null;
    const voi = (cell.viewport as any).getProperties?.()?.voiRange;
    if (!voi) return null;
    const wl = utilities.windowLevel.toWindowLevel(voi.lower, voi.upper);
    return { width: Math.max(1, Math.round(wl.windowWidth)), center: Math.round(wl.windowCenter) };
  }
  toggleInvert(cell = this.active()) {
    if (cell.kind === "3d") return;
    cell.invert = !cell.invert;
    (cell.viewport as any).setProperties({ invert: cell.invert });
    cell.viewport.render();
    this.emit();
  }
  /** Turn the image by `degrees`: 90 to the right, -90 to the left. */
  rotate(degrees = 90, cell = this.active()) {
    cell.rotation = (((cell.rotation + degrees) % 360) + 360) % 360;
    cell.viewport.setViewPresentation({ rotation: cell.rotation });
    cell.viewport.render();
    this.overlays(cell);
  }
  // as seen on screen: on an image turned a quarter, left-right is the image's up-down
  flip(which: "horizontal" | "vertical", cell = this.active()) {
    let key: "flipHorizontal" | "flipVertical" = which === "horizontal" ? "flipHorizontal" : "flipVertical";
    if (cell.rotation % 180 === 90) key = key === "flipHorizontal" ? "flipVertical" : "flipHorizontal";
    cell.viewport.setCamera({ [key]: !cell.viewport.getCamera()[key] });
    cell.viewport.render();
    this.overlays(cell);
  }
  reset(cell = this.active()) {
    cell.viewport.resetCamera();
    cell.rotation = 0;
    this.measureFit(cell);
    this.setPreset(0, cell);
  }
  setLinked(on: boolean) {
    this.linked = on;
    if (on) this.syncFrom(this.active());
    this.emit();
  }
  setOverlays(on: boolean) {
    this.overlaysOn = on;
    this.grid.classList.toggle("no-overlays", !on);
    this.emit();
  }
  /** Remove every measurement (saved as removed); what was removed, for an undo. */
  clearMeasurements() {
    const removed = [...annotation.state.getAllAnnotations()];
    for (const a of removed) this.studyOf(a);
    annotation.state.removeAllAnnotations();
    this.cells.forEach((c) => c.viewport.render());
    return removed;
  }
  /** Remove the selected measurements; what was removed, for `restoreMeasurements`. */
  removeSelected() {
    const removed: any[] = annotation.selection
      .getAnnotationsSelected()
      .map((uid) => annotation.state.getAnnotation(uid))
      .filter(Boolean);
    for (const a of removed) {
      this.studyOf(a);
      annotation.state.removeAnnotation(a.annotationUID);
    }
    // what is gone is no longer selected
    annotation.selection.deselectAnnotation();
    this.cells.forEach((c) => c.viewport.render());
    this.emit();
    return removed;
  }

  /** What Escape leaves, the innermost first: a measurement being drawn (it is dropped; a
   * handle being moved just stops), then the selection, then a tool other than the one the
   * viewer starts with. `null` when there was nothing to leave. */
  escape(): "drawing" | "selection" | "tool" | null {
    const finished = new Set(this.drawn);
    let stopped = false;
    for (const cell of this.cells) {
      const uid = cancelActiveManipulations(cell.element);
      if (!uid) continue;
      stopped = true;
      // Cornerstone ends a drawing by keeping it as it stands; an unfinished one is not wanted
      if (!finished.has(uid)) {
        this.drawn.delete(uid);
        annotation.state.removeAnnotation(uid);
      }
    }
    if (stopped) {
      this.cells.forEach((c) => c.viewport.render());
      return "drawing";
    }
    if (annotation.selection.getAnnotationsSelected().length) {
      annotation.selection.deselectAnnotation();
      this.cells.forEach((c) => c.viewport.render());
      this.emit();
      return "selection";
    }
    const first: ToolName = matchMedia("(pointer: coarse)").matches ? "scroll" : "windowLevel";
    if (this.tool !== first && !(this.tool === "crosshairs" && this.mode === "mpr")) {
      this.useTool(first);
      return "tool";
    }
    return null;
  }

  /** Put measurements back, as `clearMeasurements` returned them. */
  restoreMeasurements(list: any[]) {
    const studies = new Set<string>();
    for (const a of list) {
      if (annotation.state.getAnnotation(a.annotationUID)) continue;
      a.invalidated = true;
      annotation.state.addAnnotation(a, undefined as any);
      this.drawn.add(a.annotationUID);
      const study = this.studyOf(a);
      if (study) studies.add(study);
    }
    for (const study of studies) this.saveSoon(study);
    this.cells.forEach((c) => c.viewport.render());
  }
  cine(on?: boolean, cell = this.active()) {
    on ??= !cell.playing;
    if (cell.kind === "video") {
      cell.video?.toggle(on);
      cell.playing = !!cell.video?.playing();
      return this.emit();
    }
    if (cell.count < 2 || cell.kind === "3d") return;
    cell.playing = on;
    if (on) {
      // as the file's Cine module says (viewer/cine.ts), at the rate of its first image
      const slot = cell.data?.slots[cell.kind === "stack" ? cell.index : 0];
      const cine = playback(slot?.meta, slot?.frames ?? cell.count);
      toolUtilities.cine.playClip(cell.element, {
        framesPerSecond: cine.fps,
        ...(cine.frameTimeVector && slot?.frames === cell.count ? { frameTimeVector: cine.frameTimeVector } : {}),
        loop: true,
        bounce: cine.sweep,
      });
    } else toolUtilities.cine.stopClip(cell.element);
    this.emit();
  }
  /** The active viewport as drawn (image, measurements and text), as a PNG. */
  exportImage() {
    const cell = this.active();
    const canvas = cell.element.querySelector("canvas");
    if (!canvas) return;
    const out = document.createElement("canvas");
    out.width = canvas.width;
    out.height = canvas.height;
    const ctx = out.getContext("2d")!;
    ctx.drawImage(canvas, 0, 0);
    // the measurements are an SVG layer over the canvas
    const svg = cell.element.querySelector("svg");
    const finish = () => {
      const a = document.createElement("a");
      const st = cell.data?.series.MainDicomTags ?? {};
      a.download = `${st.Modality || "image"}-${st.SeriesNumber ?? ""}-${cell.index + 1}.png`;
      a.href = out.toDataURL("image/png");
      a.click();
    };
    if (!svg) return finish();
    const img = new Image();
    img.onload = () => {
      ctx.drawImage(img, 0, 0, out.width, out.height);
      finish();
    };
    img.onerror = finish;
    img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
  }
}
