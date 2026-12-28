// The patients: a list on the left, the chosen patient's record on the right: who they are,
// what the archive holds of them, and a timeline of their studies, newest first, each with its
// series; two studies ticked open side by side in the viewer. The server pages the list
// (/ui/api/patients).

import { useEffect, useRef, useState, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Columns2, Download, Ellipsis, Eye, FileStack, GitMerge, Trash2, UserPen, Users, X } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { ConfirmDelete, type PendingDelete } from "@/components/confirm-delete";
import { may } from "@/lib/session";
import { DownloadLink } from "@/components/download-link";
import { Modalities } from "@/components/modalities";
import { PAGE_SIZE, Pager } from "@/components/pager";
import { spanDates } from "@/components/date-filter";
import { FacetedFilter } from "@/components/faceted-filter";
import { FilterBox } from "@/components/search-bar";
import { DateFilter, useFilterChoices, type Span } from "@/components/study-filters";
import { SortMenu, type Order } from "@/components/sort-menu";
import { SeriesThumb } from "@/components/series-thumb";
import { formatDate, formatTime, initials, isoDate, personName, plural, sexAge } from "@/lib/api";
import { go, href } from "@/lib/route";
import { deleteStudies, usePatientPage, usePatientStudies, useRefreshStudies, useStudySeries, type Patient, type PatientQuery, type Study } from "@/lib/studies";
import { cn } from "@/lib/utils";
import { afterDelete } from "@/lib/config";
import { MergePatientDialog, ModifyPatientDialog } from "@/pages/modify-patient";

type PatientSort = { key: PatientQuery["sort"]; desc: boolean };

// the orders a phone offers, which has no column headings
const ORDERS: (Order & { key: PatientQuery["sort"] })[] = [
  { key: "last", desc: true, label: "Latest study first" },
  { key: "last", desc: false, label: "Oldest study first" },
  { key: "name", desc: false, label: "Name, A to Z" },
  { key: "name", desc: true, label: "Name, Z to A" },
  { key: "studies", desc: true, label: "Most studies first" },
];

/** A column's heading that sorts by it; a name starts at A, the others at the most. */
function SortBy({ by, sort, onSort, children }: { by: PatientQuery["sort"]; sort: PatientSort; onSort: (s: PatientSort) => void; children: ReactNode }) {
  const on = sort.key === by;
  return (
    <button
      type="button"
      aria-label={`Sort by ${children}`}
      aria-pressed={on}
      className={cn("-mx-2 inline-flex h-7 items-center gap-1 rounded px-2 hover:bg-muted pointer-coarse:h-9 hover:text-foreground", on && "text-foreground")}
      onClick={() => onSort({ key: by, desc: on ? !sort.desc : by !== "name" })}
    >
      {children}
      {on && (sort.desc ? <ArrowDown className="size-3.5" /> : <ArrowUp className="size-3.5" />)}
    </button>
  );
}

