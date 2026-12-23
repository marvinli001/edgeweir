import { useBlocker } from "@tanstack/react-router";
import * as React from "react";
import { Button } from "@/components/arc/button/button";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/arc/dialog/dialog";
import { FieldError } from "@/components/layout/form";
import { Spinner } from "@/components/layout/spinner";
import { hasUnsavedChanges, saveDrafts, useDraftsPending } from "@/hooks/use-unsaved-changes";
import { m } from "@/lib/i18n";
import { errorMessage } from "@/lib/orpc";

const tabOf = (search: unknown) => (search as { tab?: unknown } | undefined)?.tab;

export function UnsavedChangesGuard() {
  const blocker = useBlocker({
    shouldBlockFn: ({ current, next }) =>
      hasUnsavedChanges() &&
      (current.pathname !== next.pathname || tabOf(current.search) !== tabOf(next.search)),
    enableBeforeUnload: hasUnsavedChanges,
    withResolver: true,
  });
  return (
    <UnsavedDialog
      open={blocker.status === "blocked"}
      cancel={() => blocker.reset?.()}
      proceed={() => blocker.proceed?.()}
    />
  );
}

export function UnsavedDialog({
  open,
  cancel,
  proceed,
}: {
  open: boolean;
  cancel: () => void;
  proceed: () => void;
}) {
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const pending = useDraftsPending() || saving;
  React.useEffect(() => {
    if (!open) setError(null);
  }, [open]);
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const failure = await saveDrafts();
      if (failure === null) proceed();
      else setError(failure || m.alert_check_fields());
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && !saving) cancel();
      }}
    >
      <DialogContent showCloseButton={!saving} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{m.unsaved_leave_title()}</DialogTitle>
        </DialogHeader>
        {error ? <FieldError data-testid="unsaved-error">{error}</FieldError> : null}
        <DialogFooter className="flex-wrap">
          <Button variant="secondary" disabled={saving} onClick={cancel}>
            {m.unsaved_keep()}
          </Button>
          <Button
            variant="secondary"
            disabled={pending}
            onClick={proceed}
            data-testid="confirm-action"
          >
            {m.unsaved_discard()}
          </Button>
          <Button disabled={pending} onClick={save} data-testid="unsaved-save">
            {saving ? <Spinner /> : null}
            {m.unsaved_save()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
