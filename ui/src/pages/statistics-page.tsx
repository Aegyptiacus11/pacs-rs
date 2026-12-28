// What the archive is made of: its totals, who the patients are, what was scanned, on what,
// and when it came in. The server counts it all (/ui/api/statistics), over every study or
// those the filters choose.

import { useState, type ReactNode } from "react";
import { ChartColumn, TriangleAlert, X } from "lucide-react";
import { Bars, Columns, Donut } from "@/components/charts";
import { spanDates } from "@/components/date-filter";
import { FacetedFilter } from "@/components/faceted-filter";
import { DateFilter, SEXES, useFilterChoices, type Span } from "@/components/study-filters";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { bytes, plural } from "@/lib/api";
import { ageColumns, monthColumns, partsOf, yearColumns, type Count } from "@/lib/chart-math";
import { IMAGING_MODALITIES } from "@/lib/modalities";
import { useStatistics, type StudyFilters } from "@/lib/studies";
import { cn } from "@/lib/utils";

const EVERY: StudyFilters = { q: "", from: null, to: null, modalities: [], sexes: [], ages: [], labels: [], patient: null };
const NO_DATES: Span = { from: "", to: "" };
const nameOf = (modality: string) => IMAGING_MODALITIES.find(([m]) => m === modality)?.[1];
/** The bars of a ranking; an archive of many sites has dozens of makers, most with a study or two. */
const ROWS = 7;

function Panel({ title, about, className, children }: { title: string; about: string; className?: string; children: ReactNode }) {
  return (
    <section aria-label={title} className={cn("flex min-w-0 flex-col rounded-lg border bg-card p-5", className)}>
      <h2 className="text-sm font-medium">{title}</h2>
      <p className="mb-5 text-xs text-muted-foreground">{about}</p>
      <div className="my-auto">{children}</div>
    </section>
  );
}

const Nothing = ({ children }: { children: ReactNode }) => <p className="py-10 text-center text-sm text-muted-foreground">{children}</p>;
const without = (n: number, of: string) => (n ? `; ${plural(n, "study", "studies")} without ${of}` : "");

