// The transfers' history: every study brought in from another archive, sent to one, and
// write-back of a project's results, running or among the latest 100 over, newest first, a page
// at a time (/ui/api/jobs). Asked again every two seconds while one runs; a running one can be
// stopped (C-CANCEL), one that did not go through tried again.

import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { ArrowDownToLine, ArrowUpFromLine, ListChecks, Loader2, RotateCcw, Square, Undo2 } from "lucide-react";
import { plural } from "@/lib/api";
import { cancelJob, jobKind, pull, send, useJobPage, type Job, type JobRow, type Started } from "@/lib/remote";
import { href } from "@/lib/route";
import { cn } from "@/lib/utils";
import { PAGE_SIZE, Pager } from "@/components/pager";
import { TransfersFrame } from "@/pages/transfers-page";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const STATE_NAME: Record<string, string> = { Success: "Done", Failure: "Failed", Cancelled: "Stopped", Warning: "Partly done" };
const STATE_STYLE: Record<string, string> = {
  Running: "text-selection",
  Success: "text-emerald-700 dark:text-emerald-400",
  Warning: "text-amber-700 dark:text-amber-400",
  Cancelled: "text-muted-foreground",
  Failure: "text-destructive",
};

function duration(ms: number) {
  if (ms < 1000) return "under 1 s";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
}

function Progress({ job }: { job: Job }) {
  const done = (job.Completed ?? 0) + (job.Failed ?? 0) + (job.Warning ?? 0);
  const total = job.Remaining == null ? null : done + job.Remaining;
  const percent = job.Progress ?? (total ? Math.round((100 * done) / total) : null);
  return (
    <div className="flex min-w-40 flex-col gap-1">
      {job.State === "Running" && (
        <div
          role="progressbar"
          aria-label={`Job ${job.ID}`}
          aria-valuenow={percent ?? undefined}
          className="h-1.5 overflow-hidden rounded-full bg-muted"
        >
          <div className={cn("h-full rounded-full bg-selection", percent == null && "w-1/3 animate-pulse")} style={percent == null ? undefined : { width: `${percent}%` }} />
        </div>
      )}
      <span className="tabular text-xs text-muted-foreground">
        {plural(job.Completed ?? 0, "image")}
        {job.Failed ? `, ${job.Failed} failed` : ""}
        {job.Warning ? `, ${job.Warning} with warnings` : ""}
        {job.Remaining ? `, ${job.Remaining} to go` : ""}
      </span>
    </div>
  );
}

const when = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

/** Asks for the same studies again, from or to the same archive, into the same project. */
function again(job: JobRow): Promise<Started[]> {
  if (job.Type === "C-STORE") return send(job.Remote, job.StudyInstanceUIDs).then((started) => [started]);
  return pull(
    job.Remote,
    job.StudyInstanceUIDs.map((uid) => ({ uid, patientId: job.PatientID ?? "" })),
    job.Project,
  );
}