export function PatientsPage({ open }: { open: string | null }) {
  const refresh = useRefreshStudies();
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  // the filters: their studies' dates, modalities and labels, then who they are
  const [span, setSpan] = useState<Span>({ from: "", to: "" });
  const [modalities, setModalities] = useState<string[]>([]);
  const [labels, setLabels] = useState<string[]>([]);
  const [sexes, setSexes] = useState<string[]>([]);
  const [ages, setAges] = useState<string[]>([]);
  const [sort, setSort] = useState<PatientSort>({ key: "last", desc: true });
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: PAGE_SIZE });
  const [current, setCurrent] = useState<string | null>(open);
  const list = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  // the list scrolls, or the whole page on a phone
  const toTop = () => [list, section].forEach((r) => r.current?.scrollTo({ top: 0 }));
  useEffect(() => setCurrent(open), [open]);
  // Esc lets the chosen one go, unless it is closing something else or being typed into
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      if ((e.target as HTMLElement).closest("input, textarea, [role=dialog], [role=menu], [role=listbox]")) return;
      if (document.querySelector("[role=dialog], [role=menu]")) return;
      setCurrent(null);
    };
    addEventListener("keydown", key);
    return () => removeEventListener("keydown", key);
  }, []);
  useEffect(() => {
    const to = href.patients(current);
    if (location.hash !== to) history.replaceState(null, "", to);
  }, [current]);
  useEffect(() => {
    const t = setTimeout(() => setQ(typed), 250);
    return () => clearTimeout(t);
  }, [typed]);
  const filters = { q, ...spanDates(span), modalities, labels, sexes, ages };
  const filtered = !!(q || span.from || span.to || modalities.length || labels.length || sexes.length || ages.length);
  const facets = useFilterChoices(filters, "patients");
  useEffect(() => setPagination((p) => (p.pageIndex ? { ...p, pageIndex: 0 } : p)), [JSON.stringify(filters), sort]);
  const { pageIndex, pageSize } = pagination;
  const page = usePatientPage({ ...filters, sort: sort.key, desc: sort.desc, offset: pageIndex * pageSize, limit: pageSize });
  const rows = page.data?.patients ?? [];
  const total = page.data?.total ?? 0;
  const known = useRef(new Map<string, Patient>()).current;
  for (const p of rows) known.set(p.id, p);

  // ↑ ↓ through the list, Enter opens the latest study
  function onListKey(e: React.KeyboardEvent) {
    const at = rows.findIndex((p) => p.id === current);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = rows[Math.max(0, Math.min(rows.length - 1, at + (e.key === "ArrowDown" ? 1 : at < 0 ? rows.length : -1)))];
      if (next) {
        setCurrent(next.id);
        list.current?.querySelector(`[data-row="${next.id}"]`)?.scrollIntoView({ block: "nearest" });
      }
    } else if (e.key === "Escape") setCurrent(null);
  }

  return (
    <div className="flex h-full">
      {/* as on the studies page: the list is the page, and the chosen patient sits beside it */}
      <section ref={section} className="flex min-w-0 flex-1 flex-col compact:overflow-y-auto">
        <div className="px-4 pt-4 pb-3 md:px-6 md:pt-5">
          <h1 className="text-lg font-semibold tracking-tight">Patients</h1>
          <p className="text-sm text-muted-foreground">{page.isPending ? "Loading…" : `${plural(total, "patient")}${filtered ? " match" : ""}`}</p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <FilterBox value={typed} onChange={setTyped} placeholder="Name or patient ID…" className="w-full min-w-0 sm:w-72" />
            <FacetedFilter title="Sex" options={facets.sexes} selected={sexes} onChange={setSexes} searchable={false} />
            <FacetedFilter title="Age" options={facets.ages} selected={ages} onChange={setAges} searchable={false} />
            <FacetedFilter title="Modality" options={facets.modalities} selected={modalities} onChange={setModalities} />
            <DateFilter title="Study date" span={span} dates={facets.dates} onApply={setSpan} />
            {/* only once some study has a label */}
            {(facets.labels.length > 0 || labels.length > 0) && <FacetedFilter title="Label" options={facets.labels} selected={labels} onChange={setLabels} />}
            <SortMenu orders={ORDERS} sort={sort} onSort={(o) => setSort(o as PatientSort)} />
            {filtered && (
              <Button
                variant="ghost"
                size="sm"
                className="h-8 px-2 text-muted-foreground"
                onClick={() => {
                  setTyped("");
                  setQ("");
                  setSpan({ from: "", to: "" });
                  setModalities([]);
                  setLabels([]);
                  setSexes([]);
                  setAges([]);
                }}
              >
                Reset <X />
              </Button>
            )}
          </div>
        </div>
        <div ref={list} tabIndex={0} onKeyDown={onListKey} aria-label="Patients" className="min-h-0 flex-1 overflow-y-auto border-t outline-none compact:flex-none compact:overflow-visible">
          {/* what the columns are, where there is room for columns */}
          <div className="sticky top-0 z-10 hidden h-9 items-center gap-3 border-b bg-background px-6 text-xs font-medium text-muted-foreground md:flex">
            <span className="flex-1 pl-12">
              <SortBy by="name" sort={sort} onSort={setSort}>
                Patient
              </SortBy>
            </span>
            <span className="w-44">Modalities</span>
            <span className="w-24 text-right">
              <SortBy by="studies" sort={sort} onSort={setSort}>
                Studies
              </SortBy>
            </span>
            <span className="w-24 text-right">Images</span>
            <span className="w-32 text-right">
              <SortBy by="last" sort={sort} onSort={setSort}>
                Last study
              </SortBy>
            </span>
          </div>
          {page.isPending &&
            Array.from({ length: 8 }, (_, i) => (
              <div key={i} className="flex items-center gap-3 border-b px-5 py-3">
                <Skeleton className="size-9 rounded-full" />
                <Skeleton className="h-3 w-40" />
              </div>
            ))}
          {rows.map((p) => (
            <button
              key={p.id}
              data-row={p.id}
              aria-current={p.id === current ? "true" : undefined}
              // a second click on the chosen patient lets them go
              onClick={() => setCurrent((c) => (c === p.id ? null : p.id))}
              className={cn(
                "flex w-full items-center gap-3 border-b px-4 py-2.5 text-left hover:bg-muted/50 md:px-6",
                p.id === current && "bg-selection-soft shadow-[inset_3px_0_0_var(--selection)] hover:bg-selection-soft",
              )}
            >
              <span className="grid size-9 shrink-0 place-items-center rounded-full bg-secondary text-xs font-medium text-muted-foreground ring-1 ring-border">{initials(p.name)}</span>
              <span className="min-w-0 flex-1">
                <span className="block truncate font-medium">{personName(p.name)}</span>
                <span className="block truncate text-xs text-muted-foreground">{[p.patientId, sexAge(p.sex, p.birth)].filter(Boolean).join(" · ")}</span>
              </span>
              <span className="hidden w-44 shrink-0 md:block">
                <Modalities list={p.modalities} />
              </span>
              <span className="tabular hidden w-24 shrink-0 text-right text-sm md:block">{p.studies.toLocaleString()}</span>
              <span className="tabular hidden w-24 shrink-0 text-right text-sm md:block">{p.instances.toLocaleString()}</span>
              <span className="shrink-0 text-right md:w-32">
                <span className="tabular block text-xs md:text-sm">{formatDate(p.last)}</span>
                <span className="block text-[11px] text-muted-foreground md:hidden">{plural(p.studies, "study", "studies")}</span>
              </span>
            </button>
          ))}
          {!page.isPending && !page.isPlaceholderData && rows.length === 0 && (
            <div className="flex flex-col items-center px-6 py-16 text-center">
              <div className="mb-4 grid size-11 place-items-center rounded-full border bg-card">
                <Users className="size-5 text-muted-foreground" strokeWidth={1.75} />
              </div>
              <div className="font-medium">{filtered ? "No patient matches" : "No patients yet"}</div>
              {filtered && <p className="mt-1 text-sm text-muted-foreground">Try another search, or reset the filters.</p>}
            </div>
          )}
        </div>
        {total > 0 && (
          <Pager
            total={total}
            pageIndex={pageIndex}
            pageSize={pageSize}
            noun={["patient", "patients"]}
            loading={page.isPlaceholderData}
            onPage={(i) => {
              setPagination((p) => ({ ...p, pageIndex: i }));
              toTop();
            }}
            onPageSize={(size) => {
              setPagination({ pageIndex: 0, pageSize: size });
              toTop();
            }}
          />
        )}
      </section>

      {/* only once a patient is chosen, so the list keeps the whole width until then: beside it
          on a wide screen, a sheet over its right side on a narrower one, the whole page on a phone */}
      {current && (
        <aside
          aria-label="The chosen patient"
          className="fixed inset-0 z-30 overflow-y-auto bg-card lg:inset-y-0 lg:right-0 lg:left-auto lg:w-[440px] lg:border-l lg:shadow-2xl xl:static xl:shrink-0 xl:shadow-none"
        >
          <PatientRecord
            onClose={() => setCurrent(null)}
            key={current}
            id={current}
            known={known.get(current)}
            onDeleted={() => {
              setCurrent(null);
              refresh();
            }}
          />
        </aside>
      )}
    </div>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0 px-5 py-3">
      <div className="tabular truncate text-lg font-semibold tracking-tight">{children}</div>
      <div className="text-xs text-muted-foreground">{label}</div>
    </div>
  );
}

