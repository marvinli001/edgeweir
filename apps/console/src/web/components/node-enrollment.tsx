import {
  type ConsoleUrlWarning,
  type EnrollmentTokenResult,
  type EnrollmentTokenStatus,
  isPlainHttp,
  type NodeChannelCheck,
  urlHostScope,
} from "@edgeweir/contract";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { Spinner } from "@/components/layout/spinner";
import { LinkButton } from "@/components/link-button";
import { SafetyNote } from "@/components/safety-note";
import { ErrorState, QueryView } from "@/components/states";
import { Dot, type StatusTone } from "@/components/status-dot";
import { m } from "@/lib/i18n";
import { nodeHref } from "@/lib/node-views";
import { orpc } from "@/lib/orpc";
import { workspaceLink } from "@/lib/workspace-link";

const urlWarningText = (warning: ConsoleUrlWarning) =>
  ({
    console_url_local: m.url_warning_console_url_local,
    console_url_private: m.url_warning_console_url_private,
    console_url_http: m.url_warning_console_url_http,
    node_api_url_local: m.url_warning_node_api_url_local,
    node_api_url_private: m.url_warning_node_api_url_private,
  })[warning]();

/** One line per URL that nodes on other networks may not reach. */
export function ConsoleUrlWarnings({ warnings }: { warnings: readonly ConsoleUrlWarning[] }) {
  if (warnings.length === 0) return null;
  return (
    <div className="flex flex-col gap-1">
      {warnings.map((warning) => (
        <SafetyNote
          key={warning}
          className="flex items-center gap-1.5"
          data-testid="enroll-url-warning"
          data-warning={warning}
        >
          <Dot tone="warn" small />
          {urlWarningText(warning)}
        </SafetyNote>
      ))}
    </div>
  );
}

/**
 * A badge beside a URL that only this machine, or only its private network,
 * reaches, or a public one without TLS.
 */
export function UrlScopeBadge({ url, testId }: { url: string; testId: string }) {
  const scope = urlHostScope(url) ?? (isPlainHttp(url) ? "http" : null);
  if (!scope) return null;
  return (
    <Badge size="sm" tone="neutral" data-testid={testId} data-scope={scope}>
      <Dot tone="warn" small />
      {{ local: m.url_scope_local, private: m.url_scope_private, http: m.url_scope_http }[scope]()}
    </Badge>
  );
}

const CHECK_TONE: Record<NodeChannelCheck["result"], StatusTone> = {
  ok: "good",
  unreachable: "warn",
  mismatch: "warn",
  refused: "idle",
};

const checkText = (result: NodeChannelCheck["result"], line: boolean) =>
  (line
    ? {
        ok: m.node_channel_line_ok,
        unreachable: m.node_channel_line_unreachable,
        mismatch: m.node_channel_line_mismatch,
        refused: m.node_channel_line_refused,
      }
    : {
        ok: m.node_channel_check_ok,
        unreachable: m.node_channel_check_unreachable,
        mismatch: m.node_channel_check_mismatch,
        refused: m.node_channel_check_refused,
      })[result]();

/**
 * The WebSocket entry the console found working when the URL did not, with the switch to it
 * (saving it opens the entry; enrolled nodes and probes follow), or, when it fails too, what
 * else makes the node channel reachable.
 */
function WebSocketCandidate({
  candidate,
  onSwitched,
}: {
  candidate: NonNullable<NodeChannelCheck["candidate"]>;
  onSwitched?: () => void;
}) {
  const save = useMutation({
    ...orpc.settings.setNodeChannel.mutationOptions(),
    meta: {
      invalidates: [orpc.settings.key()],
      success: m.node_channel_switched,
      toastError: true,
    },
    onSuccess: () => onSwitched?.(),
  });
  if (candidate.result !== "ok")
    return (
      <SafetyNote data-testid="node-channel-hint">{m.node_channel_passthrough_hint()}</SafetyNote>
    );
  return (
    <span
      className="flex flex-wrap items-center gap-x-2 gap-y-1 text-sm text-muted-foreground"
      data-testid="node-channel-candidate"
      data-url={candidate.url}
    >
      <Dot tone="good" small />
      <span className="min-w-0 break-all">
        {m.node_channel_websocket_ok({ url: candidate.url })}
      </span>
      <Button
        type="button"
        variant="secondary"
        size="sm"
        disabled={save.isPending}
        onClick={() => save.mutate({ url: candidate.url })}
        data-testid="node-channel-switch"
      >
        {save.isPending ? <Spinner /> : null}
        {m.node_channel_switch()}
      </Button>
    </span>
  );
}

