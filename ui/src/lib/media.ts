// What the screen is, for what CSS alone cannot change: which controls there are.

import { useSyncExternalStore } from "react";

/** Narrower than Tailwind's md: a phone upright. */
export const PHONE = "(max-width: 767px)";
/** Narrower than lg: too narrow for a wide table. */
export const NARROW = "(max-width: 1023px)";
/** A phone either way up (the `compact` variant in index.css). */
export const COMPACT = "(max-width: 767px), (max-height: 500px)";
/** Of those, the one held upright: the tools go under its images. */
export const UPRIGHT = "(max-width: 767px) and (min-height: 501px)";
/** A finger points, not a mouse. */
export const TOUCH = "(pointer: coarse)";

export const matches = (query: string) => matchMedia(query).matches;

export function useMedia(query: string) {
  return useSyncExternalStore(
    (changed) => {
      const list = matchMedia(query);
      list.addEventListener("change", changed);
      return () => list.removeEventListener("change", changed);
    },
    () => matches(query),
  );
}
