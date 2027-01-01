import {
  type ServiceAccount,
  type ServiceAccountKey,
  type ServiceAccountScope,
  serviceAccountScope,
} from "@edgeweir/contract";
import { Add01Icon, Key01Icon, PencilEdit01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { Checkbox } from "@/components/arc/checkbox/checkbox";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/arc/dialog/dialog";
import { DropdownMenuItem } from "@/components/arc/dropdown-menu/dropdown-menu";
import { Input } from "@/components/arc/input/input";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CodeBlock } from "@/components/copy-button";
import { type Columns, DataTable } from "@/components/data-table";
import { FormDialog } from "@/components/form-dialog";
import { CopyKey, KeyPolicySummary, useKeyPolicy } from "@/components/key-policy";
import { Field, FieldLabel, FieldLegend, FieldSet } from "@/components/layout/form";
import { Spinner } from "@/components/layout/spinner";
import { enterDelay } from "@/components/page";
import { ItemMenu } from "@/components/row-menu";
import { SafetyNote } from "@/components/safety-note";
import { SwitchField } from "@/components/site/fields";
import { EmptyState, QueryView } from "@/components/states";
import { StatusDot } from "@/components/status-dot";
import { TimeAgo } from "@/components/time-ago";
import { type DialogProps, useDialogState } from "@/hooks/use-dialog-state";
import { useOpenKey } from "@/hooks/use-open-key";
import { m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";
import { rowLink, rowLinkButton } from "@/lib/row-link";
import { cn } from "@/lib/utils";

const SCOPES = serviceAccountScope.options;

function AccountDialog({
  account,
  open,
  onOpenChange,
}: {
  account?: ServiceAccount;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const meta = { invalidates: [orpc.serviceAccounts.key()], success: m.service_accounts_saved };
  const create = useMutation({ ...orpc.serviceAccounts.create.mutationOptions(), meta });
  const update = useMutation({ ...orpc.serviceAccounts.update.mutationOptions(), meta });
  const [scopes, setScopes] = React.useState<ServiceAccountScope[]>(account?.scopes ?? []);
  const [enabled, setEnabled] = React.useState(account?.enabled ?? true);
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={account ? m.service_accounts_edit() : m.service_accounts_create()}
      submitLabel={account ? m.common_save() : m.common_create()}
      submitTestId="service-account-submit"
      onSubmit={async (data) => {
        const name = String(data.get("accountName") ?? "").trim();
        if (account) await update.mutateAsync({ id: account.id, name, scopes, enabled });
        else await create.mutateAsync({ name, scopes, enabled });
        onOpenChange(false);
      }}
    >
      <Field>
        <FieldLabel htmlFor="accountName">{m.service_accounts_name()}</FieldLabel>
        <Input
          id="accountName"
          name="accountName"
          required
          maxLength={64}
          defaultValue={account?.name}
          placeholder="billing"
          data-testid="service-account-name"
        />
      </Field>
      <FieldSet>
        <FieldLegend variant="label">{m.service_accounts_scopes()}</FieldLegend>
        <div className="grid gap-2.5 rounded-lg p-3 sm:grid-cols-2 faint-well">
          {SCOPES.map((scope) => (
            // biome-ignore lint/a11y/noLabelWithoutControl: the Base UI checkbox inside is the control
            <label
              key={scope}
              className="flex items-center gap-2 font-mono text-xs"
              data-testid="service-account-scope"
            >
              <Checkbox
                checked={scopes.includes(scope)}
                onCheckedChange={(checked) =>
                  setScopes(checked ? [...scopes, scope] : scopes.filter((s) => s !== scope))
                }
              />
              {scope}
            </label>
          ))}
        </div>
      </FieldSet>
      <SwitchField
        id="accountEnabled"
        label={m.service_accounts_enabled()}
        checked={enabled}
        onCheckedChange={setEnabled}
        className="self-start"
      />
    </FormDialog>
  );
}

function EditKeyPolicy({
  accountId,
  item,
  open,
  onOpenChange,
}: { accountId: string; item: ServiceAccountKey } & DialogProps) {
  const queryClient = useQueryClient();
  const policy = useKeyPolicy(item.networkPolicy);
  const update = useMutation({
    ...orpc.serviceAccounts.updateKey.mutationOptions(),
    onError: () => queryClient.invalidateQueries({ queryKey: orpc.serviceAccounts.key() }),
    meta: { invalidates: [orpc.serviceAccounts.key()], success: m.access_key_saved },
  });
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={m.access_key_edit()}
      submitLabel={m.common_save()}
      submitTestId="service-key-save"
      submitDisabled={!policy.valid}
      onSubmit={async () => {
        if (!policy.valid || !policy.value) return;
        await update.mutateAsync({
          id: accountId,
          keyId: item.id,
          networkPolicy: policy.value,
          policyRevision: item.policyRevision,
        });
        onOpenChange(false);
      }}
    >
      <code>{item.prefix}…</code>
      {policy.field}
    </FormDialog>
  );
}

