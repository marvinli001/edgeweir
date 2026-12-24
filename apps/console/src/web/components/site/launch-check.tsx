import type { DnsPointing, Site, SiteLaunch } from "@edgeweir/contract";
import { RefreshIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/components/arc/button/button";
import { Panel, PanelContent, PanelHeader, PanelTitle } from "@/components/layout/panel";
import { ResourceRow } from "@/components/resource-list";
import { canaryLabel, SiteStatus } from "@/components/site-status";
import { QueryView } from "@/components/states";
import { Dot, type StatusTone } from "@/components/status-dot";
import { useAction } from "@/hooks/use-action";
import { certificateErrorText } from "@/lib/certificate-errors";
import { domainsDetail } from "@/lib/domain-list";
import { formatClockTime, m } from "@/lib/i18n";
import { notPointing } from "@/lib/launch";
import { orpc } from "@/lib/orpc";
import { siteHref } from "@/lib/site-tabs";
import { cn } from "@/lib/utils";
import { workspaceLink } from "@/lib/workspace-link";

/**
 * The site's launch check (sites.launch). DNS lookups take seconds, so it is
 * polled on its own every 30 seconds rather than with the site.
 */
export const useSiteLaunch = (siteId: string) =>
  useQuery(
    orpc.sites.launch.queryOptions({
      input: { id: siteId },
      refetchInterval: 30_000,
      meta: { background: true },
    }),
  );

/**
 * Runs the launch check now instead of at the next poll: every request looks
 * the domains up again. A resolver's cached answer (also "no such name")
 * still holds until its TTL ends.
 */
export function RecheckButton({ queries }: { queries: { refetch: () => Promise<unknown> }[] }) {
  const action = useAction();
  return (
    <Button
      className="icon-button"
      type="button"
      size="sm"
      variant="ghost"
      aria-label={m.site_launch_recheck()}
      title={m.site_launch_recheck()}
      disabled={action.pending}
      onClick={() => void action.run(() => Promise.all(queries.map((query) => query.refetch())))}
      data-testid="launch-recheck"
    >
      <HugeiconsIcon
        icon={RefreshIcon}
        strokeWidth={2}
        className={cn(action.pending && "animate-spin motion-reduce:animate-none")}
      />
    </Button>
  );
}

const POINTING_TONE: Record<DnsPointing, StatusTone> = {
  ok: "good",
  elsewhere: "bad",
  unresolved: "warn",
  unknown: "idle",
  unchecked: "idle",
};

const pointingLabel = (pointing: DnsPointing) =>
  ({
    ok: m.dns_pointing_ok,
    elsewhere: m.dns_pointing_elsewhere,
    unresolved: m.dns_pointing_unresolved,
    unknown: m.dns_pointing_unknown,
    unchecked: m.dns_pointing_unchecked,
  })[pointing]();

/** A domain's pointing state: dot and label. */
export function PointingStatus({ pointing }: { pointing: DnsPointing }) {
  return (
    <span
      className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground"
      data-testid="dns-pointing"
      data-pointing={pointing}
    >
      <Dot tone={POINTING_TONE[pointing]} small />
      {pointingLabel(pointing)}
    </span>
  );
}

type LaunchItem = {
  tone: StatusTone;
  label: string;
  detail: string;
  /** The detail on hover: with the Punycode names when it shows Unicode ones. */
  title?: string;
};

function dnsItem(launch: SiteLaunch): LaunchItem {
  // `.a.com` and `~pattern` domains name no host to look up: not counted.
  const total = launch.domains.filter((d) => d.pointing !== "unchecked").length;
  // Only such domains: nothing was checked.
  if (total === 0) return { tone: "idle" as const, label: m.dns_pointing_unchecked(), detail: "" };
  const ok = launch.domains.filter((d) => d.pointing === "ok").length;
  const failing = notPointing(launch).map((d) => d.name);
  const tone: StatusTone = ok === total ? "good" : failing.length ? "warn" : "idle";
  return { tone, label: m.site_launch_dns({ ok, total }), ...domainsDetail(failing) };
}

function certificateItem({ certificate }: SiteLaunch): LaunchItem {
  switch (certificate.state) {
    case "none":
      return { tone: "idle" as const, label: m.site_launch_cert_none(), detail: "" };
    case "covered":
      return { tone: "good" as const, label: m.site_launch_cert_covered(), detail: "" };
    case "uncovered":
      return {
        tone: "warn" as const,
        label: m.site_launch_cert_uncovered(),
        ...domainsDetail(certificate.uncovered),
      };
    case "issuing":
      return { tone: "warn" as const, label: m.site_launch_cert_issuing(), detail: "" };
    case "failed":
      return {
        tone: "bad" as const,
        label: m.site_launch_cert_failed(),
        detail: certificateErrorText(certificate.error),
      };
    case "expired":
      return { tone: "bad" as const, label: m.site_launch_cert_expired(), detail: "" };
  }
}

function nodesItem(site: Site) {
  const { delivery } = site;
  const { currentNodes: current, totalNodes: total } = delivery;
  if (!site.enabled || delivery.state === "disabled")
    return { tone: "idle" as const, label: m.site_state_disabled(), detail: "" };
  if (total === 0) return { tone: "bad" as const, label: m.site_delivery_no_nodes(), detail: "" };
  const label = m.site_launch_nodes({ current, total });
  if (delivery.state === "live") return { tone: "good" as const, label, detail: "" };
  const canary = canaryLabel(delivery) && delivery.canary;
  return {
    tone: "warn" as const,
    label,
    detail: !canary
      ? ""
      : canary.autoPromote
        ? m.site_launch_canary({ time: formatClockTime(canary.endsAt) })
        : m.site_launch_canary_waiting(),
  };
}

function LaunchRow({
  item,
  link,
  testId,
  pulse,
}: {
  item: LaunchItem;
  link: React.ComponentProps<typeof ResourceRow>["link"];
  testId: string;
  pulse?: boolean;
}) {
  return (
    <ResourceRow
      icon={<Dot tone={item.tone} pulse={pulse && item.tone === "warn"} />}
      link={link}
      testId={testId}
    >
      <span className="shrink-0">{item.label}</span>
      {item.detail ? (
        <span
          className="ml-auto min-w-0 truncate text-xs text-muted-foreground"
          title={item.title ?? item.detail}
        >
          {item.detail}
        </span>
      ) : null}
    </ResourceRow>
  );
}

/** "Launch check" on the site overview: DNS, certificate and nodes, each linking to its fix. */
export function LaunchCheck({ site }: { site: Site }) {
  const launch = useSiteLaunch(site.id);
  return (
    <Panel data-testid="launch-check">
      <PanelHeader className="flex flex-row items-center gap-3">
        <PanelTitle className="flex-1">{m.scope_site_status()}</PanelTitle>
        <SiteStatus site={site} />
      </PanelHeader>
      <PanelContent>
        <div className="flex items-center justify-between gap-2 text-sm text-muted-foreground">
          {m.site_launch_title()}
          <RecheckButton queries={[launch]} />
        </div>
        <QueryView query={launch} loadingClassName="min-h-33">
          {(data) => (
            <ul className="flex flex-col animate-enter [&>li:last-child>a]:border-b-0">
              <LaunchRow
                item={dnsItem(data)}
                link={workspaceLink(siteHref(site.id, "domains"), true)}
                testId="launch-dns"
              />
              <LaunchRow
                item={certificateItem(data)}
                link={workspaceLink(siteHref(site.id, "https"), true)}
                testId="launch-certificate"
              />
              <LaunchRow
                item={nodesItem(site)}
                link={{ to: "/clusters", search: { cluster: site.clusterId } }}
                testId="launch-nodes"
                pulse
              />
            </ul>
          )}
        </QueryView>
      </PanelContent>
    </Panel>
  );
}
