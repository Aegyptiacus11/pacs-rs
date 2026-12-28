// The tabs under a page's heading. On a narrow screen they scroll sideways: the one open is
// brought into view, and an edge fades where there are more past it.

import { useEffect, useRef, useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export type Tab = { id: string; label: string; Icon: LucideIcon; to: string; extra?: ReactNode };

export function TabNav({ label, tabs, current }: { label: string; tabs: Tab[]; current: string }) {
  const nav = useRef<HTMLElement>(null);
  const [more, setMore] = useState({ before: false, after: false });
  const measure = () => {
    const n = nav.current;
    if (!n) return;
    const now = { before: n.scrollLeft > 1, after: n.scrollLeft + n.clientWidth < n.scrollWidth - 1 };
    setMore((was) => (was.before === now.before && was.after === now.after ? was : now));
  };
  useEffect(() => {
    const place = () => {
      // along the tabs only: scrollIntoView would move the page too
      const n = nav.current;
      const open = n?.querySelector<HTMLElement>("[aria-current=page]");
      if (n && open) n.scrollLeft = open.offsetLeft - (n.clientWidth - open.offsetWidth) / 2;
      measure();
    };
    place();
    // the font, once in, changes how wide they are
    void document.fonts.ready.then(place);
    addEventListener("resize", measure);
    return () => removeEventListener("resize", measure);
  }, [current, tabs.length]);
  const fade = `linear-gradient(to right, ${more.before ? "transparent, black 2.5rem" : "black"}, ${more.after ? "black calc(100% - 2.5rem), transparent" : "black"})`;
  return (
    <nav
      ref={nav}
      aria-label={label}
      onScroll={measure}
      style={more.before || more.after ? { maskImage: fade } : undefined}
      className="no-scrollbar relative -mx-4 mt-3 flex overflow-x-auto overflow-y-hidden px-2 md:mx-0 md:gap-1 md:px-0"
    >
      {tabs.map(({ id, label, Icon, to, extra }) => (
        <a
          key={id}
          href={to}
          aria-current={id === current ? "page" : undefined}
          className={cn(
            "-mb-px flex h-10 shrink-0 items-center gap-2 border-b-2 border-transparent px-2.5 text-sm whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground md:px-3 pointer-coarse:h-11",
            id === current && "border-selection font-medium text-selection hover:text-selection",
          )}
        >
          {/* on a phone the words alone, so more of them fit */}
          <Icon className="size-4 max-md:hidden" strokeWidth={1.75} />
          {label}
          {extra}
        </a>
      ))}
    </nav>
  );
}