// a patient's record: who, totals, the studies as a timeline
function PatientRecord({ id, known, onClose, onDeleted }: { id: string; known: Patient | undefined; onClose: () => void; onDeleted: () => void }) {
  const studies = usePatientStudies(id);
  const list = studies.data ?? [];
  const [compare, setCompare] = useState<string[]>([]);
  const [pending, setPending] = useState<PendingDelete | null>(null);
  const [modifying, setModifying] = useState<"modify" | "merge" | null>(null);
  const s0 = list[0];
  const who = known ?? (s0 && { name: s0.name, patientId: s0.patientId, sex: s0.sex, birth: s0.birth, modalities: [...new Set(list.flatMap((s) => s.modalities))].sort() });
  const instances = list.reduce((n, s) => n + s.instances, 0);
  const series = list.reduce((n, s) => n + s.series, 0);
  const picked = compare.map((c) => list.find((s) => s.id === c)).filter((s): s is Study => !!s).sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time));
  // two at most: a third replaces the first ticked
  const tick = (sid: string, on: boolean) => setCompare((c) => (on ? [...c.filter((x) => x !== sid), sid].slice(-2) : c.filter((x) => x !== sid)));

  if (!who) return <div className="space-y-4 p-5">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-16" />)}</div>;
  return (
    <div className="flex min-h-full flex-col">
      <header className="relative flex flex-wrap items-center gap-x-2 gap-y-3 border-b bg-card md:gap-x-3 px-5 py-5 max-lg:sticky max-lg:top-0 max-lg:z-10 max-lg:py-4 md:max-lg:pr-14 short:static">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-secondary text-sm font-medium text-muted-foreground ring-1 ring-border">{initials(who.name)}</span>
        {/* the name takes the first line, beside the close button, and the actions the second */}
        <div className="mr-auto min-w-0 flex-1 basis-48 pr-8">
          <h2 className="truncate text-lg font-semibold tracking-tight">{personName(who.name)}</h2>
          <div className="truncate text-sm text-muted-foreground">
            {[who.patientId, sexAge(who.sex, who.birth), isoDate(who.birth) && `born ${formatDate(who.birth)}`].filter(Boolean).join(" · ")}
          </div>
        </div>
        <Button variant="outline" className="max-md:flex-1 max-md:[&>svg]:hidden" onClick={() => go(href.studies(id))}>
          <FileStack /> In the study list
        </Button>
        <Button variant="outline" className="max-md:flex-1 max-md:[&>svg]:hidden" asChild>
          <DownloadLink path={`patients/${id}/archive`}>
            <Download /> Download all
          </DownloadLink>
        </Button>
        {(may("delete") || may("modify")) && <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="icon" aria-label="More actions">
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-52">
            {may("modify") && (
              <>
                <DropdownMenuItem disabled={!list.length} onSelect={() => setModifying("modify")}>
                  <UserPen /> Modify patient…
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!list.length} onSelect={() => setModifying("merge")}>
                  <GitMerge /> Merge into another…
                </DropdownMenuItem>
              </>
            )}
            {may("modify") && may("delete") && <DropdownMenuSeparator />}
            {may("delete") && <DropdownMenuItem
              variant="destructive"
              disabled={!list.length}
              onSelect={() =>
                setPending({
                  ids: list.map((s) => s.id),
                  title: "Delete this patient?",
                  description: `${personName(who.name)} (${who.patientId || "no ID"}) and all ${plural(list.length, "study", "studies")}, ${plural(instances, "image")}, ${afterDelete}`,
                })
              }
            >
              <Trash2 /> Delete patient…
            </DropdownMenuItem>}
          </DropdownMenuContent>
        </DropdownMenu>}
        {modifying === "modify" && <ModifyPatientDialog id={id} who={who} open onOpenChange={(o) => !o && setModifying(null)} />}
        {modifying === "merge" && <MergePatientDialog id={id} who={who} studies={list.length} open onOpenChange={(o) => !o && setModifying(null)} />}
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Close the patient"
          title="Close (Esc)"
          className="absolute top-4 right-3 text-muted-foreground"
          onClick={onClose}
        >
          <X />
        </Button>
      </header>

      <section className="grid grid-cols-2 border-b [&>*]:border-b [&>*:nth-child(odd)]:border-r [&>*:nth-last-child(1)]:col-span-2 [&>*:nth-last-child(1)]:border-r-0 [&>*:nth-last-child(1)]:border-b-0">
        <Fact label="Studies">{list.length || "…"}</Fact>
        <Fact label="Series">{series.toLocaleString()}</Fact>
        <Fact label="Images">{instances.toLocaleString()}</Fact>
        <Fact label="First study">{list.length ? formatDate(list[list.length - 1].date) : "…"}</Fact>
        <Fact label="Modalities">
          <Modalities list={who.modalities} className="mt-1 flex-nowrap" />
        </Fact>
      </section>

      <section className="px-5 py-5">
        <div className="mb-4 flex items-baseline justify-between">
          <h3 className="text-sm font-medium">Timeline</h3>
          <span className="text-xs text-muted-foreground">Tick two to compare</span>
        </div>
        {studies.isPending && <Skeleton className="h-40" />}
        <ol className="relative">
          {list.map((s, i) => (
            <li key={s.id} className="relative pb-6 pl-8 last:pb-0">
              {/* the line between the dots */}
              {i < list.length - 1 && <span className="absolute top-3 bottom-0 left-[7px] w-px bg-border" />}
              <span className={cn("absolute top-1.5 left-0 size-[15px] rounded-full border-2 border-background ring-1 ring-border", i === 0 ? "bg-selection" : "bg-muted-foreground/40")} />
              <TimelineStudy study={s} newest={i === 0} ticked={compare.includes(s.id)} onTick={(on) => tick(s.id, on)} />
            </li>
          ))}
        </ol>
      </section>

      {picked.length > 0 && (
        <div className="sticky bottom-0 z-10 mt-auto flex items-center gap-3 border-t bg-popover/95 px-5 py-3 backdrop-blur animate-in fade-in slide-in-from-bottom-2">
          <Columns2 className="size-4 shrink-0 text-muted-foreground max-md:hidden" />
          <span className="min-w-0 flex-1 text-sm md:truncate">
            {picked.length === 1 ? (
              <>
                <span className="font-medium">{picked[0].description || "A study"}</span> <span className="text-muted-foreground">({formatDate(picked[0].date)}): tick one more to compare</span>
              </>
            ) : (
              <>
                <span className="font-medium">{picked[0].description || "A study"}</span> <span className="text-muted-foreground">{formatDate(picked[0].date)}</span>
                <span className="mx-2 text-muted-foreground">beside</span>
                <span className="font-medium">{picked[1].description || "a study"}</span> <span className="text-muted-foreground">{formatDate(picked[1].date)}</span>
              </>
            )}
          </span>
          <Button size="sm" disabled={picked.length < 2} onClick={() => go(href.view(picked[0].id, null, picked[1].id))}>
            <Columns2 /> Compare
          </Button>
          <Button variant="ghost" size="icon-sm" aria-label="Clear the comparison" onClick={() => setCompare([])}>
            <X />
          </Button>
        </div>
      )}

      <ConfirmDelete
        pending={pending}
        onCancel={() => setPending(null)}
        onConfirm={async () => {
          const failed = await deleteStudies(pending!.ids);
          setPending(null);
          if (failed.length) toast.error("Some studies were not deleted", { description: failed[0] });
          else toast.success("Patient deleted");
          onDeleted();
        }}
      />
    </div>
  );
}

