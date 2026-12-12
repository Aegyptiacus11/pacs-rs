// The viewer's window presets, kept by the server (/ui/api/window-presets): its defaults,
// which an administrator keeps, and each user's own. The viewer offers the image's own window
// first, then the defaults, then one's own.

import { useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "@/lib/api";

export type StoredPreset = { id: string; label: string; width: number; center: number };
export type PresetLists = { defaults: StoredPreset[]; mine: StoredPreset[] };
export type Scope = "mine" | "defaults";

/** One entry of the viewer's preset menu: `window` null is the image's own. */
export type Preset = { name: string; window: { center: number; width: number } | null; group: Scope | null };

/** The image's own window, always the first entry. */
export const IMAGE_WINDOW: Preset = { name: "Default", window: null, group: null };

/** The page is /ui/; the presets are /ui/api/window-presets. */
const BASE = new URL("api/", location.href);
BASE.hash = "";

export const PRESETS_KEY = ["window-presets"] as const;

export function useWindowPresets() {
  return useQuery({ queryKey: PRESETS_KEY, queryFn: () => api<PresetLists>("window-presets", {}, BASE), staleTime: 60_000 });
}

/** The menu: the image's own window, the server's defaults, then one's own. */
export function presetMenu(lists: PresetLists | undefined): Preset[] {
  const as = (group: Scope) => (p: StoredPreset): Preset => ({ name: p.label, window: { center: p.center, width: p.width }, group });
  return [IMAGE_WINDOW, ...(lists?.defaults ?? []).map(as("defaults")), ...(lists?.mine ?? []).map(as("mine"))];
}

export type PresetWrite = { label: string; width: number; center: number };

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
export function readPreset(form: { label: string; width: string; center: string }): { ok: true; value: PresetWrite } | { ok: false; error: string } {
  const label = form.label.trim();
  if (!label) return { ok: false, error: "A preset needs a name" };
  if ([...label].length > LIMITS.label) return { ok: false, error: `A name is at most ${LIMITS.label} characters` };
  const width = form.width.trim() === "" ? NaN : Number(form.width);
  const center = form.center.trim() === "" ? NaN : Number(form.center);
  if (!Number.isFinite(width) || width < 1 || width > LIMITS.width) return { ok: false, error: "The width is 1 or more" };
  if (!Number.isFinite(center) || Math.abs(center) > LIMITS.center) return { ok: false, error: "The level is a number" };
  return { ok: true, value: { label, width, center } };
}

/** `ids` with the one at `from` moved one place up (-1) or down (+1). */
export function moved(ids: readonly string[], from: number, by: -1 | 1) {
  const to = from + by;
  if (from < 0 || from >= ids.length || to < 0 || to >= ids.length) return [...ids];
  const next = [...ids];
  [next[from], next[to]] = [next[to], next[from]];
  return next;
}
