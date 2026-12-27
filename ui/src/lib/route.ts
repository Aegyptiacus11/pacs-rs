// Hash routes: #/studies[?patient=ID][&open=STUDY], #/patients[?open=PATIENT], #/statistics,
// #/server, #/remote[?open=AE], #/jobs[?open=JOB], #/connections,
// #/settings[/users|roles|tools|presets|account|about],
// #/view/STUDY[/SERIES][?compare=STUDY]: without a series the viewer hangs the study by
// protocol; with another study, the two side by side.

import { useSyncExternalStore } from "react";

export type SettingsSection = "users" | "roles" | "tools" | "presets" | "account" | "about";

export type Route =
  | { page: "studies"; patient: string | null; open: string | null }
  | { page: "patients"; open: string | null }
  | { page: "settings"; section: SettingsSection | null }
  | { page: "server" }
  | { page: "remote"; open: string | null }
  | { page: "jobs"; open: string | null }
  | { page: "connections" }
  | { page: "statistics" }
  | { page: "view"; study: string; series: string | null; compare: string | null };

function parse(): Route {
  const [path, query = ""] = (location.hash.replace(/^#/, "") || "/studies").split("?");
  const params = new URLSearchParams(query);
  const view = /^\/view\/([\w-]+)(?:\/([\w-]+))?$/.exec(path);
  if (view) return { page: "view", study: view[1], series: view[2] ?? null, compare: params.get("compare") };
  // the connections were a section of the settings: a link kept to it still leads there
  if (path === "/connections" || path === "/settings/remotes") return { page: "connections" };
  if (path === "/statistics") return { page: "statistics" };
  const settings = /^\/settings(?:\/(users|roles|tools|presets|account|about))?$/.exec(path);
  if (settings) return { page: "settings", section: (settings[1] as SettingsSection) ?? null };
  if (path === "/patients") return { page: "patients", open: params.get("open") };
  if (path === "/server") return { page: "server" };
  if (path === "/remote") return { page: "remote", open: params.get("open") };
  if (path === "/jobs") return { page: "jobs", open: params.get("open") };
  return { page: "studies", patient: params.get("patient"), open: params.get("open") };
}

let current = parse();
const listeners = new Set<() => void>();
addEventListener("hashchange", () => {
  current = parse();
  listeners.forEach((l) => l());
});

export function useRoute() {
  return useSyncExternalStore(
    (l) => (listeners.add(l), () => listeners.delete(l)),
    () => current,
  );
}

export const go = (hash: string) => (location.hash = hash);
export const href = {
  settings: (section?: SettingsSection) => (section ? `#/settings/${section}` : "#/settings"),
  studies: (patient?: string | null, open?: string | null) => {
    const q = new URLSearchParams();
    if (patient) q.set("patient", patient);
    if (open) q.set("open", open);
    return `#/studies${q.size ? `?${q}` : ""}`;
  },
  server: () => "#/server",
  statistics: () => "#/statistics",
  connections: () => "#/connections",
  remote: (open?: string | null) => (open ? `#/remote?open=${encodeURIComponent(open)}` : "#/remote"),
  jobs: (open?: string | null) => (open ? `#/jobs?open=${encodeURIComponent(open)}` : "#/jobs"),
  patients: (open?: string | null) => (open ? `#/patients?open=${encodeURIComponent(open)}` : "#/patients"),
  view: (study: string, series?: string | null, compare?: string | null) =>
    (series ? `#/view/${study}/${series}` : `#/view/${study}`) + (compare ? `?compare=${encodeURIComponent(compare)}` : ""),
};
