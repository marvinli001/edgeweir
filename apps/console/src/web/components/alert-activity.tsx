import type { AlertEventKind } from "@edgeweir/contract";
import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/arc/badge/badge";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/arc/tabs/tabs";
import { Panel, PanelContent, PanelHeader } from "@/components/layout/panel";
import { enterDelay } from "@/components/page";
import { EmptyState, QueryView } from "@/components/states";
import { StatusDot } from "@/components/status-dot";
import { formatDateTime, m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";

export const alertLabel = (kind: AlertEventKind) =>
  ({
    node_offline: m.alert_kind_node_offline,
    certificate_expiring: m.alert_kind_certificate_expiring,
    origin_unavailable: m.alert_kind_origin_unavailable,
    high_5xx: m.alert_kind_high_5xx,
    cc_mitigation: m.alert_kind_cc_mitigation,
    usage_warning: m.alert_kind_usage_warning,
    usage_limit: m.alert_kind_usage_limit,
    node_clock_skew: m.alert_kind_node_clock_skew,
    config_rollout_failed: m.alert_kind_config_rollout_failed,
    config_rollout_no_canary: m.alert_kind_config_rollout_no_canary,
    config_rule_invalid: m.alert_kind_config_rule_invalid,
    dns_mass_removal_blocked: m.alert_kind_dns_mass_removal_blocked,
    scheduling_action: m.alert_kind_scheduling_action,
    certificate_unloadable: m.alert_kind_certificate_unloadable,
    dns_reconcile_failed: m.alert_kind_dns_reconcile_failed,
    probe_source_stale: m.alert_kind_probe_source_stale,
  })[kind]();

export function AlertActivityCard({ siteId }: { siteId?: string }) {
  return (
    <Panel className="animate-enter" style={{ animationDelay: "180ms" }}>
      <Tabs defaultValue="active" className="gap-(--panel-gap)">
        <PanelHeader>
          <TabsList aria-label={m.alert_title()}>
            <TabsTrigger value="active">{m.alert_active_title()}</TabsTrigger>
            <TabsTrigger value="events">{m.alert_recent_events()}</TabsTrigger>
          </TabsList>
        </PanelHeader>
        <PanelContent>
          <TabsContent value="active">
            <ActiveAlerts siteId={siteId} />
          </TabsContent>
          <TabsContent value="events">
            <RecentEvents siteId={siteId} />
          </TabsContent>
        </PanelContent>
      </Tabs>
    </Panel>
  );
}

function ActiveAlerts({ siteId }: { siteId?: string }) {
  const active = useQuery(
    orpc.alerts.active.queryOptions({
      input: siteId ? { siteId } : undefined,
      refetchInterval: 30000,
      meta: { background: true },
    }),
  );
  return (
    <QueryView query={active} empty={<EmptyState compact title={m.alert_no_active()} />}>
      {(list) => (
        <ul className="divide-y">
          {list.map((alert, index) => (
            <li
              key={alert.key}
              className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2.5 text-sm animate-enter first:pt-0 last:pb-0"
              style={enterDelay(index)}
            >
              <div className="min-w-0 basis-full [overflow-wrap:anywhere]">
                <span className="font-medium">{alert.objectName}</span>
                {alert.resourceId !== alert.objectName ? (
                  <span className="ms-2 font-mono text-xs text-muted-foreground">
                    {alert.resourceId}
                  </span>
                ) : null}
              </div>
              <Badge
                size="sm"
                tone="neutral"
                className="h-auto min-h-5 max-w-full justify-start text-left whitespace-normal"
              >
                {alertLabel(alert.kind)}
              </Badge>
              <time
                dateTime={alert.startedAt}
                className="ml-auto text-xs text-muted-foreground tabular-nums"
              >
                {m.alert_started_at({ time: formatDateTime(alert.startedAt) })}
              </time>
            </li>
          ))}
        </ul>
      )}
    </QueryView>
  );
}

function RecentEvents({ siteId }: { siteId?: string }) {
  const events = useQuery(
    orpc.alerts.events.queryOptions({
      input: { siteId },
      refetchInterval: 30000,
      meta: { background: true },
    }),
  );
  return (
    <QueryView query={events} empty={<EmptyState compact title={m.alert_no_events()} />}>
      {(list) => (
        <ul className="divide-y">
          {list.map((event, index) => {
            const firing = event.status !== "resolved";
            return (
              <li
                key={event.id}
                className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 py-2.5 text-sm animate-enter first:pt-0 last:pb-0 @2xl/panel:grid-cols-[6.5rem_minmax(0,1fr)_auto_auto]"
                style={enterDelay(index)}
              >
                <span className="order-2 justify-self-end @2xl/panel:order-none @2xl/panel:justify-self-start">
                  <StatusDot tone={firing ? "bad" : "good"}>
                    <span className={firing ? "font-medium" : "text-muted-foreground"}>
                      {firing ? m.alert_event_fired() : m.alert_event_resolved()}
                    </span>
                  </StatusDot>
                </span>
                <span className="order-1 min-w-0 font-medium [overflow-wrap:anywhere] @2xl/panel:order-none">
                  {event.siteName}
                </span>
                {/*
                  Phones: the kind and the time share the second line while they fit; a longer
                  kind keeps its full text and the time drops to a line of its own.
                */}
                <span className="order-3 col-span-2 flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 @2xl/panel:order-none @2xl/panel:contents">
                  <Badge
                    size="sm"
                    tone="neutral"
                    className="h-auto min-h-5 max-w-full justify-start text-left whitespace-normal"
                  >
                    {alertLabel(event.kind)}
                  </Badge>
                  <time
                    dateTime={event.occurredAt}
                    className="ml-auto shrink-0 text-xs whitespace-nowrap text-muted-foreground tabular-nums @2xl/panel:justify-self-end"
                  >
                    {formatDateTime(event.occurredAt)}
                  </time>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </QueryView>
  );
}
