import {
  type FeatureAvailability,
  type Site,
  type SiteMaintenance,
  siteMaintenanceInput,
} from "@edgeweir/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { Switch } from "@/components/arc/switch/switch";
import { ControlledConfirmDialog } from "@/components/confirm-dialog";
import { DraftForm } from "@/components/draft-form";
import { TemplateField, templateTooLarge } from "@/components/error-page-template";
import { Field, FieldLabel } from "@/components/layout/form";
import { Panel, PanelContent, PanelHeader, PanelTitle } from "@/components/layout/panel";
import { SafetyNote } from "@/components/safety-note";
import { ListInput, NumberField, SwitchField } from "@/components/site/fields";
import { SaveBar } from "@/components/site/save-site";
import { combineQueries, QueryView } from "@/components/states";
import { useSettingsForm } from "@/hooks/use-settings-form";
import { localizeError } from "@/lib/errors";
import { m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";

/**
 * Maintenance mode: 503 with the page (empty: the nodes' built-in one) for everyone but
 * the allowed addresses and paths. The settings are kept while it is off.
 */
export function MaintenanceCard({ siteId }: { siteId: string }) {
  const maintenance = useQuery(orpc.maintenance.get.queryOptions({ input: { id: siteId } }));
  const features = useQuery(orpc.sites.features.queryOptions({ input: { id: siteId } }));
  return (
    <Panel className="animate-enter" data-testid="maintenance-card">
      <PanelHeader>
        <PanelTitle>{m.site_maintenance_title()}</PanelTitle>
      </PanelHeader>
      <QueryView query={combineQueries(maintenance, features)} frame={PanelContent}>
        {([saved, available]) => (
          <MaintenanceForm
            key={saved.updatedAt ?? "default"}
            siteId={siteId}
            initial={saved}
            availability={available.siteContent}
          />
        )}
      </QueryView>
    </Panel>
  );
}

function MaintenanceForm({
  siteId,
  initial,
  availability,
}: {
  siteId: string;
  initial: SiteMaintenance;
  availability: FeatureAvailability;
}) {
  const queryClient = useQueryClient();
  const { draft, set, dirty, error, pending, submit } = useSettingsForm({
    value: initial,
    toDraft: (saved) => ({
      enabled: saved.enabled,
      template: saved.template,
      retryAfter: saved.retryAfterSeconds ? String(saved.retryAfterSeconds) : "",
      allowedCidrs: saved.allowedCidrs,
      allowedPathPrefixes: saved.allowedPathPrefixes,
    }),
    toInput: (draft, saved) => ({
      id: siteId,
      enabled: draft.enabled,
      template: draft.template,
      retryAfterSeconds: draft.retryAfter.trim() ? Number(draft.retryAfter) : 0,
      allowedCidrs: draft.allowedCidrs,
      allowedPathPrefixes: draft.allowedPathPrefixes,
      ...(saved.updatedAt ? { expectedUpdatedAt: saved.updatedAt } : {}),
    }),
    check: (input) => {
      const parsed = siteMaintenanceInput.safeParse(input);
      return parsed.success ? null : localizeError(parsed.error);
    },
    mutation: orpc.maintenance.update.mutationOptions(),
    onSaved: (result) =>
      queryClient.setQueryData(orpc.maintenance.get.queryKey({ input: { id: siteId } }), result),
  });
  // Turning it on waits for the cluster's nodes; turning it off never does.
  const blocked = !availability.available && !initial.enabled;
  return (
    <DraftForm
      dirty={dirty}
      pending={pending}
      error={error}
      disabled={templateTooLarge(draft.template)}
      className="flex flex-col gap-(--panel-pad)"
      onSubmit={submit}
    >
      <PanelContent className="flex flex-col gap-5">
        {blocked ? (
          <SafetyNote className="animate-in fade-in" data-testid="maintenance-unavailable">
            {m.feature_unavailable_nodes()}
          </SafetyNote>
        ) : null}
        <SwitchField
          id="maintenance-enabled"
          label={m.site_maintenance_enabled()}
          checked={draft.enabled}
          disabled={blocked}
          onCheckedChange={(enabled) => set({ enabled })}
          className="self-start"
          testId="maintenance-enabled"
        />
        <div className="grid gap-4 @xl/panel:grid-cols-[10rem_1fr_1fr]">
          <NumberField
            id="maintenance-retry-after"
            label={m.site_maintenance_retry_after()}
            value={draft.retryAfter}
            min={0}
            max={86_400}
            step={1}
            placeholder="0"
            disabled={blocked}
            onChange={(retryAfter) => set({ retryAfter })}
            testId="maintenance-retry-after"
          />
          <Field data-disabled={blocked || undefined}>
            <FieldLabel htmlFor="maintenance-cidrs">{m.site_maintenance_allow_cidrs()}</FieldLabel>
            <ListInput
              id="maintenance-cidrs"
              value={draft.allowedCidrs}
              placeholder="203.0.113.0/24"
              disabled={blocked}
              onChange={(allowedCidrs) => set({ allowedCidrs })}
              testId="maintenance-cidrs"
            />
          </Field>
          <Field data-disabled={blocked || undefined}>
            <FieldLabel htmlFor="maintenance-paths">{m.site_maintenance_allow_paths()}</FieldLabel>
            <ListInput
              id="maintenance-paths"
              value={draft.allowedPathPrefixes}
              placeholder="/health"
              disabled={blocked}
              onChange={(allowedPathPrefixes) => set({ allowedPathPrefixes })}
              testId="maintenance-paths"
            />
          </Field>
        </div>
        <TemplateField
          id="maintenance-page"
          status={503}
          name={m.site_maintenance_page()}
          value={draft.template}
          disabled={blocked}
          onChange={(template) => set({ template })}
          testId="maintenance-page"
        />
      </PanelContent>
      <SaveBar testId="maintenance-save" />
    </DraftForm>
  );
}

export function MaintenanceQuick({ site }: { site: Site }) {
  const input = { id: site.id };
  const maintenance = useQuery(orpc.maintenance.get.queryOptions({ input }));
  const features = useQuery(orpc.sites.features.queryOptions({ input }));
  const [confirm, setConfirm] = React.useState<SiteMaintenance | null>(null);
  const update = useMutation({
    ...orpc.maintenance.update.mutationOptions(),
    meta: {
      invalidates: [orpc.maintenance.key(), orpc.usageGuard.key(), orpc.sites.key()],
      success: m.common_saved,
    },
  });
  return (
    <QueryView query={combineQueries(maintenance, features)}>
      {([saved, available]) => {
        const blocked = !saved.enabled && !available.siteContent.available;
        return (
          <>
            <div className="flex min-h-9 items-center justify-between gap-3 text-dense pointer-coarse:min-h-11">
              <span>{m.site_maintenance_title()}</span>
              <Switch
                checked={saved.enabled}
                disabled={blocked || update.isPending}
                aria-label={m.site_maintenance_title()}
                data-testid="site-quick-maintenance"
                onCheckedChange={() => setConfirm(saved)}
              />
            </div>
            {blocked ? <SafetyNote>{m.feature_unavailable_nodes()}</SafetyNote> : null}
            <ControlledConfirmDialog
              open={!!confirm}
              onOpenChange={(open) => {
                if (!open) setConfirm(null);
              }}
              title={
                confirm?.enabled
                  ? m.site_maintenance_off({ name: site.name })
                  : m.site_maintenance_on({ name: site.name })
              }
              note={confirm?.enabled ? undefined : m.site_maintenance_impact()}
              destructive={!confirm?.enabled}
              onConfirm={async () => {
                if (!confirm) return;
                const { siteId, updatedAt, ...settings } = confirm;
                await update.mutateAsync({
                  id: siteId,
                  ...settings,
                  enabled: !settings.enabled,
                  expectedUpdatedAt: updatedAt ?? undefined,
                });
              }}
            />
          </>
        );
      }}
    </QueryView>
  );
}
