// The windows an image can be read in. A CT is in Hounsfield units, so named windows fit every
// CT: the server's presets (/ui/api/window-presets), its defaults, which an administrator
// keeps, and each user's own, each for one modality or for every one. The values of an MR, a PET
// or a radiograph have no such scale: what they offer first is the windows of their file and
// ones worked out from their values.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";
import { IMAGING_MODALITIES } from "@/lib/modalities";

/** `modality`: the one it is for (`CT`), null for every one. */
export type StoredPreset = { id: string; label: string; modality: string | null; width: number; center: number };
export type PresetLists = { defaults: StoredPreset[]; mine: StoredPreset[] };
export type Scope = "mine" | "defaults";

export type Window = { center: number; width: number };
/** One entry of the viewer's preset menu. `window` is null for what is only known on the image:
 * its own window, or with `spread` the one from these percentiles of its values. */
export type Preset = { name: string; window: Window | null; spread?: [number, number]; group: Scope | null };

/** The image's own window, always the first entry. */
export const IMAGE_WINDOW: Preset = { name: "Default", window: null, group: null };

/** The windows worked out from the values on screen, for images whose values have no fixed
 * scale: nearly all of them, fewer for more contrast, every one. */
export const AUTOMATIC: Preset[] = [
  { name: "Auto", window: null, spread: [1, 99], group: null },
  { name: "Auto, high contrast", window: null, spread: [5, 95], group: null },
  { name: "Full range", window: null, spread: [0, 100], group: null },
];

/** The windows a file gives (PS3.3 C.11.2.1.2: Window Center and Width, several of them, each
 * with its Explanation), but the first, which is the image's own; a width below 1, which the
 * standard forbids, is left out. `meta` is the image's metadata as DICOM JSON. */
export function fileWindows(meta: any): Preset[] {
  const values = (tag: string): unknown[] => meta?.[tag]?.Value ?? [];
  const centers = values("00281050").map(Number), widths = values("00281051").map(Number), names = values("00281055");
  const seen = new Set<string>();
  return centers.flatMap((center, i): Preset[] => {
    const width = widths[i];
    const key = `${width}/${center}`;
    if (!Number.isFinite(center) || !(width >= 1) || seen.has(key)) return [];
    seen.add(key);
    return i === 0 ? [] : [{ name: String(names[i] ?? "").trim() || `File window ${i + 1}`, window: { center, width }, group: null }];
  });
}

/** The page is /ui/; the presets are /ui/api/window-presets. */
const BASE = new URL("api/", location.href);
BASE.hash = "";

export const PRESETS_KEY = ["window-presets"] as const;

export function useWindowPresets() {
  return useQuery({ queryKey: PRESETS_KEY, queryFn: () => api<PresetLists>("window-presets", {}, BASE), staleTime: 60_000 });
}

/** The menu of an image: its own window; unless it is a CT, the others of its file and the
 * automatic ones; then the server's defaults and one's own, those for its modality or for every
 * one. A colour image has no window but its own. */
export function presetMenu(lists: PresetLists | undefined, meta: any): Preset[] {
  if (Number(meta?.["00280002"]?.Value?.[0] ?? 1) > 1) return [IMAGE_WINDOW];
  const modality = String(meta?.["00080060"]?.Value?.[0] ?? "").trim();
  const as = (group: Scope) => (p: StoredPreset): Preset => ({ name: p.label, window: { center: p.center, width: p.width }, group });
  const fits = (p: StoredPreset) => p.modality === null || p.modality === modality;
  return [
    IMAGE_WINDOW,
    ...(modality === "CT" ? [] : [...fileWindows(meta), ...AUTOMATIC]),
    ...(lists?.defaults ?? []).filter(fits).map(as("defaults")),
    ...(lists?.mine ?? []).filter(fits).map(as("mine")),
  ];
}

