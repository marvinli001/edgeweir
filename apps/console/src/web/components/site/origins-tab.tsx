import type {
  ActiveHealthCheck,
  AnalyticsRange,
  FeatureAvailability,
  OriginHealth,
  OriginProtocol,
  OriginSettings,
  Site,
} from "@edgeweir/contract";
import { OBS_REGIONS, obsHost, S3_PRESETS } from "@edgeweir/contract";
import { MAX_HOST_HEADER_LENGTH } from "@edgeweir/rule-engine";
import { Add01Icon, Delete02Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as React from "react";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/arc/select/select";
import { DraftForm } from "@/components/draft-form";
import { FormSelect, OptionSelect } from "@/components/form-select";
import { Field, FieldError, FieldLabel } from "@/components/layout/form";
import { Panel, PanelContent, PanelHeader, PanelTitle } from "@/components/layout/panel";
import { SafetyNote } from "@/components/safety-note";
import { BodyLimitCard } from "@/components/site/content-cards";
import { NumberField, SettingsGroup, SwitchField } from "@/components/site/fields";
import { OriginHealthBadge, OriginHealthError } from "@/components/site/origin-health";
import { OriginQualityCard } from "@/components/site/origin-quality-card";
import { OriginTopologyCard } from "@/components/site/origin-topology-card";
import { nextDraftKey, SaveBar, serializeDrafts, useSaveSite } from "@/components/site/save-site";
import { fillOrigin, replacesField } from "@/lib/address-input";
import { m } from "@/lib/i18n";
import { invalidHostHeader } from "@/lib/lists";
import { errorMessage, orpc } from "@/lib/orpc";
import { cn } from "@/lib/utils";
import { StreamPoliciesCard } from "./stream-policies-card";

/** Origins tab: the origin pool and its behaviour, each saved on its own, and how the origins answer. */
export function OriginsTab({
  site,
  range,
  onRangeChange,
}: {
  site: Site;
  range: AnalyticsRange;
  onRangeChange: (range: AnalyticsRange) => void;
}) {
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <OriginTopologyCard site={site} />
      <OriginQualityCard siteId={site.id} range={range} onRangeChange={onRangeChange} />
      {/* Keyed by their own data, so saving one card keeps unsaved edits in the other. */}
      <OriginsCard key={JSON.stringify(site.origins)} site={site} />
      <PoolSettingsCard key={JSON.stringify(site.originSettings)} site={site} />
      <StreamPoliciesCard key={JSON.stringify(site.streamPolicies)} site={site} />
      <BodyLimitCard key={site.contentSettings.requestBodyLimit} site={site} />
    </div>
  );
}

type Scheme = "http" | "https";

interface OriginDraft {
  key: number;
  originId: string | null;
  address: string;
  port: string;
  scheme: Scheme;
  weight: string;
  backup: boolean;
  hostHeader: string;
  sni: string;
  /** Origin group; empty is the default group. */
  group: string;
  /** PROXY protocol version sent to the origin: "0" none, "1" or "2". */
  proxyProtocol: ProxyProtocol;
  obs: boolean;
  credentialVersion?: number | undefined;
  prefix: string;
  defaultObject: string;
  securityToken: string;
  s3: boolean;
  region: string;
  bucket: string;
  accessKeyId: string;
  /** Write-only; empty keeps the stored secret of the same access key. */
  secretAccessKey: string;
}

const newOrigin = (): OriginDraft => ({
  key: nextDraftKey(),
  originId: null,
  address: "",
  port: "80",
  scheme: "http",
  weight: "1",
  backup: false,
  hostHeader: "",
  sni: "",
  group: "",
  proxyProtocol: "0",
  obs: false,
  prefix: "",
  defaultObject: "",
  securityToken: "",
  s3: false,
  region: "",
  bucket: "",
  accessKeyId: "",
  secretAccessKey: "",
});

const defaultPort = (scheme: Scheme) => (scheme === "https" ? "443" : "80");

const CUSTOM_PRESET = "custom";
const presetLabel: Record<(typeof S3_PRESETS)[number]["id"], () => string> = {
  aws: m.s3_preset_aws,
  r2: m.s3_preset_r2,
  b2: m.s3_preset_b2,
  minio: m.s3_preset_minio,
  oss: m.s3_preset_oss,
  cos: m.s3_preset_cos,
  bos: m.s3_preset_bos,
  kodo: m.s3_preset_kodo,
};

/** A row with an origin in its fields: a URL's protocol and port go into theirs. */
const fillRow = (value: string, row: Pick<OriginDraft, "scheme" | "port">) =>
  fillOrigin(value, row, defaultPort);

const SCHEMES = [
  { label: "HTTP", value: "http" },
  { label: "HTTPS", value: "https" },
] as const;

type ProxyProtocol = "0" | "1" | "2";

const obsResults = {
  ok: m.obs_ok,
  denied: m.obs_denied,
  missing: m.obs_missing,
  region: m.obs_region,
  clock: m.obs_clock,
  expired: m.obs_expired,
  redirect: m.obs_redirect,
  unavailable: m.obs_unavailable,
};

