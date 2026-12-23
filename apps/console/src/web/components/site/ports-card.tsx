import type { Site } from "@edgeweir/contract";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { Checkbox } from "@/components/arc/checkbox/checkbox";
import { DraftForm } from "@/components/draft-form";
import { Field, FieldLabel, FieldLegend, FieldSet } from "@/components/layout/form";
import { Panel, PanelContent, PanelHeader, PanelTitle } from "@/components/layout/panel";
import { SafetyNote } from "@/components/safety-note";
import { SaveBar, useSaveSite } from "@/components/site/save-site";
import { combineQueries, QueryView } from "@/components/states";
import { m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";

/** Checkboxes for a set of values, one per option. */
export function CheckboxList<T extends string | number>({
  id,
  legend,
  options,
  value,
  onChange,
  disabled,
  testId,
}: {
  id: string;
  legend: string;
  options: { value: T; label: string; disabled?: boolean }[];
  value: T[];
  onChange: (value: T[]) => void;
  disabled?: boolean;
  testId?: string;
}) {
  return (
    <FieldSet className="gap-2" data-layout="field" data-testid={testId}>
      <FieldLegend variant="label">{legend}</FieldLegend>
      <div className="flex flex-wrap gap-x-5 gap-y-2">
        {options.map((option) => {
          const key = `${id}-${option.value}`;
          const checked = value.includes(option.value);
          return (
            <Field
              key={key}
              orientation="horizontal"
              className="w-auto"
              data-disabled={disabled || option.disabled || undefined}
            >
              <Checkbox
                id={key}
                checked={checked}
                disabled={disabled || option.disabled}
                onCheckedChange={(next) =>
                  onChange(
                    next ? [...value, option.value] : value.filter((v) => v !== option.value),
                  )
                }
                data-testid={`${testId}-${option.value}`}
              />
              <FieldLabel htmlFor={key} className="font-mono">
                {option.label}
              </FieldLabel>
            </Field>
          );
        })}
      </div>
    </FieldSet>
  );
}

const sorted = (ports: number[]) => [...new Set(ports)].sort((a, b) => a - b);

/** The listener ports a site is served on (the site's domains tab). */
export function SitePortsCard({ site }: { site: Site }) {
  const ports = useQuery(
    orpc.clusters.listenPorts.queryOptions({ input: { clusterId: site.clusterId } }),
  );
  const https = useQuery(orpc.https.get.queryOptions({ input: { id: site.id } }));
  const features = useQuery(orpc.sites.features.queryOptions({ input: { id: site.id } }));
  // The card and its title stay while the ports load or fail to.
  return (
    <Panel className="animate-enter" style={{ animationDelay: "60ms" }} data-testid="site-ports">
      <PanelHeader>
        <PanelTitle>{m.site_ports_title()}</PanelTitle>
      </PanelHeader>
      <QueryView query={combineQueries(ports, https, features)} frame={PanelContent}>
        {([cluster, tls, available]) => (
          <PortsEditor
            key={JSON.stringify(site.ports)}
            site={site}
            httpOptions={sorted([80, ...cluster.httpPorts, ...site.ports.http])}
            httpsOptions={sorted([443, ...cluster.httpsPorts, ...site.ports.https])}
            certificate={!!tls.certificateId}
            extraAvailable={available.edgePorts.available}
          />
        )}
      </QueryView>
    </Panel>
  );
}

function PortsEditor({
  site,
  httpOptions,
  httpsOptions,
  certificate,
  extraAvailable,
}: {
  site: Site;
  httpOptions: number[];
  httpsOptions: number[];
  certificate: boolean;
  extraAvailable: boolean;
}) {
  const [http, setHttp] = React.useState(site.ports.http);
  const [https, setHttps] = React.useState(site.ports.https);
  const { save, error, pending } = useSaveSite(site.id);
  const next = { http: sorted(http), https: sorted(https) };
  const dirty = JSON.stringify(next) !== JSON.stringify(site.ports);
  const empty = next.http.length === 0 && (!certificate || next.https.length === 0);
  // Ports besides 80 and 443 wait for nodes that know them, unless already chosen.
  const locked = (port: number, defaults: number) =>
    !extraAvailable &&
    port !== defaults &&
    !site.ports.http.concat(site.ports.https).includes(port);
  return (
    <DraftForm
      dirty={dirty}
      pending={pending}
      error={empty ? m.site_ports_empty() : error}
      disabled={empty}
      className="flex flex-col gap-(--panel-pad)"
      onSubmit={async () => {
        if (!empty) await save({ ports: next });
      }}
    >
      <PanelContent form className="flex flex-col gap-4">
        {/* HTTP and HTTPS as rows split by a hairline (on wrappers: a legend sits on its fieldset's border). */}
        <div className="flex flex-col divide-y divide-border [&>*]:py-3 [&>*:first-child]:pt-0 [&>*:last-child]:pb-0">
          <div>
            <CheckboxList
              id="site-port-http"
              legend={m.site_ports_http()}
              options={httpOptions.map((port) => ({
                value: port,
                label: String(port),
                disabled: locked(port, 80),
              }))}
              value={http}
              onChange={setHttp}
              testId="site-ports-http"
            />
          </div>
          <div>
            <CheckboxList
              id="site-port-https"
              legend={m.site_ports_https()}
              options={httpsOptions.map((port) => ({
                value: port,
                label: String(port),
                disabled: locked(port, 443) || (!certificate && port !== 443),
              }))}
              value={https}
              onChange={setHttps}
              testId="site-ports-https"
            />
          </div>
        </div>
        {certificate ? null : (
          <SafetyNote data-testid="site-ports-https-note">
            {m.site_ports_https_needs_cert()}
          </SafetyNote>
        )}
        {extraAvailable ? null : (
          <SafetyNote data-testid="site-ports-unavailable">
            {m.feature_unavailable_nodes()}
          </SafetyNote>
        )}
      </PanelContent>
      <SaveBar indent testId="site-ports-save" />
    </DraftForm>
  );
}
