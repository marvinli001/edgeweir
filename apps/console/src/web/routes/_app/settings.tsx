import {
  ACCESS_KEY_DEFAULT_REQUESTS_PER_MINUTE,
  ACCESS_KEY_MAX_REQUESTS_PER_MINUTE,
  type AccessKey,
} from "@edgeweir/contract";
import { Add01Icon, PencilEdit01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as React from "react";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CodeBlock } from "@/components/copy-button";
import { FormDialog } from "@/components/form-dialog";
import { FormSelect, OptionSelect } from "@/components/form-select";
import { CopyKey, KeyPolicySummary, useKeyPolicy } from "@/components/key-policy";
import { Field, FieldError, FieldGroup, FieldLabel } from "@/components/layout/form";
import { Panel, PanelContent, PanelHeader, PanelTitle } from "@/components/layout/panel";
import { Spinner } from "@/components/layout/spinner";
import { enterDelay, Page } from "@/components/page";
import { SafetyNote } from "@/components/safety-note";
import { NumberField } from "@/components/site/fields";
import { EmptyState, QueryView } from "@/components/states";
import { useTheme } from "@/components/theme-provider";
import { useDialogState } from "@/hooks/use-dialog-state";
import {
  formatDateTime,
  formatNumber,
  getLocale,
  localeLabels,
  locales,
  m,
  setLocale,
  timeAgo,
} from "@/lib/i18n";
import { errorMessage, orpc } from "@/lib/orpc";

export const Route = createFileRoute("/_app/settings")({
  component: SettingsPage,
});

function SettingsPage() {
  const { theme, setTheme } = useTheme();
  return (
    <Page title={m.settings_title()} width="narrow">
      <div className="flex flex-col gap-6">
        <Panel className="animate-enter">
          <PanelHeader>
            <PanelTitle>{m.settings_preferences()}</PanelTitle>
          </PanelHeader>
          <PanelContent>
            <FieldGroup className="sm:flex-row sm:gap-4">
              <Field className="sm:w-48">
                <FieldLabel>{m.user_menu_language()}</FieldLabel>
                <OptionSelect
                  value={getLocale()}
                  options={locales.map((l) => ({ label: localeLabels[l](), value: l }))}
                  onChange={setLocale}
                  className="w-full sm:w-48"
                  testId="settings-language"
                />
              </Field>
              <Field className="sm:w-48">
                <FieldLabel>{m.user_menu_theme()}</FieldLabel>
                <OptionSelect
                  value={theme}
                  options={[
                    { label: m.theme_light(), value: "light" },
                    { label: m.theme_dark(), value: "dark" },
                    { label: m.theme_system(), value: "system" },
                  ]}
                  onChange={setTheme}
                  className="w-full sm:w-48"
                />
              </Field>
            </FieldGroup>
          </PanelContent>
        </Panel>

        <ApiKeysCard />
      </div>
    </Page>
  );
}

/** The limit field's value: empty is no limit (null); undefined when it is not a valid limit. */
function requestsPerMinuteOf(text: string): number | null | undefined {
  if (text.trim() === "") return null;
  const value = Number(text);
  return Number.isInteger(value) && value >= 1 && value <= ACCESS_KEY_MAX_REQUESTS_PER_MINUTE
    ? value
    : undefined;
}

function RequestsPerMinuteField({
  id,
  value,
  onChange,
}: {
  id: string;
  value: string;
  onChange: (value: string) => void;
}) {
  return (
    <NumberField
      id={id}
      label={m.access_key_requests_per_minute()}
      value={value}
      onChange={onChange}
      min={1}
      max={ACCESS_KEY_MAX_REQUESTS_PER_MINUTE}
      step={1}
      placeholder={m.access_key_no_limit()}
      invalid={requestsPerMinuteOf(value) === undefined}
      testId={id}
    />
  );
}