function OriginsCard({ site }: { site: Site }) {
  const initial = React.useMemo(
    () =>
      site.origins.map<OriginDraft>((o) => ({
        key: nextDraftKey(),
        originId: o.id,
        address: o.address,
        port: String(o.port),
        scheme: o.scheme,
        weight: String(o.weight),
        backup: o.backup,
        hostHeader: o.hostHeader,
        sni: o.sni,
        group: o.group,
        proxyProtocol: String(o.proxyProtocolVersion) as ProxyProtocol,
        s3: o.s3 !== null,
        obs: !!o.obs,
        credentialVersion: o.obs?.credentialVersion,
        prefix: o.obs?.prefix ?? "",
        defaultObject: o.obs?.defaultObject ?? "",
        securityToken: "",
        region: o.obs?.region ?? o.s3?.region ?? "",
        bucket: o.obs?.bucket ?? o.s3?.bucket ?? "",
        accessKeyId: o.s3?.accessKeyId ?? "",
        secretAccessKey: "",
      })),
    [site.origins],
  );
  // Access keys whose secret the server already stores for this site.
  const storedKeys = React.useMemo(
    () => new Set(site.origins.flatMap((o) => (o.s3 ? [o.s3.accessKeyId] : []))),
    [site.origins],
  );
  const [rows, setRows] = React.useState(initial);
  const { save, error, pending } = useSaveSite(site.id);
  const features = useQuery(orpc.sites.features.queryOptions({ input: { id: site.id } }));
  const groupsAvailability = features.data?.rulesV2;
  // Groups other than the default wait until the nodes run rules-v2.
  const groupsLocked = groupsAvailability?.available === false;
  const proxyAvailability = features.data?.originProxyProtocol;
  // Requests without an origin rule go to the default group.
  const noDefaultGroup = !rows.some((r) => r.group.trim() === "");
  const badHost = rows.some((r) => invalidHostHeader(r.hostHeader));
  const savedHost = (originId: string | null) =>
    site.origins.find((o) => o.id === originId)?.hostHeader;
  const health = useQuery({
    ...orpc.sites.originHealth.queryOptions({ input: { id: site.id } }),
    refetchInterval: 10_000,
    meta: { background: true },
  });
  const healthOf = (originId: string | null) =>
    originId ? health.data?.find((h) => h.originId === originId) : undefined;
  type ObsSecret = Pick<OriginDraft, "accessKeyId" | "secretAccessKey" | "securityToken">;
  const [secrets, setSecrets] = React.useState<Record<number, ObsSecret>>({});
  const forget = (key: number) =>
    setSecrets((current) => {
      const next = { ...current };
      delete next[key];
      return next;
    });
  const dirty =
    serializeDrafts(rows) !== serializeDrafts(initial) ||
    Object.values(secrets).some((secret) => Object.values(secret).some(Boolean));
  const patch = (key: number, change: Partial<OriginDraft>) =>
    setRows(rows.map((r) => (r.key === key ? { ...r, ...change } : r)));

  return (
    <Panel data-testid="origins-card">
      <DraftForm
        dirty={dirty}
        pending={pending}
        error={error}
        disabled={noDefaultGroup || badHost}
        className="flex flex-col gap-(--panel-pad)"
        onSubmit={() => {
          // A URL typed without leaving the field fills the row now, visibly.
          const filled = rows.map((r) => ({ ...r, ...fillRow(r.address, r) }));
          setRows(filled);
          setSecrets({});
          const obsRemovals = site.origins
            .filter((o) => o.obs && !rows.some((r) => r.originId === o.id))
            .map((o) => ({ credentialsAction: "clear" as const, originId: o.id }));
          return save({
            ...(obsRemovals.length ? { obsRemovals } : {}),
            origins: filled
              .map((row) => ({ ...row, ...secrets[row.key] }))
              .map((r) => ({
                ...(r.obs
                  ? {
                      kind: "obs" as const,
                      obs: {
                        bucket: r.bucket,
                        region: r.region as (typeof OBS_REGIONS)[number],
                        prefix: r.prefix,
                        defaultObject: r.defaultObject,
                        ...(r.credentialVersion &&
                        r.originId &&
                        !r.accessKeyId &&
                        !r.secretAccessKey &&
                        !r.securityToken
                          ? {
                              credentialsAction: "keep" as const,
                              originId: r.originId,
                              credentialVersion: r.credentialVersion,
                            }
                          : {
                              credentialsAction: "replace" as const,
                              ...(r.credentialVersion && r.originId
                                ? { originId: r.originId, credentialVersion: r.credentialVersion }
                                : {}),
                              accessKeyId: r.accessKeyId,
                              secretAccessKey: r.secretAccessKey,
                              ...(r.securityToken ? { securityToken: r.securityToken } : {}),
                            }),
                      },
                    }
                  : r.credentialVersion && r.originId
                    ? { obs: { credentialsAction: "clear" as const, originId: r.originId } }
                    : {}),
                address: r.address,
                port: Number(r.port) || (r.scheme === "https" ? 443 : 80),
                scheme: r.scheme,
                weight: Number(r.weight) || 1,
                backup: r.backup,
                hostHeader: r.hostHeader.trim(),
                sni: r.sni.trim(),
                group: r.group.trim(),
                // S3 services do not read PROXY protocol.
                proxyProtocolVersion: r.s3 ? 0 : Number(r.proxyProtocol),
                s3: r.s3
                  ? {
                      region: r.region.trim(),
                      bucket: r.bucket.trim(),
                      accessKeyId: r.accessKeyId.trim(),
                      ...(r.secretAccessKey ? { secretAccessKey: r.secretAccessKey } : {}),
                    }
                  : null,
              })),
          });
        }}
      >
        <PanelHeader>
          <PanelTitle>{m.site_tab_origins()}</PanelTitle>
        </PanelHeader>
        <PanelContent className="flex flex-col gap-3">
          {site.origins.some((o) => o.obs && !rows.some((r) => r.originId === o.id && r.obs)) ? (
            <SafetyNote>{m.obs_clear()}</SafetyNote>
          ) : null}
          <Unavailable availability={groupsAvailability} testId="origins-groups-unavailable" />
          {rows.some((r) => !r.s3 && r.proxyProtocol === "0") ? (
            <Unavailable availability={proxyAvailability} testId="origins-proxy-unavailable" />
          ) : null}
          <div className="flex flex-col">
            {rows.map((row, index) => {
              const rowHealth = healthOf(row.originId);
              const fields = (
                <OriginRow
                  row={{ ...row, ...secrets[row.key] }}
                  replace={
                    !!row.credentialVersion &&
                    row.address !== site.origins.find((o) => o.id === row.originId)?.address
                  }
                  onSecret={(key, value) =>
                    setSecrets((prev) => ({
                      ...prev,
                      [row.key]: {
                        accessKeyId: "",
                        secretAccessKey: "",
                        securityToken: "",
                        ...prev[row.key],
                        [key]: value,
                      },
                    }))
                  }
                  siteId={site.id}
                  obsAvailable={features.data?.originObs?.available === true}
                  canCheck={
                    !dirty && !!site.origins.find((o) => o.id === row.originId)?.obs?.defaultObject
                  }
                  index={index}
                  health={rowHealth}
                  savedHostHeader={savedHost(row.originId)}
                  secretStored={storedKeys.has(row.accessKeyId.trim())}
                  removable={rows.length > 1}
                  groupLocked={groupsLocked && row.group === ""}
                  proxyLocked={lockedFor(proxyAvailability, row.proxyProtocol !== "0")}
                  onChange={(change) => {
                    if (change.obs !== undefined || change.s3 !== undefined) forget(row.key);
                    patch(row.key, change);
                  }}
                  onRemove={() => {
                    forget(row.key);
                    setRows(rows.filter((r) => r.key !== row.key));
                  }}
                />
              );
              // Flat rows split by hairlines; an origin some nodes cannot reach carries a still red
              // edge in the gutter beside its health badge (the health polls: nothing animates).
              const down = !!rowHealth && rowHealth.downNodes > 0;
              return (
                <div
                  key={row.key}
                  className={cn(
                    "relative border-t py-4 animate-enter first:border-t-0 first:pt-0",
                    down &&
                      "before:absolute before:inset-y-4 before:-left-3 before:w-0.5 before:rounded-full before:bg-destructive first:before:top-0",
                  )}
                  style={{ animationDelay: `${Math.min(index, 12) * 30}ms` }}
                  data-health={down ? "down" : undefined}
                >
                  {fields}
                </div>
              );
            })}
          </div>
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="self-start"
            onClick={() => setRows([...rows, newOrigin()])}
            data-testid="origin-add"
          >
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
            {m.site_origin_add()}
          </Button>
          {noDefaultGroup ? (
            <FieldError className="animate-in fade-in" data-testid="origins-default-group-required">
              {m.site_origin_group_required()}
            </FieldError>
          ) : null}
        </PanelContent>
        <SaveBar sticky testId="origins-save" />
      </DraftForm>
    </Panel>
  );
}

