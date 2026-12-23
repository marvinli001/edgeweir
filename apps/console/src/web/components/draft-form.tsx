import * as React from "react";
import { useUnsavedChanges } from "@/hooks/use-unsaved-changes";

type DraftState = {
  dirty: boolean;
  pending: boolean;
  error: string | null;
  disabled?: boolean;
};

export const DraftStateContext = React.createContext<DraftState | null>(null);

/** The leave dialog submits the same form, including native validation and capture handlers. */
export function DraftForm({
  dirty,
  pending,
  error,
  disabled,
  onSubmit,
  formRef,
  ...props
}: Omit<React.ComponentProps<"form">, "onSubmit" | "ref"> &
  DraftState & {
    formRef?: React.RefObject<HTMLFormElement | null>;
    onSubmit: (event: React.FormEvent<HTMLFormElement>) => Promise<unknown> | undefined;
  }) {
  const local = React.useRef<HTMLFormElement>(null);
  const ref = formRef ?? local;
  const submission = React.useRef<Promise<unknown> | undefined>(undefined);
  useUnsavedChanges(dirty, {
    pending,
    error,
    save: async () => {
      if (disabled) return;
      submission.current = undefined;
      ref.current?.requestSubmit();
      await submission.current;
    },
  });
  return (
    <DraftStateContext.Provider value={{ dirty, pending, error, disabled }}>
      <form
        {...props}
        ref={ref}
        onSubmit={(event) => {
          event.preventDefault();
          if (!pending && !disabled) submission.current = onSubmit(event);
        }}
      />
    </DraftStateContext.Provider>
  );
}
