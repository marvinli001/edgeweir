import {
  type Site,
  STREAM_METHODS,
  type StreamPolicy,
  siteDomainKind,
  streamPolicies,
  streamRequest,
} from "@edgeweir/contract";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as React from "react";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import { DraftForm } from "@/components/draft-form";
import { FormSelect, OptionSelect } from "@/components/form-select";
import { Field, FieldError, FieldLabel } from "@/components/layout/form";
import { Panel, PanelContent, PanelHeader, PanelTitle } from "@/components/layout/panel";
import { Spinner } from "@/components/layout/spinner";
import { SafetyNote } from "@/components/safety-note";
import { m } from "@/lib/i18n";
import { errorMessage, orpc } from "@/lib/orpc";
import { NumberField, SwitchField } from "./fields";
import { nextDraftKey, SaveBar, useSaveSite } from "./save-site";

type Method = StreamPolicy["methods"][number];
type Preset = "sse" | "ai" | "duplex" | "custom";
function preset(host: string, kind: Preset): StreamPolicy {
  const custom = kind === "custom";
  const sse = kind === "sse";
  return {
    host,
    pathPrefix: sse ? "/events" : kind === "ai" ? "/v1/chat/completions" : "/",
    methods: [sse || custom ? "GET" : "POST"],
    requestBuffering: kind !== "duplex",
    responseBuffering: custom,
    bypassCache: true,
    idleTimeoutSeconds: sse ? 120 : 300,
  };
}

