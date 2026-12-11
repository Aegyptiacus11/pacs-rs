// A series' middle image, decoded here without Cornerstone (the server transcodes it to
// Explicit VR Little Endian), once per series, when the tile scrolls into view, three at a time.

import { useEffect, useRef, useState } from "react";
import { FileVideoCamera } from "lucide-react";
import { api, WEB } from "@/lib/api";
import { isVideoSyntax } from "@/lib/video";
import { imageInfo, loadFrame, renderImage } from "@/lib/pixels";
import { cn } from "@/lib/utils";

const images = new Map<string, Promise<any>>();
/** What a video series' thumbnail is: an icon, not a frame. */
const VIDEO = Symbol("video");
const queue: (() => Promise<void>)[] = [];
let running = 0;
function pump() {
  while (running < 3 && queue.length) {
    running++;
    queue.shift()!().finally(() => {
      running--;
      pump();
    });
  }
}

/** The series' middle image; `ids`, its instances' IDs in Instance Number order, as the series
 * object lists them. */
function middleImage(seriesId: string, ids: string[], seriesUid: string, studyUid: string) {
  if (!images.has(seriesId)) {
    images.set(
      seriesId,
      (async () => {
        // the middle instance alone is read, not every instance of a CT of a thousand slices
        if (ids.length === 0) throw new Error(`series ${seriesId} has no instance`);
        const middle = await api<any>(`instances/${ids[Math.floor(ids.length / 2)]}`);
        const sop = middle.MainDicomTags.SOPInstanceUID;
        // a video has frames only as a stream: it is told by its transfer syntax, which only a
        // search gives (PS3.18 10.6.3.3.3), asked of multi-frame instances alone
        if (Number(middle.MainDicomTags.NumberOfFrames) > 1) {
          const [found] = await api<any[]>(`studies/${studyUid}/series/${seriesUid}/instances?SOPInstanceUID=${encodeURIComponent(sop)}&includefield=00083002`, {}, WEB);
          if (isVideoSyntax(found?.["00083002"]?.Value?.[0])) return VIDEO;
        }
        const base = `studies/${studyUid}/series/${seriesUid}/instances/${sop}`;
        const [meta] = await api<any[]>(`${base}/metadata`, {}, WEB);
        const info = imageInfo(meta);
        return loadFrame(base, Math.ceil(info.frames / 2) || 1, info);
      })().catch((e) => {
        images.delete(seriesId);
        throw e;
      }),
    );
  }
  return images.get(seriesId)!;
}

export function SeriesThumb({ series, studyUid, className }: { series: any; studyUid: string; className?: string }) {
  const box = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<"waiting" | "ready" | "none" | "video">("waiting");

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let alive = true;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry.isIntersecting) return;
        observer.disconnect();
        queue.push(async () => {
          try {
            const image = await middleImage(series.ID, series.Instances ?? [], series.MainDicomTags.SeriesInstanceUID, studyUid);
            if (image === VIDEO) return void (alive && setState("video"));
            if (!alive || !canvas.current) return;
            renderImage(canvas.current, image, image.defaultWindow, false, 256);
            setState("ready");
          } catch {
            if (alive) setState("none");
          }
        });
        pump();
      },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => {
      alive = false;
      observer.disconnect();
    };
  }, [series.ID, series.MainDicomTags.SeriesInstanceUID, studyUid]);

  return (
    <div ref={box} className={cn("relative aspect-square overflow-hidden rounded-md bg-black", className)}>
      <canvas ref={canvas} className={cn("size-full transition-opacity duration-300", state === "ready" ? "opacity-100" : "opacity-0")} />
      {state === "waiting" && <div className="absolute inset-0 animate-pulse bg-muted" />}
      {state === "none" && <div className="absolute inset-0 grid place-items-center text-[11px] text-neutral-500">No preview</div>}
      {state === "video" && (
        <div className="absolute inset-0 grid place-items-center text-neutral-400" title="A video">
          <FileVideoCamera className="size-6" strokeWidth={1.4} />
        </div>
      )}
    </div>
  );
}
