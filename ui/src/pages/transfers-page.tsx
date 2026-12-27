// Transfers: the studies that come from other DICOM archives and go to them. Three parts under
// one heading: bringing studies in (#/remote), what was brought in or sent and how it went
// (#/jobs), and the archives this server is connected to, with what the other side needs to
// know of this one (#/connections).

import type { ReactNode } from "react";
import { ArrowDownToLine, History, Network } from "lucide-react";
import { plural } from "@/lib/api";
import { useRunningJobs } from "@/lib/remote";
import { href } from "@/lib/route";
import { cn } from "@/lib/utils";

const TABS = [
  { id: "find", label: "Bring studies in", Icon: ArrowDownToLine, to: href.remote(), about: "Search another hospital archive and copy its studies into this one." },
  { id: "history", label: "History", Icon: History, to: href.jobs(), about: "What was brought in and sent out, and how it went." },
  { id: "connections", label: "Connections", Icon: Network, to: href.connections(), about: "The other archives, scanners and workstations this server talks to over DICOM." },
] as const;

export function TransfersFrame({ tab, children }: { tab: (typeof TABS)[number]["id"]; children: ReactNode }) {
  const running = useRunningJobs().data ?? 0;
  return (
    <div className="flex h-full flex-col">
      <div className="shrink-0 border-b bg-card px-4 pt-4 md:px-6 md:pt-5">
        <h1 className="text-lg font-semibold tracking-tight">Transfers</h1>
        <p className="text-sm text-muted-foreground">{TABS.find((t) => t.id === tab)!.about}</p>
        <nav aria-label="Transfers" className="-mx-4 mt-3 flex gap-1 overflow-x-auto overflow-y-hidden px-4 md:mx-0 md:px-0">
          {TABS.map(({ id, label, Icon, to }) => (
            <a
              key={id}
              href={to}
              aria-current={id === tab ? "page" : undefined}
              className={cn(
                "-mb-px flex h-10 shrink-0 items-center gap-2 border-b-2 border-transparent px-3 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground",
                id === tab && "border-selection font-medium text-selection hover:text-selection",
              )}
            >
              <Icon className="size-4" strokeWidth={1.75} />
              {label}
              {id === "history" && running > 0 && (
                <span aria-label={`${plural(running, "transfer")} running`} className="tabular grid h-5 min-w-5 place-items-center rounded-full bg-selection px-1.5 text-[11px] font-medium text-white dark:text-background">
                  {running}
                </span>
              )}
            </a>
          ))}
        </nav>
      </div>
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}