function OriginRow({
  row,
  replace,
  onSecret,
  siteId,
  obsAvailable,
  canCheck,
  index,
  health,
  savedHostHeader,
  secretStored,
  removable,
  groupLocked,
  proxyLocked,
  onChange,
  onRemove,
}: {
  row: OriginDraft;
  replace: boolean;
  onSecret: (key: "accessKeyId" | "secretAccessKey" | "securityToken", value: string) => void;
  siteId: string;
  obsAvailable: boolean;
  canCheck: boolean;
  index: number;
  health: OriginHealth | undefined;
  /** The Host header the server has for this origin; undefined for a new one. */
  savedHostHeader: string | undefined;
  secretStored: boolean;
  removable: boolean;
  /** The origin is in the default group and may not leave it yet. */
  groupLocked: boolean;
  /** PROXY protocol is off and the cluster's nodes cannot send it yet. */
  proxyLocked: boolean;
  onChange: (change: Partial<OriginDraft>) => void;
  onRemove: () => void;
}) {
  const id = (name: string) => `origin-${name}-${row.key}`;
  const verify = useMutation(orpc.sites.verifyObs.mutationOptions());
  const https = row.scheme === "https";
  // The form only: the preset fills the address and region once.
  const [preset, setPreset] = React.useState<string>(CUSTOM_PRESET);
  const proxyOptions: { label: string; value: ProxyProtocol }[] = [
    { label: m.site_origin_proxy_protocol_off(), value: "0" },
    { label: "v1", value: "1" },
    { label: "v2", value: "2" },
  ];
  const presetOptions = [
    { value: CUSTOM_PRESET, label: m.site_origin_s3_preset_custom() },
    ...S3_PRESETS.map((p) => ({ value: p.id, label: presetLabel[p.id]() })),
  ];
  const hostInvalid = invalidHostHeader(row.hostHeader);
  // Saved before the console checked Host headers: nodes skip this origin today.
  const hostSkipped = hostInvalid && row.hostHeader === savedHostHeader;
  return (
    <fieldset
      className="flex min-w-0 flex-col gap-3"
      aria-label={m.site_origin_number({ index: index + 1 })}
      data-testid="origin-row"
      data-origin-id={row.originId ?? undefined}
    >
      <div className="flex min-h-8 flex-wrap items-center gap-2">
        <span className="text-xs font-medium text-muted-foreground">
          {m.site_origin_number({ index: index + 1 })}
        </span>
        {row.obs && !health?.downNodes ? (
          <span>{m.obs_unprobed()}</span>
        ) : (
          <OriginHealthBadge health={health} />
        )}
        <Button
          type="button"
          size="sm"
          variant="ghost"
          className="icon-button ml-auto"
          aria-label={m.common_remove()}
          disabled={!removable}
          onClick={onRemove}
        >
          <HugeiconsIcon icon={Delete02Icon} strokeWidth={2} />
        </Button>
      </div>
      <OriginHealthError health={health} />
      {hostSkipped ? (
        <FieldError className="animate-in fade-in" data-testid="origin-host-header-skipped">
          {m.site_origin_host_header_skipped()}
        </FieldError>
      ) : null}
      <div className="grid grid-cols-2 gap-3 sm:grid-cols-[1fr_6rem_7rem_5rem]">
        {row.obs ? (
          <output className="col-span-2 break-all">
            {row.address}/{row.prefix}
            {row.defaultObject}
          </output>
        ) : (
          <>
            <Field className="col-span-2 sm:col-span-1">
              <FieldLabel htmlFor={id("address")}>{m.site_form_origin()}</FieldLabel>
              <Input
                id={id("address")}
                value={row.address}
                required
                maxLength={253}
                onChange={(event) => onChange({ address: event.target.value })}
                onPaste={(event) => {
                  if (!replacesField(event.currentTarget)) return;
                  event.preventDefault();
                  onChange(fillRow(event.clipboardData.getData("text"), row));
                }}
                onBlur={() => {
                  const filled = fillRow(row.address, row);
                  if (filled.address !== row.address || filled.port !== row.port) onChange(filled);
                }}
                placeholder="origin.example.com"
                className="font-mono"
                data-testid="origin-address"
              />
            </Field>
            <NumberField
              id={id("port")}
              label={m.site_form_port()}
              value={row.port}
              min={1}
              max={65535}
              onChange={(port) => onChange({ port })}
              mono
              testId="origin-port"
            />
            <Field>
              <FieldLabel>{m.site_form_scheme()}</FieldLabel>
              <OptionSelect
                value={row.scheme}
                options={SCHEMES}
                onChange={(scheme) => {
                  // The port follows the scheme while it is empty or the other scheme's default.
                  const follows =
                    row.port === "" || row.port === (scheme === "https" ? "80" : "443");
                  onChange({
                    scheme,
                    ...(follows ? { port: scheme === "https" ? "443" : "80" } : {}),
                  });
                }}
                testId="origin-scheme"
              />
            </Field>
          </>
        )}
        <NumberField
          id={id("weight")}
          label={m.site_origin_weight()}
          value={row.weight}
          min={1}
          max={100}
          onChange={(weight) => onChange({ weight })}
        />
      </div>
      <div
        className={cn(
          "grid grid-cols-2 gap-3",
          https
            ? "lg:grid-cols-[1fr_1fr_9rem_8rem_auto_auto]"
            : "lg:grid-cols-[1fr_9rem_8rem_auto_auto]",
        )}
      >
        <Field
          className={cn("col-span-2", https ? "sm:col-span-1" : "lg:col-span-1")}
          data-invalid={hostInvalid || undefined}
        >
          <FieldLabel htmlFor={id("host")}>{m.site_form_host_header()}</FieldLabel>
          <Input
            id={id("host")}
            disabled={row.obs}
            value={row.hostHeader}
            maxLength={MAX_HOST_HEADER_LENGTH}
            onChange={(event) => onChange({ hostHeader: event.target.value })}
            placeholder={m.site_form_host_header_placeholder()}
            aria-invalid={hostInvalid || undefined}
            data-testid="origin-host-header"
          />
          {hostInvalid && !hostSkipped ? (
            <FieldError className="animate-in fade-in" data-testid="origin-host-header-invalid">
              {m.site_form_host_header_invalid()}
            </FieldError>
          ) : null}
        </Field>
        {https ? (
          <Field className="col-span-2 sm:col-span-1">
            <FieldLabel htmlFor={id("sni")}>{m.site_origin_sni()}</FieldLabel>
            <Input
              id={id("sni")}
              disabled={row.obs}
              value={row.sni}
              maxLength={253}
              onChange={(event) => onChange({ sni: event.target.value })}
              placeholder={m.site_origin_sni_placeholder()}
              data-testid="origin-sni"
            />
          </Field>
        ) : null}
        <Field className="col-span-2 sm:col-span-1" data-disabled={groupLocked || undefined}>
          <FieldLabel htmlFor={id("group")}>{m.site_origin_group()}</FieldLabel>
          <Input
            id={id("group")}
            value={row.group}
            maxLength={32}
            pattern="[a-z0-9_\-]*"
            disabled={groupLocked}
            onChange={(event) => onChange({ group: event.target.value })}
            placeholder={m.site_origin_group_default()}
            data-testid="origin-group"
          />
        </Field>
        <FormSelect
          id={id("proxy-protocol")}
          label={m.site_origin_proxy_protocol()}
          value={row.s3 ? "0" : row.proxyProtocol}
          options={proxyOptions}
          // S3 services do not read it.
          disabled={row.obs || row.s3 || proxyLocked}
          onChange={(proxyProtocol) => onChange({ proxyProtocol })}
          testId="origin-proxy-protocol"
        />
        <SwitchField
          id={id("backup")}
          label={m.site_origin_backup()}
          checked={row.backup}
          onCheckedChange={(backup) => onChange({ backup })}
        />
        <SwitchField
          id={id("s3")}
          label={m.site_origin_s3()}
          checked={row.s3}
          disabled={row.obs}
          onCheckedChange={(s3) =>
            onChange({ s3, accessKeyId: "", secretAccessKey: "", securityToken: "" })
          }
          testId="origin-s3"
        />
        <SwitchField
          id={id("obs")}
          label={m.obs_title()}
          disabled={!row.obs && !obsAvailable}
          checked={row.obs}
          onCheckedChange={(obs) =>
            onChange({
              obs,
              s3: false,
              scheme: "https",
              port: "443",
              hostHeader: "",
              sni: "",
              address: "",
              bucket: "",
              prefix: "",
              defaultObject: "",
              region: OBS_REGIONS[0],
              proxyProtocol: "0",
              accessKeyId: "",
              secretAccessKey: "",
              securityToken: "",
            })
          }
        />
      </div>
      {row.obs ? (
        <div className="grid gap-3 animate-enter sm:grid-cols-2">
          <FormSelect
            id={id("obs-region")}
            label={m.site_origin_s3_region()}
            value={row.region}
            options={OBS_REGIONS.map((value) => ({ label: value, value }))}
            onChange={(region) => onChange({ region, address: obsHost(row.bucket, region) })}
          />
          {(
            [
              "bucket",
              "prefix",
              "defaultObject",
              "accessKeyId",
              "secretAccessKey",
              "securityToken",
            ] as const
          ).map((k) => {
            const secret = k === "accessKeyId" || k === "secretAccessKey" || k === "securityToken";
            const labels = {
              bucket: m.site_origin_s3_bucket,
              prefix: m.obs_prefix,
              defaultObject: m.obs_default,
              accessKeyId: m.site_origin_s3_access_key,
              secretAccessKey: m.site_origin_s3_secret,
              securityToken: m.obs_token,
            };
            return (
              <Field key={k}>
                <FieldLabel htmlFor={id(k)}>{labels[k]()}</FieldLabel>
                <Input
                  id={id(k)}
                  value={row[k]}
                  type={secret ? "password" : "text"}
                  autoComplete="new-password"
                  required={
                    k === "bucket" ||
                    (secret &&
                      k !== "securityToken" &&
                      (replace ||
                        !row.credentialVersion ||
                        !!(row.accessKeyId || row.secretAccessKey || row.securityToken)))
                  }
                  placeholder={
                    secret && !replace && row.credentialVersion ? m.obs_keep() : undefined
                  }
                  onChange={(e) =>
                    secret
                      ? onSecret(k, e.target.value)
                      : onChange({
                          [k]: e.target.value,
                          ...(k === "bucket"
                            ? { address: obsHost(e.target.value, row.region) }
                            : {}),
                        })
                  }
                />
              </Field>
            );
          })}
          {canCheck && row.originId ? (
            <div>
              <Button
                type="button"
                disabled={verify.isPending}
                onClick={() => verify.mutate({ id: siteId, originId: row.originId ?? "" })}
              >
                {m.obs_verify()}
              </Button>
              <output>
                {verify.error
                  ? errorMessage(verify.error)
                  : verify.data
                    ? m.obs_result({
                        result: obsResults[verify.data.result](),
                        status: String(verify.data.status),
                      })
                    : null}
              </output>
            </div>
          ) : null}
        </div>
      ) : null}
      {!row.s3 && row.proxyProtocol !== "0" ? (
        <SafetyNote className="animate-in fade-in" data-testid="origin-proxy-protocol-note">
          {m.site_origin_proxy_protocol_note()}
        </SafetyNote>
      ) : null}
      {row.s3 ? (
        <div
          className="grid gap-3 border-l-2 border-border pl-3 animate-enter sm:grid-cols-2 lg:grid-cols-4"
          data-testid="origin-s3-fields"
        >
          <FormSelect
            id={id("preset")}
            label={m.site_origin_s3_preset()}
            value={preset}
            options={presetOptions}
            onChange={(value) => {
              setPreset(value);
              const chosen = S3_PRESETS.find((p) => p.id === value);
              // A preset fills the endpoint and region format; HTTPS for the services.
              if (chosen)
                onChange({
                  address: chosen.address,
                  region: chosen.region,
                  ...(chosen.bucketInHost ? { bucket: "" } : {}),
                  ...(chosen.id === "minio" ? {} : { scheme: "https", port: "443" }),
                });
            }}
            testId="origin-s3-preset"
          />
          <Field>
            <FieldLabel htmlFor={id("region")}>{m.site_origin_s3_region()}</FieldLabel>
            <Input
              id={id("region")}
              value={row.region}
              required
              maxLength={64}
              pattern="[A-Za-z0-9][A-Za-z0-9\-]*"
              onChange={(event) => onChange({ region: event.target.value })}
              placeholder="us-east-1"
              data-testid="origin-s3-region"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={id("bucket")}>{m.site_origin_s3_bucket()}</FieldLabel>
            <Input
              id={id("bucket")}
              value={row.bucket}
              maxLength={63}
              onChange={(event) => onChange({ bucket: event.target.value })}
              placeholder={m.site_origin_s3_bucket_placeholder()}
              data-testid="origin-s3-bucket"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={id("access-key")}>{m.site_origin_s3_access_key()}</FieldLabel>
            <Input
              id={id("access-key")}
              value={row.accessKeyId}
              required
              maxLength={128}
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => onChange({ accessKeyId: event.target.value })}
              className="font-mono"
              data-testid="origin-s3-access-key"
            />
          </Field>
          <Field>
            <FieldLabel htmlFor={id("secret")}>{m.site_origin_s3_secret()}</FieldLabel>
            <Input
              id={id("secret")}
              type="password"
              value={row.secretAccessKey}
              required={!secretStored}
              maxLength={256}
              autoComplete="new-password"
              onChange={(event) => onChange({ secretAccessKey: event.target.value })}
              placeholder={secretStored ? m.site_origin_s3_secret_stored() : undefined}
              data-testid="origin-s3-secret"
            />
          </Field>
        </div>
      ) : null}
    </fieldset>
  );
}