export function StreamPoliciesCard({ site }: { site: Site }) {
  const hosts = site.domains
    .filter((d) => siteDomainKind(d) === "exact")
    .map((value) => ({ value, label: value }));
  const methods = STREAM_METHODS.map((value) => ({ value, label: value }));
  const choices: { value: Preset; label: string }[] = [
    { value: "sse", label: m.stream_sse() },
    { value: "ai", label: m.stream_ai() },
    { value: "duplex", label: m.stream_duplex() },
    { value: "custom", label: m.preset_custom() },
  ];
  const [rows, setRows] = React.useState(() =>
    (site.streamPolicies ?? []).map((policy) => ({ key: nextDraftKey(), policy })),
  );
  const [sample, setSample] = React.useState({
    host: hosts[0]?.value ?? "",
    path: "/",
    method: "GET" as Method,
  });
  const { save, pending, error } = useSaveSite(site.id);
  const preview = useMutation(orpc.sites.previewStreamPolicies.mutationOptions());
  const features = useQuery(orpc.sites.features.queryOptions({ input: { id: site.id } }));
  const available = features.data?.streamPolicies?.available === true;
  const policies = rows.map((row) => row.policy);
  const dirty = JSON.stringify(policies) !== JSON.stringify(site.streamPolicies ?? []);
  const busy = pending || preview.isPending;
  const invalid =
    !streamPolicies.safeParse(policies).success ||
    (rows.length > 0 && !streamRequest.safeParse(sample).success);
  const result = preview.data;
  const matched = result?.matchedPolicy == null ? undefined : policies[result.matchedPolicy];
  const disabled =
    invalid ||
    !result ||
    !!result.conflicts.length ||
    (rows.length > 0 && (!available || !result.available));
  const change = (next: typeof rows) => {
    preview.reset();
    setRows(next);
  };
  return (
    <Panel
      data-testid="stream-policies"
      className="animate-enter"
      style={{ animationDelay: "100ms" }}
    >
      <DraftForm
        dirty={dirty}
        pending={busy}
        disabled={disabled}
        error={error}
        className="flex flex-col gap-(--panel-pad)"
        onSubmit={() =>
          result
            ? save({ streamPolicies: policies, streamPreviewHash: result.previewHash })
            : undefined
        }
      >
        <PanelHeader>
          <PanelTitle>{m.stream_title()}</PanelTitle>
        </PanelHeader>
        <PanelContent className="flex flex-col gap-4">
          {features.error ? (
            <FieldError>{errorMessage(features.error)}</FieldError>
          ) : !hosts.length ? (
            <SafetyNote>{m.stream_no_host()}</SafetyNote>
          ) : features.data && !available ? (
            <SafetyNote>{m.stream_unavailable()}</SafetyNote>
          ) : null}
          <fieldset disabled={busy} className="flex min-w-0 flex-col gap-4">
            {rows.map(({ key, policy: p }, i) => {
              const id = `stream-${key}`;
              const update = (patch: Partial<StreamPolicy>) => {
                const policy = { ...p, ...patch };
                if (!policy.requestBuffering || !policy.responseBuffering)
                  policy.bypassCache = true;
                change(rows.map((row) => (row.key === key ? { key, policy } : row)));
              };
              const path = p.path ?? p.pathPrefix ?? "";
              return (
                <fieldset key={key} className="flex min-w-0 flex-col gap-3 border-t pt-3">
                  <legend className="text-sm font-medium">
                    {m.stream_policy({ index: i + 1 })}
                  </legend>
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <FormSelect
                      id={`${id}-host`}
                      label={m.site_pool_health_host()}
                      value={p.host}
                      options={hosts}
                      onChange={(host) => update({ host })}
                    />
                    <FormSelect
                      id={`${id}-match`}
                      label={m.stream_match()}
                      value={p.path !== undefined ? "path" : "pathPrefix"}
                      options={[
                        { value: "path", label: m.stream_exact() },
                        { value: "pathPrefix", label: m.stream_prefix() },
                      ]}
                      onChange={(kind) =>
                        update(
                          kind === "path"
                            ? { path, pathPrefix: undefined }
                            : { pathPrefix: path, path: undefined },
                        )
                      }
                    />
                    <Field>
                      <FieldLabel htmlFor={`${id}-path`}>{m.site_pool_health_path()}</FieldLabel>
                      <Input
                        id={`${id}-path`}
                        required
                        value={path}
                        onChange={(e) =>
                          update(
                            p.path !== undefined
                              ? { path: e.target.value }
                              : { pathPrefix: e.target.value },
                          )
                        }
                      />
                    </Field>
                    <NumberField
                      id={`${id}-seconds`}
                      label={m.stream_timeout()}
                      min={15}
                      max={3600}
                      required
                      value={String(p.idleTimeoutSeconds || "")}
                      onChange={(v) => update({ idleTimeoutSeconds: Number(v) })}
                    />
                  </div>
                  <fieldset
                    aria-label={m.site_pool_health_method()}
                    className="flex flex-wrap gap-2"
                  >
                    {STREAM_METHODS.map((method) => (
                      <Button
                        key={method}
                        type="button"
                        size="sm"
                        variant="secondary"
                        aria-pressed={p.methods.includes(method)}
                        className="aria-pressed:border-primary aria-pressed:bg-tint-primary"
                        onClick={() =>
                          update({
                            methods: p.methods.includes(method)
                              ? p.methods.filter((x) => x !== method)
                              : [...p.methods, method],
                          })
                        }
                      >
                        {method}
                      </Button>
                    ))}
                  </fieldset>
                  <div className="flex flex-wrap items-center gap-3">
                    <SwitchField
                      id={`${id}-request`}
                      label={m.stream_request()}
                      checked={p.requestBuffering}
                      onCheckedChange={(requestBuffering) => update({ requestBuffering })}
                    />
                    <SwitchField
                      id={`${id}-response`}
                      label={m.stream_response()}
                      checked={p.responseBuffering}
                      onCheckedChange={(responseBuffering) => update({ responseBuffering })}
                    />
                    <SwitchField
                      id={`${id}-cache`}
                      label={m.stream_bypass()}
                      checked={p.bypassCache}
                      disabled={!p.requestBuffering || !p.responseBuffering}
                      onCheckedChange={(bypassCache) => update({ bypassCache })}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      aria-label={m.stream_remove({ index: i + 1 })}
                      onClick={() => change(rows.filter((r) => r.key !== key))}
                    >
                      {m.common_delete()}
                    </Button>
                  </div>
                  {result?.conflicts
                    .filter((c) => c.policy === i)
                    .map((c) => (
                      <FieldError key={c.field + c.source}>
                        {m.error_stream_policy_conflict({ ...c, policy: i + 1 })}
                      </FieldError>
                    ))}
                </fieldset>
              );
            })}
            <div className="flex flex-wrap items-center gap-3">
              <OptionSelect
                className="w-auto"
                label={m.stream_add()}
                placeholder={m.stream_add()}
                disabled={!available || !hosts.length || rows.length >= 32}
                value={null}
                options={choices}
                onChange={(kind) => {
                  const policy = preset(hosts[0]?.value ?? "", kind);
                  change([...rows, { key: nextDraftKey(), policy }]);
                  setSample({
                    host: policy.host,
                    method: policy.methods[0] ?? "GET",
                    path: policy.pathPrefix ?? "/",
                  });
                }}
              />
              {rows.length ? (
                <Button type="button" variant="ghost" onClick={() => change([])}>
                  {m.stream_disable()}
                </Button>
              ) : (
                <span className="text-sm text-muted-foreground">{m.site_rule_off()}</span>
              )}
            </div>
            {rows.length ? (
              <div className="grid gap-3 sm:grid-cols-3">
                <FormSelect
                  id="stream-test-host"
                  label={m.site_pool_health_host()}
                  value={sample.host}
                  options={hosts}
                  onChange={(host) => {
                    preview.reset();
                    setSample({ ...sample, host });
                  }}
                />
                <FormSelect
                  id="stream-test-method"
                  label={m.site_pool_health_method()}
                  value={sample.method}
                  options={methods}
                  onChange={(method) => {
                    preview.reset();
                    setSample({ ...sample, method });
                  }}
                />
                <Field>
                  <FieldLabel htmlFor="stream-test-path">{m.stream_test()}</FieldLabel>
                  <Input
                    id="stream-test-path"
                    value={sample.path}
                    onChange={(e) => {
                      preview.reset();
                      setSample({ ...sample, path: e.target.value });
                    }}
                  />
                </Field>
              </div>
            ) : null}
            {invalid ? <FieldError>{m.stream_invalid()}</FieldError> : null}
            {rows.length || dirty ? (
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={invalid || busy}
                  onClick={() =>
                    preview.mutate({
                      id: site.id,
                      streamPolicies: policies,
                      ...(rows.length ? { request: sample } : {}),
                    })
                  }
                >
                  {preview.isPending ? <Spinner /> : null}
                  {m.copy_preview()}
                </Button>
                {preview.error ? (
                  <FieldError>{errorMessage(preview.error)}</FieldError>
                ) : result && rows.length ? (
                  <span role="status" className="min-w-0 text-sm wrap-anywhere">
                    {matched && result.matchedPolicy !== null
                      ? [
                          m.stream_hit({ index: result.matchedPolicy + 1 }),
                          matched.path ? m.stream_exact() : m.stream_prefix(),
                          matched.path ?? matched.pathPrefix,
                          m.stream_decision({
                            request: matched.requestBuffering ? m.rules_on() : m.site_rule_off(),
                            response: matched.responseBuffering ? m.rules_on() : m.site_rule_off(),
                            cache: matched.bypassCache ? m.stream_bypass() : m.stream_cache_rules(),
                            seconds: matched.idleTimeoutSeconds,
                          }),
                        ].join(" · ")
                      : m.stream_miss()}
                  </span>
                ) : null}
              </div>
            ) : null}
          </fieldset>
        </PanelContent>
        {dirty ? <SaveBar testId="stream-save" /> : null}
      </DraftForm>
    </Panel>
  );
}
