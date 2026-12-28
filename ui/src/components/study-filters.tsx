// The choices of the study and patient filters, each with how many studies or patients choosing
// it would leave: the server counts them with the other filters on (/ui/api/studies/facets,
// /ui/api/patients/facets).

import { useMemo } from "react";
import { DateFilter, inSpan, type Span } from "@/components/date-filter";
import type { FacetOption } from "@/components/faceted-filter";
import { IMAGING_MODALITIES } from "@/lib/modalities";
import { useFacets, type PatientFilters, type StudyFilters } from "@/lib/studies";

export { DateFilter };
export type { Span };

/** Age in whole years, at the study or today for a patient: the bands the filter offers. */
const AGES: [string, string, string, number, number][] = [
  ["0-17", "0–17", "children", 0, 17],
  ["18-39", "18–39", "", 18, 39],
  ["40-64", "40–64", "", 40, 64],
  ["65-", "65+", "", 65, Infinity],
];
export const SEXES: Record<string, string> = { F: "Female", M: "Male", O: "Other" };

export function useFilterChoices(filters: StudyFilters | PatientFilters, of: "studies" | "patients" = "studies") {
  const choices = useFacets(filters, of);
  const chosen = [filters.sexes, filters.labels, filters.modalities].map((l) => l.join(",")).join("|");
  return useMemo(() => {
    const f = choices.data ?? { modalities: {}, sexes: {}, dates: {}, ages: {}, labels: {} };
    const dates = Object.entries(f.dates);
    // one chosen that the other filters leave nothing of is still there to take off
    const options = (counts: Record<string, number>, picked: string[], name = (v: string) => v): FacetOption[] =>
      [...new Set([...Object.keys(counts), ...picked])].map((v) => ({ value: v, label: name(v), count: counts[v] ?? 0 }));
    const extra = [...new Set([...Object.keys(f.modalities), ...filters.modalities])].filter((m) => !IMAGING_MODALITIES.some(([c]) => c === m)).sort();
    return {
      // every imaging modality, then whatever else the archive holds (SEG, SR, ...)
      modalities: [...IMAGING_MODALITIES, ...extra.map((m) => [m, ""] as [string, string])].map(([m, name]) => ({ value: m, label: m, hint: name, count: f.modalities[m] ?? 0 })),
      sexes: options(f.sexes, filters.sexes, (x) => SEXES[x] ?? x),
      ages: AGES.map(([value, label, hint, lo, hi]) => ({
        value,
        label,
        hint,
        count: Object.entries(f.ages).reduce((n, [age, c]) => (Number(age) >= lo && Number(age) <= hi ? n + c : n), 0),
      })),
      labels: options(f.labels, filters.labels),
      dates: dates.map(([d]) => d),
      count: (s: Span) => dates.filter(([d]) => inSpan(d, s)).reduce((n, [, c]) => n + c, 0),
    };
  }, [choices.data, chosen]);
}