type PolicyValue = OriginSettings["policy"];
type HealthMethod = ActiveHealthCheck["method"];
type HealthType = ActiveHealthCheck["type"];

interface PoolDraft {
  policy: PolicyValue;
  tlsVerify: boolean;
  /** Trust anchors of the verification; only with tlsVerify. */
  tlsTrust: TlsTrust;
  /** Present the cluster's origin client certificate (origin mutual TLS). */
  clientCertificate: boolean;
  maxFails: string;
  recoverySeconds: string;
  connectTimeout: string;
  sendTimeout: string;
  readTimeout: string;
  keepalive: boolean;
  keepaliveIdleSeconds: string;
  keepaliveMaxRequests: string;
  websocket: boolean;
  protocol: OriginProtocol;
  /** gRPC end to end; only with HTTP/2 towards the origins. */
  grpc: boolean;
  /** Active health check; its values are kept (and editable) while it is off. */
  healthEnabled: boolean;
  /** http: the request below; grpc: grpc.health.v1 with the service below. */
  healthType: HealthType;
  healthGrpcService: string;
  healthPath: string;
  healthMethod: HealthMethod;
  healthStatusMin: string;
  healthStatusMax: string;
  healthHost: string;
  healthInterval: string;
  healthTimeout: string;
  healthHealthy: string;
  healthUnhealthy: string;
  affinityEnabled: boolean;
  affinityTtl: string;
  /** Origins a request tries (1-5) and whether 502-504 responses are retried (site-content-v1). */
  tries: string;
  statusRetry: boolean;
}