export const samePreset = (a?: Preset, b?: Preset) =>
  !!a && !!b && a.name === b.name && a.group === b.group && a.window?.center === b.window?.center && a.window?.width === b.window?.width;

/** The values at these percentiles of `values`, as a window's two ends; null when they are one:
 * there is nothing to spread. */
export function spreadOf(values: Float64Array, [low, high]: [number, number]): { lower: number; upper: number } | null {
  if (!values.length) return null;
  const sorted = values.slice().sort();
  const at = (percent: number) => sorted[Math.round((percent / 100) * (sorted.length - 1))];
  const lower = at(low), upper = at(high);
  return upper > lower ? { lower, upper } : null;
}

export type PresetWrite = { label: string; modality: string | null; width: number; center: number };

const json = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "content-type": "application/json" },
  body: JSON.stringify(body),
});

export const addPreset = (scope: Scope, body: PresetWrite) => api<StoredPreset>(`window-presets/${scope}`, json("POST", body), BASE);
export const changePreset = (scope: Scope, id: string, body: PresetWrite) =>
  api<StoredPreset>(`window-presets/${scope}/${encodeURIComponent(id)}`, json("PUT", body), BASE);
export const removePreset = (scope: Scope, id: string) =>
  api<void>(`window-presets/${scope}/${encodeURIComponent(id)}`, { method: "DELETE" }, BASE);
export const orderPresets = (scope: Scope, ids: string[]) => api<void>(`window-presets/${scope}/order`, json("PUT", { ids }), BASE);

/** Refetch the lists after a change. */
export function useRefreshPresets() {
  const queries = useQueryClient();
  return () => queries.invalidateQueries({ queryKey: PRESETS_KEY });
}

/** What the server takes (crates/pacs-server/src/window_presets.rs). */
export const LIMITS = { label: 64, width: 1_000_000, center: 1_000_000 } as const;

/** A preset as typed: the name trimmed, the numbers read; or why not. */
export function readPreset(form: { label: string; modality: string | null; width: string; center: string }): { ok: true; value: PresetWrite } | { ok: false; error: string } {
  const label = form.label.trim();
  if (!label) return { ok: false, error: "A preset needs a name" };
  if ([...label].length > LIMITS.label) return { ok: false, error: `A name is at most ${LIMITS.label} characters` };
  const width = form.width.trim() === "" ? NaN : Number(form.width);
  const center = form.center.trim() === "" ? NaN : Number(form.center);
  if (!Number.isFinite(width) || width < 1 || width > LIMITS.width) return { ok: false, error: "The width is 1 or more" };
  if (!Number.isFinite(center) || Math.abs(center) > LIMITS.center) return { ok: false, error: "The level is a number" };
  return { ok: true, value: { label, modality: form.modality, width, center } };
}

/** The lists' sections: the presets of each modality, the most common modalities first and
 * those for every one last, each in the list's order. */
export function byModality(list: readonly StoredPreset[]): { modality: string | null; presets: StoredPreset[] }[] {
  const place = (m: string | null) => {
    if (m === null) return Infinity;
    const at = IMAGING_MODALITIES.findIndex(([code]) => code === m);
    return at < 0 ? IMAGING_MODALITIES.length : at;
  };
  return [...new Set(list.map((p) => p.modality))]
    .sort((a, b) => place(a) - place(b) || String(a).localeCompare(String(b)))
    .map((modality) => ({ modality, presets: list.filter((p) => p.modality === modality) }));
}

/** The ids of `list` with `id` moved one place up (-1) or down (+1) among those of its
 * modality; the others keep their places. */
export function moved(list: readonly StoredPreset[], id: string, by: -1 | 1) {
  const ids = list.map((p) => p.id);
  const mates = list.filter((p) => p.modality === list.find((x) => x.id === id)?.modality).map((p) => p.id);
  const other = mates[mates.indexOf(id) + by];
  if (!mates.includes(id) || other === undefined) return ids;
  return ids.map((x) => (x === id ? other : x === other ? id : x));
}