/**
 * The console's own TLS handshake with the node channel URL, as one line:
 * a pulsing dot while it runs, a retry when the request fails. `line`
 * names the node channel and links a failed check to the setting (the
 * add-node dialog). A failed check adds the WebSocket entry's: a switch to
 * it when it works (`onSwitched` after saving), a hint otherwise.
 */
export function NodeChannelCheckStatus({
  line = false,
  onSwitched,
}: {
  line?: boolean;
  onSwitched?: () => void;
}) {
  const check = useQuery({
    ...orpc.settings.nodeChannelCheck.queryOptions(),
    meta: { background: true },
  });
  if (check.isPending) return <Dot tone="idle" pulse small />;
  if (check.isLoadingError || check.isRefetchError)
    return (
      <ErrorState
        title={m.node_channel_check_failed()}
        error={check.error}
        onRetry={() => void check.refetch()}
      />
    );
  const { result, candidate } = check.data;
  const status = (
    <span
      className="flex flex-wrap items-center gap-1.5 text-sm text-muted-foreground"
      data-testid="node-channel-check"
      data-result={result}
    >
      <Dot tone={CHECK_TONE[result]} small />
      {checkText(result, line)}
      {line && result !== "ok" ? (
        <LinkButton to="/system" variant="secondary" size="sm" data-testid="node-channel-fix">
          {m.node_channel_line_fix()}
        </LinkButton>
      ) : null}
    </span>
  );
  if (!candidate) return status;
  return (
    <span className="flex basis-full flex-col gap-1">
      {status}
      <WebSocketCandidate candidate={candidate} onSwitched={onSwitched} />
    </span>
  );
}

type Step = { id: string; label: React.ReactNode; tone: StatusTone; pulse?: boolean };

/** Every step reached: polling can stop. */
function finished(status: EnrollmentTokenStatus | undefined, expired: boolean) {
  if (!status) return false;
  if (!status.usedAt) return expired;
  const node = status.node;
  return (
    !node ||
    (node.online &&
      node.applyState === "applied" &&
      node.dataPlaneHealthy &&
      node.schedulingAddresses.length > 0)
  );
}

const FAR_FUTURE = "9999-12-31T00:00:00.000Z";

/** True once `iso` has passed (re-renders at that moment). */
function usePassed(iso: string): boolean {
  const [passed, setPassed] = React.useState(() => Date.parse(iso) <= Date.now());
  React.useEffect(() => {
    const wait = Date.parse(iso) - Date.now();
    if (wait <= 0) {
      setPassed(true);
      return;
    }
    setPassed(false);
    const timer = setTimeout(() => setPassed(true), Math.min(wait, 2 ** 31 - 1));
    return () => clearTimeout(timer);
  }, [iso]);
  return passed;
}

/**
 * What became of a generated install command: waiting for the node, the
 * token expired, or the enrolled node coming online, applying its
 * configuration, serving and having an address DNS can use.
 */
