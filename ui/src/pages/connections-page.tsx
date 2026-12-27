// The connections: the other DICOM archives and workstations this server searches, brings
// studies in from and sends them to, each tested with a C-ECHO, and this server's own address
// for the other side to register. Those of PACS_DIMSE_REMOTES are locked; an administrator
// adds, changes and removes the others (PUT and DELETE /modalities/{id}), used at once.

import { useEffect, useState, type FormEvent } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Copy, Ellipsis, Loader2, Lock, Pencil, Plus, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { EchoState } from "@/components/echo-state";
import { badAeTitle, badRemoteId, deleteRemote, manages, putRemote, useEcho, useOwnAddress, useRemotes, type RemoteAe } from "@/lib/remote";
import { TransfersFrame } from "@/pages/transfers-page";

type Draft = { id: string; aet: string; host: string; port: string; tls: boolean; mayReceive: boolean };
const blank: Draft = { id: "", aet: "", host: "", port: "104", tls: false, mayReceive: false };

function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string | null; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <label className="grid gap-1.5 text-sm font-medium">
        {label}
        {children}
      </label>
      {/* outside the label: the field's name stays its name */}
      {error ? <span className="text-xs text-destructive">{error}</span> : hint && <span className="text-xs text-muted-foreground">{hint}</span>}
    </div>
  );
}

