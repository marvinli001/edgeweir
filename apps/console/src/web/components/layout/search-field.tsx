import { Cancel01Icon, Search01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import type { ComponentProps } from "react";
import { m } from "@/lib/i18n";
import { cn } from "@/lib/utils";
import { InputGroup, InputGroupAddon, InputGroupInput } from "./input-group";

export function SearchField({
  value,
  onValueChange,
  className,
  ...props
}: Omit<ComponentProps<"input">, "onChange" | "value"> & {
  value: string;
  onValueChange: (value: string) => void;
}) {
  return (
    <InputGroup className={cn("pointer-coarse:min-h-11", className)}>
      <InputGroupAddon>
        <HugeiconsIcon icon={Search01Icon} strokeWidth={1.75} aria-hidden />
      </InputGroupAddon>
      <InputGroupInput
        type="search"
        className="focus-visible:shadow-none! [&::-webkit-search-cancel-button]:hidden"
        {...props}
        value={value}
        onChange={(event) => onValueChange(event.target.value)}
      />
      <button
        type="button"
        aria-label={m.search_clear()}
        disabled={!value || props.disabled}
        aria-hidden={!value}
        className={cn(
          "focus-ring mr-0.5 grid size-7 shrink-0 place-items-center rounded-md text-muted-foreground transition-[opacity,scale] duration-(--ew-duration-fast) hover:bg-wash hover:text-foreground pointer-coarse:size-11 motion-reduce:transition-none",
          !value && "pointer-events-none opacity-0 motion-safe:scale-75",
        )}
        onClick={(event) => {
          event.currentTarget.parentElement?.querySelector("input")?.focus();
          onValueChange("");
        }}
      >
        <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} className="size-4" aria-hidden />
      </button>
    </InputGroup>
  );
}