export function EnrollProgress({
  result,
}: {
  /** Without expiresAt (an SSH install), the token's own expiry from its status. */
  result: Pick<EnrollmentTokenResult, "tokenId"> & { expiresAt?: string };
}) {
  // The expiry can come from the status itself (SSH installs), so the polling reads it
  // through a ref: refetchInterval runs while useQuery is still being called.
  const expiredRef = React.useRef(false);
  const status = useQuery({
    ...orpc.clusters.getEnrollmentToken.queryOptions({ input: { id: result.tokenId } }),
    refetchInterval: (query) => (finished(query.state.data, expiredRef.current) ? false : 3000),
    meta: { background: true },
  });
  const expired = usePassed(result.expiresAt ?? status.data?.expiresAt ?? FAR_FUTURE);
  expiredRef.current = expired;
  const data = status.data;
  const node = data?.node ?? null;
  const used = !!data?.usedAt;
  // The first node changes the sidebar's primary action and the node lists.
  const queryClient = useQueryClient();
  React.useEffect(() => {
    if (used) void queryClient.invalidateQueries({ queryKey: orpc.overview.key() });
  }, [used, queryClient]);
  const reached = (done: boolean, previous: boolean): Pick<Step, "tone" | "pulse"> =>
    done
      ? { tone: "good" }
      : previous && !status.isRefetchError
        ? { tone: "idle", pulse: true }
        : { tone: "idle" };
  const online = !!node?.online;
  const applied = !!node && node.applyState === "applied" && node.appliedRevision > 0;
  const healthy = !!node?.dataPlaneHealthy;
  const addressed = !!node && node.schedulingAddresses.length > 0;
  const steps: Step[] = [
    used
      ? {
          id: "enrolled",
          tone: "good",
          label: (
            <>
              {m.enroll_step_enrolled()}
              {node ? (
                <LinkButton
                  {...workspaceLink(
                    nodeHref(node.id, "overview", {
                      returnTo: `/clusters?cluster=${node.clusterId}`,
                    }),
                  )}
                  variant="secondary"
                  size="sm"
                  className="max-w-full"
                  data-testid="enroll-node-link"
                >
                  <span className="truncate" title={node.name}>
                    {node.name}
                  </span>
                </LinkButton>
              ) : null}
            </>
          ),
        }
      : expired
        ? { id: "expired", tone: "bad", label: m.enroll_step_expired() }
        : {
            id: "waiting",
            tone: "idle",
            pulse: !status.isRefetchError,
            label: m.enroll_step_waiting(),
          },
    { id: "online", label: m.nodes_online(), ...reached(online, !!node) },
    { id: "applied", label: m.enroll_step_applied(), ...reached(applied, online) },
    { id: "healthy", label: m.enroll_step_healthy(), ...reached(healthy, applied) },
    node?.dnsIssue === "no_public_address" && online
      ? { id: "address", tone: "warn", label: m.node_dns_no_public_address() }
      : { id: "address", label: m.enroll_step_address(), ...reached(addressed, healthy) },
  ];
  const queryError = (
    <ErrorState
      title={m.enroll_progress_failed()}
      error={status.error}
      onRetry={() => void status.refetch()}
    />
  );
  return (
    <QueryView query={status} error={() => queryError} loadingClassName="min-h-16">
      {() => (
        <div className="flex flex-col gap-2">
          {status.isRefetchError ? queryError : null}
          <ol
            className="flex flex-col gap-2 rounded-lg p-3 text-sm faint-well"
            data-testid="enroll-progress"
          >
            {steps.map((step, index) => (
              <li
                key={step.id}
                className="flex items-center gap-2 animate-enter"
                style={{ animationDelay: `${index * 40}ms` }}
                data-testid="enroll-step"
                data-step={step.id}
                data-tone={step.tone}
              >
                <Dot tone={step.tone} pulse={step.pulse} />
                <span
                  className={
                    step.tone === "idle" && !step.pulse
                      ? "text-muted-foreground"
                      : "flex min-w-0 flex-wrap items-center gap-1.5"
                  }
                >
                  {step.label}
                </span>
              </li>
            ))}
          </ol>
          {used && online && applied && healthy && addressed ? (
            <div>
              <LinkButton to="/sites" search={{ create: true }} data-testid="enroll-create-site">
                {m.nav_new_site()}
              </LinkButton>
            </div>
          ) : null}
        </div>
      )}
    </QueryView>
  );
}