/** Timeouts are stored in milliseconds and edited in seconds, like every other duration here. */
const msToSeconds = (ms: number) => String(ms / 1000);
const secondsToMs = (value: string, fallback: number) => {
  const seconds = Number(value);
  return value.trim() && Number.isFinite(seconds) ? Math.round(seconds * 1000) : fallback;
};
const toInt = (value: string, fallback: number) => {
  const n = Number(value);
  return value.trim() && Number.isFinite(n) ? Math.round(n) : fallback;
};

const HEALTH_TYPES = [
  { label: "HTTP", value: "http" },
  { label: "gRPC", value: "grpc" },
] satisfies { label: string; value: HealthType }[];

const HEALTH_METHODS = [
  { label: "GET", value: "GET" },
  { label: "HEAD", value: "HEAD" },
] satisfies { label: string; value: HealthMethod }[];

type TlsTrust = Site["originSettings"]["tlsTrust"];

const PROTOCOLS = [
  { label: "HTTP/1.1", value: "http1" },
  { label: "HTTP/2", value: "http2" },
] satisfies { label: string; value: OriginProtocol }[];

/** A pool feature cannot be turned on while the cluster's nodes lack it; one that is on can go off. */
const lockedFor = (availability: FeatureAvailability | undefined, savedOn: boolean) =>
  !savedOn && availability?.available === false;