function rateLabel(requestsPerMinute: number | null) {
  return requestsPerMinute === null
    ? m.access_key_unlimited_rate()
    : m.access_key_rate({ count: formatNumber(requestsPerMinute) });
}

function EditKeyDialog({
  accessKey,
  open,
  onOpenChange,
}: {
  accessKey: AccessKey;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const queryClient = useQueryClient();
  const policy = useKeyPolicy(accessKey.networkPolicy);
  const update = useMutation({
    ...orpc.accessKeys.update.mutationOptions(),
    onError: () => queryClient.invalidateQueries({ queryKey: orpc.accessKeys.key() }),
    meta: { invalidates: [orpc.accessKeys.key()], success: m.access_key_saved },
  });
  const [limit, setLimit] = React.useState(
    accessKey.requestsPerMinute === null ? "" : String(accessKey.requestsPerMinute),
  );
  const requestsPerMinute = requestsPerMinuteOf(limit);
  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title={m.access_key_edit()}
      submitLabel={m.common_save()}
      submitTestId="access-key-save"
      submitDisabled={requestsPerMinute === undefined || !policy.valid}
      onSubmit={async (data) => {
        if (requestsPerMinute === undefined || !policy.valid) return;
        const name = String(data.get("editKeyName") ?? "").trim();
        await update.mutateAsync({
          id: accessKey.id,
          name,
          requestsPerMinute,
          ...(JSON.stringify(policy.value) !== JSON.stringify(accessKey.networkPolicy)
            ? { networkPolicy: policy.value, policyRevision: accessKey.policyRevision }
            : {}),
        });
        onOpenChange(false);
      }}
    >
      <Field>
        <FieldLabel htmlFor="editKeyName">{m.settings_api_key_name()}</FieldLabel>
        <Input
          id="editKeyName"
          name="editKeyName"
          required
          maxLength={64}
          defaultValue={accessKey.name}
        />
      </Field>
      <RequestsPerMinuteField id="access-key-edit-limit" value={limit} onChange={setLimit} />
      {policy.field}
    </FormDialog>
  );
}

