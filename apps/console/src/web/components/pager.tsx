import { ArrowLeft01Icon, ArrowRight01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import * as React from "react";
import * as z from "zod";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import { OptionSelect } from "@/components/form-select";
import { formatNumber, m } from "@/lib/i18n";

const sizes = [10, 20, 25, 50, 100];
export const pageSizeParam = z
  .number()
  .refine((size) => sizes.includes(size))
  .optional()
  .catch(undefined);

export function Pager({
  page,
  pageSize,
  total,
  onPageChange,
  onPageSizeChange,
}: {
  page: number;
  pageSize: number;
  total: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
}) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const [input, setInput] = React.useState("");
  if (total <= 10 && page === 1) return null;
  const from = Math.min(total, (page - 1) * pageSize + 1);
  const to = Math.min(total, page * pageSize);
  const count = Math.min(5, pages);
  const first = Math.max(1, Math.min(page - 2, pages - count + 1));
  const target = Number(input);
  const canJump = target >= 1 && target <= pages && target !== page;
  const go = (next: number) => {
    setInput("");
    onPageChange(next);
  };
  return (
    <nav
      aria-label={m.pager_label()}
      className="flex min-w-0 flex-wrap items-center justify-end gap-x-3 gap-y-2 text-dense"
    >
      <span className="readout text-muted-foreground" data-testid="pager-range">
        {m.pager_range({
          from: formatNumber(from),
          to: formatNumber(to),
          total: formatNumber(total),
        })}
      </span>
      <OptionSelect
        size="sm"
        label={m.pager_size()}
        testId="pager-size"
        className="w-auto"
        value={String(pageSize)}
        options={sizes.map((size) => ({ value: String(size), label: m.pager_per_page({ size }) }))}
        onChange={(value) => {
          setInput("");
          onPageSizeChange(Number(value));
        }}
      />
      {pages > 1 || page > 1 ? (
        <>
          <div className="flex max-w-full items-center">
            <Button
              size="sm"
              variant="ghost"
              className="icon-button"
              aria-label={m.pager_previous()}
              disabled={page <= 1}
              onClick={() => go(Math.min(pages, page - 1))}
            >
              <HugeiconsIcon icon={ArrowLeft01Icon} strokeWidth={2} />
            </Button>
            <div className="relative flex">
              {page <= pages ? (
                <span
                  aria-hidden
                  className="pointer-events-none absolute inset-y-0 left-0 rounded-md border border-primary/25 bg-tint-primary transition-transform duration-(--ew-duration-standard) ease-(--ew-ease-standard) motion-reduce:transition-none"
                  style={{
                    width: `${100 / count}%`,
                    transform: `translateX(${(page - first) * 100}%)`,
                  }}
                />
              ) : null}
              {Array.from({ length: count }, (_, i) => first + i).map((number) => (
                <button
                  key={number}
                  type="button"
                  className="focus-ring relative h-7 min-w-8 flex-1 rounded-md px-1 tabular-nums hover:bg-wash aria-[current=page]:font-medium aria-[current=page]:text-primary-ink pointer-coarse:min-h-11 pointer-coarse:min-w-11"
                  aria-current={number === page ? "page" : undefined}
                  onClick={() => go(number)}
                >
                  {number}
                </button>
              ))}
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="icon-button"
              aria-label={m.pager_next()}
              disabled={page >= pages}
              onClick={() => go(page + 1)}
              data-testid="pager-next"
            >
              <HugeiconsIcon icon={ArrowRight01Icon} strokeWidth={2} />
            </Button>
          </div>
          <div className="flex items-center gap-1">
            <Input
              className="h-7 w-16 px-2 text-center tabular-nums pointer-coarse:min-h-11"
              aria-label={m.pager_jump()}
              inputMode="numeric"
              data-testid="pager-jump"
              placeholder={String(page)}
              value={input}
              onChange={(event) => setInput(event.target.value.replace(/\D/g, ""))}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  if (canJump) go(target);
                }
              }}
            />
            <Button size="sm" variant="secondary" disabled={!canJump} onClick={() => go(target)}>
              {m.pager_go()}
            </Button>
          </div>
        </>
      ) : null}
    </nav>
  );
}
