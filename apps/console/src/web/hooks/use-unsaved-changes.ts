import * as React from "react";

type Draft = { pending: boolean; error: string | null; save: () => Promise<unknown> };
const drafts = new Map<symbol, Draft>();
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};
function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export const hasUnsavedChanges = () => drafts.size > 0;
const pending = () => [...drafts.values()].some((draft) => draft.pending);
export const useDraftsPending = () => React.useSyncExternalStore(subscribe, pending);

export function useUnsavedChanges(dirty: boolean, draft: Draft) {
  const id = React.useRef(Symbol("draft"));
  React.useLayoutEffect(() => {
    const key = id.current;
    return () => {
      if (drafts.delete(key)) notify();
    };
  }, []);
  React.useLayoutEffect(() => {
    if (dirty) drafts.set(id.current, draft);
    else drafts.delete(id.current);
    notify();
  });
}

export async function saveDrafts(): Promise<string | null> {
  for (const id of [...drafts.keys()]) {
    const draft = drafts.get(id);
    if (!draft || draft.pending) return "";
    await draft.save();
    // Let query notifications and the next form's refreshed props commit before its submit.
    await new Promise<void>((resolve) =>
      setTimeout(() => requestAnimationFrame(() => resolve()), 0),
    );
    const remaining = drafts.get(id);
    if (remaining) return remaining.error ?? "";
  }
  return hasUnsavedChanges() ? "" : null;
}