export function JobsPage({ open }: { open: string | null }) {
  const [{ pageIndex, pageSize }, setPagination] = useState({ pageIndex: 0, pageSize: PAGE_SIZE });
  const jobs = useJobPage(pageIndex * pageSize, pageSize);
  const client = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const total = jobs.data?.Total ?? 0;

  async function act(job: JobRow, action: () => Promise<unknown>, done: [string, string], failed: string) {
    setBusy(job.ID);
    try {
      await action();
      toast(done[0], { description: done[1] });
      await client.invalidateQueries({ queryKey: ["jobs"] });
    } catch (e) {
      toast.error(failed, { description: (e as Error).message });
    } finally {
      setBusy(null);
    }
  }

  return (
    <TransfersFrame tab="history">
      <div className="flex h-full flex-col">
        <div className="min-h-0 flex-1 overflow-auto short:flex-none short:overflow-visible">
          {jobs.isPending ? (
            <div className="space-y-3 px-6 py-5">
              {Array.from({ length: 5 }, (_, i) => (
                <Skeleton key={i} className="h-10" />
              ))}
            </div>
          ) : jobs.isError ? (
            <div role="alert" className="px-6 py-16 text-center">
              <div className="font-medium">The history could not be read</div>
              <p className="mt-1 text-sm text-muted-foreground">{jobs.error.message}</p>
              <Button variant="outline" className="mt-5" onClick={() => jobs.refetch()}>
                Try again
              </Button>
            </div>
          ) : total === 0 ? (
            <div className="flex flex-col items-center px-6 py-20 text-center">
              <div className="mb-4 grid size-11 place-items-center rounded-full border bg-card">
                <ListChecks className="size-5 text-muted-foreground" strokeWidth={1.75} />
              </div>
              <div className="font-medium">Nothing brought in or sent yet</div>
              <p className="mt-1 max-w-sm text-sm text-muted-foreground">
                <a className="underline underline-offset-4" href={href.remote()}>Bring studies in</a> from another archive, or tick some in the <a className="underline underline-offset-4" href={href.studies()}>study list</a> and send them to one.
              </p>
            </div>
          ) : (
            <Table aria-label="History" className="stack-rows">
              <TableHeader className="sticky top-0 z-10 bg-background shadow-[inset_0_-1px_0_var(--border)]">
                <TableRow className="border-0 hover:bg-transparent">
                  <TableHead className="pl-6 text-xs">Transfer</TableHead>
                  <TableHead className="text-xs">Started</TableHead>
                  <TableHead className="text-xs">Archive</TableHead>
                  <TableHead className="text-xs">Studies</TableHead>
                  <TableHead className="text-xs">State</TableHead>
                  <TableHead className="text-xs">Progress</TableHead>
                  <TableHead className="text-xs">Took</TableHead>
                  <TableHead className="pr-6" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {jobs.data.Jobs.map((job) => {
                  const kind = jobKind(job);
                  const Icon = kind === "Bring in" ? ArrowDownToLine : kind === "Send" ? ArrowUpFromLine : Undo2;
                  return (
                    <TableRow key={job.ID} aria-current={job.ID === open ? "true" : undefined} className={cn("lg:h-14", job.ID === open && "bg-selection-soft")}>
                      <TableCell className="lg:pl-6">
                        <div className="flex items-center gap-2 font-medium">
                          <Icon className="size-4 text-muted-foreground" /> {kind}
                        </div>
                        <div className="text-xs text-muted-foreground">
                          #{job.ID} · {job.Type}
                          {job.Restarts ? ` · taken up again ${plural(job.Restarts, "time")}` : ""}
                        </div>
                      </TableCell>
                      <TableCell data-label="Started" className="tabular text-muted-foreground max-lg:text-xs">{when.format(job.StartedMs)}</TableCell>
                      <TableCell>
                        <div className="font-medium">
                          <span className="font-normal text-muted-foreground">{kind === "Bring in" ? "from" : "to"}</span> {job.Remote}
                        </div>
                        {job.Project && <div className="text-xs text-muted-foreground">into project {job.Project}, de-identified</div>}
                      </TableCell>
                      <TableCell className="tabular max-lg:flex max-lg:items-baseline max-lg:gap-2" title={job.StudyInstanceUIDs.join("\n")}>
                        <div>{plural(job.StudyInstanceUIDs.length, "study", "studies")}</div>
                        {job.PatientID && <div className="text-xs text-muted-foreground">Patient {job.PatientID}</div>}
                      </TableCell>
                      <TableCell>
                        <div className={cn("text-sm font-medium", STATE_STYLE[job.State])}>{STATE_NAME[job.State] ?? job.State}</div>
                        {job.Error && <div className="max-w-72 truncate text-xs text-destructive max-lg:max-w-none max-lg:whitespace-normal" title={job.Error}>{job.Error}</div>}
                      </TableCell>
                      <TableCell>
                        <Progress job={job} />
                      </TableCell>
                      <TableCell data-label="Took" className="tabular text-muted-foreground max-lg:text-xs">{duration(job.ElapsedMs)}</TableCell>
                      <TableCell className="stack-end text-right lg:pr-6">
                        {job.State === "Running" ? (
                          <Button variant="outline" size="sm" disabled={busy === job.ID} onClick={() => act(job, () => cancelJob(job.ID), ["Asked to stop", "What was moved by then stays."], "It could not be stopped")}>
                            {busy === job.ID ? <Loader2 className="animate-spin" /> : <Square />} Stop
                          </Button>
                        ) : (
                          job.State !== "Success" &&
                          job.Type !== "WRITE-BACK" && (
                            <Button variant="outline" size="sm" disabled={busy === job.ID} onClick={() => act(job, () => again(job), ["Started again", "What had arrived is not kept twice."], "It did not start again")}>
                              {busy === job.ID ? <Loader2 className="animate-spin" /> : <RotateCcw />} Try again
                            </Button>
                          )
                        )}
                      </TableCell>
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          )}
        </div>
        {total > 0 && (
          <Pager
            total={total}
            pageIndex={pageIndex}
            pageSize={pageSize}
            noun={["transfer", "transfers"]}
            loading={jobs.isPlaceholderData}
            onPage={(i) => setPagination((p) => ({ ...p, pageIndex: i }))}
            onPageSize={(size) => setPagination({ pageIndex: 0, pageSize: size })}
          />
        )}
      </div>
    </TransfersFrame>
  );
}
