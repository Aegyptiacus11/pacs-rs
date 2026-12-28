// Bringing studies in: one of the other archives, a search of its studies (C-FIND), and the
// ticked ones copied into this archive, or a project's de-identified copy, as a job (C-MOVE or
// C-GET). The archive is tested (C-ECHO) as it is chosen, and the studies already here are
// marked.

import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ArrowDownToLine, Check, CircleAlert, Loader2, Network, Plus, Search, TriangleAlert, X } from "lucide-react";
import { formatDate, formatTime, personName, plural, sexAge } from "@/lib/api";
import { IMAGING_MODALITIES } from "@/lib/modalities";
import { emptyQuery, manages, pull, useEcho, useRemotes, useRemoteSearch, type RemoteAe, type RemoteQuery } from "@/lib/remote";
import { COMPACT, matches, NARROW, useMedia } from "@/lib/media";
import { go, href } from "@/lib/route";
import { may, useSession } from "@/lib/session";
import { useKnownStudies } from "@/lib/studies";
import { cn } from "@/lib/utils";
import { useProjects } from "@/pages/projects-choice";
import { TransfersFrame } from "@/pages/transfers-page";
import { iso } from "@/components/date-filter";
import { EchoState } from "@/components/echo-state";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Modalities } from "@/components/modalities";

const ANY = "any";
const HERE = "here";

function Field({ label, className, children }: { label: string; className?: string; children: React.ReactNode }) {
  return (
    <label className={cn("flex min-w-0 flex-col gap-1.5 text-xs font-medium text-muted-foreground", className)}>
      {label}
      {children}
    </label>
  );
}

/** The last `days` days, today included, as the two dates of a search. */
function lastDays(days: number): Pick<RemoteQuery, "from" | "to"> {
  const today = new Date();
  return { from: iso(new Date(today.getFullYear(), today.getMonth(), today.getDate() - days + 1)), to: iso(today) };
}
const QUICK: [string, () => RemoteQuery][] = [
  ["Today", () => ({ ...emptyQuery, ...lastDays(1) })],
  ["Last 7 days", () => ({ ...emptyQuery, ...lastDays(7) })],
  ["Last 30 days", () => ({ ...emptyQuery, ...lastDays(30) })],
];