export function StatisticsPage() {
  const [span, setSpan] = useState<Span>(NO_DATES);
  const [modalities, setModalities] = useState<string[]>([]);
  const [labels, setLabels] = useState<string[]>([]);
  const [sexes, setSexes] = useState<string[]>([]);
  const [ages, setAges] = useState<string[]>([]);
  const filters: StudyFilters = { ...EVERY, ...spanDates(span), modalities, labels, sexes, ages };
  const filtered = !!(span.from || span.to || modalities.length || labels.length || sexes.length || ages.length);
  const choices = useFilterChoices(filters);
  const statistics = useStatistics(filters);
  // a modality keeps its colour whatever the filters leave: its place in the whole archive
  const everything = useStatistics(EVERY);
  const order = [...(everything.data?.modalities ?? [])].sort((a, b) => b.bytes - a.bytes).map((m) => m.modality);

  const s = statistics.data;
  const age = ageColumns(s?.ages ?? []);
  const year = yearColumns(s?.years ?? []);
  const months = monthColumns(s?.received.map((r): Count => [r.month, r.instances]) ?? []);
  const makers = s?.manufacturers ?? [];
  const known = makers.filter(([m]) => m);
  const nowhere = makers.find(([m]) => !m)?.[1] ?? 0;

  return (
    <div className="flex h-full flex-col compact:overflow-y-auto">
      <div className="px-4 pt-4 pb-3 md:px-6 md:pt-5">
        <h1 className="text-lg font-semibold tracking-tight">Statistics</h1>
        <p className="text-sm text-muted-foreground">{!s ? "What the archive is made of" : filtered ? `${plural(s.studies, "study", "studies")} match` : `Every study of the archive: ${s.studies.toLocaleString()}`}</p>
      </div>
      <div className="flex flex-wrap items-center gap-2 px-4 pb-3 md:px-6">
        <DateFilter span={span} dates={choices.dates} count={choices.count} onApply={setSpan} />
        <FacetedFilter title="Modality" options={choices.modalities} selected={modalities} onChange={setModalities} />
        {choices.labels.length > 0 && <FacetedFilter title="Label" options={choices.labels} selected={labels} onChange={setLabels} />}
        <FacetedFilter title="Sex" options={choices.sexes} selected={sexes} onChange={setSexes} searchable={false} />
        <FacetedFilter title="Age" options={choices.ages} selected={ages} onChange={setAges} searchable={false} />
        {filtered && (
          <Button
            variant="ghost"
            size="sm"
            className="h-8 px-2 text-muted-foreground"
            onClick={() => {
              setSpan(NO_DATES);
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
      <div className="min-h-0 flex-1 overflow-y-auto border-t compact:flex-none compact:overflow-visible">
        {statistics.isError && !s ? (
          <div role="alert" className="flex flex-col items-center px-6 py-20 text-center">
            <TriangleAlert className="mb-3 size-5 text-destructive" strokeWidth={1.75} />
            <div className="font-medium">The statistics could not be read</div>
            <p className="mt-1 max-w-sm text-sm text-muted-foreground">{statistics.error.message}</p>
            <Button variant="outline" className="mt-5" onClick={() => statistics.refetch()}>
              Try again
            </Button>
          </div>
        ) : !s ? (
          <div className="grid gap-4 p-4 md:p-6 xl:grid-cols-3">
            {Array.from({ length: 6 }, (_, i) => (
              <Skeleton key={i} className="h-64" />
            ))}
          </div>
        ) : s.studies === 0 ? (
          <div className="flex flex-col items-center px-6 py-20 text-center">
            <ChartColumn className="mb-3 size-5 text-muted-foreground" strokeWidth={1.75} />
            <div className="font-medium">{filtered ? "No study matches" : "No studies yet"}</div>
            <p className="mt-1 text-sm text-muted-foreground">{filtered ? "Change the filters, or reset them." : "The charts appear with the first studies."}</p>
          </div>
        ) : (
          <div className={cn("grid gap-4 p-4 transition-opacity md:p-6", statistics.isPlaceholderData && "opacity-60")}>
            <dl className="grid grid-cols-2 gap-px overflow-hidden rounded-lg border bg-border sm:grid-cols-5">
              {[
                ["Patients", s.patients.toLocaleString()],
                ["Studies", s.studies.toLocaleString()],
                ["Series", s.series.toLocaleString()],
                ["Images", s.instances.toLocaleString()],
                ["Stored", bytes(s.bytes)],
              ].map(([label, n]) => (
                <div key={label} className="flex flex-col-reverse bg-card px-5 py-4 last:max-sm:col-span-2">
                  <dt className="text-xs text-muted-foreground">{label}</dt>
                  <dd className="tabular text-2xl font-semibold tracking-tight">{n}</dd>
                </div>
              ))}
            </dl>
            <div className="grid gap-4 lg:grid-cols-2 2xl:grid-cols-3">
              <Panel title="Patients by sex" about="As their studies record it">
                <Donut parts={partsOf(s.sexes, Object.keys(SEXES), (x) => SEXES[x] ?? x)} unit={s.patients === 1 ? "patient" : "patients"} />
              </Panel>
              <Panel title="Storage by modality" about="The size of the files kept">
                <Donut parts={partsOf(s.modalities.map((m): Count => [m.modality, m.bytes]).sort((a, b) => b[1] - a[1]), order)} unit="stored" format={bytes} />
              </Panel>
              <Panel title="Studies by modality" about={`A study with two counts in both${s.modalities.length > ROWS ? `; the first ${ROWS} of ${s.modalities.length}` : ""}`}>
                <Bars
                  rows={s.modalities.slice(0, ROWS).map((m) => ({
                    label: m.modality || "Not recorded",
                    hint: `${nameOf(m.modality) ?? (m.modality || "Not recorded")}, ${plural(m.instances, "image")}`,
                    count: m.studies,
                  }))}
                  unit={["study", "studies"]}
                />
              </Panel>
              <Panel title="Age at the study" about={`Ten years a column${without(age.missing, "an age")}`}>
                {age.columns.length ? <Columns columns={age.columns} unit={["study", "studies"]} /> : <Nothing>No study records an age.</Nothing>}
              </Panel>
              <Panel title="Study year" about={`When the patients were scanned${without(year.missing, "a date")}`}>
                {year.columns.length ? <Columns columns={year.columns} unit={["study", "studies"]} /> : <Nothing>No study records its date.</Nothing>}
              </Panel>
              <Panel title="Studies by manufacturer" about={`Who made the scanner${known.length > ROWS ? `, the first ${ROWS} of ${known.length}` : ""}${without(nowhere, "one")}`}>
                {known.length ? <Bars rows={known.slice(0, ROWS).map(([m, n]) => ({ label: m, count: n }))} unit={["study", "studies"]} /> : <Nothing>No study records a manufacturer.</Nothing>}
              </Panel>
              <Panel title="Images received" about="When they came into this archive, a month a column" className="lg:col-span-2 2xl:col-span-3">
                <Columns columns={months} unit={["image", "images"]} />
              </Panel>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
