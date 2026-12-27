// The viewer screen, laid out like a reading workstation: one toolbar of labelled tools (a
// caret where a tool has variants), the patient's studies and series on the left, the
// viewports filling the rest. Every action has a tooltip naming its key.

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Angle,
  ArrowLeft,
  ArrowLeftRight,
  ArrowUpDown,
  Axis3d,
  Box,
  Check,
  ChevronDown,
  Circle,
  Contrast,
  Crosshair,
  Diameter,
  Download,
  Ellipsis,
  Eraser,
  ImageDown,
  Info,
  Keyboard,
  LayoutGrid,
  SquarePlus,
  Link2,
  Maximize,
  Minimize,
  Move,
  PanelLeft,
  Pause,
  Pipette,
  Pointer,
  Play,
  RotateCcw,
  RotateCw,
  Ruler,
  ScanSearch,
  Spline,
  Square,
  SunMoon,
  Tags,
  X,
  ZoomIn,
  GalleryVerticalEnd,
  Trash2,
  ScanLine,
  Shapes,
  SlidersHorizontal,
  Star,
  MoveUpRight,
  Plus,
  Settings2,
} from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Kbd } from "@/components/ui/kbd";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Separator } from "@/components/ui/separator";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "sonner";
import { Logo } from "@/components/app-header";
import { api, formatDate, personName } from "@/lib/api";
import { COMPACT, matches, TOUCH, UPRIGHT, useMedia } from "@/lib/media";
import { DownloadLink } from "@/components/download-link";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { tagRows } from "@/lib/dicom-tags";
import { href } from "@/lib/route";
import { authOn, useSession } from "@/lib/session";
import { addPreset, useRefreshPresets, useWindowPresets } from "@/lib/window-presets";
import { applyTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";
import { initCornerstone, LAYOUTS, renderingMode, setRenderingMode, Viewer, type ToolName, type ViewerState } from "@/viewer/controller";
import { isSegmentation, StudyBrowser, type Registry } from "@/viewer/study-browser";
import { SegmentsPanel } from "@/viewer/segments-panel";
import { KeyImagesPanel } from "@/viewer/key-images-panel";
import { PdfDialog, type OpenDocument } from "@/components/pdf-dialog";
import { isDocument } from "@/lib/documents";
import { autoApply, fetchUserProtocols, plans, studyContext, type Plan, type Protocol, type StudyContext } from "@/viewer/hanging";
import { ProtocolMenu } from "@/viewer/protocol-menu";
import { PRODUCT } from "@/lib/product";

// the measurements, each its own toolbar button; keys after their names
const MEASURE: { tool: ToolName; label: string; short: string; key: string; Icon: typeof Ruler; hint: string }[] = [
  { tool: "length", label: "Length", short: "Length", key: "L", Icon: Ruler, hint: "distance in mm" },
  { tool: "angle", label: "Angle", short: "Angle", key: "A", Icon: Angle, hint: "between two lines" },
  { tool: "cobb", label: "Cobb angle", short: "Cobb", key: "C", Icon: Spline, hint: "between two separate lines" },
  { tool: "bidirectional", label: "Bidirectional", short: "Bidir.", key: "B", Icon: Diameter, hint: "long and short axis" },
  { tool: "ellipse", label: "Ellipse ROI", short: "Ellipse", key: "E", Icon: Circle, hint: "area, mean, std" },
  { tool: "rectangle", label: "Rectangle ROI", short: "Rectangle", key: "⇧ E", Icon: Square, hint: "area, mean, std" },
  { tool: "probe", label: "Pixel value", short: "Value", key: "D", Icon: Pipette, hint: "the HU (density) at a point" },
  { tool: "arrow", label: "Arrow", short: "Arrow", key: "⇧ A", Icon: MoveUpRight, hint: "pointing at something, with a label" },
];

const SHORTCUTS: [string, string][] = [
  ["Wheel, ↑ ↓", "Previous or next image"],
  ["Page Up / Down", "Ten images back or forward"],
  ["[ ]", "Previous or next series"],
  ["W", "Window/level"],
  ["P", "Pan"],
  ["Z", "Zoom"],
  ["M", "Magnifier: hold over a spot, wheel for more or less"],
  ["L A C B", "Length, angle, Cobb angle, bidirectional"],
  ["E, ⇧ E", "Ellipse ROI, rectangle ROI"],
  ["D", "Pixel value (density, HU)"],
  ["Delete", "Remove the selected measurement (click or tap one to select it)"],
  ["⇧ Delete", "Remove all measurements"],
  ["R, ⇧ R", "Rotate right, left"],
  ["H, V", "Flip horizontal, vertical"],
  ["I", "Invert"],
  ["0", "Reset the view"],
  ["1 – 9", "Window presets: the first nine this image offers"],
  ["N", "New view"],
  ["X", "3 planes (axial, sagittal, coronal) on or off"],
  ["S", "Sync: scroll the viewports together"],
  ["G", "Reference lines: where the active image cuts the other viewports"],
  ["K", "Mark the image as a key image, or unmark one not saved yet"],
  ["Space", "Play or stop"],
  ["O", "Show or hide the text on the images"],
  ["T", "DICOM tags"],
  ["F", "Full screen"],
  ["Double click", "Reset the view"],
  ["Drag a series", "Show it in that viewport"],
  ["Middle drag, Shift drag", "Pan, whatever tool is chosen"],
  ["Right drag", "Zoom, whatever tool is chosen"],
  ["In a 3D view", "Drag to turn it, wheel or right drag to zoom"],
  ["On a touch screen", "One finger runs the chosen tool; two fingers pinch to zoom and drag to pan"],
  [", .", "Previous or next hanging protocol"],
  ["Esc", "Drop the measurement being drawn, then deselect, then go back to the starting tool"],
];

const GESTURES: [string, string][] = [
  ["One finger", "Runs the chosen tool: Scroll goes through the images, Window changes brightness and contrast"],
  ["Two fingers", "Pinch to zoom, drag to pan, whatever tool is chosen"],
  ["Double tap", "Reset the view"],
  ["Tap a measurement", "Select it: its ends can be dragged, and Delete shows"],
  ["⋯ on a viewport", "Its plane or 3D, its window, or remove it"],
  ["Tap a viewport, then a series", "Show the series there"],
  ["In a 3D view", "One finger turns it, two zoom"],
];

type Tb = { label: string; tip?: string; Icon: typeof Ruler; shortcut?: string; active?: boolean; disabled?: boolean; onClick?: () => void };

const toolClass = (active?: boolean) =>
  cn(
    "flex h-12 min-w-11 flex-col compact:min-w-10 items-center justify-center gap-0.5 rounded-md px-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:pointer-events-none disabled:opacity-35",
    active && "bg-selection-soft text-selection hover:bg-selection-soft hover:text-selection",
  );

function Tip({ label, shortcut, children }: { label: string; shortcut?: string; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent side="bottom" className="flex items-center gap-2">
        {label}
        {shortcut && <Kbd>{shortcut}</Kbd>}
      </TooltipContent>
    </Tooltip>
  );
}

// a tool of the toolbar: the icon over its name
function ToolBtn({ label, tip, Icon, shortcut, active, disabled, onClick, className }: Tb & { className?: string }) {
  return (
    <Tip label={tip ?? label} shortcut={shortcut}>
      {/* a span keeps the tooltip on a disabled button, so it can say why */}
      <span className="inline-flex">
      <button type="button" aria-label={label} aria-pressed={active} disabled={disabled} onClick={onClick} className={cn(toolClass(active), className)}>
        <Icon className="size-5" strokeWidth={1.6} />
        <span className="max-w-16 truncate text-[10.5px] leading-none">{label}</span>
      </button>
      </span>
    </Tip>
  );
}

// a tool with variants: the tool itself, and a caret for the variants; without a tool of its
// own (Layout), the whole button opens them
function ToolMenu({ children, menuLabel, ...tb }: Tb & { children: ReactNode; menuLabel: string }) {
  const menu = <DropdownMenuContent align="start" className="w-60">{children}</DropdownMenuContent>;
  if (!tb.onClick)
    return (
      <DropdownMenu>
        <Tip label={menuLabel} shortcut={tb.shortcut}>
          <DropdownMenuTrigger asChild>
            <button type="button" aria-label={menuLabel} disabled={tb.disabled} className={toolClass(tb.active)}>
              <tb.Icon className="size-5" strokeWidth={1.6} />
              <span className="flex items-center gap-0.5 text-[10.5px] leading-none">
                {tb.label} <ChevronDown className="size-2.5" />
              </span>
            </button>
          </DropdownMenuTrigger>
        </Tip>
        {menu}
      </DropdownMenu>
    );
  return (
    <div className={cn("flex shrink-0 items-stretch rounded-md", tb.active && "bg-selection-soft")}>
      <ToolBtn {...tb} className="rounded-r-none pr-0.5" />
      <DropdownMenu>
        <Tip label={menuLabel}>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              aria-label={menuLabel}
              disabled={tb.disabled}
              className={cn("flex w-4 items-center justify-center rounded-r-md pointer-coarse:w-7 text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-35", tb.active && "text-selection hover:bg-selection-soft")}
            >
              <ChevronDown className="size-3" />
            </button>
          </DropdownMenuTrigger>
        </Tip>
        {menu}
      </DropdownMenu>
    </div>
  );
}

const Sep = () => <Separator orientation="vertical" className="mx-0.5 !h-9" />;

/** `compare`: another study, shown beside this one (each its largest series, scrolling together). */
export function ViewerPage({ study: studyId, series: seriesId, compare }: { study: string; series: string | null; compare?: string | null }) {
  const data = useQuery({
    queryKey: ["viewer", studyId],
    queryFn: async () => {
      const [study] = await Promise.all([api(`studies/${studyId}`), initCornerstone()]);
      return { study };
    },
  });
  const registry = useRef<Registry>(new Map()).current;
  const grid = useRef<HTMLDivElement>(null);
  const viewer = useRef<Viewer | null>(null);
  const [state, setState] = useState<ViewerState | null>(null);
  // on a narrow screen the series list lies over the images, so it starts closed
  const [browser, setBrowser] = useState(() => !matches(COMPACT));
  const compact = useMedia(COMPACT);
  const upright = useMedia(UPRIGHT);
  const touch = useMedia(TOUCH);
  const [tags, setTags] = useState(false);
  const [segments, setSegments] = useState(false);
  const [keysOpen, setKeysOpen] = useState(false);
  // the arrow's label being asked: what it was, and where the answer goes
  const [asking, setAsking] = useState<{ text: string; done: (text: string | null) => void } | null>(null);
  const [reading, setReading] = useState<OpenDocument | null>(null);
  const [lastTool, setLastTool] = useState<ToolName>(() => {
    try {
      return (localStorage.getItem(`${PRODUCT}.measure`) as ToolName | null) ?? "length";
    } catch {
      // storage refused (a private window): length, as on a first visit
      return "length";
    }
  });
  const [tagQuery, setTagQuery] = useState("");
  const [help, setHelp] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [ctx, setCtx] = useState<StudyContext | null>(null);
  const [protocols, setProtocols] = useState<Plan[]>([]);
  const [protocol, setProtocol] = useState<string | null>(null);
  const [mine, setMine] = useState<Protocol[]>([]);
  const refreshMine = () => fetchUserProtocols().then(setMine, () => setMine([]));

  // dark everywhere while the viewer is open, menus and dialogs included (they render outside)
  useEffect(() => {
    document.documentElement.classList.add("dark");
    return () => applyTheme();
  }, []);

  // the engine lives as long as the study is open; the series in the URL is the first shown
  useEffect(() => {
    if (!data.data || !grid.current) return;
    const resolve = async (id: string) => {
      const known = registry.get(id);
      if (known) return known;
      const [series, study] = await Promise.all([api(`series/${id}`), api(`series/${id}/study`)]);
      registry.set(id, { study, series });
      return { study, series };
    };
    const v = new Viewer(grid.current, setState, resolve);
    viewer.current = v;
    v.onSaveFailed = (message) => toast.error("Measurements are not being saved", { description: message });
    v.onKeysFailed = (message) => toast.error("The study's key images could not be read", { description: message });
    v.askText = (text) => new Promise((done) => setAsking({ text, done }));
    v.onBlank = (message) => {
      toast(message, { duration: 6000 });
      setTimeout(() => location.reload(), 1500);
    };
    // a series asked for opens on its own; a study, as its best hanging protocol lays it out
    Promise.all([studyContext(studyId), fetchUserProtocols().catch(() => [] as Protocol[])]).then(([c, saved]) => {
      if (viewer.current !== v) return;
      setCtx(c);
      setMine(saved);
      const fits = plans(c, saved);
      setProtocols(fits);
      const first = autoApply() ? fits[0] : fits.find((p) => p.protocol.id === "builtin:single");
      if (compare) {
        // each study's largest series, side by side, linked
        const largest = (id: string) =>
          api<any[]>(`studies/${id}/series`).then((list) => list.reduce((a, b) => ((b.Instances?.length ?? 0) > (a?.Instances?.length ?? -1) ? b : a), null)?.ID ?? null);
        Promise.all([largest(studyId), largest(compare)]).then(([a, b]) => {
          if (viewer.current !== v) return;
          if (a && b) v.hang(LAYOUTS.findIndex((l) => l.cols === 2 && l.rows === 1), [a, b], true);
          else v.start(a ?? c.series[0]?.ID);
        });
      } else if (seriesId || !first) {
        v.start(seriesId ?? first?.series.find(Boolean) ?? c.series[0]?.ID);
      } else {
        setProtocol(first.protocol.id);
        v.hang(first.layout, first.series, first.linked, first.mpr);
      }
    });
    return () => {
      v.destroy();
      viewer.current = null;
    };
  }, [data.data]);

  // saving or deleting a protocol changes what fits
  useEffect(() => {
    if (ctx) setProtocols(plans(ctx, mine));
  }, [ctx, mine]);

  function applyPlan(p: Plan | undefined) {
    if (!p || !viewer.current) return;
    setProtocol(p.protocol.id);
    viewer.current.hang(p.layout, p.series, p.linked, p.mpr);
  }

  // the URL follows the active viewport's study and series, without a page change
  const activeCell = state?.cells[state.active];
  // (while a protocol lays the study out, the URL names the study alone, so a reload hangs it again)
  useEffect(() => {
    // a comparison keeps its URL, so a reload compares again
    if (activeCell?.seriesId && activeCell.studyId && !compare) {
      const to = protocol ? href.view(studyId) : href.view(activeCell.studyId, activeCell.seriesId);
      if (location.hash !== to) history.replaceState(null, "", to);
    }
  }, [activeCell?.seriesId, activeCell?.studyId, protocol]);

  useEffect(() => {
    const change = () => setFullscreen(!!document.fullscreenElement);
    document.addEventListener("fullscreenchange", change);
    return () => document.removeEventListener("fullscreenchange", change);
  }, []);
  const toggleFullscreen = () => (document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.());

  // the window presets the server keeps: its defaults, then one's own
  const presetLists = useWindowPresets();
  useEffect(() => {
    if (state) viewer.current?.setPresets(presetLists.data);
  }, [presetLists.data, !!state]);
  const { user } = useSession();
  // one's own needs a login to own it; without one, the server's are anyone's
  const saveScope = authOn ? (user ? "mine" : null) : "defaults";
  const refreshPresets = useRefreshPresets();
  const [naming, setNaming] = useState<{ width: number; center: number; label: string; modality: string | null; shown: string | null } | null>(null);
  const [savingPreset, setSavingPreset] = useState(false);
  async function savePreset() {
    if (!naming || !saveScope || !naming.label.trim()) return;
    setSavingPreset(true);
    try {
      await addPreset(saveScope, { label: naming.label.trim(), modality: naming.modality, width: naming.width, center: naming.center });
      toast.success(`Saved preset "${naming.label.trim()}"`);
      setNaming(null);
      await refreshPresets();
    } catch (e) {
      // the server's reason (a name taken, a full list), shown; the dialog stays open
      toast.error("The preset was not saved", { description: e instanceof Error ? e.message : String(e) });
    } finally {
      setSavingPreset(false);
    }
  }

  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      const v = viewer.current;
      if (!v || e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement;
      if (target.closest("input, textarea, select, [role=dialog], [role=menu]")) return;
      // shifted letters arrive in capitals: E is the rectangle, R rotates left
      const tool: Record<string, ToolName> = {
        w: "windowLevel", p: "pan", z: "zoom", m: "magnify",
        l: "length", a: "angle", A: "arrow", c: "cobb", b: "bidirectional", e: "ellipse", E: "rectangle", d: "probe",
      };
      const step: Record<string, number> = { ArrowDown: 1, ArrowRight: 1, ArrowUp: -1, ArrowLeft: -1, PageDown: 10, PageUp: -10 };
      if (step[e.key]) {
        e.preventDefault();
        v.step(step[e.key]);
      } else if (e.key === "Home") v.first();
      else if (e.key === "End") v.last();
      else if (e.key === "Delete" && e.shiftKey) clearMeasurements();
      else if (e.key === "Delete" || e.key === "Backspace") deleteSelected();
      else if (tool[e.key]) v.useTool(tool[e.key]);
      else if (e.key >= "1" && e.key <= "9") v.setPreset(Number(e.key) - 1);
      else if (e.key === "i") v.toggleInvert();
      else if (e.key === "r") v.rotate(90);
      else if (e.key === "R") v.rotate(-90);
      else if (e.key === "h") v.flip("horizontal");
      else if (e.key === "v") v.flip("vertical");
      else if (e.key === "0") v.reset();
      else if (e.key === "x") state?.mode === "mpr" ? v.exitMpr() : startMpr();
      else if (e.key === "n") v.addView();
      else if (e.key === " ") {
        e.preventDefault();
        v.cine();
      } else if (e.key === "s") v.setLinked(!state?.linked);
      else if (e.key === "g") v.setReferenceLines(!state?.referenceLines);
      else if (e.key === "k") markKey();
      else if (e.key === "o") v.setOverlays(!state?.overlays);
      else if (e.key === "t") {
        // the key is not the first letter of the filter it opens on
        e.preventDefault();
        setTags((x) => !x);
      }
      else if (e.key === "f") toggleFullscreen();
      else if (e.key === "[") v.nextSeries(-1);
      else if (e.key === "]") v.nextSeries(1);
      else if (e.key === "?") setHelp(true);
      else if (e.key === "," || e.key === ".") {
        const at = protocols.findIndex((p) => p.protocol.id === protocol);
        applyPlan(protocols[at < 0 ? 0 : at + (e.key === "," ? -1 : 1)]);
      }
      // Escape leaves what one is in the middle of, never the viewer: the arrow at the top
      // left goes back to the studies
      else if (e.key === "Escape") v.escape();
    };
    addEventListener("keydown", keys);
    return () => removeEventListener("keydown", keys);
  }, [state?.linked, state?.overlays, state?.mode, studyId, protocols, protocol]);

  const v = viewer.current;
  const s = state;
  function clearMeasurements() {
    const v = viewer.current;
    if (!v) return;
    const removed = v.clearMeasurements();
    if (removed.length)
      toast(`${removed.length} measurement${removed.length === 1 ? "" : "s"} removed`, {
        action: { label: "Undo", onClick: () => viewer.current?.restoreMeasurements(removed) },
        duration: 8000,
      });
  }
  function markKey() {
    const why = viewer.current?.toggleKey();
    if (why) toast(why);
    else setKeysOpen(true);
  }

  function deleteSelected() {
    const removed = viewer.current?.removeSelected() ?? [];
    if (removed.length)
      toast(`${removed.length === 1 ? "Measurement" : `${removed.length} measurements`} removed`, {
        action: { label: "Undo", onClick: () => viewer.current?.restoreMeasurements(removed) },
        duration: 8000,
      });
  }
  function startMpr() {
    viewer.current?.enterMpr().then((error) => error && toast.error("Couldn't open MPR", { description: error }));
  }
  const study = data.data?.study;
  const mpr = s?.mode === "mpr";
  const measuring = MEASURE.find((m) => m.tool === s?.tool);
  const lastMeasure = MEASURE.find((m) => m.tool === lastTool) ?? MEASURE[0];
  // the measurement button takes up the one chosen last, by button, menu or key
  useEffect(() => {
    if (!measuring || measuring.tool === lastTool) return;
    setLastTool(measuring.tool);
    try {
      localStorage.setItem(`${PRODUCT}.measure`, measuring.tool);
    } catch {
      // storage refused (a private window): the choice lasts for this page only
    }
  }, [measuring, lastTool]);
  const shown = useMemo(() => new Set((s?.cells ?? []).map((c) => c.seriesId).filter(Boolean) as string[]), [s?.cells]);
  const rows = useMemo(() => (s?.meta ? tagRows(s.meta, tagQuery.toLowerCase()) : []), [s?.meta, tagQuery]);

  // what each menu holds, whichever toolbar opens it
  const menus = s && v && {
    window: (
    <>
    <DropdownMenuLabel>Window presets{s.meta?.["00080060"]?.Value?.[0] ? ` for ${s.meta["00080060"].Value[0]}` : ""}</DropdownMenuLabel>
    {s.presets.map((p, i) => (
      <PresetItem key={`${p.group}:${p.name}`} heading={p.group !== s.presets[i - 1]?.group ? p.group : null}>
        <DropdownMenuItem onSelect={() => v.setPreset(i)}>
          <Check className={cn(s.preset !== i && "opacity-0")} />
          {p.name}
          {p.window && <span className="ml-auto text-xs text-muted-foreground tabular">{p.window.width}/{p.window.center}</span>}
          {i < 9 && <DropdownMenuShortcut className="ml-2">{i + 1}</DropdownMenuShortcut>}
        </DropdownMenuItem>
      </PresetItem>
    ))}
    <DropdownMenuSeparator />
    {saveScope && (
      <DropdownMenuItem
        onSelect={() => {
          const w = v.currentWindow();
          const shown = String(s.meta?.["00080060"]?.Value?.[0] ?? "").trim() || null;
          if (w) setNaming({ ...w, label: "", modality: shown, shown });
          else toast("This image has no window to save");
        }}
      >
        <Plus /> Save current window…
      </DropdownMenuItem>
    )}
    <DropdownMenuItem asChild>
      <a href={href.settings("presets")} target="_blank" rel="noopener">
        <Settings2 /> Manage presets…
      </a>
    </DropdownMenuItem>
    <DropdownMenuSeparator />
    <DropdownMenuItem onSelect={() => v.toggleInvert()}>
      <SunMoon /> Invert <Check className={cn("ml-auto", !s.invert && "opacity-0")} />
      <DropdownMenuShortcut>I</DropdownMenuShortcut>
    </DropdownMenuItem>
    </>
    ),
    measure: (
    <>
    <DropdownMenuLabel>Measurements</DropdownMenuLabel>
    {MEASURE.map((m) => (
      <DropdownMenuItem key={m.tool} onSelect={() => v.useTool(m.tool)} className={cn(s.tool === m.tool && "bg-selection-soft")}>
        <m.Icon /> {m.label}
        <DropdownMenuShortcut>{m.key}</DropdownMenuShortcut>
      </DropdownMenuItem>
    ))}
    <DropdownMenuSeparator />
    <DropdownMenuItem disabled={!s.selected} onSelect={deleteSelected}>
      <Trash2 /> Remove the selected <DropdownMenuShortcut>Del</DropdownMenuShortcut>
    </DropdownMenuItem>
    <DropdownMenuItem onSelect={clearMeasurements}>
      <Eraser /> Remove all <DropdownMenuShortcut>⇧ Del</DropdownMenuShortcut>
    </DropdownMenuItem>
    </>
    ),
    rotate: (
    <>
    <DropdownMenuItem onSelect={() => v.rotate(90)}>
      <RotateCw /> Rotate right 90° <DropdownMenuShortcut>R</DropdownMenuShortcut>
    </DropdownMenuItem>
    <DropdownMenuItem onSelect={() => v.rotate(-90)}>
      <RotateCcw /> Rotate left 90° <DropdownMenuShortcut>⇧ R</DropdownMenuShortcut>
    </DropdownMenuItem>
    <DropdownMenuItem onSelect={() => v.flip("horizontal")}>
      <ArrowLeftRight /> Flip horizontal <DropdownMenuShortcut>H</DropdownMenuShortcut>
    </DropdownMenuItem>
    <DropdownMenuItem onSelect={() => v.flip("vertical")}>
      <ArrowUpDown /> Flip vertical <DropdownMenuShortcut>V</DropdownMenuShortcut>
    </DropdownMenuItem>
    </>
    ),
    add: (
    <>
    <DropdownMenuLabel>Add a viewport</DropdownMenuLabel>
    {(["axial", "sagittal", "coronal"] as const).map((plane) => (
      <DropdownMenuItem key={plane} disabled={!s.canMpr} onSelect={() => v.addView({ plane })}>
        <Axis3d />
        This series, {plane}
      </DropdownMenuItem>
    ))}
    <DropdownMenuItem disabled={!s.canMpr} onSelect={() => v.addView({ plane: "3d" })}>
      <Box />
      <div className="flex flex-col">
        <span>This series, in 3D</span>
        <span className="text-xs text-muted-foreground">Drag to turn it; bone, muscle, vessels, lung, skin, MIP</span>
      </div>
    </DropdownMenuItem>
    <DropdownMenuItem onSelect={() => v.addView({ nextSeries: true })}>
      <SquarePlus /> The next series of the study
    </DropdownMenuItem>
    {!s.canMpr && s.mprBlocked && <div className="px-2 pb-1.5 text-xs text-muted-foreground">{s.mprBlocked}.</div>}
    </>
    ),
    views: (
    <>
    <DropdownMenuLabel>How many viewports</DropdownMenuLabel>
    <div className="grid grid-cols-3 gap-1 p-1">
      {LAYOUTS.map((l, i) => (
        <DropdownMenuItem
          key={l.name}
          aria-label={`Layout ${l.name}`}
          onSelect={() => v.setLayout(i)}
          className={cn("flex flex-col items-center gap-1 rounded-md p-2 text-[11px] text-muted-foreground", !mpr && s.layout === i && "bg-selection-soft text-selection")}
        >
          <span className="grid h-7 w-9 gap-0.5" style={{ gridTemplateColumns: `repeat(${l.cols}, 1fr)`, gridTemplateRows: `repeat(${l.rows}, 1fr)` }}>
            {Array.from({ length: l.cols * l.rows }, (_, j) => (
              <span key={j} className="rounded-[2px] border border-current" />
            ))}
          </span>
          {l.name}
        </DropdownMenuItem>
      ))}
    </div>
    <DropdownMenuSeparator />
    <DropdownMenuLabel>Planes</DropdownMenuLabel>
    <DropdownMenuItem disabled={!mpr && !s.canMpr} onSelect={() => (mpr ? v.exitMpr() : startMpr())}>
      <Axis3d />
      <div className="flex flex-col">
        <span>{mpr ? "Leave the 3 planes" : "3 planes with crosshairs"}</span>
        <span className="text-xs text-muted-foreground">{s.mprBlocked && !mpr ? s.mprBlocked : "Axial, sagittal, coronal and a MIP of this series"}</span>
      </div>
      <DropdownMenuShortcut>X</DropdownMenuShortcut>
    </DropdownMenuItem>
    <div className="px-2 pb-1.5 text-xs text-muted-foreground">Any viewport can also show another plane, or 3D: use the plane menu at its bottom.</div>
    <DropdownMenuSeparator />
    <DropdownMenuCheckboxItem checked={s.linked} disabled={mpr || s.cells.length < 2} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => v.setLinked(on)}>
      <div className="flex flex-col">
        <span>Scroll the viewports together</span>
        <span className="text-xs text-muted-foreground">Each one follows to the same slice position</span>
      </div>
      <DropdownMenuShortcut>S</DropdownMenuShortcut>
    </DropdownMenuCheckboxItem>
    <DropdownMenuSeparator />
    <DropdownMenuCheckboxItem
      checked={renderingMode() === "cpu"}
      onCheckedChange={(on) => {
        setRenderingMode(on ? "cpu" : "gpu");
        location.reload();
      }}
    >
      <div className="flex flex-col">
        <span>Software rendering</span>
        <span className="text-xs text-muted-foreground">Without WebGL, if images stay blank in this browser; no 3 planes then</span>
      </div>
    </DropdownMenuCheckboxItem>
    </>
    ),
    more: (
    <>
    <DropdownMenuCheckboxItem checked={tags} onCheckedChange={setTags}>
      <Tags /> DICOM tags <DropdownMenuShortcut>T</DropdownMenuShortcut>
    </DropdownMenuCheckboxItem>
    <DropdownMenuCheckboxItem checked={s.overlays} onCheckedChange={(on) => v.setOverlays(on)}>
      <Info /> Text on the images <DropdownMenuShortcut>O</DropdownMenuShortcut>
    </DropdownMenuCheckboxItem>
    <DropdownMenuSeparator />
    <DropdownMenuItem onSelect={() => v.exportImage()}>
      <ImageDown /> This view as PNG
    </DropdownMenuItem>
    <DropdownMenuItem asChild disabled={!s.instanceFile}>
      <DownloadLink path={s.instanceFile}>
        <Download /> This image as DICOM
      </DownloadLink>
    </DropdownMenuItem>
    <DropdownMenuSeparator />
    {document.fullscreenEnabled && <DropdownMenuItem onSelect={toggleFullscreen}>
      {fullscreen ? <Minimize /> : <Maximize />} {fullscreen ? "Leave full screen" : "Full screen"} <DropdownMenuShortcut>F</DropdownMenuShortcut>
    </DropdownMenuItem>}
    <DropdownMenuItem onSelect={() => setHelp(true)}>
      {touch ? <Pointer /> : <Keyboard />} {touch ? "Touch gestures" : "Keyboard and mouse"} <DropdownMenuShortcut>?</DropdownMenuShortcut>
    </DropdownMenuItem>
    </>
    ),
  };
  const windowMenu = s && v && menus && (
    <ToolMenu label="Window" menuLabel="Window presets" Icon={Contrast} shortcut="W" active={s.tool === "windowLevel"} onClick={() => v.useTool("windowLevel")}>
      {menus.window}
    </ToolMenu>
  );
  const measureMenu = s && v && menus && (
    <ToolMenu
      label={lastMeasure.short}
      menuLabel="Measurements"
      tip={`${lastMeasure.label}: ${lastMeasure.hint}`}
      Icon={lastMeasure.Icon}
      shortcut={lastMeasure.key}
      active={!!measuring}
      onClick={() => v.useTool(lastMeasure.tool)}
    >
      {menus.measure}
    </ToolMenu>
  );
  // the tools a phone keeps behind one button, which shows the one in use
  const moving: { tool: ToolName; label: string; Icon: typeof Ruler }[] = [
    { tool: "pan", label: "Pan", Icon: Move },
    { tool: "zoom", label: "Zoom", Icon: ZoomIn },
    { tool: "magnify", label: "Magnifier", Icon: ScanSearch },
    ...(mpr ? [{ tool: "crosshairs" as const, label: "Crosshairs", Icon: Crosshair }] : []),
  ];
  const inUse = moving.find((m) => m.tool === s?.tool);
  const phoneTools = s && v && menus && (
    <>
      <ToolBtn label="Series" Icon={PanelLeft} active={browser} onClick={() => setBrowser(!browser)} />
      <ToolBtn label="Scroll" Icon={GalleryVerticalEnd} active={s.tool === "scroll"} onClick={() => v.useTool("scroll")} />
      {windowMenu}
      {measureMenu}
      <ToolMenu label="Views" menuLabel="Views: how many, and which planes" Icon={LayoutGrid} active={mpr}>
        {menus.views}
        <DropdownMenuCheckboxItem checked={s.referenceLines} disabled={mpr || s.cells.length < 2} onCheckedChange={(on) => v.setReferenceLines(on)}>
          <div className="flex flex-col">
            <span>Reference lines</span>
            <span className="text-xs text-muted-foreground">Where the active image cuts the others</span>
          </div>
        </DropdownMenuCheckboxItem>
        <DropdownMenuSeparator />
        {menus.add}
      </ToolMenu>
      <ToolMenu label={inUse?.label ?? "Tools"} menuLabel="Tools: move, turn, mark, play" Icon={inUse?.Icon ?? SlidersHorizontal} active={!!inUse}>
        {moving.map((m) => (
          <DropdownMenuItem key={m.tool} onSelect={() => v.useTool(m.tool)} className={cn(s.tool === m.tool && "bg-selection-soft")}>
            <m.Icon /> {m.label}
          </DropdownMenuItem>
        ))}
        <DropdownMenuSeparator />
        {menus.rotate}
        <DropdownMenuItem onSelect={() => v.reset()}>
          <RotateCcw /> Reset the view
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => v.cine()}>
          {s.playing ? <Pause /> : <Play />} {s.playing ? "Stop" : "Play the series"}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={markKey}>
          <Star className={cn(s.key && "fill-current text-amber-400")} /> {s.key === "pending" ? "Unmark this key image" : "Mark as a key image"}
        </DropdownMenuItem>
        {s.keys.length > 0 && (
          <DropdownMenuCheckboxItem checked={keysOpen} onCheckedChange={setKeysOpen}>
            The study's key images ({s.keys.length})
          </DropdownMenuCheckboxItem>
        )}
        {s.segmentations.length > 0 && (
          <DropdownMenuCheckboxItem checked={segments} onCheckedChange={setSegments}>
            Segmentations
          </DropdownMenuCheckboxItem>
        )}
      </ToolMenu>
    </>
  );
  const back = (
    <Tip label="Back to the studies">
      <a href={href.studies(null, studyId)} className="mr-1 flex h-12 shrink-0 items-center gap-2 rounded-md px-2 hover:bg-accent compact:mr-0 compact:w-11 compact:justify-center" aria-label="Back to the studies">
        <ArrowLeft className="size-4 text-muted-foreground compact:size-5" />
        <Logo className="size-5 compact:hidden" />
      </a>
    </Tip>
  );
  const protocolMenu = s && <ProtocolMenu plans={protocols} active={protocol} onApply={applyPlan} state={s} ctx={ctx} mine={mine} onSaved={refreshMine} />;

  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-background text-foreground">
      {compact ? (
        // a phone: whose study it is and the seldom used at the top, the tools under the thumb;
        // on its side, where the height is what lacks, all in one line
        <header className="flex h-12 shrink-0 items-center gap-0.5 border-b bg-card px-1 short:[&_button]:h-11">
          {back}
          <div className="mr-auto min-w-0 short:max-w-40">
            <div className="truncate text-sm font-medium">{study ? personName(study.PatientMainDicomTags.PatientName) : ""}</div>
            <div className="truncate text-xs text-muted-foreground">{study ? [formatDate(study.MainDicomTags.StudyDate), study.MainDicomTags.StudyDescription].filter(Boolean).join(" · ") : ""}</div>
          </div>
          {!upright && phoneTools}
          {protocolMenu}
          {menus && (
            <ToolMenu label="More" menuLabel="More: tags, text, export" Icon={Ellipsis}>
              {menus.more}
            </ToolMenu>
          )}
        </header>
      ) : (
      <header className="flex min-h-14 shrink-0 flex-wrap items-center gap-0.5 border-b bg-card px-2 py-1">
        {back}
        <ToolBtn label="Series" Icon={PanelLeft} active={browser} onClick={() => setBrowser(!browser)} />
        {protocolMenu}
        <Sep />

        {s && v && menus && (
          <>
            {windowMenu}
            <ToolBtn
              label="Scroll"
              tip="Scroll: drag up or down to go through the images (the wheel always does)"
              Icon={GalleryVerticalEnd}
              active={s.tool === "scroll"}
              onClick={() => v.useTool("scroll")}
            />
            <ToolBtn label="Pan" Icon={Move} shortcut="P" active={s.tool === "pan"} onClick={() => v.useTool("pan")} />
            <ToolBtn label="Zoom" tip="Zoom: drag up or down" Icon={ZoomIn} shortcut="Z" active={s.tool === "zoom"} onClick={() => v.useTool("zoom")} />
            <ToolBtn
              label="Magnifier"
              tip="Magnifying glass: hold the button over a spot to see it larger; the wheel changes how much"
              Icon={ScanSearch}
              shortcut="M"
              active={s.tool === "magnify"}
              onClick={() => v.useTool("magnify")}
            />
            <Sep />
            {/* the measurements in one button: it takes up the last one chosen, its menu has them
                all; each keeps its key. Selected ones are removed from the bar over the images. */}
            {measureMenu}
            <Sep />
            <ToolMenu label="Rotate" menuLabel="Rotate and flip" tip="Rotate right 90°" Icon={RotateCw} shortcut="R" onClick={() => v.rotate(90)}>
              {menus.rotate}
            </ToolMenu>
            <ToolBtn label="Reset" tip="Reset the view: fit, no rotation, default window" Icon={RotateCcw} shortcut="0" onClick={() => v.reset()} />
            <Sep />

            <ToolMenu
              label="Add view"
              menuLabel="Add a viewport: which plane or series"
              tip={s.canMpr ? "Add a viewport: this series in the next plane (sagittal, then coronal)" : "Add a viewport with the next series"}
              Icon={SquarePlus}
              shortcut="N"
              disabled={!mpr && !s.canAdd}
              onClick={() => v.addView()}
            >
              {menus.add}
            </ToolMenu>
            <ToolMenu label="Views" menuLabel="Views: how many, and which planes" Icon={LayoutGrid}>
              {menus.views}
            </ToolMenu>
            <ToolBtn
              label={s.loadingVolume ? "Loading…" : "3 planes"}
              tip={!mpr && s.mprBlocked ? s.mprBlocked : "Axial, sagittal and coronal of this series, with crosshairs, and a MIP"}
              Icon={Axis3d}
              shortcut="X"
              active={mpr}
              disabled={!mpr && (!s.canMpr || s.loadingVolume)}
              onClick={() => (mpr ? v.exitMpr() : startMpr())}
            />
            {mpr && <ToolBtn label="Crosshairs" tip="Crosshairs: drag them to move through the three planes" Icon={Crosshair} active={s.tool === "crosshairs"} onClick={() => v.useTool("crosshairs")} />}
            {!mpr && s.cells.length > 1 && (
              <ToolBtn label="Sync" tip="Scroll the viewports together, to the same slice position" Icon={Link2} shortcut="S" active={s.linked} onClick={() => v.setLinked(!s.linked)} />
            )}
            {!mpr && s.cells.length > 1 && (
              <ToolBtn
                label="Lines"
                tip="Reference lines: where the active viewport's image cuts the others (same frame of reference)"
                Icon={ScanLine}
                shortcut="G"
                active={s.referenceLines}
                onClick={() => v.setReferenceLines(!s.referenceLines)}
              />
            )}
            <ToolBtn label="Key" tip="Mark this image as a key image" Icon={Star} shortcut="K" active={!!s.key} onClick={markKey} />
            {s.keys.length > 0 && (
              <ToolBtn label={`${s.keys.length} key`} tip="The study's key images" Icon={Star} active={keysOpen} onClick={() => setKeysOpen(!keysOpen)} />
            )}
            {s.segmentations.length > 0 && (
              <ToolBtn label="Segments" tip="The segmentations laid over the images" Icon={Shapes} active={segments} onClick={() => setSegments(!segments)} />
            )}
            <ToolBtn label={s.playing ? "Stop" : "Cine"} Icon={s.playing ? Pause : Play} shortcut="Space" active={s.playing} onClick={() => v.cine()} />
            <Sep />

            {/* on a narrower screen, the last tools go into one menu, so the toolbar keeps to one row */}
            <div className="hidden min-[1600px]:contents">
              <ToolBtn label="Tags" Icon={Tags} shortcut="T" active={tags} onClick={() => setTags(!tags)} />
              <ToolBtn label="Info" Icon={Info} shortcut="O" active={s.overlays} onClick={() => v.setOverlays(!s.overlays)} />
              <ToolMenu label="Export" menuLabel="Export" Icon={ImageDown} onClick={() => v.exportImage()}>
                <DropdownMenuItem onSelect={() => v.exportImage()}>
                  <ImageDown /> This view as PNG
                </DropdownMenuItem>
                <DropdownMenuItem asChild disabled={!s.instanceFile}>
                  <DownloadLink path={s.instanceFile}>
                    <Download /> This image as DICOM
                  </DownloadLink>
                </DropdownMenuItem>
              </ToolMenu>
              <ToolBtn label={fullscreen ? "Exit full" : "Full screen"} Icon={fullscreen ? Minimize : Maximize} shortcut="F" onClick={toggleFullscreen} />
              <ToolBtn label="Keys" Icon={Keyboard} shortcut="?" onClick={() => setHelp(true)} />
            </div>
            <div className="min-[1600px]:hidden">
              <ToolMenu label="More" menuLabel="More: tags, text, export, full screen, keys" Icon={Ellipsis}>
                {menus.more}
              </ToolMenu>
            </div>
          </>
        )}
      </header>
      )}

      <div className="relative flex min-h-0 flex-1">
        {/* a tap beside the series list puts it away */}
        {compact && browser && <button type="button" aria-label="Close the series" className="absolute inset-0 z-10 bg-black/50" onClick={() => setBrowser(false)} />}
        {browser && study && (
          <StudyBrowser
            study={study}
            registry={registry}
            shown={shown}
            active={activeCell?.seriesId ?? null}
            onPick={(id) => {
              const known = registry.get(id);
              if (known?.series.MainDicomTags.Modality === "KO") return setKeysOpen(true);
              if (isDocument(known?.series)) {
                const first = known!.series.Instances?.[0];
                if (first) setReading({ instance: first, title: known!.series.MainDicomTags.SeriesDescription || "PDF document" });
                return;
              }
              if (isSegmentation(known?.series)) {
                setSegments(true);
                v?.addSegmentation(id).then((why) => why && toast.error("The segmentation could not be shown", { description: why }));
                return;
              }
              setProtocol(null);
              v?.showSeries(id);
              // over the images on a narrow screen: out of the way once a series is chosen
              if (matches(COMPACT)) setBrowser(false);
            }}
          />
        )}
        <main ref={grid} className="viewer-grid min-w-0 flex-1" data-tool={s?.tool} />
        <PdfDialog document={reading} onClose={() => setReading(null)} />
        {keysOpen && v && !!s?.keys.length && <KeyImagesPanel viewer={v} keys={s.keys} onClose={() => setKeysOpen(false)} />}
        <ArrowLabel asking={asking} onDone={(text) => {
          asking?.done(text);
          setAsking(null);
        }} />
        {segments && v && !!s?.segmentations.length && <SegmentsPanel viewer={v} list={s.segmentations} fill={s.fill} onClose={() => setSegments(false)} />}
        {/* with a finger there is no Delete key, and the toolbar's button may be scrolled out of
            sight: what can be done with the selected measurement comes to it */}
        {!!s?.selected && (
          <div className="pointer-events-none absolute inset-x-0 bottom-16 z-30 hidden justify-center px-4 max-md:flex pointer-coarse:flex">
            <div className="pointer-events-auto flex items-center gap-1 rounded-xl border bg-popover p-1.5 pl-4 shadow-lg animate-in fade-in slide-in-from-bottom-2">
              <span className="mr-2 text-sm font-medium">{s.selected === 1 ? "Measurement selected" : `${s.selected} measurements selected`}</span>
              <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive" onClick={deleteSelected}>
                <Trash2 /> Delete
              </Button>
              <Button variant="ghost" size="icon-sm" aria-label="Deselect" onClick={() => v?.escape()}>
                <X />
              </Button>
            </div>
          </div>
        )}
      </div>

      {upright && phoneTools && (
        <nav aria-label="Tools" className="flex h-14 shrink-0 items-center border-t bg-card px-1 [&>*]:flex-1 [&>*]:justify-center">
          {phoneTools}
        </nav>
      )}

      <Sheet open={tags} onOpenChange={setTags} modal={false}>
        <SheetContent className="w-full gap-0 sm:w-[480px] sm:max-w-[480px]" onInteractOutside={(e) => e.preventDefault()} onOpenAutoFocus={(e) => touch && e.preventDefault()}>
          <SheetHeader className="border-b">
            <SheetTitle>DICOM tags</SheetTitle>
            <SheetDescription>The image shown in the active viewport</SheetDescription>
            <Input value={tagQuery} onChange={(e) => setTagQuery(e.target.value)} placeholder="Filter by tag, name or value" className="mt-2 h-8" />
          </SheetHeader>
          <ScrollArea className="min-h-0 flex-1">
            <table className="w-full text-xs">
              <tbody>
                {rows.map((r, i) => (
                  <tr key={i} className="border-b align-top">
                    <td className="py-1.5 pr-2 font-mono whitespace-nowrap text-muted-foreground" style={{ paddingLeft: 16 + r.depth * 14 }}>
                      {r.tag}
                    </td>
                    <td className="w-1/3 py-1.5 pr-2 text-muted-foreground">{r.name}</td>
                    <td className="py-1.5 pr-4 font-mono break-all">{r.value}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </ScrollArea>
        </SheetContent>
      </Sheet>

      <Dialog open={naming !== null} onOpenChange={(open) => !open && setNaming(null)}>
        <DialogContent className="sm:max-w-sm">
          <form
            className="grid gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              void savePreset();
            }}
          >
            <DialogHeader>
              <DialogTitle>Save the window as a preset</DialogTitle>
              <DialogDescription>
                Width {naming?.width}, level {naming?.center}. {saveScope === "mine" ? "Only you see it." : "Everyone using this server sees it."}
              </DialogDescription>
            </DialogHeader>
            <Input
              autoFocus
              aria-label="Preset name"
              placeholder="Name"
              maxLength={64}
              value={naming?.label ?? ""}
              onChange={(e) => setNaming((n) => (n ? { ...n, label: e.target.value } : n))}
            />
            {naming?.shown && (
              <label className="flex items-start gap-2.5 text-sm">
                <Checkbox checked={naming.modality !== null} onCheckedChange={(on) => setNaming((n) => (n ? { ...n, modality: on ? n.shown : null } : n))} className="mt-0.5" />
                <span>
                  Only for {naming.shown}
                  <span className="block text-xs text-muted-foreground">Unticked, every modality offers it.</span>
                </span>
              </label>
            )}
            <div className="flex justify-end gap-2">
              <Button type="button" variant="outline" onClick={() => setNaming(null)}>
                Cancel
              </Button>
              <Button type="submit" disabled={savingPreset || !naming?.label.trim()}>
                Save
              </Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
      <Dialog open={help} onOpenChange={setHelp}>
        <DialogContent className="sm:max-w-md">
          <DialogHeader>
            <DialogTitle>{touch ? "Touch gestures" : "Keyboard and mouse"}</DialogTitle>
            <DialogDescription>{touch ? "They act on the viewport touched." : "The keys act on the active viewport, the one framed in blue."}</DialogDescription>
          </DialogHeader>
          <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-sm max-sm:gap-x-4">
            {(touch ? GESTURES : SHORTCUTS).map(([k, what]) => (
              <div key={k} className="contents">
                <dt className="max-w-32 font-medium">{touch ? k : <Kbd>{k}</Kbd>}</dt>
                <dd className="text-muted-foreground">{what}</dd>
              </div>
            ))}
          </dl>
        </DialogContent>
      </Dialog>
    </div>
  );
}

