// The studies: a worklist on the left, the chosen study on the right. A click on a row shows
// the study in the pane (its patient, series, details, the patient's other studies and the
// actions, once); a double click or Enter opens it in the viewer; ↑ ↓ move through the list;
// checkboxes act on several studies at once; a right click has the actions too. The server
// filters, sorts and pages (/ui/api/studies): the browser holds one page at a time.

import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  flexRender,
  getCoreRowModel,
  useReactTable,
  type ColumnDef,
  type RowSelectionState,
  type SortingState,
} from "@tanstack/react-table";
import { ArrowDown, ArrowUp, ChevronDown, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Columns2, Copy, Download, Ellipsis, Eye, FileStack, FilePlus, FileText, Loader2, MousePointerClick, Send, SlidersHorizontal, TriangleAlert, Search, Tag, Trash2, Upload, User, X } from "lucide-react";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@/components/ui/context-menu";
import { send, useRemotes } from "@/lib/remote";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Calendar } from "@/components/ui/calendar";
import { Separator } from "@/components/ui/separator";
import { Skeleton } from "@/components/ui/skeleton";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { spanDates, spanName } from "@/components/date-filter";
import { FacetedFilter } from "@/components/faceted-filter";
import { DateFilter, useFilterChoices, type Span } from "@/components/study-filters";
import { LabelEditor, LabelPicker, RowLabels } from "@/components/labels";
import { addLabel, labelAll, removeLabel } from "@/lib/labels";
import { addDocument, isDocument, notAPdf } from "@/lib/documents";
import { PdfDialog, type OpenDocument } from "@/components/pdf-dialog";
import { ConfirmDelete, type PendingDelete } from "@/components/confirm-delete";
import { DownloadLink } from "@/components/download-link";
import { SeriesThumb } from "@/components/series-thumb";
import { useUpload } from "@/components/upload";
import { may } from "@/lib/session";
import { Modalities } from "@/components/modalities";
import { FilterBox } from "@/components/search-bar";
import { SortMenu, type Order } from "@/components/sort-menu";
import { PAGE_SIZE, Pager } from "@/components/pager";
import { IMAGING_MODALITIES } from "@/lib/modalities";
import { bytes, formatDate, formatTime, initials, isoDate, parseDate, personName, plural, sexAge } from "@/lib/api";
import { PHONE, useMedia } from "@/lib/media";
import { go, href } from "@/lib/route";
import {
  deleteStudies,
  usePatientStudies,
  useRefreshStudies,
  useStudy,
  useStudyPage,
  useStudySeries,
  useStudySummary,
  type Study,
  type StudyFilters,
  type StudyQuery,
  type StudySummary,
} from "@/lib/studies";
import { cn } from "@/lib/utils";
import { afterDelete } from "@/lib/config";

// a study opens as its hanging protocol lays it out; a series, on its own
function openStudy(id: string, seriesId?: string) {
  go(href.view(id, seriesId));
}

function copy(text: string, what: string) {
  navigator.clipboard?.writeText(text);
  toast(`${what} copied`);
}

function SortHeader({ column, children, className }: { column: any; children: ReactNode; className?: string }) {
  const sorted = column.getIsSorted();
  return (
    <button
      className={cn("-mx-2 inline-flex h-7 items-center gap-1 rounded px-2 hover:bg-muted pointer-coarse:h-9 hover:text-foreground", sorted && "text-foreground", className)}
      onClick={() => column.toggleSorting(sorted === "asc")}
    >
      {children}
      {sorted === "asc" ? <ArrowUp className="size-3.5" /> : sorted === "desc" ? <ArrowDown className="size-3.5" /> : null}
    </button>
  );
}

// the table's columns, as the server sorts them
const SORT_KEYS: Record<string, StudyQuery["sort"]> = { name: "patient", description: "description", modality: "modality", date: "date", series: "series", instances: "images" };

// the orders a phone offers, which has no column headings
const ORDERS: Order[] = [
  { key: "date", desc: true, label: "Newest first" },
  { key: "date", desc: false, label: "Oldest first" },
  { key: "name", desc: false, label: "Patient, A to Z" },
  { key: "description", desc: false, label: "Study, A to Z" },
  { key: "modality", desc: false, label: "Modality" },
  { key: "instances", desc: true, label: "Most images first" },
];