function ApiKeysCard() {
  const policy = useKeyPolicy();
  const [scope, setScope] = React.useState<"read" | "write">("write");
  const [limit, setLimit] = React.useState(String(ACCESS_KEY_DEFAULT_REQUESTS_PER_MINUTE));
  const requestsPerMinute = requestsPerMinuteOf(limit);
  const edit = useDialogState<AccessKey>();
  const keys = useQuery(orpc.accessKeys.list.queryOptions());
  const create = useMutation({
    ...orpc.accessKeys.create.mutationOptions(),
    meta: { invalidates: [orpc.accessKeys.key()] },
  });
  const revoke = useMutation({
    ...orpc.accessKeys.revoke.mutationOptions(),
    meta: { invalidates: [orpc.accessKeys.key()] },
  });

  return (
    <Panel className="animate-enter" style={{ animationDelay: "60ms" }}>
      <PanelHeader>
        <PanelTitle>{m.settings_api_keys()}</PanelTitle>
      </PanelHeader>
      <PanelContent className="flex flex-col gap-4">
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            if (requestsPerMinute === undefined || !policy.valid) return;
            const data = new FormData(event.currentTarget);
            create.mutate({
              name: String(data.get("keyName") ?? "").trim() || "default",
              scope,
              networkPolicy: policy.value,
              requestsPerMinute,
            });
          }}
        >
          <Field className="w-full sm:w-64">
            <FieldLabel htmlFor="keyName">{m.settings_api_key_name()}</FieldLabel>
            <Input id="keyName" name="keyName" maxLength={64} placeholder="terraform" />
          </Field>
          <div className="w-full sm:w-40">
            <FormSelect
              id="keyScope"
              label={m.access_key_scope()}
              value={scope}
              onChange={(value) => setScope(value as typeof scope)}
              options={[
                { value: "read", label: m.access_key_read() },
                { value: "write", label: m.access_key_write() },
              ]}
            />
          </div>
          <div className="w-full sm:w-40">
            <RequestsPerMinuteField id="access-key-limit" value={limit} onChange={setLimit} />
          </div>
          {policy.field}
          <Button
            type="submit"
            disabled={create.isPending || requestsPerMinute === undefined || !policy.valid}
            data-testid="access-key-create"
          >
            {create.isPending ? <Spinner /> : <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />}
            {m.settings_api_key_create()}
          </Button>
        </form>
        {create.isError ? (
          <FieldError>{errorMessage(create.error, m.common_unknown_error())}</FieldError>
        ) : null}
        {create.data?.key ? (
          <Field className="animate-enter">
            <CodeBlock value={create.data.key} testId="new-api-key" />
            <SafetyNote>{m.settings_api_key_created()}</SafetyNote>
          </Field>
        ) : null}
        <QueryView
          query={keys}
          loadingClassName="min-h-24"
          empty={<EmptyState compact title={m.settings_api_keys_empty()} />}
        >
          {(list) => (
            <ul
              className="divide-y divide-edge rounded-lg text-sm faint-well"
              data-testid="access-keys"
            >
              {list.map((k, index) => (
                <li
                  key={k.id}
                  className="flex min-h-12 flex-wrap items-center gap-2 px-3 py-2 animate-enter"
                  style={enterDelay(index)}
                >
                  <div className="flex min-w-0 flex-1 basis-full flex-col gap-0.5 break-all sm:basis-0">
                    <span className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
                      <span className="font-medium">{k.name ?? "—"}</span>
                      <code className="font-mono text-xs text-muted-foreground">{k.prefix}…</code>
                      <Badge size="sm" tone="neutral">
                        {k.scope === "read" ? m.access_key_read() : m.access_key_write()}
                      </Badge>
                      {!k.enabled ? (
                        <Badge size="sm" tone="neutral">
                          {m.access_key_revoked()}
                        </Badge>
                      ) : null}
                    </span>
                    <span className="flex flex-wrap gap-x-3 text-xs text-muted-foreground tabular-nums">
                      <span data-testid="access-key-rate">{rateLabel(k.requestsPerMinute)}</span>
                      <span>
                        {m.access_key_last_used({
                          time: k.lastUsedAt ? timeAgo(k.lastUsedAt) : m.common_never(),
                        })}
                      </span>
                      <span title={formatDateTime(new Date(k.createdAt).toISOString())}>
                        {m.sites_created({ ago: timeAgo(new Date(k.createdAt).toISOString()) })}
                      </span>
                    </span>
                    <KeyPolicySummary item={k} />
                  </div>
                  {k.enabled ? (
                    <CopyKey
                      item={k}
                      onCopy={() =>
                        create.mutateAsync({
                          name: k.name,
                          scope: k.scope,
                          requestsPerMinute: k.requestsPerMinute,
                          inheritFromKeyId: k.id,
                        })
                      }
                    />
                  ) : null}
                  {k.enabled ? (
                    <Button
                      className="icon-button"
                      size="sm"
                      variant="ghost"
                      aria-label={m.access_key_edit()}
                      onClick={() => edit.show(k)}
                      data-testid="access-key-edit"
                    >
                      <HugeiconsIcon icon={PencilEdit01Icon} strokeWidth={2} />
                    </Button>
                  ) : null}
                  {k.enabled ? (
                    <ConfirmDialog
                      title={m.access_key_revoke()}
                      trigger={
                        <Button size="sm" variant="secondary" disabled={revoke.isPending}>
                          {m.access_key_revoke()}
                        </Button>
                      }
                      onConfirm={() => revoke.mutateAsync({ id: k.id })}
                    />
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </QueryView>
        {edit.value ? (
          <EditKeyDialog
            key={`edit-${edit.key}`}
            accessKey={edit.value}
            open={edit.open}
            onOpenChange={edit.onOpenChange}
          />
        ) : null}
      </PanelContent>
    </Panel>
  );
}
