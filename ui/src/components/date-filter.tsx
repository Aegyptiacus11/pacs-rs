// The study date as a filter: a span with either end open, by its shortcuts, typed, or picked
// on a calendar whose days with studies are dotted.

import { useEffect, useMemo, useState } from "react";
import { CalendarRange, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Calendar } from "@/components/ui/calendar";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Separator } from "@/components/ui/separator";
import { formatDate, parseDate, plural } from "@/lib/api";
import { cn } from "@/lib/utils";

/** A custom range: ISO dates (yyyy-mm-dd) from the date fields, either end open. */
export type Span = { from: string; to: string };
const key = (iso: string) => iso.replaceAll("-", "");
export function inSpan(date: string, { from, to }: Span) {
  if (from && !(date && date >= key(from))) return false;
  if (to && !(date && date <= key(to))) return false;
  return true;
}
function spanLabel({ from, to }: Span) {
  if (from && to) return from === to ? formatDate(key(from)) : `${formatDate(key(from))} – ${formatDate(key(to))}`;
  return from ? `From ${formatDate(key(from))}` : `Until ${formatDate(key(to))}`;
}

/** The dates a span keeps, `YYYYMMDD`, either end open. */
export function spanDates(span: Span): { from: string | null; to: string | null } {
  return { from: span.from ? key(span.from) : null, to: span.to ? key(span.to) : null };
}

// a date range of one's own: shortcuts, two months to click the first and last day on (days
// with studies dotted), and both ends typed; how many studies it takes, as it is picked
export const iso = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const fromIso = (s: string) => (s ? new Date(Number(s.slice(0, 4)), Number(s.slice(5, 7)) - 1, Number(s.slice(8, 10))) : undefined);
export function shortcuts(): [string, Span][] {
  const t = new Date();
  const day = (y: number, m: number, d: number) => iso(new Date(y, m, d));
  const [y, m, d] = [t.getFullYear(), t.getMonth(), t.getDate()];
  const monday = d - ((t.getDay() + 6) % 7);
  // the usual few; any other range is From and To
  return [
    ["Today", { from: iso(t), to: iso(t) }],
    ["Yesterday", { from: day(y, m, d - 1), to: day(y, m, d - 1) }],
    ["This week", { from: day(y, m, monday), to: iso(t) }],
    ["This month", { from: day(y, m, 1), to: iso(t) }],
    ["This year", { from: day(y, 0, 1), to: iso(t) }],
  ];
}

/** What a span is called: the shortcut it is, or its dates. */
export function spanName(span: Span) {
  return shortcuts().find(([, s]) => s.from === span.from && s.to === span.to)?.[0] ?? spanLabel(span);
}

// dates typed the way this browser's language writes them (day, month, year in its order)
const DATE_ORDER = new Intl.DateTimeFormat(undefined, { day: "2-digit", month: "2-digit", year: "numeric" })
  .formatToParts(new Date(2001, 10, 22))
  .map((p) => p.type)
  .filter((t): t is "day" | "month" | "year" => t === "day" || t === "month" || t === "year");
const DATE_HINT = DATE_ORDER.map((t) => ({ day: "dd", month: "mm", year: "yyyy" })[t]).join("/");
function writeDate(isoDate: string) {
  const [y, m, d] = isoDate.split("-");
  return isoDate ? DATE_ORDER.map((t) => ({ day: d, month: m, year: y })[t]).join("/") : "";
}
/** An ISO date from what was typed: in this browser's order, or year first; "" when it is none. */
function readDate(text: string) {
  const parts = text.trim().split(/\D+/).filter(Boolean);
  if (parts.length !== 3) return "";
  const at = (t: "day" | "month" | "year") => parts[DATE_ORDER.indexOf(t)];
  const [y, m, d] = parts[0].length === 4 ? parts : [at("year"), at("month"), at("day")];
  const date = new Date(Number(y), Number(m) - 1, Number(d));
  if (y.length !== 4 || date.getFullYear() !== Number(y) || date.getMonth() !== Number(m) - 1 || date.getDate() !== Number(d) || date > new Date()) return "";
  return iso(date);
}

// one end of the range, typed: taken as soon as it is a whole date, red while it is not one
function TypedDate({ label, value, onChange, className }: { label: string; value: string; onChange: (isoDate: string) => void; className?: string }) {
  const [text, setText] = useState(writeDate(value));
  useEffect(() => {
    // a day clicked on the calendar shows here
    if (readDate(text) !== value) setText(writeDate(value));
  }, [value]);
  const wrong = !!text.trim() && !readDate(text);
  return (
    <Input
      aria-label={label}
      aria-invalid={wrong || undefined}
      inputMode="numeric"
      placeholder={DATE_HINT}
      value={text}
      onChange={(e) => {
        setText(e.target.value);
        const v = readDate(e.target.value);
        if (v || !e.target.value.trim()) onChange(v);
      }}
      // a whole date, once left, is written like the others
      onBlur={() => readDate(text) && setText(writeDate(readDate(text)))}
      className={cn("tabular h-8 text-sm", className)}
    />
  );
}