// one study on the timeline: when, what, its series (a click opens one), open, tick to compare
function TimelineStudy({ study: s, newest, ticked, onTick }: { study: Study; newest: boolean; ticked: boolean; onTick: (on: boolean) => void }) {
  const details = useStudySeries(s.id);
  return (
    <article className={cn("rounded-lg border bg-background p-3.5 transition-colors", ticked && "border-selection/50 bg-selection-soft/40")}>
      <div className="flex flex-wrap items-start gap-x-4 gap-y-2">
        {/* wide enough to read: on a narrow screen Compare and Open go to the line below */}
        <div className="min-w-0 flex-1 basis-56">
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            <span className="tabular font-medium text-foreground">{formatDate(s.date)}</span>
            {formatTime(s.time) && <span className="tabular">{formatTime(s.time)}</span>}
            {newest && <span className="rounded bg-selection-soft px-1.5 py-0.5 text-[10px] font-medium text-selection uppercase">Latest</span>}
          </div>
          <div className="mt-0.5 truncate font-medium">{s.description || <span className="text-muted-foreground">No description</span>}</div>
          <div className="mt-1 flex items-center gap-2 text-xs text-muted-foreground">
            <Modalities list={s.modalities} />
            <span>{[plural(s.series, "series", "series"), plural(s.instances, "image"), s.accession && `Acc. ${s.accession}`].filter(Boolean).join(" · ")}</span>
          </div>
        </div>
        <label className="flex h-8 cursor-pointer items-center gap-2 rounded-md px-2 text-sm pointer-coarse:h-9 max-md:-ml-2 text-muted-foreground hover:bg-accent">
          <Checkbox checked={ticked} onCheckedChange={(v) => onTick(!!v)} aria-label="Compare this study" />
          Compare
        </label>
        <Button size="sm" onClick={() => go(href.view(s.id))}>
          <Eye /> Open
        </Button>
      </div>
      <div className="mt-3 flex gap-2 overflow-x-auto pb-1">
        {details.isPending && Array.from({ length: Math.min(s.series || 2, 6) }, (_, i) => <Skeleton key={i} className="size-20 shrink-0 rounded-md" />)}
        {details.data?.series.map((x: any) => (
          <button key={x.ID} className="group/thumb w-20 shrink-0 text-left" onClick={() => go(href.view(s.id, x.ID))} title={`Open ${x.MainDicomTags.SeriesDescription || "this series"}`}>
            <SeriesThumb series={x} studyUid={s.uid} className="ring-selection ring-offset-2 ring-offset-card transition group-hover/thumb:ring-2" />
            <div className="mt-1 truncate text-[11px]">{x.MainDicomTags.SeriesDescription || x.MainDicomTags.Modality}</div>
          </button>
        ))}
      </div>
    </article>
  );
}
