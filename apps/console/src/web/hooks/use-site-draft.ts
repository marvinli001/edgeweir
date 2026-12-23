import * as React from "react";
import {
  emptySiteDraft,
  parseSiteDraft,
  type SiteDraft,
  serializeSiteDraft,
} from "@/lib/site-draft";

export function useSiteDraft(userId: string, initialClusterId?: string) {
  const key = `edgeweir.site-draft.v1.${userId}`;
  const [raw] = React.useState(() => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  });
  const [restored, setRestored] = React.useState(() => parseSiteDraft(raw));
  const [draft, setDraft] = React.useState(() => restored ?? emptySiteDraft(initialClusterId));
  const [status, setStatus] = React.useState<"saved" | "stale" | "unavailable">("saved");
  const last = React.useRef(raw);
  const current = React.useRef(draft);
  const write = (next: SiteDraft | null) => {
    try {
      if (localStorage.getItem(key) !== last.current) {
        setStatus("stale");
        return false;
      }
      const encoded = next && serializeSiteDraft(next);
      if (encoded) localStorage.setItem(key, encoded);
      else localStorage.removeItem(key);
      last.current = encoded;
      setStatus(next && !encoded ? "unavailable" : "saved");
    } catch {
      setStatus("unavailable");
    }
    return true;
  };
  const change = (patch: Partial<SiteDraft>) => {
    const next = { ...current.current, ...patch };
    current.current = next;
    setDraft(next);
    return write(next);
  };
  const clear = () => {
    if (!write(null)) return;
    current.current = emptySiteDraft(initialClusterId);
    setDraft(current.current);
    setRestored(null);
  };
  return { draft, change, clear, restored: !!restored, status };
}
