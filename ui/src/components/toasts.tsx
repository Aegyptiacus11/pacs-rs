// The notices: at the foot of the page, and at its top on a phone, where the foot holds the
// pages' links or the viewer's tools.

import { Toaster } from "sonner";
import { COMPACT, useMedia } from "@/lib/media";

export function Toasts() {
  return <Toaster position={useMedia(COMPACT) ? "top-center" : "bottom-right"} toastOptions={{ className: "font-sans" }} />;
}
