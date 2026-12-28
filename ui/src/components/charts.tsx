// The charts: a ring for a whole and its parts, columns for an ordered scale, bars for a
// ranking. Every one names its values in text beside its marks, so that no colour is read
// alone, and says a mark's value when pointed at.

import { useState, type MouseEvent, type ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { plural } from "@/lib/api";
import { matches, TOUCH } from "@/lib/media";
import { ring, type Column, type Part } from "@/lib/chart-math";

const count = (n: number) => n.toLocaleString();
const percent = (share: number) => (share > 0 && share < 0.01 ? "<1%" : `${Math.round(share * 100)}%`);

/** What a mark stands for: on pointing at it, or on a tap, which Radix takes for the end of
 * the pointing. */
function Hint({ text, children }: { text: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  const tapped = (e: MouseEvent) => {
    if (!matches(TOUCH)) return;
    e.preventDefault();
    setOpen(true);
  };
  return (
    <Tooltip open={open} onOpenChange={setOpen}>
      <TooltipTrigger asChild onClick={tapped}>
        {children}
      </TooltipTrigger>
      <TooltipContent className="pointer-coarse:block">{text}</TooltipContent>
    </Tooltip>
  );
}

/** A whole and its parts, as a ring with the whole's number in it; beside it the parts by
 * name, the legend and the table in one. */
export function Donut({ parts, unit, format = count }: { parts: Part[]; unit: string; format?: (n: number) => string }) {
  const total = parts.reduce((n, p) => n + p.count, 0);
  const arcs = ring(parts);
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-4">
      <div className="relative size-36 shrink-0">
        <svg viewBox="0 0 100 100" role="img" aria-label={parts.map((p) => `${p.label}: ${format(p.count)}`).join(", ")} className="size-full">
          {arcs.map((arc) => (
            <Hint key={arc.label} text={`${arc.label}: ${format(arc.count)} of ${format(total)} (${percent(arc.share)})`}>
              {/* the gap between two parts is the panel showing through */}
              <path d={arc.path} fill={arc.color} stroke="var(--card)" strokeWidth={arcs.length > 1 ? 1.4 : 0} className="transition-opacity hover:opacity-80" />
            </Hint>
          ))}
        </svg>
        <div className="pointer-events-none absolute inset-0 grid place-content-center text-center">
          <span className="text-xl leading-7 font-semibold tracking-tight">{format(total)}</span>
          <span className="text-xs text-muted-foreground">{unit}</span>
        </div>
      </div>
      <ul className="grid min-w-44 flex-1 content-center gap-1.5 text-sm">
        {parts.map((p) => (
          <li key={p.label} className="grid grid-cols-[auto_minmax(0,1fr)_auto_2.75rem] items-center gap-2">
            <span className="size-2.5 rounded-sm" style={{ backgroundColor: p.color }} aria-hidden />
            <span className="truncate" title={p.label}>
              {p.label}
            </span>
            <span className="tabular font-medium">{format(p.count)}</span>
            <span className="tabular text-right text-muted-foreground">{percent(total ? p.count / total : 0)}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Counts over an ordered scale (ages, years, months), as columns. */
export function Columns({ columns, unit }: { columns: Column[]; unit: [string, string] }) {
  const most = Math.max(...columns.map((c) => c.count), 1);
  // past a dozen columns every other label is left out: they would touch
  const every = Math.ceil(columns.length / 12);
  return (
    <div>
      <div className="flex h-40 items-stretch gap-0.5 border-b" role="img" aria-label={columns.map((c) => `${c.hint}: ${count(c.count)}`).join(", ")}>
        {columns.map((c) => (
          <Hint key={c.hint} text={`${c.hint}: ${plural(c.count, unit[0], unit[1])}`}>
            {/* the whole column takes the pointer, not only its bar */}
            <div className="group flex min-w-0 flex-1 flex-col items-center justify-end">
              {c.count > 0 && columns.length <= 16 && <span className="tabular mb-1 text-xs text-muted-foreground">{count(c.count)}</span>}
              <span className="block w-full max-w-14 rounded-t-[4px] bg-[var(--series-1)] group-hover:opacity-80" style={{ height: `${(c.count / most) * 82}%` }} />
            </div>
          </Hint>
        ))}
      </div>
      <div className="mt-1.5 flex gap-0.5" aria-hidden>
        {columns.map((c, i) => (
          <span key={c.hint} className="tabular min-w-0 flex-1 text-center text-xs whitespace-nowrap text-muted-foreground">
            {i % every === 0 ? c.label : ""}
          </span>
        ))}
      </div>
    </div>
  );
}

/** Counts that do not add up to a whole (a study may have two modalities), most first. */
export function Bars({ rows, unit }: { rows: { label: string; hint?: string; count: number }[]; unit: [string, string] }) {
  const most = Math.max(...rows.map((r) => r.count), 1);
  return (
    <ul className="grid gap-1 text-sm">
      {rows.map((r) => (
        <Hint key={r.label} text={`${r.hint ?? r.label}: ${plural(r.count, unit[0], unit[1])}`}>
          <li className="group grid grid-cols-[minmax(3.5rem,30%)_minmax(0,1fr)_auto] items-center gap-3 py-0.5">
            <span className="truncate">{r.label}</span>
            <span className="h-2 overflow-hidden rounded-full bg-muted">
              <span className="block h-full rounded-full bg-[var(--series-1)] group-hover:opacity-80" style={{ width: `${(100 * r.count) / most}%` }} />
            </span>
            <span className="tabular min-w-10 text-right font-medium">{count(r.count)}</span>
          </li>
        </Hint>
      ))}
    </ul>
  );
}
