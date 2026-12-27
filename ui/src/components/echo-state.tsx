// Whether another archive answers, as a C-ECHO to it said: how long it took, or why not.

import { Loader2 } from "lucide-react";
import type { useEcho } from "@/lib/remote";

export function EchoState({ echo }: { echo: ReturnType<typeof useEcho> }) {
  if (echo.isFetching)
    return (
      <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
        <Loader2 className="size-3 animate-spin" /> Testing…
      </span>
    );
  if (echo.isError)
    return (
      <span className="flex min-w-0 items-center gap-1.5 text-xs text-destructive" title={echo.error.message}>
        <span className="size-1.5 shrink-0 rounded-full bg-destructive" />
        <span className="shrink-0">Does not answer</span>
      </span>
    );
  return (
    <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
      <span className="size-1.5 rounded-full bg-emerald-500" /> Answers in {echo.data?.ElapsedMs} ms
    </span>
  );
}