// the words an arrow points out: asked when it is drawn, and again on a double click
function ArrowLabel({ asking, onDone }: { asking: { text: string } | null; onDone: (text: string | null) => void }) {
  const [text, setText] = useState("");
  useEffect(() => setText(asking?.text ?? ""), [asking]);
  return (
    <Dialog open={!!asking} onOpenChange={(open) => !open && onDone(null)}>
      <DialogContent className="sm:max-w-sm">
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            onDone(text.trim());
          }}
        >
          <DialogHeader>
            <DialogTitle>Arrow label</DialogTitle>
            <DialogDescription>What the arrow points at. Leave it empty for an arrow alone.</DialogDescription>
          </DialogHeader>
          <Input value={text} onChange={(e) => setText(e.target.value)} aria-label="Arrow label" autoFocus maxLength={200} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={() => onDone(null)}>
              Cancel
            </Button>
            <Button type="submit">Done</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** A preset's item in the window menu, under its list's heading when it starts one. */
function PresetItem({ heading, children }: { heading: "defaults" | "mine" | null; children: ReactNode }) {
  return (
    <>
      {heading && <DropdownMenuLabel className="pt-2 text-xs font-normal text-muted-foreground">{heading === "mine" ? "Mine" : "Server defaults"}</DropdownMenuLabel>}
      {children}
    </>
  );
}
