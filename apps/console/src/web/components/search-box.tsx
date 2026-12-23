import { useRouter } from "@tanstack/react-router";
import * as React from "react";
import { SearchField } from "@/components/layout/search-field";
import { m } from "@/lib/i18n";

/** Search input that updates the URL a moment after typing stops. */
export function SearchBox({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const [text, setText] = React.useState(value);
  const latest = React.useRef(onChange);
  latest.current = onChange;
  const history = useRouter().history;
  const path = React.useRef(history.location.pathname);
  // The URL holds the trimmed text: a space typed between words is not taken back.
  React.useEffect(
    () => setText((current) => (current.trim() === value ? current : value)),
    [value],
  );
  React.useEffect(() => {
    if (text.trim() === value) return;
    const timer = setTimeout(() => {
      // A link opened during the pause: updating this page's URL would undo it.
      if (history.location.pathname === path.current) latest.current(text.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [text, value, history]);
  return (
    <SearchField
      className="w-full sm:w-72"
      value={text}
      maxLength={100}
      onValueChange={(value) => {
        setText(value);
        if (!value) latest.current("");
      }}
      placeholder={m.sites_search_placeholder()}
      aria-label={m.sites_search_placeholder()}
      data-testid="sites-search"
    />
  );
}