function PoolSettingsCard({ site }: { site: Site }) {
  const features = useQuery(orpc.sites.features.queryOptions({ input: { id: site.id } }));
  const s = site.originSettings;
  const health = s.activeHealthCheck;
  const initial = React.useMemo<PoolDraft>(
    () => ({
      policy: s.policy,
      tlsVerify: s.tlsVerify,
      tlsTrust: s.tlsTrust,
      clientCertificate: s.clientCertificate,
      maxFails: String(s.maxFails),
      recoverySeconds: String(s.recoverySeconds),
      connectTimeout: msToSeconds(s.connectTimeoutMs),
      sendTimeout: msToSeconds(s.sendTimeoutMs),
      readTimeout: msToSeconds(s.readTimeoutMs),
      keepalive: s.keepalive,
      keepaliveIdleSeconds: String(s.keepaliveIdleSeconds),
      keepaliveMaxRequests: String(s.keepaliveMaxRequests),
      websocket: s.websocket,
      protocol: s.protocol,
      grpc: s.grpc,
      healthEnabled: s.activeHealthCheck.enabled,
      healthType: s.activeHealthCheck.type,
      healthGrpcService: s.activeHealthCheck.grpcService,
      healthPath: s.activeHealthCheck.path,
      healthMethod: s.activeHealthCheck.method,
      healthStatusMin: String(s.activeHealthCheck.expectedStatusMin),
      healthStatusMax: String(s.activeHealthCheck.expectedStatusMax),
      healthHost: s.activeHealthCheck.host,
      healthInterval: String(s.activeHealthCheck.intervalSeconds),
      healthTimeout: String(s.activeHealthCheck.timeoutSeconds),
      healthHealthy: String(s.activeHealthCheck.healthyThreshold),
      healthUnhealthy: String(s.activeHealthCheck.unhealthyThreshold),
      affinityEnabled: s.sessionAffinity.enabled,
      affinityTtl: String(s.sessionAffinity.ttlSeconds),
      tries: String(s.tries),
      statusRetry: s.statusRetry,
    }),
    [s],
  );
  const [draft, setDraft] = React.useState(initial);
  const { save, error, pending } = useSaveSite(site.id);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const set = (change: Partial<PoolDraft>) => setDraft({ ...draft, ...change });
  const policies: { label: string; value: PolicyValue }[] = [
    { label: m.site_pool_policy_weighted_random(), value: "weighted_random" },
    { label: m.site_pool_policy_round_robin(), value: "round_robin" },
    { label: m.site_pool_policy_consistent_hash(), value: "consistent_hash" },
  ];
  const healthAvailability = features.data?.activeHealthCheck;
  const grpcHealthAvailability = features.data?.activeHealthGrpc;
  const grpcHealth = draft.healthType === "grpc";
  const affinityAvailability = features.data?.sessionAffinity;
  const http2Availability = features.data?.originHttp2;
  const mtlsAvailability = features.data?.originMtls;
  const originCaAvailability = features.data?.originCa;
  const trusts: { label: string; value: TlsTrust }[] = [
    { label: m.site_pool_tls_trust_system(), value: "system" },
    { label: m.site_pool_tls_trust_origin_ca(), value: "originCa" },
  ];
  const contentLocked = features.data?.siteContent.available === false;
  const interval = toInt(draft.healthInterval, health.intervalSeconds);

  return (
    <Panel className="animate-enter" style={{ animationDelay: "80ms" }} data-testid="pool-settings">
      <DraftForm
        dirty={dirty}
        pending={pending}
        error={error}
        className="flex flex-col gap-(--panel-pad)"
        onSubmit={() => {
          return save({
            // Every pool setting is sent: the update replaces them.
            originSettings: {
              ...s,
              policy: draft.policy,
              tlsVerify: draft.tlsVerify,
              tlsTrust: draft.tlsVerify ? draft.tlsTrust : "system",
              clientCertificate: draft.clientCertificate,
              maxFails: toInt(draft.maxFails, s.maxFails),
              recoverySeconds: toInt(draft.recoverySeconds, s.recoverySeconds),
              connectTimeoutMs: secondsToMs(draft.connectTimeout, s.connectTimeoutMs),
              sendTimeoutMs: secondsToMs(draft.sendTimeout, s.sendTimeoutMs),
              readTimeoutMs: secondsToMs(draft.readTimeout, s.readTimeoutMs),
              keepalive: draft.keepalive,
              keepaliveIdleSeconds: toInt(draft.keepaliveIdleSeconds, s.keepaliveIdleSeconds),
              keepaliveMaxRequests: toInt(draft.keepaliveMaxRequests, s.keepaliveMaxRequests),
              websocket: draft.websocket,
              protocol: draft.protocol,
              grpc: draft.protocol === "http2" && draft.grpc,
              activeHealthCheck: {
                enabled: draft.healthEnabled,
                type: draft.healthType,
                grpcService: draft.healthGrpcService.trim(),
                path: draft.healthPath.trim(),
                method: draft.healthMethod,
                expectedStatusMin: toInt(draft.healthStatusMin, health.expectedStatusMin),
                expectedStatusMax: toInt(draft.healthStatusMax, health.expectedStatusMax),
                host: draft.healthHost.trim(),
                intervalSeconds: interval,
                timeoutSeconds: toInt(draft.healthTimeout, health.timeoutSeconds),
                healthyThreshold: toInt(draft.healthHealthy, health.healthyThreshold),
                unhealthyThreshold: toInt(draft.healthUnhealthy, health.unhealthyThreshold),
              },
              sessionAffinity: {
                enabled: draft.affinityEnabled,
                ttlSeconds: toInt(draft.affinityTtl, s.sessionAffinity.ttlSeconds),
              },
              tries: toInt(draft.tries, s.tries),
              statusRetry: draft.statusRetry,
            },
          });
        }}
      >
        <PanelHeader>
          <PanelTitle>{m.site_pool_title()}</PanelTitle>
        </PanelHeader>
        <PanelContent className="flex flex-col gap-6">
          <div className="flex flex-col gap-2">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
              <Field>
                <FieldLabel>{m.site_pool_policy()}</FieldLabel>
                <Select
                  value={draft.policy}
                  onValueChange={(v) => v && set({ policy: v as PolicyValue })}
                  items={policies}
                >
                  <SelectTrigger className="w-full" data-testid="pool-policy">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {policies.map((p) => (
                      <SelectItem key={p.value} value={p.value}>
                        {p.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </Field>
              <FormSelect
                id="pool-protocol"
                label={m.site_pool_protocol()}
                value={draft.protocol}
                options={PROTOCOLS}
                disabled={lockedFor(http2Availability, s.protocol === "http2")}
                // gRPC goes over HTTP/2 only.
                onChange={(protocol) => set({ protocol, grpc: protocol === "http2" && draft.grpc })}
                testId="pool-protocol"
              />
              {/* The switches wrap onto two lines where their labels do not fit side by side. */}
              <div className="flex flex-wrap items-end gap-x-8 gap-y-3 sm:col-span-2">
                <SwitchField
                  id="pool-tls-verify"
                  label={m.site_pool_tls_verify()}
                  checked={draft.tlsVerify}
                  // The Origin CA as trust needs verification.
                  onCheckedChange={(tlsVerify) =>
                    set({ tlsVerify, tlsTrust: tlsVerify ? draft.tlsTrust : "system" })
                  }
                  testId="pool-tls-verify"
                />
                <SwitchField
                  id="pool-websocket"
                  label={m.site_pool_websocket()}
                  checked={draft.websocket}
                  onCheckedChange={(websocket) => set({ websocket })}
                  testId="pool-websocket"
                />
                <SwitchField
                  id="pool-grpc"
                  label={m.site_pool_grpc()}
                  checked={draft.grpc}
                  disabled={draft.protocol !== "http2" || lockedFor(http2Availability, s.grpc)}
                  onCheckedChange={(grpc) => set({ grpc })}
                  testId="pool-grpc"
                />
              </div>
            </div>
            <Unavailable availability={http2Availability} testId="pool-protocol-unavailable" />
            {draft.grpc && (
              <SafetyNote className="animate-in fade-in" data-testid="pool-grpc-note">
                {m.site_pool_grpc_note()}
              </SafetyNote>
            )}
          </div>
          <div className="flex flex-col gap-2" data-testid="origins-tls-group">
            <SettingsGroup legend={m.site_pool_origin_tls()}>
              <FormSelect
                id="pool-tls-trust"
                label={m.site_pool_tls_trust()}
                value={draft.tlsTrust}
                options={trusts}
                disabled={
                  !draft.tlsVerify || lockedFor(originCaAvailability, s.tlsTrust === "originCa")
                }
                onChange={(tlsTrust) => set({ tlsTrust })}
                testId="pool-tls-trust"
              />
              <SwitchField
                id="pool-client-certificate"
                label={m.site_pool_client_certificate()}
                checked={draft.clientCertificate}
                disabled={lockedFor(mtlsAvailability, s.clientCertificate)}
                onCheckedChange={(clientCertificate) => set({ clientCertificate })}
                testId="pool-client-certificate"
              />
            </SettingsGroup>
            <Unavailable availability={originCaAvailability} testId="pool-tls-trust-unavailable" />
            <Unavailable
              availability={mtlsAvailability}
              testId="pool-client-certificate-unavailable"
            />
          </div>
          <div className="flex flex-col gap-2" data-testid="origins-affinity-group">
            <SettingsGroup legend={m.site_pool_affinity()}>
              <SwitchField
                id="origins-affinity"
                label={m.site_pool_affinity_enabled()}
                checked={draft.affinityEnabled}
                disabled={lockedFor(affinityAvailability, s.sessionAffinity.enabled)}
                onCheckedChange={(affinityEnabled) => set({ affinityEnabled })}
                testId="origins-affinity"
              />
              <NumberField
                id="origins-affinity-ttl"
                label={m.site_pool_affinity_ttl()}
                value={draft.affinityTtl}
                min={60}
                max={604800}
                step={1}
                required
                onChange={(affinityTtl) => set({ affinityTtl })}
                testId="origins-affinity-ttl"
              />
            </SettingsGroup>
            <Unavailable
              availability={affinityAvailability}
              testId="origins-affinity-unavailable"
            />
          </div>
          <SettingsGroup legend={m.site_pool_health()}>
            <NumberField
              id="pool-max-fails"
              label={m.site_pool_max_fails()}
              value={draft.maxFails}
              min={1}
              max={100}
              required
              onChange={(maxFails) => set({ maxFails })}
              testId="pool-max-fails"
            />
            <NumberField
              id="pool-recovery"
              label={m.site_pool_recovery()}
              value={draft.recoverySeconds}
              min={1}
              max={3600}
              required
              onChange={(recoverySeconds) => set({ recoverySeconds })}
            />
          </SettingsGroup>
          <div className="flex flex-col gap-2">
            <SettingsGroup legend={m.site_pool_retries()}>
              <NumberField
                id="pool-tries"
                label={m.site_pool_tries()}
                value={draft.tries}
                min={1}
                max={5}
                required
                // Other than 3 waits for site-content-v1 (a saved value stays editable).
                disabled={contentLocked && s.tries === 3 && s.statusRetry}
                onChange={(tries) => set({ tries })}
                testId="pool-tries"
              />
              <SwitchField
                id="pool-status-retry"
                label={m.site_pool_status_retry()}
                checked={draft.statusRetry}
                disabled={contentLocked && s.tries === 3 && s.statusRetry}
                onCheckedChange={(statusRetry) => set({ statusRetry })}
                testId="pool-status-retry"
              />
            </SettingsGroup>
            {contentLocked && s.tries === 3 && s.statusRetry ? (
              <Unavailable
                availability={features.data?.siteContent}
                testId="pool-retries-unavailable"
              />
            ) : null}
          </div>
          <div className="flex flex-col gap-2" data-testid="origins-active-health-group">
            {/* Two columns on phones, four from lg: path and Host take two each. */}
            <SettingsGroup legend={m.site_pool_active_health()} className="lg:grid-cols-4">
              <SwitchField
                id="origins-active-health"
                label={m.site_pool_active_health_enabled()}
                checked={draft.healthEnabled}
                disabled={lockedFor(healthAvailability, health.enabled)}
                onCheckedChange={(healthEnabled) => set({ healthEnabled })}
                testId="origins-active-health"
              />
              <FormSelect
                id="origins-health-type"
                label={m.site_pool_health_type()}
                value={draft.healthType}
                options={HEALTH_TYPES}
                disabled={lockedFor(grpcHealthAvailability, health.type === "grpc")}
                onChange={(healthType) => set({ healthType })}
                testId="origins-health-type"
              />
              {grpcHealth ? (
                <Field className="col-span-2">
                  <FieldLabel htmlFor="origins-health-grpc-service">
                    {m.site_pool_health_grpc_service()}
                  </FieldLabel>
                  <Input
                    id="origins-health-grpc-service"
                    value={draft.healthGrpcService}
                    maxLength={255}
                    pattern="[!-~]*"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    onChange={(event) => set({ healthGrpcService: event.target.value })}
                    placeholder={m.site_pool_health_grpc_service_placeholder()}
                    className="font-mono"
                    data-testid="origins-health-grpc-service"
                  />
                </Field>
              ) : null}
              {grpcHealth ? null : (
                <>
                  <Field>
                    <FieldLabel htmlFor="origins-health-method">
                      {m.site_pool_health_method()}
                    </FieldLabel>
                    <Select
                      value={draft.healthMethod}
                      onValueChange={(v) => v && set({ healthMethod: v as HealthMethod })}
                      items={HEALTH_METHODS}
                    >
                      <SelectTrigger
                        id="origins-health-method"
                        className="w-full"
                        data-testid="origins-health-method"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {HEALTH_METHODS.map((method) => (
                          <SelectItem key={method.value} value={method.value}>
                            {method.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                  <Field className="col-span-2">
                    <FieldLabel htmlFor="origins-health-path">
                      {m.site_pool_health_path()}
                    </FieldLabel>
                    <Input
                      id="origins-health-path"
                      value={draft.healthPath}
                      required
                      maxLength={1024}
                      // An absolute path with an optional query: printable ASCII without spaces.
                      pattern="/[!-~]*"
                      spellCheck={false}
                      autoCapitalize="off"
                      autoCorrect="off"
                      onChange={(event) => set({ healthPath: event.target.value })}
                      placeholder="/healthz"
                      className="font-mono"
                      data-testid="origins-health-path"
                    />
                  </Field>
                </>
              )}
              <Field className="col-span-2">
                <FieldLabel htmlFor="origins-health-host">{m.site_pool_health_host()}</FieldLabel>
                <Input
                  id="origins-health-host"
                  value={draft.healthHost}
                  maxLength={253}
                  spellCheck={false}
                  autoCapitalize="off"
                  autoCorrect="off"
                  onChange={(event) => set({ healthHost: event.target.value })}
                  placeholder={m.site_pool_health_host_placeholder()}
                  data-testid="origins-health-host"
                />
              </Field>
              {grpcHealth ? null : (
                <>
                  <NumberField
                    id="origins-health-status-min"
                    label={m.site_pool_health_status_min()}
                    value={draft.healthStatusMin}
                    min={100}
                    max={599}
                    step={1}
                    required
                    onChange={(healthStatusMin) => set({ healthStatusMin })}
                    testId="origins-health-status-min"
                  />
                  <NumberField
                    id="origins-health-status-max"
                    label={m.site_pool_health_status_max()}
                    value={draft.healthStatusMax}
                    min={toInt(draft.healthStatusMin, 100)}
                    max={599}
                    step={1}
                    required
                    onChange={(healthStatusMax) => set({ healthStatusMax })}
                    testId="origins-health-status-max"
                  />
                </>
              )}
              <NumberField
                id="origins-health-interval"
                label={m.site_pool_health_interval()}
                value={draft.healthInterval}
                min={5}
                max={300}
                step={1}
                required
                onChange={(healthInterval) => set({ healthInterval })}
                testId="origins-health-interval"
              />
              <NumberField
                id="origins-health-timeout"
                label={m.site_pool_health_timeout()}
                value={draft.healthTimeout}
                min={1}
                max={Math.max(1, Math.min(60, interval))}
                step={1}
                required
                onChange={(healthTimeout) => set({ healthTimeout })}
                testId="origins-health-timeout"
              />
              <NumberField
                id="origins-health-healthy"
                label={m.site_pool_health_healthy()}
                value={draft.healthHealthy}
                min={1}
                max={10}
                step={1}
                required
                onChange={(healthHealthy) => set({ healthHealthy })}
                testId="origins-health-healthy"
              />
              <NumberField
                id="origins-health-unhealthy"
                label={m.site_pool_health_unhealthy()}
                value={draft.healthUnhealthy}
                min={1}
                max={10}
                step={1}
                required
                onChange={(healthUnhealthy) => set({ healthUnhealthy })}
                testId="origins-health-unhealthy"
              />
            </SettingsGroup>
            <Unavailable
              availability={healthAvailability}
              testId="origins-active-health-unavailable"
            />
          </div>
          <SettingsGroup legend={m.site_pool_timeouts()}>
            <NumberField
              id="pool-connect-timeout"
              label={m.site_pool_connect_timeout()}
              value={draft.connectTimeout}
              min={0.1}
              max={120}
              step="any"
              required
              onChange={(connectTimeout) => set({ connectTimeout })}
              testId="pool-connect-timeout"
            />
            <NumberField
              id="pool-send-timeout"
              label={m.site_pool_send_timeout()}
              value={draft.sendTimeout}
              min={0.1}
              max={3600}
              step="any"
              required
              onChange={(sendTimeout) => set({ sendTimeout })}
            />
            <NumberField
              id="pool-read-timeout"
              label={m.site_pool_read_timeout()}
              value={draft.readTimeout}
              min={0.1}
              max={3600}
              step="any"
              required
              onChange={(readTimeout) => set({ readTimeout })}
            />
          </SettingsGroup>
          <SettingsGroup legend={m.site_pool_keepalive()}>
            <SwitchField
              id="pool-keepalive"
              label={m.site_pool_keepalive_enabled()}
              checked={draft.keepalive}
              onCheckedChange={(keepalive) => set({ keepalive })}
              testId="pool-keepalive"
            />
            <NumberField
              id="pool-keepalive-idle"
              label={m.site_pool_keepalive_idle()}
              value={draft.keepaliveIdleSeconds}
              min={1}
              max={3600}
              required
              disabled={!draft.keepalive}
              onChange={(keepaliveIdleSeconds) => set({ keepaliveIdleSeconds })}
            />
            <NumberField
              id="pool-keepalive-requests"
              label={m.site_pool_keepalive_requests()}
              value={draft.keepaliveMaxRequests}
              min={1}
              max={100000}
              required
              disabled={!draft.keepalive}
              onChange={(keepaliveMaxRequests) => set({ keepaliveMaxRequests })}
            />
          </SettingsGroup>
        </PanelContent>
        <SaveBar testId="pool-save" />
      </DraftForm>
    </Panel>
  );
}

/** One line on why the cluster cannot use a pool feature yet. */
function Unavailable({
  availability,
  testId,
}: {
  availability: FeatureAvailability | undefined;
  testId: string;
}) {
  if (!availability || availability.available) return null;
  return (
    <SafetyNote className="animate-in fade-in" data-testid={testId}>
      {m.feature_unavailable_nodes()}
    </SafetyNote>
  );
}