export function StudiesPage({ patient, open }: { patient: string | null; open: string | null }) {
  const refresh = useRefreshStudies();
  const upload = useUpload();
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [modalities, setModalities] = useState<string[]>([]);
  const [span, setSpan] = useState<Span>({ from: "", to: "" });
  const [sexes, setSexes] = useState<string[]>([]);
  const [ages, setAges] = useState<string[]>([]);
  const [labels, setLabels] = useState<string[]>([]);
  const [moreFilters, setMoreFilters] = useState(false);
  // the Sex filter takes the focus of the button that showed it, which is gone
  const more = useRef<HTMLSpanElement>(null);
  const [focusMore, setFocusMore] = useState(false);
  useEffect(() => {
    if (focusMore) more.current?.querySelector("button")?.focus();
    setFocusMore(false);
  }, [focusMore]);
  const [sorting, setSorting] = useState<SortingState>([{ id: "date", desc: true }]);
  const [selection, setSelection] = useState<RowSelectionState>({});
  const [pagination, setPagination] = useState({ pageIndex: 0, pageSize: PAGE_SIZE });
  const [current, setCurrent] = useState<string | null>(open);
  const [pending, setPending] = useState<PendingDelete | null>(null);
  // after ↑ or ↓ past the page's end: the row to choose once the next page is in
  const [edge, setEdge] = useState<"first" | "last" | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  // the list scrolls, or the whole page on a phone on its side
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
  // the URL names the study shown, so a reload or a link comes back to it
  useEffect(() => {
    const to = href.studies(patient, current);
    if (location.hash !== to) history.replaceState(null, "", to);
  }, [patient, current]);
  // the server is asked once typing pauses
  useEffect(() => {
    const t = setTimeout(() => setQ(typed), 250);
    return () => clearTimeout(t);
  }, [typed]);

  const filters: StudyFilters = { q, ...spanDates(span), modalities, sexes, ages, labels, patient };
  const filterKey = JSON.stringify(filters);
  const sort = sorting[0] ?? { id: "date", desc: true };
  // other filters or another order: back to the first page
  useEffect(() => setPagination((p) => (p.pageIndex ? { ...p, pageIndex: 0 } : p)), [filterKey, sort.id, sort.desc]);
  const { pageIndex, pageSize } = pagination;
  const page = useStudyPage({ ...filters, sort: SORT_KEYS[sort.id] ?? "date", desc: sort.desc, offset: pageIndex * pageSize, limit: pageSize });
  const summary = useStudySummary(filters);
  // what each filter can pick, with how many studies the others leave it
  const facets = useFilterChoices(filters);
  // the whole list, or the patient's, which the summary compares with
  const everything = useStudySummary({ q: "", from: null, to: null, modalities: [], sexes: [], ages: [], labels: [], patient });
  const theirs = usePatientStudies(patient);
  const rows = page.data?.studies ?? [];
  const total = page.data?.total ?? 0;

  // every study seen on a page, for the selection and the pane
  const known = useRef(new Map<string, Study>()).current;
  for (const s of [...rows, ...(summary.data?.recent ?? []), ...(theirs.data ?? [])]) known.set(s.id, s);
  const one = useStudy(current, current ? known.get(current) : undefined);
  const shown = (current && (known.get(current) ?? one.data)) || null;
  const owner = patient ? (theirs.data?.[0] ?? null) : null;

  const columns = useMemo<ColumnDef<Study>[]>(
    () => [
      {
        id: "select",
        header: ({ table }) => (
          <Checkbox
            aria-label="Select all shown"
            checked={table.getIsAllRowsSelected() || (table.getIsSomeRowsSelected() && "indeterminate")}
            onCheckedChange={(v) => table.toggleAllRowsSelected(!!v)}
          />
        ),
        cell: ({ row }) => (
          <Checkbox aria-label="Select study" checked={row.getIsSelected()} onCheckedChange={(v) => row.toggleSelected(!!v)} onClick={(e) => e.stopPropagation()} />
        ),
        enableSorting: false,
      },
      {
        id: "date",
        accessorFn: (s) => s.date + s.time,
        header: ({ column }) => <SortHeader column={column}>Date</SortHeader>,
        cell: ({ row: { original: s } }) => (
          <div className="tabular leading-tight whitespace-nowrap">
            <div>{formatDate(s.date)}</div>
            <div className="text-xs text-muted-foreground">{formatTime(s.time) || " "}</div>
          </div>
        ),
      },
      {
        id: "name",
        accessorFn: (s) => personName(s.name),
        header: ({ column }) => <SortHeader column={column}>Patient</SortHeader>,
        cell: ({ row: { original: s } }) => (
          <div className="min-w-0">
            <div className="truncate font-medium">{personName(s.name)}</div>
            <div className="truncate text-xs text-muted-foreground">{[s.patientId, sexAge(s.sex, s.birth, s.date)].filter(Boolean).join(" · ")}</div>
          </div>
        ),
      },
      {
        id: "description",
        accessorFn: (s) => s.description,
        header: ({ column }) => <SortHeader column={column}>Study</SortHeader>,
        cell: ({ row: { original: s } }) => (
          <div className="min-w-0">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate">{s.description || <span className="text-muted-foreground">No description</span>}</span>
              {/* no room for both on a narrower table: the study's pane has them */}
              <span className="max-lg:hidden">
                <RowLabels labels={s.labels} />
              </span>
            </div>
            <div className="truncate text-xs text-muted-foreground">{[s.accession && `Acc. ${s.accession}`, s.referring && `Ref. ${personName(s.referring)}`].filter(Boolean).join(" · ") || " "}</div>
          </div>
        ),
      },
      {
        id: "modality",
        accessorFn: (s) => s.modalities.join(" "),
        header: ({ column }) => <SortHeader column={column}>Modality</SortHeader>,
        cell: ({ row: { original: s } }) => <Modalities list={s.modalities} className="flex-nowrap overflow-hidden" />,
      },
      {
        id: "series",
        accessorFn: (s) => s.series,
        header: ({ column }) => (
          <div className="text-right">
            <SortHeader column={column}>Series</SortHeader>
          </div>
        ),
        cell: ({ row: { original: s } }) => <div className="tabular text-right">{s.series}</div>,
      },
      {
        id: "instances",
        accessorFn: (s) => s.instances,
        header: ({ column }) => (
          <div className="text-right">
            <SortHeader column={column}>Images</SortHeader>
          </div>
        ),
        cell: ({ row: { original: s } }) => <div className="tabular text-right">{s.instances.toLocaleString()}</div>,
      },
    ],
    [],
  );

  // the server sorts and pages; the table only lays the page out
  const table = useReactTable({
    data: rows,
    columns,
    getRowId: (s) => s.id,
    state: { sorting, rowSelection: selection, pagination },
    onSortingChange: setSorting,
    onRowSelectionChange: setSelection,
    onPaginationChange: setPagination,
    getCoreRowModel: getCoreRowModel(),
    manualSorting: true,
    manualPagination: true,
    rowCount: total,
  });

  const selected = Object.keys(selection).filter((id) => selection[id]).map((id) => known.get(id)).filter((x): x is Study => !!x);
  // two of one patient, the newest first: what the viewer sets side by side
  const pair =
    selected.length === 2 && selected[0].patient === selected[1].patient
      ? [...selected].sort((a, b) => (b.date + b.time).localeCompare(a.date + a.time))
      : null;
  const dated = !!(span.from || span.to);
  const filtered = !!q || modalities.length > 0 || sexes.length > 0 || ages.length > 0 || labels.length > 0 || dated;
  const visible = table.getRowModel().rows;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  // what the summary covers: the date range, and whether other filters narrow it
  const narrowed = !!(q || modalities.length || sexes.length || ages.length || labels.length);
  const scope = dated ? spanName(span) + (narrowed ? ", filtered" : "") : narrowed ? "The studies filtered" : "Every study";

  // a page reached by ↑ or ↓: its first or last row
  useEffect(() => {
    if (!edge || page.isPlaceholderData || !rows.length) return;
    const row = edge === "first" ? rows[0] : rows[rows.length - 1];
    setCurrent(row.id);
    setEdge(null);
    requestAnimationFrame(() => list.current?.querySelector(`[data-row="${row.id}"]`)?.scrollIntoView({ block: "nearest" }));
  }, [edge, page.data, page.isPlaceholderData]);

  // ↑ ↓ through the list, onto the next or previous page at its ends; Enter opens, space ticks
  function onListKey(e: React.KeyboardEvent) {
    if ((e.target as HTMLElement).closest("button, input, [role=checkbox]")) return;
    const at = visible.findIndex((r) => r.id === current);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const down = e.key === "ArrowDown";
      if (at < 0 && visible.length) return setCurrent(visible[down ? 0 : visible.length - 1].id);
      const to = at + (down ? 1 : -1);
      if (to >= visible.length && pageIndex < pages - 1) {
        setPagination((p) => ({ ...p, pageIndex: p.pageIndex + 1 }));
        setEdge("first");
      } else if (to < 0 && pageIndex > 0) {
        setPagination((p) => ({ ...p, pageIndex: p.pageIndex - 1 }));
        setEdge("last");
      } else if (visible[to]) {
        setCurrent(visible[to].id);
        list.current?.querySelector(`[data-row="${visible[to].id}"]`)?.scrollIntoView({ block: "nearest" });
      }
    } else if (e.key === "Enter" && current) openStudy(current);
    else if (e.key === " " && at >= 0) {
      e.preventDefault();
      visible[at].toggleSelected();
    } else if (e.key === "Escape") setCurrent(null);
  }

  // one label on every study ticked: those it went on keep it if one fails
  async function labelSelected(label: string) {
    const { done, error } = await labelAll(selected.map((s) => s.id), label);
    refresh();
    if (error) toast.error(`“${label}” went on ${plural(done, "study", "studies")} of ${selected.length}`, { description: error.message });
    else toast.success(`“${label}” put on ${plural(done, "study", "studies")}`);
  }

  async function confirmDelete() {
    if (!pending) return;
    const failed = await deleteStudies(pending.ids);
    setPending(null);
    setSelection((sel) => Object.fromEntries(Object.entries(sel).filter(([id]) => !pending.ids.includes(id))));
    if (current && pending.ids.includes(current)) setCurrent(null);
    if (failed.length) toast.error(`${pending.ids.length - failed.length} deleted, ${failed.length} not`, { description: failed[0] });
    else toast.success(pending.ids.length === 1 ? "Study deleted" : `${pending.ids.length} studies deleted`);
    await refresh();
  }

  return (
    <div className="flex h-full">
      <section ref={section} className="flex min-w-0 flex-1 flex-col short:overflow-y-auto">
        <div className="flex items-center gap-4 px-4 pt-4 pb-3 md:px-6 md:pt-5">
          <div className="mr-auto min-w-0">
            <h1 className="truncate text-lg font-semibold tracking-tight">{owner ? personName(owner.name) : "Studies"}</h1>
            <p className="text-sm text-muted-foreground">
              {page.isPending
                ? "Loading…"
                : owner
                  ? [owner.patientId, sexAge(owner.sex, owner.birth), plural(total, "study", "studies")].filter(Boolean).join(" · ")
                  : `${plural(total, "study", "studies")}${summary.data ? ` from ${plural(summary.data.patients, "patient")}` : ""}${filtered ? " match" : ""}`}
            </p>
          </div>
          {may("write") && (
            <Button onClick={upload.open} title="Or drop DICOM files or folders anywhere on the page">
              <Upload /> Upload
            </Button>
          )}
        </div>

        {/* the filters in one row, right above what they filter: words, when, what, who */}
        <div className="flex flex-wrap items-center gap-2 px-4 pb-3 md:px-6">
          <FilterBox value={typed} onChange={setTyped} placeholder="Name, ID, accession…" className="w-full min-w-0 sm:w-72" />
          <DateFilter span={span} dates={facets.dates} count={facets.count} onApply={setSpan} />
          <FacetedFilter title="Modality" options={facets.modalities} selected={modalities} onChange={setModalities} />
          {/* only once some study has a label */}
          {(facets.labels.length > 0 || labels.length > 0) && <FacetedFilter title="Label" options={facets.labels} selected={labels} onChange={setLabels} />}
          {/* who the patients are: research more than reading, so behind a button, open while used */}
          {moreFilters ? (
            <span ref={more} className="contents">
              <FacetedFilter title="Sex" options={facets.sexes} selected={sexes} onChange={setSexes} searchable={false} />
              <FacetedFilter title="Age" options={facets.ages} selected={ages} onChange={setAges} searchable={false} />
              {/* put away again while neither is used */}
              {!sexes.length && !ages.length && (
                <Button variant="ghost" size="icon-sm" aria-label="Fewer filters" title="Fewer filters" className="text-muted-foreground" onClick={() => setMoreFilters(false)}>
                  <X />
                </Button>
              )}
            </span>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 px-2 text-muted-foreground"
              onClick={() => {
                setMoreFilters(true);
                setFocusMore(true);
              }}
            >
              <SlidersHorizontal /> More filters
            </Button>
          )}
          <SortMenu orders={ORDERS} sort={{ key: sort.id, desc: sort.desc }} onSort={(o) => setSorting([{ id: o.key, desc: o.desc }])} />
          {owner && (
            <Badge variant="secondary" className="h-8 gap-1.5 rounded-md pr-1 pl-2.5 text-sm font-normal">
              <User className="size-3.5" />
              {personName(owner.name)}
              <Button variant="ghost" size="icon-xs" aria-label="Show every patient" onClick={() => go(href.studies())}>
                <X />
              </Button>
            </Badge>
          )}
          {filtered && (
            <Button
              variant="ghost"
              size="sm"
              className="h-8 px-2 text-muted-foreground"
              title="Clear the filter, the dates, the modality, the label, the sex and the age"
              onClick={() => {
                setTyped("");
                setQ("");
                setModalities([]);
                setLabels([]);
                setSexes([]);
                setAges([]);
                setMoreFilters(false);
                setSpan({ from: "", to: "" });
              }}
            >
              Reset <X />
            </Button>
          )}
        </div>

        <div ref={list} tabIndex={0} onKeyDown={onListKey} aria-label="Studies" className="min-h-0 flex-1 overflow-auto border-t outline-none short:flex-none short:overflow-visible">
          {/* on a narrow screen, two lines a study: who and what, when and how; a tap shows it whole */}
          <ul className={cn("md:hidden", selected.length > 0 && "pb-32")}>
            {page.isPending &&
              Array.from({ length: 8 }, (_, i) => (
                <li key={i} className="flex items-center justify-between gap-6 border-b px-4 py-3.5">
                  <Skeleton className="h-3 w-40" />
                  <Skeleton className="h-3 w-14" />
                </li>
              ))}
            {visible.map((row) => ({ id: row.id, s: row.original, row })).map(({ id, s, row }) => (
              <li key={id} className={cn("flex border-b", row.getIsSelected() && "bg-muted")}>
                <label className="grid shrink-0 place-items-center pr-1 pl-4">
                  <Checkbox aria-label="Select study" checked={row.getIsSelected()} onCheckedChange={(v) => row.toggleSelected(!!v)} />
                </label>
                <button
                  aria-current={id === current ? "true" : undefined}
                  onClick={() => setCurrent(id)}
                  className="flex min-w-0 flex-1 items-start justify-between gap-3 py-2.5 pr-4 pl-2 text-left active:bg-muted/60"
                >
                  <span className="min-w-0">
                    <span className="block truncate font-medium">{personName(s.name)}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {[s.description || "No description", plural(s.series, "series", "series")].join(" · ")}
                    </span>
                    {s.labels.length > 0 && (
                      <span className="mt-1 flex">
                        <RowLabels labels={s.labels} max={3} />
                      </span>
                    )}
                  </span>
                  <span className="flex shrink-0 flex-col items-end gap-1">
                    <span className="tabular text-xs">{formatDate(s.date)}</span>
                    <Modalities list={s.modalities} />
                  </span>
                </button>
              </li>
            ))}
          </ul>
          <Table className="table-fixed max-md:hidden">
            <colgroup>
              <col className="w-11" />
              <col className="w-32" />
              <col className="w-[26%]" />
              <col />
              <col className="w-24" />
              <col className="w-16" />
              <col className="w-20" />
            </colgroup>
            <TableHeader className="sticky top-0 z-10 bg-background shadow-[inset_0_-1px_0_var(--border)]">
              {table.getHeaderGroups().map((group) => (
                <TableRow key={group.id} className="border-0 hover:bg-transparent">
                  {group.headers.map((header) => (
                    <TableHead key={header.id} className="h-9 text-xs font-medium text-muted-foreground first:pl-6 last:pr-6">
                      {header.isPlaceholder ? null : flexRender(header.column.columnDef.header, header.getContext())}
                    </TableHead>
                  ))}
                </TableRow>
              ))}
            </TableHeader>
            <TableBody>
              {page.isPending &&
                Array.from({ length: 8 }, (_, i) => (
                  <TableRow key={i} className="h-12 hover:bg-transparent">
                    <TableCell colSpan={7} className="px-6">
                      <div className="flex items-center gap-6">
                        <Skeleton className="h-3 w-40" />
                        <Skeleton className="h-3 w-56" />
                        <Skeleton className="ml-auto h-3 w-20" />
                      </div>
                    </TableCell>
                  </TableRow>
                ))}
              {visible.map((row) => (
                <ContextMenu key={row.id}>
                  <ContextMenuTrigger asChild>
                    <TableRow
                      data-row={row.id}
                      data-state={row.getIsSelected() ? "selected" : undefined}
                      aria-current={row.id === current ? "true" : undefined}
                      className={cn(
                        "h-12 cursor-pointer",
                        row.id === current && "bg-selection-soft shadow-[inset_3px_0_0_var(--selection)] hover:bg-selection-soft data-[state=selected]:bg-selection-soft",
                      )}
                      // a second click on the chosen row lets it go
                      onClick={() => setCurrent((c) => (c === row.id ? null : row.id))}
                      onDoubleClick={() => openStudy(row.id)}
                    >
                      {row.getVisibleCells().map((cell) => (
                        <TableCell key={cell.id} className="py-1.5 first:pl-6 last:pr-6">
                          {flexRender(cell.column.columnDef.cell, cell.getContext())}
                        </TableCell>
                      ))}
                    </TableRow>
                  </ContextMenuTrigger>
                  <ContextMenuContent className="w-56">
                    <StudyMenu study={row.original} kind="context" onDelete={setPending} />
                  </ContextMenuContent>
                </ContextMenu>
              ))}
            </TableBody>
          </Table>

          {page.isError && !page.data && (
            <div role="alert" className="flex flex-col items-center px-6 py-20 text-center">
              <div className="mb-4 grid size-11 place-items-center rounded-full border border-destructive/30 bg-destructive/10">
                <TriangleAlert className="size-5 text-destructive" strokeWidth={1.75} />
              </div>
              <div className="font-medium">The studies could not be listed</div>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">{page.error.message}</p>
              <Button variant="outline" className="mt-5" onClick={() => page.refetch()}>
                Try again
              </Button>
            </div>
          )}

          {!page.isPending && !page.isError && !page.isPlaceholderData && rows.length === 0 && (
            <div className="flex flex-col items-center px-6 py-20 text-center">
              <div className="mb-4 grid size-11 place-items-center rounded-full border bg-card">
                <FileStack className="size-5 text-muted-foreground" strokeWidth={1.75} />
              </div>
              {!filtered && !patient ? (
                <>
                  <div className="font-medium">No studies yet</div>
                  {may("write") ? (
                    <>
                      <p className="mt-1 max-w-sm text-sm text-muted-foreground">Upload DICOM files or folders, or send them with STOW-RS or POST /instances.</p>
                      <Button className="mt-5" onClick={upload.open}>
                        <Upload /> Upload studies
                      </Button>
                    </>
                  ) : (
                    <p className="mt-1 max-w-sm text-sm text-muted-foreground">Studies appear here once someone uploads or sends them.</p>
                  )}
                </>
              ) : (
                <>
                  <div className="font-medium">No study matches</div>
                  <p className="mt-1 text-sm text-muted-foreground">Try another search, or reset the filters.</p>
                </>
              )}
            </div>
          )}
        </div>

        {total > 0 && (
          <Pager
            total={total}
            pageIndex={pageIndex}
            pageSize={pageSize}
            noun={["study", "studies"]}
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

      {/* Beside the list on a wide screen, with the archive's summary until a study is chosen.
          Narrower, the list keeps the whole width: a chosen study opens as a sheet over its
          right side (over the whole page on a phone), and the summary is left out. */}
      <aside
        aria-label="The chosen study"
        className={cn(
          "overflow-y-auto bg-card xl:static xl:block xl:w-[380px] xl:shrink-0 xl:border-l xl:shadow-none",
          shown ? "fixed inset-0 z-30 lg:inset-y-0 lg:right-0 lg:left-auto lg:w-[400px] lg:border-l lg:shadow-2xl" : "hidden",
        )}
      >
        {shown ? (
          <StudyPane key={shown.id} study={shown} onPick={setCurrent} onClose={() => setCurrent(null)} onDelete={setPending} />
        ) : (
          <ArchiveSummary summary={summary.data} scope={scope} total={everything.data?.studies ?? summary.data?.studies ?? 0} onPick={setCurrent} />
        )}
      </aside>

      {selected.length > 0 && (
        // on a phone, a sheet over the list's footer: what is ticked, then what to do with it
        <div className="fixed inset-x-0 bottom-16 z-20 flex justify-center md:z-40 md:px-4">
          <div className="flex flex-wrap items-center gap-1 rounded-xl tick-bar border bg-popover p-1.5 pl-4 shadow-lg animate-in fade-in slide-in-from-bottom-2">
            <span className="text-sm font-medium max-md:-order-2 max-md:pl-2">{plural(selected.length, "study", "studies")} selected</span>
            <span className="mr-2 ml-2 text-sm text-muted-foreground max-md:-order-2">{selected.reduce((n, s) => n + s.instances, 0).toLocaleString()} images</span>
            <span className="-order-1 basis-full md:hidden" />
            <Button variant="ghost" size="sm" asChild>
              <DownloadLink path={`tools/create-archive?resources=${selected.map((s) => s.id).join(",")}`}>
                <Download /> <span>Download<span className="max-md:hidden"> ZIP</span></span>
              </DownloadLink>
            </Button>
            <Tooltip>
              {/* a disabled button takes no pointer: the reason is said by what holds it */}
              <TooltipTrigger asChild>
                <span tabIndex={pair ? undefined : 0} className="max-md:flex max-md:min-w-0 max-md:flex-1">
                  <Button variant="ghost" size="sm" disabled={!pair} onClick={() => pair && go(href.view(pair[0].id, null, pair[1].id))}>
                    <Columns2 /> Compare
                  </Button>
                </span>
              </TooltipTrigger>
              <TooltipContent>{pair ? "Side by side, the newest first" : "Tick two studies of one patient to compare them"}</TooltipContent>
            </Tooltip>
            {may("remote") && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="sm">
                    <Send /> Send to
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="center" className="w-52">
                  <SendTargets studies={selected} Item={DropdownMenuItem} />
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {may("write") && (
              <LabelPicker onPick={(label) => labelSelected(label)}>
                <Button variant="ghost" size="sm">
                  <Tag /> Label
                </Button>
              </LabelPicker>
            )}
            {may("delete") && <Button
              variant="ghost"
              size="sm"
              className="text-destructive hover:text-destructive"
              onClick={() =>
                setPending({
                  ids: selected.map((s) => s.id),
                  title: `Delete ${plural(selected.length, "study", "studies")}?`,
                  description: `${selected.reduce((n, s) => n + s.instances, 0).toLocaleString()} images from ${plural(new Set(selected.map((s) => s.patient)).size, "patient")} ${afterDelete}`,
                })
              }
            >
              <Trash2 /> Delete
            </Button>}
            <Button variant="ghost" size="icon-sm" className="max-md:-order-2 max-md:ml-auto" aria-label="Clear selection" onClick={() => setSelection({})}>
              <X />
            </Button>
          </div>
        </div>
      )}

      <ConfirmDelete pending={pending} onCancel={() => setPending(null)} onConfirm={confirmDelete} />
    </div>
  );
}

function deleteOne(s: Study): PendingDelete {
  return {
    ids: [s.id],
    title: "Delete this study?",
    description: `${s.description || "The study"} of ${personName(s.name)} (${formatDate(s.date)}): ${plural(s.instances, "image")} ${afterDelete}`,
  };
}

// the actions beyond Open and Download: in the pane's ⋯ menu and on a right click
// a PDF chosen on this computer, made a document of the study by the server: checked before
// it is sent, the list told afterwards
function attachPdf(s: Study, refresh: () => void) {
  const input = Object.assign(document.createElement("input"), { type: "file", accept: "application/pdf,.pdf" });
  input.addEventListener("change", async () => {
    const file = input.files?.[0];
    if (!file) return;
    const why = await notAPdf(file);
    if (why) return void toast.error("Not attached", { description: why });
    try {
      await addDocument(s.id, file);
      refresh();
      toast.success("PDF attached", { description: `${file.name} is now a document of ${s.description || "the study"}.` });
    } catch (e) {
      toast.error("Not attached", { description: (e as Error).message });
    }
  });
  input.click();
}

function StudyMenu({ study: s, kind, onDelete }: { study: Study; kind: "dropdown" | "context"; onDelete: (p: PendingDelete) => void }) {
  // asked for when the menu opens
  const theirs = usePatientStudies(s.patient).data ?? [s];
  const [Item, Separator] = kind === "dropdown" ? [DropdownMenuItem, DropdownMenuSeparator] : [ContextMenuItem, ContextMenuSeparator];
  const refresh = useRefreshStudies();
  return (
    <>
      {kind === "context" && (
        <>
          <Item onSelect={() => openStudy(s.id)}>
            <Eye /> Open
          </Item>
          <Item asChild>
            <DownloadLink path={`studies/${s.id}/archive`}>
              <Download /> Download ZIP
            </DownloadLink>
          </Item>
        </>
      )}
      <Item onSelect={() => copy(s.uid, "Study Instance UID")}>
        <Copy /> Copy Study UID
      </Item>
      {may("write") && (
        <Item onSelect={() => attachPdf(s, refresh)}>
          <FilePlus /> Attach PDF…
        </Item>
      )}
      {may("remote") && <SendTo study={s} kind={kind} />}
      <Separator />
      <Item onSelect={() => go(href.studies(s.patient))}>
        <User /> All studies of this patient
      </Item>
      <Item asChild>
        <DownloadLink path={`patients/${s.patient}/archive`}>
          <Download /> Download all of this patient
        </DownloadLink>
      </Item>
      {may("delete") && <>
      <Separator />
      <Item variant="destructive" onSelect={() => onDelete(deleteOne(s))}>
        <Trash2 /> Delete study…
      </Item>
      <Item
        variant="destructive"
        onSelect={() =>
          // a patient is their studies: deleting them all removes the patient
          onDelete({
            ids: theirs.map((x) => x.id),
            title: "Delete this patient?",
            description: `${personName(s.name)} (${s.patientId || "no ID"}) and all ${plural(theirs.length, "study", "studies")}, ${plural(theirs.reduce((n, x) => n + x.instances, 0), "image")}, ${afterDelete}`,
          })
        }
      >
        <Trash2 /> Delete patient…
      </Item>
      </>}
    </>
  );
}

// the study's labels: taken off and put on at once, the list told afterwards
function StudyLabels({ study: s }: { study: Study }) {
  const refresh = useRefreshStudies();
  const [labels, setLabels] = useState(s.labels);
  const [busy, setBusy] = useState(false);
  const theirs = s.labels.join(",");
  useEffect(() => setLabels(s.labels), [theirs]);
  async function change(label: string, on: boolean) {
    // one change at a time: the next starts from what the last left
    if (busy) return;
    setBusy(true);
    const before = labels;
    setLabels(on ? [...labels, label].sort() : labels.filter((l) => l !== label));
    try {
      await (on ? addLabel : removeLabel)(s.id, label);
      refresh();
    } catch (e) {
      setLabels(before);
      toast.error(on ? `“${label}” was not put on` : `“${label}” was not taken off`, { description: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }
  const write = may("write");
  return <LabelEditor labels={labels} onAdd={write ? (l) => change(l, true) : undefined} onRemove={write ? (l) => change(l, false) : undefined} />;
}

/** The other archives to send studies to, as one job; the server refuses one that studies may
 * not be sent to, and says why. */
function SendTargets({ studies, Item }: { studies: Study[]; Item: typeof DropdownMenuItem | typeof ContextMenuItem }) {
  const remotes = useRemotes();
  async function start(id: string) {
    try {
      const job = await send(id, studies.map((s) => s.uid));
      toast.success(`Sending to ${id}`, {
        description: studies.length === 1 ? studies[0].description || personName(studies[0].name) : plural(studies.length, "study", "studies"),
        action: { label: "Follow it", onClick: () => go(href.jobs(job.ID)) },
      });
    } catch (e) {
      toast.error(`Not sent to ${id}`, { description: (e as Error).message });
    }
  }
  return (
    <>
      {remotes.isPending && <Item disabled>Loading…</Item>}
      {remotes.isError && <Item disabled>{remotes.error.message}</Item>}
      {remotes.data?.length === 0 && <Item onSelect={() => go(href.connections())}>No other archive yet: add one</Item>}
      {remotes.data?.map((r) => (
        <Item key={r.id} onSelect={() => start(r.id)}>
          <span className="truncate">{r.id}</span>
          <span className="ml-auto font-mono text-[11px] text-muted-foreground">{r.aet}</span>
        </Item>
      ))}
    </>
  );
}

function SendTo({ study, kind }: { study: Study; kind: "dropdown" | "context" }) {
  // a phone has no room for a menu beside the menu: the archives are in it
  if (useMedia(PHONE) && kind === "dropdown")
    return (
      <>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-muted-foreground">Send to</DropdownMenuLabel>
        <SendTargets studies={[study]} Item={DropdownMenuItem} />
      </>
    );
  const [Sub, Trigger, Content, Item] =
    kind === "dropdown"
      ? [DropdownMenuSub, DropdownMenuSubTrigger, DropdownMenuSubContent, DropdownMenuItem]
      : [ContextMenuSub, ContextMenuSubTrigger, ContextMenuSubContent, ContextMenuItem];
  return (
    <Sub>
      <Trigger>
        <Send /> Send to
      </Trigger>
      <Content className="w-48">
        <SendTargets studies={[study]} Item={Item} />
      </Content>
    </Sub>
  );
}

function Section({ title, aside, children }: { title: string; aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="border-t px-5 py-4">
      <div className="mb-2.5 flex items-baseline justify-between">
        <h3 className="text-xs font-medium text-muted-foreground">{title}</h3>
        {aside && <span className="text-xs text-muted-foreground">{aside}</span>}
      </div>
      {children}
    </section>
  );
}

// the chosen study: who, what, its series, the patient's other studies, and what can be done
function StudyPane({ study: s, onPick, onClose, onDelete }: { study: Study; onPick: (id: string) => void; onClose: () => void; onDelete: (p: PendingDelete) => void }) {
  const details = useStudySeries(s.id);
  const [reading, setReading] = useState<OpenDocument | null>(null);
  const images = details.data?.series.filter((x: any) => !isDocument(x));
  const documents = details.data?.series.filter(isDocument) ?? [];
  const others = (usePatientStudies(s.patient).data ?? []).filter((x) => x.id !== s.id);
  const facts: [string, ReactNode][] = [
    ["Accession", s.accession || "—"],
    ["Study ID", s.studyId || "—"],
    ["Referring", s.referring ? personName(s.referring) : "—"],
    ["Stored", details.data ? bytes(details.data.stats.DiskSize) : "…"],
  ];
  return (
    <div className="flex min-h-full flex-col">
      <div className="flex items-center gap-3 bg-card px-5 pt-5 pb-4 max-lg:sticky max-lg:top-0 max-lg:z-10 max-lg:border-b max-lg:py-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-full bg-secondary text-sm font-medium text-muted-foreground ring-1 ring-border">{initials(s.name)}</span>
        <div className="min-w-0">
          <button className="block max-w-full truncate text-left font-semibold hover:underline" onClick={() => go(href.studies(s.patient))} title="All studies of this patient">
            {personName(s.name)}
          </button>
          <div className="truncate text-xs text-muted-foreground">
            {[s.patientId, sexAge(s.sex, s.birth, s.date), isoDate(s.birth) && `born ${formatDate(s.birth)}`].filter(Boolean).join(" · ")}
          </div>
        </div>
        <Button variant="ghost" size="icon-sm" aria-label="Close the study" title="Close (Esc)" className="ml-auto self-start text-muted-foreground" onClick={onClose}>
          <X />
        </Button>
      </div>

      <div className="border-t px-5 py-4 max-lg:border-t-0">
        <div className="text-base leading-snug font-medium">{s.description || <span className="text-muted-foreground">No description</span>}</div>
        <div className="mt-1 flex items-center gap-2 text-sm text-muted-foreground">
          <Modalities list={s.modalities} />
          <span className="tabular">
            {formatDate(s.date)} {formatTime(s.time)}
          </span>
        </div>
        <div className="mt-4 flex gap-2">
          <Button className="flex-1" onClick={() => openStudy(s.id)}>
            <Eye /> Open
          </Button>
          <Button variant="outline" asChild>
            <DownloadLink path={`studies/${s.id}/archive`}>
              <Download /> Download
            </DownloadLink>
          </Button>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="outline" size="icon" aria-label="More actions">
                <Ellipsis />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              <StudyMenu study={s} kind="dropdown" onDelete={onDelete} />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>

      <Section title="Labels">
        <StudyLabels study={s} />
      </Section>

      <Section title="Series" aside={images ? `${plural(images.length, "series", "series")} · ${plural(s.instances - documents.length, "image")}` : null}>
        <div className="grid grid-cols-3 gap-2.5">
          {details.isPending && Array.from({ length: Math.min(s.series || 3, 6) }, (_, i) => <Skeleton key={i} className="aspect-square rounded-md" />)}
          {images?.map((x: any) => (
            <button key={x.ID} className="group/thumb min-w-0 text-left" onClick={() => openStudy(s.id, x.ID)} title="Open this series">
              <SeriesThumb series={x} studyUid={s.uid} className="ring-selection ring-offset-2 ring-offset-card transition group-hover/thumb:ring-2" />
              <div className="mt-1 truncate text-xs font-medium">{x.MainDicomTags.SeriesDescription || "No description"}</div>
              <div className="truncate text-[11px] text-muted-foreground">
                {x.MainDicomTags.Modality} {x.MainDicomTags.SeriesNumber ? `#${x.MainDicomTags.SeriesNumber}` : ""} · {x.Instances.length}
              </div>
            </button>
          ))}
        </div>
      </Section>

      {documents.length > 0 && (
        <Section title="Documents" aside={plural(documents.length, "PDF")}>
          <div className="-mx-2 flex flex-col">
            {documents.map((x: any) => {
              const title = x.MainDicomTags.SeriesDescription || "PDF document";
              return (
                <button
                  key={x.ID}
                  className="flex items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent"
                  onClick={() => x.Instances[0] && setReading({ instance: x.Instances[0], title, detail: `${personName(s.name)} · ${formatDate(s.date)}` })}
                >
                  <FileText className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{title}</span>
                  <span className="text-xs text-muted-foreground">PDF</span>
                </button>
              );
            })}
          </div>
        </Section>
      )}

      <Section title={others.length ? "Other studies of this patient" : "No other study of this patient"}>
        {others.length > 0 && (
          <div className="-mx-2 flex flex-col">
            {others.map((o) => (
              <button key={o.id} className="flex items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent" onClick={() => onPick(o.id)}>
                <span className="w-11 shrink-0 text-[11px] font-medium text-muted-foreground uppercase">{o.date < s.date ? "Prior" : "Later"}</span>
                <span className="min-w-0 flex-1 truncate">{o.description || "No description"}</span>
                <Modalities list={o.modalities} className="flex-nowrap" />
                <span className="tabular shrink-0 text-xs text-muted-foreground">{formatDate(o.date)}</span>
              </button>
            ))}
          </div>
        )}
      </Section>

      <Section title="Details">
        <dl className="grid grid-cols-[88px_minmax(0,1fr)] gap-x-3 gap-y-1.5 text-sm">
          {facts.map(([k, v]) => (
            <Fragment key={k}>
              <dt className="text-muted-foreground">{k}</dt>
              <dd className="tabular truncate">{v}</dd>
            </Fragment>
          ))}
          <dt className="text-muted-foreground">Study UID</dt>
          <dd className="min-w-0">
            <button className="flex max-w-full items-center gap-1.5 text-left" onClick={() => copy(s.uid, "Study Instance UID")} title="Copy">
              <span className="truncate font-mono text-xs text-muted-foreground">{s.uid}</span>
              <Copy className="size-3.5 shrink-0 text-muted-foreground" />
            </button>
          </dd>
        </dl>
      </Section>
      <PdfDialog document={reading} onClose={() => setReading(null)} />
    </div>
  );
}

// before a study is chosen: what the list holds, all of its pages, from the server
function ArchiveSummary({ summary, scope, total, onPick }: { summary: StudySummary | undefined; scope: string; total: number; onPick: (id: string) => void }) {
  if (!summary) return <div className="space-y-3 p-5">{Array.from({ length: 4 }, (_, i) => <Skeleton key={i} className="h-10" />)}</div>;
  const byModality = summary.modalities;
  const recent = summary.recent;
  const top = byModality[0]?.[1] ?? 1;
  const numbers: [string, number][] = [
    ["Patients", summary.patients],
    ["Studies", summary.studies],
    ["Series", summary.series],
    ["Images", summary.instances],
  ];
  return (
    <div className="flex min-h-full flex-col">
      <div className="px-5 pt-5 pb-4">
        <div className="font-semibold">{scope}</div>
        <div className="text-xs text-muted-foreground">
          {summary.studies === total ? `${plural(total, "study", "studies")} in the archive` : `${plural(summary.studies, "study", "studies")} of ${total.toLocaleString()} in the archive`}
        </div>
      </div>
      <section className="grid grid-cols-2 gap-px border-t bg-border">
        {numbers.map(([label, n]) => (
          <div key={label} className="bg-card px-5 py-4">
            <div className="tabular text-2xl font-semibold tracking-tight">{n.toLocaleString()}</div>
            <div className="text-xs text-muted-foreground">{label}</div>
          </div>
        ))}
      </section>
      {byModality.length > 0 && (
        <Section title="Studies by modality">
          <div className="space-y-1.5">
            {byModality.map(([m, n]) => (
              <div key={m} className="flex items-center gap-3 text-sm">
                <span className="w-10 font-mono text-xs text-muted-foreground">{m}</span>
                <span className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
                  <span className="block h-full rounded-full bg-selection/70" style={{ width: `${(100 * n) / top}%` }} />
                </span>
                <span className="tabular w-8 text-right text-xs">{n}</span>
              </div>
            ))}
          </div>
        </Section>
      )}
      {recent.length > 0 && (
        <Section title="Last received">
          <div className="-mx-2 flex flex-col">
            {recent.map((s) => (
              <button key={s.id} onClick={() => onPick(s.id)} className="flex items-center gap-3 rounded-md px-2 py-1.5 text-left text-sm hover:bg-accent">
                <span className="min-w-0 flex-1 truncate">
                  {personName(s.name)} <span className="text-muted-foreground">· {s.description || "No description"}</span>
                </span>
                <Modalities list={s.modalities} className="flex-nowrap" />
              </button>
            ))}
          </div>
        </Section>
      )}
      <div className="mt-auto flex items-center gap-2.5 border-t px-5 py-4 text-xs text-muted-foreground">
        <MousePointerClick className="size-4" strokeWidth={1.75} />
        Choose a study to see its series and details.
      </div>
    </div>
  );
}
