import type * as React from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/arc/select/select";
import { Field, FieldLabel } from "@/components/layout/form";

export interface Option<T extends string = string> {
  value: T;
  label: string;
  icon?: React.ReactNode;
}

function optionLabel(option: Option) {
  return option.icon ? (
    <span className="flex min-w-0 items-center gap-2">
      {option.icon}
      <span className="truncate">{option.label}</span>
    </span>
  ) : (
    option.label
  );
}

/**
 * A select over `{ value, label }` options. The trigger shows the chosen option's label (the value
 * itself when no option has it), or `placeholder` while `value` is null (a picker that adds what
 * is picked keeps it null). `label` names the trigger when no FieldLabel does; `empty` fills the
 * popup when there are no options.
 */
export function OptionSelect<T extends string>({
  value,
  options,
  onChange,
  placeholder,
  label,
  id,
  className = "w-full",
  popupClassName,
  size,
  disabled,
  testId,
  empty,
}: {
  value: T | null;
  options: readonly Option<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  label?: string;
  id?: string;
  className?: string;
  popupClassName?: string;
  size?: "sm" | "default";
  disabled?: boolean;
  testId?: string;
  empty?: React.ReactNode;
}) {
  const selected = options.find((option) => option.value === value);
  return (
    <Select
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next as T);
      }}
      items={options}
      disabled={disabled}
    >
      <SelectTrigger
        id={id}
        size={size}
        className={className}
        aria-label={label}
        data-testid={testId}
      >
        <SelectValue placeholder={placeholder}>
          {selected ? optionLabel(selected) : (value ?? undefined)}
        </SelectValue>
      </SelectTrigger>
      <SelectContent className={popupClassName}>
        {options.length === 0
          ? empty
          : options.map((option) => (
              <SelectItem key={option.value} value={option.value}>
                {optionLabel(option)}
              </SelectItem>
            ))}
      </SelectContent>
    </Select>
  );
}

/** An OptionSelect under its FieldLabel; `placeholder` shows while `value` is null. */
export function FormSelect<T extends string>({
  id,
  label,
  value,
  options,
  onChange,
  placeholder,
  popupClassName,
  disabled,
  testId,
}: {
  id: string;
  label: string;
  value: T | null;
  options: readonly Option<T>[];
  onChange: (value: T) => void;
  placeholder?: string;
  popupClassName?: string;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <OptionSelect
        id={id}
        value={value}
        options={options}
        onChange={onChange}
        placeholder={placeholder}
        popupClassName={popupClassName}
        disabled={disabled}
        testId={testId}
      />
    </Field>
  );
}

const ALL = "__all__";

/** A list filter: every value (`undefined`), or one of the options. */
export function FilterSelect({
  value,
  onChange,
  allLabel,
  options,
  label,
  testId,
  className = "w-full sm:w-48",
}: {
  value: string | undefined;
  onChange: (value: string | undefined) => void;
  allLabel: string;
  options: readonly Option[];
  label: string;
  testId: string;
  className?: string;
}) {
  return (
    <OptionSelect
      value={value ?? ALL}
      onChange={(next) => onChange(next === ALL ? undefined : next)}
      options={[{ label: allLabel, value: ALL }, ...options]}
      label={label}
      testId={testId}
      className={className}
    />
  );
}