function SearchForm({ remotes, chosen, q, setQ, onSearch, busy }: { remotes: RemoteAe[]; chosen: RemoteAe; q: RemoteQuery; setQ: (q: RemoteQuery) => void; onSearch: (q: RemoteQuery) => void; busy: boolean }) {
  const set = (key: keyof RemoteQuery) => (e: { target: { value: string } }) => setQ({ ...q, [key]: e.target.value });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onSearch(q);
  };
  return (
    <form
      onSubmit={submit}
      aria-label="Search the other archive"
      className="grid shrink-0 grid-cols-2 gap-3 px-4 pt-4 pb-3 sm:grid-cols-4 md:px-6 xl:grid-cols-[minmax(11rem,1.3fr)_minmax(0,1.3fr)_repeat(2,minmax(0,1fr))_9.5rem_9.5rem_minmax(8rem,1fr)_auto] xl:items-end"
    >
      <Field label="Archive" className="max-sm:col-span-2">
        <Select value={chosen.id} onValueChange={(id) => go(href.remote(id))}>
          <SelectTrigger className="w-full bg-card font-medium text-foreground" aria-label="Archive">
            <SelectValue />
          </SelectTrigger>
          <SelectContent align="start">
            {remotes.map((r) => (
              <SelectItem key={r.id} value={r.id}>
                {r.id}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Field label="Patient name">
        <Input value={q.name} onChange={set("name")} className="bg-card text-foreground" />
      </Field>
      <Field label="Patient ID">
        <Input value={q.patientId} onChange={set("patientId")} className="bg-card text-foreground" />
      </Field>
      <Field label="Accession number">
        <Input value={q.accession} onChange={set("accession")} className="bg-card text-foreground" />
      </Field>
      <Field label="From">
        <Input type="date" value={q.from} onChange={set("from")} className="bg-card text-foreground" />
      </Field>
      <Field label="To">
        <Input type="date" value={q.to} onChange={set("to")} className="bg-card text-foreground" />
      </Field>
      <Field label="Modality">
        <Select value={q.modality || ANY} onValueChange={(v) => setQ({ ...q, modality: v === ANY ? "" : v })}>
          <SelectTrigger className="w-full bg-card text-foreground" aria-label="Modality">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={ANY}>Any</SelectItem>
            {IMAGING_MODALITIES.map(([code, name]) => (
              <SelectItem key={code} value={code}>
                {code} · {name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
      <Button type="submit" disabled={busy} className="self-end max-sm:col-span-2">
        {busy ? <Loader2 className="animate-spin" /> : <Search />} Search
      </Button>
    </form>
  );
}

/** Before a search: what this page does, step by step, and the searches asked most. */
function Start({ ae, onSearch }: { ae: RemoteAe; onSearch: (q: RemoteQuery) => void }) {
  const steps: [string, string][] = [
    ["Search", `Ask ${ae.id} for a patient, a date or a modality. Nothing is copied yet.`],
    ["Tick", "Choose the studies you want. Those already here are marked."],
    ["Bring in", "They are copied in the background. The original stays where it is."],
  ];
  return (
    <div className="h-full overflow-y-auto border-t px-4 py-10 compact:h-auto compact:overflow-visible max-md:py-6 md:px-6 md:py-14">
      <div className="mx-auto max-w-3xl">
        <ol className="grid gap-4 sm:grid-cols-3">
          {steps.map(([title, text], i) => (
            <li key={title} className="rounded-lg border bg-card p-4">
              <span className="tabular text-xs font-medium text-selection">Step {i + 1}</span>
              <div className="mt-1 font-medium">{title}</div>
              <p className="mt-1 text-sm text-muted-foreground">{text}</p>
            </li>
          ))}
        </ol>
        <div className="mt-8 flex flex-wrap items-center justify-center gap-2">
          <span className="mr-1 text-sm text-muted-foreground">Studies of</span>
          {QUICK.map(([label, query]) => (
            <Button key={label} variant="outline" size="sm" onClick={() => onSearch(query())}>
              {label}
            </Button>
          ))}
        </div>
      </div>
    </div>
  );
}

function Results({ ae, search }: { ae: RemoteAe; search: ReturnType<typeof useRemoteSearch> }) {
  const narrow = useMedia(NARROW);
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [pulling, setPulling] = useState(false);
  // an account limited to projects brings studies into one of its own only; an administrator
  // lists every project (GET /projects needs `users`) and may bring them into this archive too
  const limitedTo = useSession().user?.projects ?? null;
  const listed = useProjects(may("admin") && !limitedTo);
  const projects = limitedTo ?? (may("admin") ? (listed.data ?? []) : []);
  const [project, setProject] = useState(limitedTo?.[0] ?? "");
  const client = useQueryClient();
  useEffect(() => setTicked(new Set()), [search.data]);

  const studies = search.data?.studies ?? [];
  const uids = useMemo(() => studies.map((s) => s.uid).filter(Boolean), [search.data]);
  const here = useKnownStudies(uids);
  const already = here.data?.size ?? 0;
  const all = studies.length > 0 && studies.every((s) => ticked.has(s.uid));
  const toggle = (uid: string) =>
    setTicked((t) => {
      const next = new Set(t);
      if (!next.delete(uid)) next.add(uid);
      return next;
    });

  async function start() {
    setPulling(true);
    try {
      const jobs = await pull(
        ae.id,
        studies.filter((s) => ticked.has(s.uid)),
        project || null,
      );
      toast.success(`Bringing in ${plural(ticked.size, "study", "studies")} from ${ae.id}`, {
        description: project ? `Into project ${project}, de-identified.` : "Into this archive.",
        action: { label: "Follow it", onClick: () => go(jobs.length === 1 ? href.jobs(jobs[0].ID) : href.jobs()) },
      });
      setTicked(new Set());
      client.invalidateQueries({ queryKey: ["jobs"] });
    } catch (e) {
      toast.error(`Nothing was brought in from ${ae.id}`, { description: (e as Error).message });
    } finally {
      setPulling(false);
    }
  }

  if (search.isPending)
    return (
      <div className="space-y-3 border-t px-6 py-5">
        {Array.from({ length: 6 }, (_, i) => (
          <Skeleton key={i} className="h-8" />
        ))}
      </div>
    );
  if (search.isError)
    return (
      <div role="alert" className="mx-4 my-4 flex gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-sm md:mx-6">
        <CircleAlert className="mt-0.5 size-4 shrink-0 text-destructive" />
        <div>
          <div className="font-medium">{ae.id} could not be searched</div>
          <p className="mt-1 text-muted-foreground">{search.error.message}</p>
          <p className="mt-1 text-muted-foreground">
            Its address and what it must know of this server are under{" "}
            <a href={href.connections()} className="underline underline-offset-4">
              Connections
            </a>
            .
          </p>
        </div>
      </div>
    );

  const tickAll = (
    <Checkbox
      aria-label="Tick every study shown"
      checked={all ? true : ticked.size ? "indeterminate" : false}
      onCheckedChange={() => setTicked(all ? new Set() : new Set(studies.map((s) => s.uid)))}
    />
  );
  const tick = (s: (typeof studies)[number]) => (
    <Checkbox aria-label={`Tick ${s.description || "the study"} of ${personName(s.name)}`} checked={ticked.has(s.uid)} onCheckedChange={() => toggle(s.uid)} />
  );
  const alreadyHere = (
    <Badge variant="secondary" className="gap-1 font-normal">
      <Check className="size-3" /> Already here
    </Badge>
  );

  return (
    <div className="flex h-full min-h-0 flex-col compact:h-auto">
      {search.data.warnings.map((warning) => (
        <p key={warning} role="status" className="mx-4 mb-3 flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-800 md:mx-6 dark:text-amber-300">
          <TriangleAlert className="mt-0.5 size-4 shrink-0" /> {warning}
        </p>
      ))}
      <div className="min-h-0 flex-1 overflow-auto border-t compact:overflow-visible">
        {studies.length === 0 ? (
          <div className="px-6 py-16 text-center">
            <div className="font-medium">No study of {ae.id} matches</div>
            <p className="mt-1 text-sm text-muted-foreground">A name or an ID is matched from its start: try fewer letters, or a wider span of dates.</p>
          </div>
        ) : narrow ? (
          <ul aria-label={`Studies of ${ae.id}`}>
            <li className="border-b bg-muted/40">
              <label className="flex items-center gap-3 px-4 py-2 text-sm text-muted-foreground">
                {tickAll}
                Every study shown
              </label>
            </li>
            {studies.map((s) => (
              <li key={s.uid} className={cn("border-b", ticked.has(s.uid) && "bg-muted")}>
                <label className="flex items-start gap-3 px-4 py-2.5">
                  <span className="pt-0.5">{tick(s)}</span>
                  <span className="min-w-0 flex-1">
                    <span className="block truncate font-medium">{personName(s.name)}</span>
                    <span className="block truncate text-xs text-muted-foreground">{[s.patientId, sexAge(s.sex, s.birth, s.date)].filter(Boolean).join(" · ")}</span>
                    <span className={cn("mt-1 block text-sm", !s.description && "text-muted-foreground")}>{s.description || "No description"}</span>
                    <span className="block text-xs text-muted-foreground">
                      {[s.series != null && plural(s.series, "series", "series"), s.instances != null && plural(s.instances, "image"), s.accession && `Acc. ${s.accession}`].filter(Boolean).join(" · ")}
                    </span>
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1">
                    <span className="tabular text-xs">{formatDate(s.date)}</span>
                    <Modalities list={s.modalities} />
                    {here.data?.has(s.uid) && alreadyHere}
                  </span>
                </label>
              </li>
            ))}
          </ul>
        ) : (
          <Table aria-label={`Studies of ${ae.id}`}>
            <TableHeader className="sticky top-0 z-10 bg-background shadow-[inset_0_-1px_0_var(--border)]">
              <TableRow className="border-0 hover:bg-transparent">
                <TableHead className="w-11 pl-6">
                  {tickAll}
                </TableHead>
                <TableHead className="text-xs">Date</TableHead>
                <TableHead className="text-xs">Patient</TableHead>
                <TableHead className="text-xs">Study</TableHead>
                <TableHead className="text-xs">Modality</TableHead>
                <TableHead className="text-right text-xs">Series</TableHead>
                <TableHead className="text-right text-xs">Images</TableHead>
                <TableHead className="pr-6 pl-8 text-xs">In this archive</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {studies.map((s) => (
                <TableRow key={s.uid} data-state={ticked.has(s.uid) ? "selected" : undefined} className="h-12 cursor-pointer" onClick={() => toggle(s.uid)}>
                  <TableCell className="pl-6" onClick={(e) => e.stopPropagation()}>
                    {tick(s)}
                  </TableCell>
                  <TableCell className="tabular">
                    <div>{formatDate(s.date)}</div>
                    <div className="text-xs text-muted-foreground">{formatTime(s.time)}</div>
                  </TableCell>
                  <TableCell>
                    <div className="font-medium">{personName(s.name)}</div>
                    <div className="text-xs text-muted-foreground">{[s.patientId, sexAge(s.sex, s.birth, s.date)].filter(Boolean).join(" · ")}</div>
                  </TableCell>
                  <TableCell>
                    <div className={cn(!s.description && "text-muted-foreground")}>{s.description || "No description"}</div>
                    {s.accession && <div className="text-xs text-muted-foreground">Acc. {s.accession}</div>}
                  </TableCell>
                  <TableCell>
                    <Modalities list={s.modalities} />
                  </TableCell>
                  <TableCell className="tabular text-right text-muted-foreground">{s.series ?? "—"}</TableCell>
                  <TableCell className="tabular text-right text-muted-foreground">{s.instances ?? "—"}</TableCell>
                  <TableCell className="pr-6 pl-8">
                    {here.data?.has(s.uid) ? (
                      alreadyHere
                    ) : (
                      <span className="text-muted-foreground">{here.isError ? "Not known" : here.data ? "No" : "…"}</span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </div>
      {studies.length > 0 && (
        <div className="sticky bottom-0 z-10 flex min-h-14 shrink-0 flex-wrap items-center gap-3 border-t bg-background px-4 py-2 text-sm text-muted-foreground md:px-6">
          <span className="mr-auto">
            <span className="tabular font-medium text-foreground">{studies.length}</span> {studies.length === 1 ? "study" : "studies"} found{already ? `, ${already} already here` : ""}
            {ticked.size ? ` · ${ticked.size} ticked` : ""}
          </span>
          {projects.length > 0 && (
            <label className="flex items-center gap-2">
              Into
              <Select value={project || HERE} onValueChange={(v) => setProject(v === HERE ? "" : v)}>
                <SelectTrigger className="h-8 max-w-72 bg-card text-foreground" aria-label="Into">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent align="end">
                  {!limitedTo && <SelectItem value={HERE}>this archive</SelectItem>}
                  {projects.map((p) => (
                    <SelectItem key={p} value={p}>
                      project {p} (de-identified)
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </label>
          )}
          <Button size="sm" className="max-sm:grow" disabled={!ticked.size || pulling || (!!limitedTo && !project)} onClick={start}>
            {pulling ? <Loader2 className="animate-spin" /> : <ArrowDownToLine />} Bring in {ticked.size ? plural(ticked.size, "study", "studies") : ""}
          </Button>
        </div>
      )}
    </div>
  );
}

function Find({ remotes, chosen }: { remotes: RemoteAe[]; chosen: RemoteAe }) {
  // a search belongs to the archive it was asked of: another archive chosen starts with none,
  // so a patient's name is never sent to an archive nobody asked (this is made anew for each)
  const [q, setQ] = useState<RemoteQuery>(emptyQuery);
  const [asked, setAsked] = useState<RemoteQuery | null>(null);
  const search = useRemoteSearch(chosen.id, asked);
  const echo = useEcho(chosen.id);
  // on a phone the form fills the screen: what was found is brought up to it
  const results = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (search.data && matches(COMPACT)) results.current?.scrollIntoView({ block: "start" });
  }, [search.data]);
  const ask = (query: RemoteQuery) => {
    setQ(query);
    if (JSON.stringify(query) === JSON.stringify(asked)) void search.refetch();
    else setAsked({ ...query });
  };
  return (
    <>
      <SearchForm remotes={remotes} chosen={chosen} q={q} setQ={setQ} onSearch={ask} busy={search.isFetching} />
      <div className="flex min-h-7 shrink-0 flex-wrap items-center gap-x-4 gap-y-1 px-4 pb-3 text-xs text-muted-foreground md:px-6">
        <EchoState echo={echo} />
        <span className="font-mono">
          {chosen.aet} · {chosen.host}:{chosen.port}
        </span>
        {asked && (
          <Button
            variant="ghost"
            size="sm"
            className="ml-auto h-7 px-2 text-muted-foreground"
            onClick={() => {
              setQ(emptyQuery);
              setAsked(null);
            }}
          >
            Clear the search <X />
          </Button>
        )}
      </div>
      <div ref={results} className="min-h-0 flex-1 compact:flex-none">{asked ? <Results key={JSON.stringify(asked)} ae={chosen} search={search} /> : <Start ae={chosen} onSearch={ask} />}</div>
    </>
  );
}

export function RemotePage({ open }: { open: string | null }) {
  const remotes = useRemotes();
  const found = remotes.data?.find((r) => r.id === open) ?? null;
  const chosen = found ?? remotes.data?.[0] ?? null;
  return (
    <TransfersFrame tab="find">
      {remotes.isPending ? (
        <div className="grid h-full place-items-center text-muted-foreground">
          <Loader2 className="size-5 animate-spin" />
        </div>
      ) : remotes.isError ? (
        <div role="alert" className="mx-auto mt-20 max-w-md px-6 text-center">
          <div className="font-medium">The other archives could not be listed</div>
          <p className="mt-1 text-sm text-muted-foreground">{remotes.error.message}</p>
        </div>
      ) : !chosen ? (
        <div className="mx-auto mt-20 flex max-w-md flex-col items-center px-6 text-center">
          <div className="mb-4 grid size-11 place-items-center rounded-full border bg-card">
            <Network className="size-5 text-muted-foreground" strokeWidth={1.75} />
          </div>
          <div className="font-medium">No other archive is connected yet</div>
          <p className="mt-1 text-sm text-muted-foreground">
            Connect the hospital's archive once, and its studies can be searched from here and copied in, without exporting files.
          </p>
          {manages() ? (
            <Button asChild className="mt-4">
              <a href={href.connections()}>
                <Plus /> Connect an archive
              </a>
            </Button>
          ) : (
            <p className="mt-3 text-sm text-muted-foreground">An administrator connects it.</p>
          )}
        </div>
      ) : (
        <div className="flex h-full flex-col max-md:overflow-y-auto short:h-auto short:overflow-visible">
          {open && !found && (
            <p role="status" className="mx-4 mt-4 flex items-start gap-2 rounded-md bg-amber-500/10 px-3 py-2 text-sm text-amber-800 md:mx-6 dark:text-amber-300">
              <TriangleAlert className="mt-0.5 size-4 shrink-0" /> No archive is called {open}: {chosen.id} is shown.
            </p>
          )}
          <Find key={chosen.id} remotes={remotes.data} chosen={chosen} />
        </div>
      )}
    </TransfersFrame>
  );
}
