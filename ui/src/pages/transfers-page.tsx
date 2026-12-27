// Transfers: the studies that come from other DICOM archives and go to them. Three parts under
// one heading: bringing studies in (#/remote), what was brought in or sent and how it went
// (#/jobs), and the archives this server is connected to, with what the other side needs to
// know of this one (#/connections).

import type { ReactNode } from "react";
import { ArrowDownToLine, History, Network } from "lucide-react";
import { TabNav } from "@/components/tab-nav";
import { plural } from "@/lib/api";
import { useRunningJobs } from "@/lib/remote";
import { href } from "@/lib/route";

const TABS = [
  { id: "find", label: "Bring studies in", Icon: ArrowDownToLine, to: href.remote(), about: "Search another hospital archive and copy its studies into this one." },
  { id: "history", label: "History", Icon: History, to: href.jobs(), about: "What was brought in and sent out, and how it went." },
  { id: "connections", label: "Connections", Icon: Network, to: href.connections(), about: "The other archives, scanners and workstations this server talks to over DICOM." },
] as const;

export function TransfersFrame({ tab, children }: { tab: (typeof TABS)[number]["id"]; children: ReactNode }) {
  const running = useRunningJobs().data ?? 0;
  const count = running > 0 && (
    <span aria-label={`${plural(running, "transfer")} running`} className="tabular grid h-5 min-w-5 place-items-center rounded-full bg-selection px-1.5 text-[11px] font-medium text-white dark:text-background">
      {running}
    </span>
  );
  return (
    <div className="flex h-full flex-col short:overflow-y-auto">
      <div className="shrink-0 border-b bg-card px-4 pt-4 md:px-6 md:pt-5">
        <h1 className="text-lg font-semibold tracking-tight">Transfers</h1>
        <p className="text-sm text-muted-foreground">{TABS.find((t) => t.id === tab)!.about}</p>
        <TabNav label="Transfers" current={tab} tabs={TABS.map((t) => ({ ...t, extra: t.id === "history" && count }))} />
      </div>
      <div className="min-h-0 flex-1 short:flex-none">{children}</div>
    </div>
  );
}
