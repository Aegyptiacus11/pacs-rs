// The arithmetic of the charts, apart from their drawing (components/charts.tsx).

/** A count of one value; "" is what is not recorded. */
export type Count = [value: string, count: number];
export type Part = { label: string; count: number; color: string };
export type Column = { label: string; hint: string; count: number };

/** The colours of a whole's parts: six, a seventh would not be told from the first ones. */
const SERIES = 6;
const NOT_RECORDED = "color-mix(in oklab, var(--muted-foreground) 35%, transparent)";
const OTHER = "var(--muted-foreground)";

/** Counts as the parts of a whole. A value's colour is its place in `order`, so that it keeps
 * it whatever the filters leave; those past the sixth are one part, "Other", and what is not
 * recorded is grey and last. */
export function partsOf(counts: Count[], order: string[], name: (value: string) => string = (v) => v): Part[] {
  const known = order.filter(Boolean);
  const coloured = known.length > SERIES ? known.slice(0, SERIES - 1) : known;
  const parts: Part[] = [];
  let missing = 0;
  const rest: Count[] = [];
  for (const [value, count] of counts) {
    if (!count) continue;
    const at = coloured.indexOf(value);
    if (!value) missing += count;
    else if (at < 0) rest.push([value, count]);
    else parts.push({ label: name(value), count, color: `var(--series-${at + 1})` });
  }
  if (rest.length) parts.push({ label: rest.length === 1 ? name(rest[0][0]) : `Other (${rest.length})`, count: rest.reduce((n, [, c]) => n + c, 0), color: OTHER });
  if (missing) parts.push({ label: "Not recorded", count: missing, color: NOT_RECORDED });
  return parts;
}

export type Arc = Part & { path: string; share: number };

function point(radius: number, turn: number) {
  const angle = turn * 2 * Math.PI - Math.PI / 2;
  const at = (v: number) => (50 + radius * v).toFixed(3);
  return `${at(Math.cos(angle))} ${at(Math.sin(angle))}`;
}

/** The ring's pieces in a 100 by 100 box, clockwise from the top. */
export function ring(parts: Part[], outer = 49, inner = 32): Arc[] {
  const total = parts.reduce((n, p) => n + p.count, 0);
  let from = 0;
  return parts
    .filter((p) => p.count > 0)
    .map((part) => {
      const share = part.count / total;
      const to = from + share;
      // more than half a turn goes in two arcs: one that ends where it starts draws nothing
      const stops = share > 0.5 ? [from, from + share / 2, to] : [from, to];
      const there = stops.slice(1).map((t) => `A ${outer} ${outer} 0 0 1 ${point(outer, t)}`).join(" ");
      const back = [...stops].reverse().slice(1).map((t) => `A ${inner} ${inner} 0 0 0 ${point(inner, t)}`).join(" ");
      const path = `M ${point(outer, from)} ${there} L ${point(inner, to)} ${back} Z`;
      from = to;
      return { ...part, share, path };
    });
}

/** Columns with the gaps between them: a year nobody was scanned in is a fact. A gap wider
 * than `most` columns is a wrong date rather than a fact, and then only what is there shows. */
function filled(found: Map<number, number>, most: number, name: (n: number) => { label: string; hint: string }): Column[] {
  if (!found.size) return [];
  const keys = [...found.keys()].sort((a, b) => a - b);
  const first = keys[0];
  const span = keys[keys.length - 1] - first + 1;
  const shown = span > most ? keys : Array.from({ length: span }, (_, i) => first + i);
  return shown.map((k) => ({ ...name(k), count: found.get(k) ?? 0 }));
}

const missingIn = (counts: Count[]) => counts.reduce((n, [value, c]) => (/^\d/.test(value) ? n : n + c), 0);

/** Ages in years, ten a column, and how many have none. */
export function ageColumns(ages: Count[]) {
  const found = new Map<number, number>();
  for (const [value, count] of ages) if (/^\d+$/.test(value)) found.set(Math.floor(Number(value) / 10), (found.get(Math.floor(Number(value) / 10)) ?? 0) + count);
  return { columns: filled(found, 15, (d) => ({ label: `${d * 10}s`, hint: `${d * 10} to ${d * 10 + 9} years` })), missing: missingIn(ages) };
}

export function yearColumns(years: Count[]) {
  const found = new Map<number, number>();
  for (const [value, count] of years) if (/^\d{4}$/.test(value)) found.set(Number(value), count);
  return { columns: filled(found, 40, (y) => ({ label: String(y), hint: String(y) })), missing: missingIn(years) };
}

const MONTH = new Intl.DateTimeFormat(undefined, { month: "short", year: "2-digit", timeZone: "UTC" });
const LONG_MONTH = new Intl.DateTimeFormat(undefined, { month: "long", year: "numeric", timeZone: "UTC" });

/** Months as `YYYY-MM`. */
export function monthColumns(months: Count[]) {
  const found = new Map<number, number>();
  for (const [value, count] of months) {
    const m = /^(\d{4})-(\d{2})$/.exec(value);
    if (m) found.set(Number(m[1]) * 12 + Number(m[2]) - 1, count);
  }
  return filled(found, 60, (n) => {
    const day = Date.UTC(Math.floor(n / 12), n % 12, 1);
    return { label: MONTH.format(day), hint: LONG_MONTH.format(day) };
  });
}
