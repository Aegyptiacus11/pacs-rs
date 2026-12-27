// The viewer's window presets, in the settings: one's own, and the server's defaults, which
// an administrator keeps (without a login, anyone). The viewer's window menu offers the
// image's own window, then the defaults, then one's own, in the order kept here.

import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { ArrowDown, ArrowUp, Pencil, Plus, Trash2 } from "lucide-react";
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
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { authOn, may, useSession } from "@/lib/session";
import { cn } from "@/lib/utils";
import {
  addPreset,
  changePreset,
  LIMITS,
  moved,
  orderPresets,
  readPreset,
  removePreset,
  useRefreshPresets,
  useWindowPresets,
  type Scope,
  type StoredPreset,
} from "@/lib/window-presets";

export function WindowPresetsSection() {
  const { user } = useSession();
  const lists = useWindowPresets();
  return (
    <div className={cn("grid items-start gap-x-8 gap-y-10", authOn && user && "xl:grid-cols-2")}>
      {lists.isError && <p role="alert" className="text-sm text-destructive xl:col-span-2">The presets could not be read: {(lists.error as Error).message}</p>}
      {authOn && user && (
        <PresetList
          scope="mine"
          title="Your presets"
          about="Only you see these, after the server's defaults."
          presets={lists.data?.mine}
          loading={lists.isLoading}
          editable
        />
      )}
      <PresetList
        scope="defaults"
        title="Server defaults"
        about={
          authOn
            ? "Everyone using this server sees these first. An administrator keeps them."
            : "Everyone using this server sees these. Without a login there is no list of one's own."
        }
        presets={lists.data?.defaults}
        loading={lists.isLoading}
        editable={!authOn || may("admin", user)}
      />
    </div>
  );
}

function Act({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Button variant="ghost" size="icon" className="size-8" aria-label={label} onClick={onClick} disabled={disabled}>
          {children}
        </Button>
      </TooltipTrigger>
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

function PresetList({
  scope,
  title,
  about,
  presets,
  loading,
  editable,
}: {
  scope: Scope;
  title: string;
  about: string;
  presets: StoredPreset[] | undefined;
  loading: boolean;
  editable: boolean;
}) {
  const refresh = useRefreshPresets();
  const [editing, setEditing] = useState<StoredPreset | "new" | null>(null);
  const [removing, setRemoving] = useState<StoredPreset | null>(null);
  const [busy, setBusy] = useState(false);
  const list = presets ?? [];
  const ids = list.map((p) => p.id);

  async function run(action: () => Promise<unknown>, done: string | null, failed: string) {
    setBusy(true);
    try {
      await action();
      if (done) toast.success(done);
      return true;
    } catch (e) {
      // the server's reason, shown; nothing changed
      toast.error(failed, { description: (e as Error).message });
      return false;
    } finally {
      await refresh();
      setBusy(false);
    }
  }

  return (
    <section aria-label={title}>
      <div className="flex items-end justify-between gap-4">
        <div>
          <h2 className="text-base font-semibold tracking-tight">{title}</h2>
          <p className="mt-1 text-sm text-muted-foreground">{about}</p>
        </div>
        {editable && (
          <Button size="sm" onClick={() => setEditing("new")}>
            <Plus /> Add a preset
          </Button>
        )}
      </div>
      <div className="mt-5">
        {loading ? (
          <Skeleton className="h-24 w-full" />
        ) : list.length === 0 ? (
          <p className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
            None yet.{scope === "mine" && " Add one here, or save the window you are reading in from the viewer's window menu."}
          </p>
        ) : (
          <div className="rounded-lg border bg-card">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead className="w-28 text-right">Width</TableHead>
                  <TableHead className="w-28 text-right">Level</TableHead>
                  {editable && <TableHead className="w-40" />}
                </TableRow>
              </TableHeader>
              <TableBody>
                {list.map((p, i) => (
                  <TableRow key={p.id}>
                    <TableCell className="font-medium">{p.label}</TableCell>
                    <TableCell className="text-right tabular-nums">{p.width}</TableCell>
                    <TableCell className="text-right tabular-nums">{p.center}</TableCell>
                    {editable && (
                      <TableCell>
                        <div className="flex justify-end gap-0.5">
                          <Act label="Move up" disabled={busy || i === 0} onClick={() => run(() => orderPresets(scope, moved(ids, i, -1)), null, "The order was not saved")}>
                            <ArrowUp />
                          </Act>
                          <Act label="Move down" disabled={busy || i === list.length - 1} onClick={() => run(() => orderPresets(scope, moved(ids, i, 1)), null, "The order was not saved")}>
                            <ArrowDown />
                          </Act>
                          <Act label="Change" onClick={() => setEditing(p)}>
                            <Pencil />
                          </Act>
                          <Act label="Remove" onClick={() => setRemoving(p)}>
                            <Trash2 />
                          </Act>
                        </div>
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
      </div>

      <PresetDialog
        editing={editing}
        title={title}
        busy={busy}
        onClose={() => setEditing(null)}
        onSave={async (value) => {
          const ok =
            editing === "new"
              ? await run(() => addPreset(scope, value), `${value.label} added`, "The preset was not added")
              : editing && (await run(() => changePreset(scope, editing.id, value), `${value.label} changed`, "The preset was not changed"));
          if (ok) setEditing(null);
        }}
      />

      <AlertDialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {removing?.label}?</AlertDialogTitle>
            <AlertDialogDescription>
              {scope === "defaults" ? "It leaves everyone's window menu." : "It leaves your window menu."}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              onClick={() => {
                const p = removing;
                setRemoving(null);
                if (p) void run(() => removePreset(scope, p.id), `${p.label} removed`, "The preset was not removed");
              }}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </section>
  );
}

function PresetDialog({
  editing,
  title,
  busy,
  onClose,
  onSave,
}: {
  editing: StoredPreset | "new" | null;
  title: string;
  busy: boolean;
  onClose: () => void;
  onSave: (value: { label: string; width: number; center: number }) => void;
}) {
  const [label, setLabel] = useState("");
  const [width, setWidth] = useState("");
  const [center, setCenter] = useState("");
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (editing === null) return;
    const p = editing === "new" ? null : editing;
    setLabel(p?.label ?? "");
    setWidth(p ? String(p.width) : "");
    setCenter(p ? String(p.center) : "");
    setError(null);
  }, [editing]);

  function submit(e: FormEvent) {
    e.preventDefault();
    const read = readPreset({ label, width, center });
    if (!read.ok) return setError(read.error);
    setError(null);
    onSave(read.value);
  }

  return (
    <Dialog open={editing !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-sm">
        <form onSubmit={submit} className="grid gap-4" noValidate>
          <DialogHeader>
            <DialogTitle>{editing === "new" ? "Add a preset" : "Change the preset"}</DialogTitle>
            <DialogDescription>{title}. Width and level are in the image's values: Hounsfield units for a CT.</DialogDescription>
          </DialogHeader>
          <label className="grid gap-1.5 text-sm">
            Name
            <Input value={label} onChange={(e) => setLabel(e.target.value)} maxLength={LIMITS.label} autoFocus />
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label className="grid gap-1.5 text-sm">
              Width
              <Input value={width} onChange={(e) => setWidth(e.target.value)} inputMode="numeric" />
            </label>
            <label className="grid gap-1.5 text-sm">
              Level
              <Input value={center} onChange={(e) => setCenter(e.target.value)} inputMode="numeric" />
            </label>
          </div>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={busy}>
              Save
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