// one end of the range: typed, or picked on a small calendar under its 📅, which can't pick
// past `after`/`before` (the other end) or today; the days with studies dotted
function DateField({ label, value, onChange, after, before, studyDays, firstYear }: {
  label: string;
  value: string;
  onChange: (isoDate: string) => void;
  after?: string;
  before?: string;
  studyDays: Date[];
  firstYear: number;
}) {
  const [open, setOpen] = useState(false);
  const today = new Date();
  const day = fromIso(value);
  return (
    <div className="relative min-w-0 flex-1">
      <TypedDate label={label} value={value} onChange={onChange} className="pr-9" />
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            aria-label={`Pick the ${label.toLowerCase()} date`}
            className="absolute top-1/2 right-1 grid size-7 -translate-y-1/2 pointer-coarse:size-9 place-items-center rounded text-muted-foreground hover:bg-accent hover:text-foreground"
          >
            <CalendarRange className="size-4" />
          </button>
        </PopoverTrigger>
        <PopoverContent align="end" className="w-auto p-0">
          <Calendar
            mode="single"
            captionLayout="dropdown"
            showOutsideDays={false}
            defaultMonth={day ?? (before ? fromIso(before) : undefined) ?? today}
            startMonth={new Date(Math.min(firstYear, today.getFullYear() - 10), 0, 1)}
            endMonth={today}
            disabled={[{ after: today }, ...(before ? [{ after: fromIso(before)! }] : []), ...(after ? [{ before: fromIso(after)! }] : [])]}
            selected={day}
            onSelect={(d) => {
              if (d) onChange(iso(d));
              setOpen(false);
            }}
            modifiers={{ studies: studyDays }}
            modifiersClassNames={{ studies: "has-studies" }}
            className="p-3"
          />
        </PopoverContent>
      </Popover>
    </div>
  );
}

/** `count`, how many studies a span takes; left out where the list is not of studies. */
export function DateFilter({ span, dates, count, onApply, title = "Date" }: { span: Span; dates: string[]; count?: (s: Span) => number; onApply: (s: Span) => void; title?: string }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState(span);
  const active = !!(span.from || span.to);
  // the ends in order, whichever was typed first
  const ordered = draft.from && draft.to && draft.from > draft.to ? { from: draft.to, to: draft.from } : draft;
  const studyDays = useMemo(() => dates.map((d) => parseDate(d)).filter((d): d is Date => !!d), [dates]);
  const firstYear = studyDays.reduce((y, d) => Math.min(y, d.getFullYear()), new Date().getFullYear());
  const apply = (s: Span) => {
    onApply(s);
    setOpen(false);
  };
  const picked = active ? shortcuts().find(([, s]) => s.from === span.from && s.to === span.to)?.[0] : undefined;
  return (
    <Popover
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (o) setDraft(span);
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" aria-label="Study date" className={cn("h-8 gap-1.5 bg-card", !active && "border-dashed")}>
          <CalendarRange />
          {title}
          {active && (
            <>
              <Separator orientation="vertical" className="mx-0.5 h-4" />
              <span className="rounded-sm bg-secondary px-1.5 py-0.5 text-xs font-normal">{spanName(span)}</span>
              <span
                role="button"
                aria-label="Any date"
                className="relative -mr-1 grid size-5 place-items-center rounded pointer-coarse:size-6 pointer-coarse:after:absolute pointer-coarse:after:-inset-1.5 text-muted-foreground hover:bg-accent hover:text-foreground"
                onPointerDown={(e) => e.stopPropagation()}
                onClick={(e) => {
                  e.stopPropagation();
                  onApply({ from: "", to: "" });
                }}
              >
                <X className="size-3" />
              </span>
            </>
          )}
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-[26rem] p-2">
        <form
          onSubmit={(e) => {
            e.preventDefault();
            apply(ordered);
          }}
        >
          {/* the usual few, side by side, each with its studies */}
          <div className="grid grid-cols-3 gap-1 sm:grid-cols-5">
            {shortcuts().map(([label, s]) => (
              <button
                key={label}
                type="button"
                // the one chosen, clicked again, lets go: no date then
                onClick={() => apply(picked === label ? { from: "", to: "" } : s)}
                className={cn(
                  "flex flex-col items-center gap-0.5 rounded-md border px-1 py-1.5 text-xs transition-colors hover:bg-accent",
                  picked === label && "border-selection/40 bg-selection-soft text-selection hover:bg-selection-soft",
                )}
              >
                <span className="font-medium whitespace-nowrap">{label}</span>
                {count && <span className="tabular text-[11px] text-muted-foreground">{count(s)}</span>}
              </button>
            ))}
          </div>
          <div className="mt-3 border-t px-1 pt-2.5 pb-1">
            <div className="mb-2 text-xs font-medium text-muted-foreground">Between</div>
            <div className="grid grid-cols-[2.5rem_1fr] items-center gap-x-2 gap-y-2 text-sm">
              <span className="text-muted-foreground">From</span>
              <DateField label="From" value={draft.from} onChange={(v) => setDraft((d) => ({ ...d, from: v }))} before={draft.to} studyDays={studyDays} firstYear={firstYear} />
              <span className="text-muted-foreground">To</span>
              <DateField label="To" value={draft.to} onChange={(v) => setDraft((d) => ({ ...d, to: v }))} after={draft.from} studyDays={studyDays} firstYear={firstYear} />
            </div>
            <div className="mt-3 flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                {ordered.from || ordered.to ? (
                  <>
                    {count && <span className="font-medium text-foreground tabular">{plural(count(ordered), "study", "studies")}</span>} {spanLabel(ordered).replace(/^From /, "since ").replace(/^Until /, "until ")}
                  </>
                ) : (
                  "Either end can stay open"
                )}
              </span>
              {active && (
                <Button type="button" variant="ghost" size="sm" onClick={() => apply({ from: "", to: "" })}>
                  Clear
                </Button>
              )}
              <Button type="submit" size="sm" disabled={!ordered.from && !ordered.to}>
                Apply
              </Button>
            </div>
          </div>
        </form>
      </PopoverContent>
    </Popover>
  );
}
