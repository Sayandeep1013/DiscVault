import { type Ref, type RefCallback, useCallback } from "react";

export function assignRef<T>(ref: Ref<T> | undefined, value: T | null): void {
  if (typeof ref === "function") ref(value);
  else if (ref) (ref as { current: T | null }).current = value;
}

/** One callback ref that feeds several refs. */
export function useMergedRef<T>(...refs: Array<Ref<T> | undefined>): RefCallback<T> {
  // biome-ignore lint/correctness/useExhaustiveDependencies: refs are spread
  return useCallback((value: T | null) => {
    for (const r of refs) assignRef(r, value);
  }, refs);
}
