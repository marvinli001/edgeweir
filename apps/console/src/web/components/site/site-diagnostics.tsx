import type { DiagnosticResult, LogEntry } from "@edgeweir/contract";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import * as React from "react";
import { Button } from "@/components/arc/button/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/arc/dialog/dialog";
import { Input } from "@/components/arc/input/input";
import { Field, FieldLabel } from "@/components/layout/form";
import { Spinner } from "@/components/layout/spinner";
import { ErrorState, QueryView } from "@/components/states";
import { useAction } from "@/hooks/use-action";
import { downloadText } from "@/lib/browser";
import { formatDateTime, m } from "@/lib/i18n";
import { client, orpc } from "@/lib/orpc";
import { siteHref, siteTabLabel } from "@/lib/site-tabs";
import { workspaceLink } from "@/lib/workspace-link";

const messages = m as unknown as Record<string, (() => string) | undefined>;
const label = (value: string) =>
  messages[`diag_${value === "warning" ? "warning_state" : value.toLowerCase()}`]?.() ?? value;

function exportSummary(result: DiagnosticResult) {
  const { run, createdAt, mode, state, checks } = result;
  const summary = checks.map(({ name, reason, state, observedAt, nextAction }) => ({
    name,
    reason,
    state,
    observedAt,
    nextAction,
  }));
  downloadText(
    `diagnostic-${run}.json`,
    JSON.stringify({ run, createdAt, mode, state, checks: summary }, null, 2),
    "application/json",
  );
}

export function SiteDiagnostics({
  id,
  initialHost,
  sample,
}: {
  id: string;
  initialHost: string;
  sample?: LogEntry;
}) {
  const [open, setOpen] = React.useState(false);
  const [host, setHost] = React.useState(initialHost);
  const [run, setRun] = React.useState("");
  const [selected, setSelected] = React.useState<string>();
  const [error, setError] = React.useState<unknown>();
  const action = useAction();
  const query = useQuery(
    orpc.sites.diagnostic.queryOptions({
      input: { id, run },
      enabled: open && !!run,
      gcTime: 0,
      retry: false,
      meta: { background: true },
      refetchInterval: (q) => (q.state.data?.state === "running" ? 500 : false),
    }),
  );
  const busy =
    action.pending ||
    (!!run && query.isPending) ||
    (!query.isRefetchError && query.data?.state === "running");
  function perform(work: () => Promise<unknown>) {
    setError(null);
    void action.run(work).catch(setError);
  }
  function start(confirmRun?: string, requestRef?: string) {
    const ref = confirmRun ? selected : requestRef;
    setSelected(ref);
    perform(async () => {
      const result = await client.sites.diagnose({
        id,
        host,
        mode: confirmRun ? "active" : "passive",
        confirmRun,
        ...(sample
          ? {
              range: 1440,
              ...(ref
                ? { requestRef: ref }
                : sample.requestId
                  ? { requestId: sample.requestId }
                  : { requestRef: sample.id }),
            }
          : {}),
      });
      setRun(result.run);
    });
  }
  return (
    <>
      <Button
        type="button"
        variant="secondary"
        onClick={() => {
          setOpen(true);
          if (host && !run) start();
        }}
      >
        {m.diag_start()}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>{m.diag_title()}</DialogTitle>
          </DialogHeader>
          <div className="flex items-end gap-2">
            <Field className="min-w-0 flex-1">
              <FieldLabel>{m.diag_host()}</FieldLabel>
              <Input
                value={host}
                disabled={busy || !!sample}
                onChange={(e) => {
                  setRun("");
                  setHost(e.target.value);
                }}
              />
            </Field>
            <Button type="button" disabled={busy || !host.trim()} onClick={() => start()}>
              {action.pending ? <Spinner /> : null}
              {m.diag_passive()}
            </Button>
          </div>
          {error ? <ErrorState error={error} /> : null}
          {run ? (
            <QueryView query={query}>
              {(result) => (
                <div className="grid min-w-0 gap-3 text-sm">
                  <div className="flex flex-wrap items-center gap-2" aria-live="polite">
                    <span>{label(result.state)}</span>
                    <span>
                      {m.diag_coverage({
                        count: result.plan.targets.length,
                        total: result.plan.total,
                      })}
                    </span>
                    {result.state === "running" ? (
                      <Button
                        type="button"
                        variant="secondary"
                        disabled={action.pending}
                        onClick={() =>
                          perform(async () => {
                            await client.sites.cancelDiagnostic({ id, run });
                            await query.refetch();
                          })
                        }
                      >
                        {m.common_cancel()}
                      </Button>
                    ) : (
                      <Button
                        type="button"
                        variant="ghost"
                        disabled={busy}
                        onClick={() =>
                          perform(async () =>
                            exportSummary(await client.sites.diagnostic({ id, run })),
                          )
                        }
                      >
                        {m.diag_export()}
                      </Button>
                    )}
                  </div>
                  {result.mode === "passive" &&
                  result.plan.targets.length > 0 &&
                  ["failed", "partial", "succeeded"].includes(result.state) ? (
                    <div className="grid gap-2 rounded-md border p-3">
                      <span>{m.diag_warning({ count: result.plan.targets.length })}</span>
                      <code className="break-all">
                        {result.plan.targets.map((t) => (
                          <span className="block" key={t.node}>
                            {t.address} · {result.plan.port} ·{" "}
                            {t.http ? `HEAD ${result.plan.path}` : m.diag_tls()}
                          </span>
                        ))}
                      </code>
                      <Button type="button" disabled={busy} onClick={() => start(run)}>
                        {m.diag_active()}
                      </Button>
                    </div>
                  ) : null}
                  <ol className="min-w-0 divide-y">
                    {result.checks.map((c) => (
                      <li
                        key={[
                          c.name,
                          c.source,
                          c.requestRef,
                          c.reason,
                          c.observed,
                          c.observedAt,
                        ].join("/")}
                        className="grid gap-1 py-2 break-all"
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span
                            className={c.state === "failed" ? "text-destructive" : "font-medium"}
                          >
                            {label(c.name)} · {label(c.state)}
                          </span>
                          <span>{label(c.reason)}</span>
                          <Link
                            className="ml-auto underline"
                            {...workspaceLink(
                              c.nextAction === "clusters"
                                ? "/clusters"
                                : siteHref(id, c.nextAction),
                            )}
                          >
                            {c.nextAction === "clusters"
                              ? m.nav_clusters()
                              : siteTabLabel(c.nextAction)}
                          </Link>
                        </div>
                        <span className="text-xs text-muted-foreground">
                          {formatDateTime(c.observedAt)} · {c.source}
                        </span>
                        {c.expected ? <span>{m.diag_expected({ value: c.expected })}</span> : null}
                        {c.observed ? <code className="text-xs">{c.observed}</code> : null}
                        {c.name === "protection" && c.requestRef && sample ? (
                          <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            disabled={busy}
                            onClick={() => start(undefined, c.requestRef)}
                          >
                            {m.diag_pick()}
                          </Button>
                        ) : null}
                      </li>
                    ))}
                  </ol>
                </div>
              )}
            </QueryView>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  );
}