/** Adding one (no `editing`), or changing one added before. */
function RemoteDialog({ open, editing, onOpenChange }: { open: boolean; editing: RemoteAe | null; onOpenChange: (open: boolean) => void }) {
  const queries = useQueryClient();
  const [draft, setDraft] = useState<Draft>(blank);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (!open) return;
    setTried(false);
    setDraft(editing ? { id: editing.id, aet: editing.aet, host: editing.host, port: String(editing.port), tls: editing.tls, mayReceive: editing.mayReceive } : blank);
  }, [open, editing]);
  const set = (key: keyof Draft) => (e: { target: { value: string } }) => setDraft((d) => ({ ...d, [key]: e.target.value }));
  const port = Number(draft.port);
  const errors = {
    id: editing ? null : badRemoteId(draft.id.trim()),
    aet: badAeTitle(draft.aet),
    host: draft.host.trim() ? (/\s/.test(draft.host.trim()) ? "No spaces" : null) : "Required",
    port: Number.isInteger(port) && port >= 1 && port <= 65535 ? null : "1 to 65535",
  };
  const valid = Object.values(errors).every((e) => !e);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setTried(true);
    if (!valid) return;
    setBusy(true);
    try {
      await putRemote(draft.id.trim(), { aet: draft.aet, host: draft.host, port, tls: draft.tls, mayReceive: draft.mayReceive });
      await queries.invalidateQueries({ queryKey: ["remotes"] });
      toast.success(editing ? `${draft.id} changed` : `${draft.id.trim()} connected`, { description: "The server uses it from now on." });
      onOpenChange(false);
    } catch (e) {
      toast.error(editing ? `${draft.id} was not changed` : "The archive was not connected", { description: (e as Error).message });
    } finally {
      setBusy(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <form onSubmit={submit} className="flex flex-col gap-5" noValidate>
          <DialogHeader>
            <DialogTitle>{editing ? `Change ${editing.id}` : "Connect an archive"}</DialogTitle>
            <DialogDescription>
              Another DICOM archive or workstation: its administrator gives you its AE title, host and port, and registers this server's on their side.
            </DialogDescription>
          </DialogHeader>
          <div className="grid grid-cols-2 gap-4">
            <Field label="Name" hint="How this server names it" error={tried ? errors.id : null}>
              <Input value={draft.id} onChange={set("id")} disabled={!!editing} placeholder="hospital-pacs" autoFocus={!editing} />
            </Field>
            <Field label="AE title" error={tried ? errors.aet : null}>
              <Input value={draft.aet} onChange={set("aet")} placeholder="HOSP_PACS" className="font-mono" autoFocus={!!editing} />
            </Field>
            <Field label="Host" hint="Its name or IP address" error={tried ? errors.host : null}>
              <Input value={draft.host} onChange={set("host")} placeholder="10.0.0.5" />
            </Field>
            <Field label="Port" error={tried ? errors.port : null}>
              <Input value={draft.port} onChange={set("port")} inputMode="numeric" />
            </Field>
          </div>
          <div className="grid gap-3 text-sm">
            <label className="flex items-start gap-2.5">
              <Checkbox aria-label="Studies may be sent to it" checked={draft.mayReceive} onCheckedChange={(v) => setDraft((d) => ({ ...d, mayReceive: !!v }))} className="mt-0.5" />
              <span>
                Studies may be sent to it
                <span className="block text-xs text-muted-foreground">Send to, and the destination of a C-MOVE asked of this server. Leave it off for an archive only read from.</span>
              </span>
            </label>
            <label className="flex items-start gap-2.5">
              <Checkbox aria-label="Reached over TLS" checked={draft.tls} onCheckedChange={(v) => setDraft((d) => ({ ...d, tls: !!v }))} className="mt-0.5" />
              <span>
                Reached over TLS
                <span className="block text-xs text-muted-foreground">Needs this server's DIMSE TLS (PACS_DIMSE_TLS_CA_FILE).</span>
              </span>
            </label>
          </div>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              {busy && <Loader2 className="animate-spin" />}
              {editing ? "Save" : "Connect"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** This server as the other side registers it: without that, most archives refuse it. */
function ThisServer() {
  const own = useOwnAddress();
  const values: [string, string][] = own.data?.Port
    ? [
        ["AE title", own.data.AETitle],
        ["Host", location.hostname],
        ["Port", String(own.data.Port)],
      ]
    : [];
  return (
    <section aria-label="This server" className="rounded-lg border bg-card p-5">
      <h2 className="font-medium">This server</h2>
      {own.isPending ? (
        <Skeleton className="mt-3 h-10" />
      ) : own.isError ? (
        <p role="alert" className="mt-1 text-sm text-destructive">
          Its address could not be read: {own.error.message}
        </p>
      ) : own.data.Port ? (
        <>
          <p className="mt-1 text-sm text-muted-foreground">
            A connection is made on both sides. Give these to the other archive's administrator, who registers them there: until then it may refuse this server, or not know where to send the studies.
          </p>
          <dl className="mt-4 grid gap-3">
            {values.map(([label, value]) => (
              <div key={label} className="grid grid-cols-[5rem_minmax(0,1fr)_auto] items-center gap-2">
                <dt className="text-sm text-muted-foreground">{label}</dt>
                <dd className="truncate font-mono text-sm">{value}</dd>
                <Button
                  variant="ghost"
                  size="icon-sm"
                  aria-label={`Copy the ${label === "AE title" ? label : label.toLowerCase()}`}
                  onClick={() => navigator.clipboard.writeText(value).then(() => toast.success(`${label} copied`))}
                >
                  <Copy />
                </Button>
              </div>
            ))}
          </dl>
          <p className="mt-4 text-xs text-muted-foreground">
            The host is the one in this page's address: behind a proxy or in a container, give the machine's own name or IP address.
            {own.data.TLS && " The port speaks TLS only."}
          </p>
        </>
      ) : (
        <p className="mt-1 text-sm text-muted-foreground">
          It has no DICOM port open: it can search the other archives and fetch studies from those that allow it (C-GET), but none can send it anything.
          {manages() && (
            <>
              {" "}
              The setting <code className="font-mono text-xs">PACS_DIMSE_LISTEN</code> opens one when the server starts.
            </>
          )}
        </p>
      )}
    </section>
  );
}

/** Whether it answers, tested as the page opens and again on demand. */
function Status({ id }: { id: string }) {
  const echo = useEcho(id);
  return (
    <div className="flex items-center gap-2">
      <div className="min-w-0 flex-1">
        <EchoState echo={echo} />
        {echo.isError && !echo.isFetching && (
          <p className="max-w-2xl truncate text-xs max-lg:whitespace-normal text-muted-foreground" title={echo.error.message}>
            {echo.error.message}
          </p>
        )}
      </div>
      <Button variant="ghost" size="sm" className="h-7 text-muted-foreground max-lg:-mr-2.5" onClick={() => echo.refetch()} disabled={echo.isFetching} aria-label={`Test the link to ${id}`}>
        <RefreshCw /> Test
      </Button>
    </div>
  );
}

export function ConnectionsPage() {
  const remotes = useRemotes();
  const queries = useQueryClient();
  const [dialog, setDialog] = useState<{ editing: RemoteAe | null } | null>(null);
  const [removing, setRemoving] = useState<RemoteAe | null>(null);

  async function remove() {
    if (!removing) return;
    try {
      await deleteRemote(removing.id);
      await queries.invalidateQueries({ queryKey: ["remotes"] });
      toast.success(`${removing.id} removed`);
    } catch (e) {
      toast.error(`${removing.id} was not removed`, { description: (e as Error).message });
    } finally {
      setRemoving(null);
    }
  }

  return (
    <TransfersFrame tab="connections">
      <div className="grid h-full content-start items-start gap-6 overflow-y-auto p-4 short:h-auto short:overflow-visible md:p-6 xl:grid-cols-[minmax(0,1fr)_24rem]">
        <section aria-label="Connected archives" className="flex min-w-0 flex-col gap-4">
          <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-3">
            <div className="min-w-0 flex-1 basis-64">
              <h2 className="font-medium">Connected archives</h2>
              <p className="text-sm text-muted-foreground">Studies can be searched and brought in from each, and sent to those that take them.</p>
            </div>
            {manages() && (
              <Button onClick={() => setDialog({ editing: null })}>
                <Plus /> Connect an archive
              </Button>
            )}
          </div>
          {remotes.isError ? (
            <p role="alert" className="text-sm text-destructive">
              The connected archives could not be listed: {remotes.error.message}
            </p>
          ) : (
            <div className="overflow-x-auto rounded-lg border bg-card">
              <Table aria-label="Connected archives" className="stack-rows">
                <TableHeader>
                  <TableRow>
                    <TableHead>Name</TableHead>
                    <TableHead>AE title</TableHead>
                    <TableHead>Address</TableHead>
                    <TableHead>Takes studies</TableHead>
                    <TableHead>Status</TableHead>
                    <TableHead className="w-0" />
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {remotes.isPending &&
                    Array.from({ length: 2 }, (_, i) => (
                      <TableRow key={i}>
                        <TableCell colSpan={6}>
                          <Skeleton className="h-4 w-full" />
                        </TableCell>
                      </TableRow>
                    ))}
                  {remotes.data?.length === 0 && (
                    <TableRow>
                      <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                        None yet.
                      </TableCell>
                    </TableRow>
                  )}
                  {remotes.data?.map((r) => (
                    <TableRow key={r.id}>
                      <TableCell className="font-medium">
                        <span className="flex items-center gap-1.5">
                          {r.id}
                          {r.fixed && (
                            <Tooltip>
                              <TooltipTrigger asChild>
                                <Lock className="size-3.5 text-muted-foreground" aria-label="Set in the server's settings" />
                              </TooltipTrigger>
                              <TooltipContent>Set in PACS_DIMSE_REMOTES: changed there</TooltipContent>
                            </Tooltip>
                          )}
                        </span>
                      </TableCell>
                      <TableCell data-label="AE title" className="font-mono text-xs">{r.aet}</TableCell>
                      <TableCell data-label="Address" className="font-mono text-xs max-lg:flex max-lg:items-center max-lg:gap-1">
                        <span className="flex items-center gap-1.5">
                          {r.host}:{r.port}
                          {r.tls && <ShieldCheck className="size-3.5 text-muted-foreground" aria-label="over TLS" />}
                        </span>
                      </TableCell>
                      <TableCell data-label="Takes studies" className="text-sm max-lg:text-xs">{r.mayReceive ? "Yes" : <span className="text-muted-foreground">No</span>}</TableCell>
                      <TableCell>
                        <Status id={r.id} />
                      </TableCell>
                      <TableCell className="stack-end">
                        {!r.fixed && manages() && (
                          <DropdownMenu>
                            <DropdownMenuTrigger asChild>
                              <Button variant="ghost" size="icon-sm" aria-label={`Actions on ${r.id}`}>
                                <Ellipsis />
                              </Button>
                            </DropdownMenuTrigger>
                            <DropdownMenuContent align="end">
                              <DropdownMenuItem onSelect={() => setDialog({ editing: r })}>
                                <Pencil /> Change…
                              </DropdownMenuItem>
                              <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(r)}>
                                <Trash2 /> Remove…
                              </DropdownMenuItem>
                            </DropdownMenuContent>
                          </DropdownMenu>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </div>
          )}
        </section>
        <ThisServer />
      </div>
      <RemoteDialog open={!!dialog} editing={dialog?.editing ?? null} onOpenChange={(open) => !open && setDialog(null)} />
      <AlertDialog open={!!removing} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.id}?</AlertDialogTitle>
            <AlertDialogDescription>
              This server stops searching it, bringing studies in from it and sending to it, and no longer answers it if only known callers are let in. Its studies already here stay.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={remove} className="bg-destructive text-white hover:bg-destructive/90">
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </TransfersFrame>
  );
}