function KeysDialog({ account, open, onOpenChange }: { account: ServiceAccount } & DialogProps) {
  const create = useMutation({
    ...orpc.serviceAccounts.createKey.mutationOptions(),
    meta: {
      invalidates: [orpc.serviceAccounts.key()],
      success: m.service_accounts_key_created,
      toastError: true,
    },
  });
  const revoke = useMutation({
    ...orpc.serviceAccounts.revokeKey.mutationOptions(),
    meta: { invalidates: [orpc.serviceAccounts.key()] },
  });
  const policy = useKeyPolicy();
  const edit = useDialogState<ServiceAccountKey>();
  const [name, setName] = React.useState("");
  // Closing forgets the new key's secret: it is shown once.
  const setOpen = (next: boolean) => {
    if (!next) create.reset();
    onOpenChange(next);
  };
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {m.service_accounts_keys()} · {account.name}
          </DialogTitle>
        </DialogHeader>
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={async (event) => {
            event.preventDefault();
            if (!policy.valid) return;
            create.mutate(
              { id: account.id, name: name.trim(), networkPolicy: policy.value },
              { onSuccess: () => setName("") },
            );
          }}
        >
          <Field className="w-full sm:w-56">
            <FieldLabel htmlFor="keyName">{m.service_accounts_key_name()}</FieldLabel>
            <Input
              id="keyName"
              value={name}
              maxLength={64}
              onChange={(event) => setName(event.target.value)}
              placeholder="primary"
            />
          </Field>
          {policy.field}
          <Button
            type="submit"
            disabled={create.isPending || !policy.valid}
            data-testid="service-account-key-create"
          >
            {create.isPending ? <Spinner /> : <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />}
            {m.service_accounts_key_create()}
          </Button>
        </form>
        {create.data?.secret ? (
          <Field className="animate-enter">
            <CodeBlock value={create.data.secret} testId="service-account-secret" />
            <SafetyNote>{m.service_accounts_key_shown_once()}</SafetyNote>
          </Field>
        ) : null}
        {account.keys.length === 0 ? (
          <EmptyState compact icon={Key01Icon} title={m.service_accounts_no_keys()} />
        ) : (
          <ul
            className="divide-y divide-edge rounded-lg text-sm faint-well"
            data-testid="service-account-keys"
          >
            {account.keys.map((k, index) => (
              <li
                key={k.id}
                className="flex min-h-12 flex-wrap items-center gap-2 px-3 py-2 animate-enter"
                style={enterDelay(index)}
              >
                <div className="flex min-w-0 flex-1 basis-full flex-col gap-0.5 break-all sm:basis-0">
                  <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                    <span className="font-medium">{k.name || "—"}</span>
                    <code className="font-mono text-xs text-muted-foreground">{k.prefix}…</code>
                    {k.revokedAt ? (
                      <Badge size="sm" tone="neutral">
                        {m.service_accounts_key_revoked()}
                      </Badge>
                    ) : null}
                  </span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {m.service_accounts_key_last_used()}{" "}
                    {k.lastUsedAt ? (
                      <TimeAgo at={k.lastUsedAt} />
                    ) : (
                      m.service_accounts_key_never_used()
                    )}
                  </span>
                  <KeyPolicySummary item={k} />
                </div>
                {!k.revokedAt ? (
                  <>
                    <CopyKey
                      item={k}
                      onCopy={() =>
                        create.mutateAsync({ id: account.id, name: k.name, inheritFromKeyId: k.id })
                      }
                    />
                    <Button
                      size="sm"
                      variant="ghost"
                      className="icon-button"
                      aria-label={m.access_key_edit()}
                      onClick={() => edit.show(k)}
                      data-testid="service-key-edit"
                    >
                      <HugeiconsIcon icon={PencilEdit01Icon} strokeWidth={2} />
                    </Button>
                  </>
                ) : null}
                {k.revokedAt ? null : (
                  <ConfirmDialog
                    trigger={
                      <Button
                        size="sm"
                        variant="secondary"
                        className="shrink-0"
                        data-testid="service-account-key-revoke"
                      >
                        {m.service_accounts_key_revoke()}
                      </Button>
                    }
                    destructive
                    title={m.service_accounts_key_revoke_confirm({ prefix: k.prefix })}
                    confirmLabel={m.service_accounts_key_revoke()}
                    onConfirm={async () => {
                      await revoke.mutateAsync({ id: account.id, keyId: k.id });
                    }}
                  />
                )}
              </li>
            ))}
          </ul>
        )}
        {edit.value ? (
          <EditKeyPolicy
            key={edit.key}
            item={edit.value}
            accountId={account.id}
            open={edit.open}
            onOpenChange={edit.onOpenChange}
          />
        ) : null}
        <DialogFooter>
          <Button variant="secondary" onClick={() => setOpen(false)}>
            {m.common_close()}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Delete with confirmation. A component of its own: column templates are plain
 * functions (DataTable) and hold no hooks.
 */
/** The row's menu: edit, delete with confirmation. */
function AccountMenu({ account, onEdit }: { account: ServiceAccount; onEdit: () => void }) {
  const remove = useMutation({
    ...orpc.serviceAccounts.delete.mutationOptions(),
    meta: { invalidates: [orpc.serviceAccounts.key()], success: m.service_accounts_deleted },
  });
  return (
    <ItemMenu
      testId="service-account-actions"
      remove={{
        title: m.service_accounts_delete_confirm({ name: account.name }),
        note: m.service_accounts_delete_note(),
        onConfirm: () => remove.mutateAsync({ id: account.id }),
      }}
    >
      <DropdownMenuItem onClick={onEdit}>{m.service_accounts_edit()}</DropdownMenuItem>
    </ItemMenu>
  );
}

/**
 * Service accounts and their API keys for /api/v1 (a tab of the system
 * settings). `createOpen` is the page's "new service account" dialog.
 */
export function ServiceAccountsPanel({
  createOpen,
  onCreateOpenChange: setCreateOpen,
}: {
  createOpen: boolean;
  onCreateOpenChange: (open: boolean) => void;
}) {
  const accounts = useQuery(orpc.serviceAccounts.list.queryOptions());
  const createKey = useOpenKey(createOpen);
  const edit = useDialogState<ServiceAccount>();
  // The account whose keys are open, from the list so they stay current.
  const keys = useDialogState<string>();
  const keysAccount = accounts.data?.find((a) => a.id === keys.value);
  const columns = React.useMemo<Columns<ServiceAccount>>(
    () => [
      {
        id: "name",
        stack: "lead",
        header: () => m.service_accounts_name(),
        cell: ({ row }) => (
          // The row opens the account's keys.
          <button
            type="button"
            className={cn(rowLinkButton, "font-medium")}
            onClick={() => keys.show(row.original.id)}
            data-testid="service-account-keys-open"
            {...rowLink}
          >
            <span data-testid="service-account-row-name">{row.original.name}</span>
          </button>
        ),
      },
      {
        id: "status",
        stack: "aside",
        header: () => m.sites_col_status(),
        cell: ({ row }) =>
          row.original.enabled ? (
            <StatusDot tone="good">{m.service_accounts_active()}</StatusDot>
          ) : (
            <StatusDot tone="idle">{m.service_accounts_disabled()}</StatusDot>
          ),
      },
      {
        id: "scopes",
        header: () => m.service_accounts_scopes(),
        cell: ({ row }) => (
          <div className="flex max-w-md flex-wrap gap-1">
            {row.original.scopes.map((scope) => (
              <Badge size="sm" key={scope} tone="neutral" className="font-mono">
                {scope}
              </Badge>
            ))}
          </div>
        ),
      },
      {
        id: "keys",
        header: () => m.service_accounts_keys(),
        cell: ({ row }) => (
          <span className="tabular-nums">
            {row.original.keys.filter((k) => !k.revokedAt).length}
          </span>
        ),
      },
      {
        id: "actions",
        header: () => <span className="sr-only">{m.common_actions()}</span>,
        cell: ({ row }) => (
          <div className="flex justify-end">
            <AccountMenu account={row.original} onEdit={() => edit.show(row.original)} />
          </div>
        ),
      },
    ],
    [keys.show, edit.show],
  );
  return (
    <>
      <QueryView
        query={accounts}
        empty={
          <EmptyState icon={Key01Icon} title={m.service_accounts_empty()}>
            <Button onClick={() => setCreateOpen(true)}>
              <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
              {m.service_accounts_create()}
            </Button>
          </EmptyState>
        }
      >
        {(list) => (
          <DataTable
            data={list}
            columns={columns}
            getRowId={(a) => a.id}
            testId="service-accounts-table"
            pinFirstColumn
          />
        )}
      </QueryView>
      <AccountDialog key={`create-${createKey}`} open={createOpen} onOpenChange={setCreateOpen} />
      {edit.value ? (
        <AccountDialog
          key={`edit-${edit.key}`}
          account={edit.value}
          open={edit.open}
          onOpenChange={edit.onOpenChange}
        />
      ) : null}
      {keysAccount ? (
        <KeysDialog
          key={`keys-${keys.key}`}
          account={keysAccount}
          open={keys.open}
          onOpenChange={keys.onOpenChange}
        />
      ) : null}
    </>
  );
}
