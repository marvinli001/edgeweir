import { type RuleDto, type SimulationInput, siteRuleInput } from "@edgeweir/contract";
import { phases } from "@edgeweir/rule-engine";
import { useMutation } from "@tanstack/react-query";
import { type ReactNode, useContext, useState } from "react";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import { Switch } from "@/components/arc/switch/switch";
import { OptionSelect } from "@/components/form-select";
import {
  Collapsible,
  CollapsibleArrow,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/layout/collapsible";
import { Field, FieldLabel } from "@/components/layout/form";
import { SafetyNote } from "@/components/safety-note";
import { actionLabel, kinds, phaseLabel, ruleIssueText } from "@/components/site/rules/labels";
import { SiteWorkspaceContext } from "@/components/site/site-workspace-context";
import { EmptyState } from "@/components/states";
import { blockReasonLabel } from "@/lib/access-logs";
import { m } from "@/lib/i18n";
import { client, errorMessage } from "@/lib/orpc";
import { candidateFor, traceRows } from "@/lib/replay";
import { cn } from "@/lib/utils";

type Result = Awaited<ReturnType<typeof client.rules.simulate>>;
type Step = Result["baseline"]["steps"][number];

export function ReplayWorkspace({
  siteId,
  rows,
  initial,
  children,
}: {
  siteId?: string;
  rows: RuleDto[];
  initial: RuleDto[];
  children: ReactNode;
}) {
  const workspace = useContext(SiteWorkspaceContext);
  const { replayRef, replayTime } = workspace?.search ?? {};
  const [expanded, expand] = useState(!!(replayRef && replayTime));
  if (!siteId) return children;
  const source: SimulationInput["source"] | undefined =
    replayRef && replayTime ? { kind: "log", ref: replayRef, time: replayTime } : undefined;
  return (
    <div className="@container/replay">
      <div
        className={cn(
          "grid min-w-0 gap-4",
          expanded && "@min-[64rem]/replay:grid-cols-[minmax(0,1fr)_23rem]",
        )}
      >
        <aside
          className={cn(
            "min-w-0 self-start rounded-lg border bg-card",
            expanded &&
              "@min-[64rem]/replay:sticky @min-[64rem]/replay:top-20 @min-[64rem]/replay:col-start-2 @min-[64rem]/replay:row-start-1 @min-[64rem]/replay:max-h-[calc(100dvh-7rem)] @min-[64rem]/replay:overflow-y-auto",
          )}
        >
          <Collapsible open={expanded} onOpenChange={expand}>
            <CollapsibleTrigger
              className="flex min-h-12 w-full items-center justify-between gap-2 px-4 text-sm font-medium"
              data-testid="replay-toggle"
            >
              {m.replay_title()}
              <CollapsibleArrow />
            </CollapsibleTrigger>
            <CollapsibleContent keepMounted>
              <Replay
                key={`${replayRef}:${replayTime}`}
                siteId={siteId}
                log={source}
                rows={rows}
                initial={initial}
              />
            </CollapsibleContent>
          </Collapsible>
        </aside>
        <div className="min-w-0">{children}</div>
      </div>
    </div>
  );
}

function Replay({
  siteId,
  rows,
  initial,
  log,
}: {
  siteId: string;
  rows: RuleDto[];
  initial: RuleDto[];
  log?: SimulationInput["source"];
}) {
  const [mode, setMode] = useState<SimulationInput["mode"]>("pipeline");
  const [target, pick] = useState("");
  const [path, updatePath] = useState("/");
  const [method, setMethod] = useState("GET");
  const [only, filter] = useState(false);
  const [skips, include] = useState(false);
  const [useLog, selectLog] = useState(!!log);
  const [query, setQuery] = useState("");
  const [body, setBody] = useState("");
  const [ip, setIp] = useState("");
  const [host, setHost] = useState("");
  const row =
    rows.find((r) => r.id === target) ??
    rows.find((r) => JSON.stringify(initial.find((s) => s.id === r.id)) !== JSON.stringify(r)) ??
    rows[0];
  const saved = initial.some((r) => r.id === row?.id);
  const source: SimulationInput["source"] =
    log && useLog
      ? log
      : {
          kind: "synthetic",
          sample: {
            host: host || undefined,
            method,
            rawPath: path,
            query,
            ip: ip || undefined,
            body: body || undefined,
          },
        };
  const inputKey = JSON.stringify([row, source, mode]);
  const simulation = useMutation({
    mutationFn: async () => {
      return {
        inputKey,
        result: await client.rules.simulate({
          id: siteId,
          mode,
          source,
          ruleId: saved ? row?.id : undefined,
          candidate: row ? candidateFor(row, saved) : undefined,
        }),
      };
    },
    gcTime: 0,
    retry: false,
  });
  const data = simulation.data?.inputKey === inputKey ? simulation.data.result : null;
  const parsed = row && siteRuleInput.safeParse(row);
  const pending = simulation.isPending;
  return (
    <div className="grid min-w-0 gap-4 border-t p-4 text-sm">
      {log && <Toggle id="replay-log" text={m.replay_log()} on={useLog} change={selectLog} />}
      {source.kind === "log" ? (
        <time dateTime={source.time}>{new Date(source.time).toLocaleString()}</time>
      ) : (
        <div className="grid gap-2">
          <div className="flex gap-2">
            <OptionSelect
              className="w-28"
              value={method}
              options={["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"].map((v) => ({
                value: v,
                label: v,
              }))}
              onChange={setMethod}
              label={m.replay_method()}
            />
            <Input
              aria-label={m.replay_path()}
              value={path}
              maxLength={8192}
              onChange={(e) => updatePath(e.target.value)}
            />
          </div>
          <Input
            placeholder={m.replay_sample_host()}
            aria-label={m.replay_sample_host()}
            value={host}
            onChange={(e) => setHost(e.target.value)}
          />
          <Input
            placeholder={m.replay_query()}
            aria-label={m.replay_query()}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
          <Input
            placeholder={m.replay_ip()}
            aria-label={m.replay_ip()}
            value={ip}
            onChange={(e) => setIp(e.target.value)}
          />
          <Input
            placeholder={m.replay_body()}
            aria-label={m.replay_body()}
            autoComplete="off"
            value={body}
            maxLength={16384}
            onChange={(e) => setBody(e.target.value)}
          />
        </div>
      )}
      <fieldset className="flex gap-2" aria-label={m.replay_mode()}>
        {(["single", "pipeline"] as const).map((v) => (
          <Button
            key={v}
            type="button"
            size="sm"
            variant="secondary"
            aria-pressed={mode === v}
            disabled={v === "single" && !row}
            className={cn(mode === v && "border-primary/40 bg-wash")}
            onClick={() => setMode(v)}
            data-testid={`replay-${v}`}
          >
            {v === "single" ? m.replay_single() : m.replay_pipeline()}
          </Button>
        ))}
      </fieldset>
      {rows.length > 1 && <SafetyNote>{m.replay_only_one()}</SafetyNote>}
      {row && (
        <Field>
          <FieldLabel htmlFor="replay-rule">{m.replay_target()}</FieldLabel>
          <OptionSelect
            id="replay-rule"
            testId="replay-rule"
            value={row.id}
            onChange={pick}
            options={rows.map((r) => ({ value: r.id, label: r.name || m.rules_new() }))}
          />
        </Field>
      )}
      <Button
        type="button"
        loading={pending}
        disabled={pending || parsed?.success === false || (!row && mode === "single")}
        data-testid="replay-run"
        onClick={() => simulation.mutate()}
      >
        {m.replay_run()}
      </Button>
      {row && parsed && !parsed.success && (
        <SafetyNote>{ruleIssueText(row, parsed.error.issues[0])}</SafetyNote>
      )}
      {simulation.error && (
        <div role="alert" className="break-words text-danger">
          {errorMessage(simulation.error)}
        </div>
      )}
      {simulation.data && !data && <SafetyNote>{m.replay_stale()}</SafetyNote>}
      {data && (
        <div className="grid min-w-0 gap-3" data-testid="replay-result" aria-live="polite">
          {data.observed && (
            <div className="grid gap-1 rounded-md bg-wash p-3" data-testid="replay-observed">
              <SafetyNote>{m.replay_recorded()}</SafetyNote>
              <strong>
                {m.replay_history()} · {data.observed.status}
              </strong>
              {data.observed.blockReason && (
                <span>{blockReasonLabel(data.observed.blockReason)}</span>
              )}
              <span>{data.observed.wafBlocked ? m.replay_blocked() : m.replay_not_blocked()}</span>
              {!!data.observed.wafRuleIds.length && (
                <code className="break-words">{data.observed.wafRuleIds.join(", ")}</code>
              )}
            </div>
          )}
          <SafetyNote>{m.replay_offline({ revision: data.revision })}</SafetyNote>
          {!!data.missingFields.length && (
            <div className="break-all" data-testid="replay-missing">
              {m.replay_missing()} · {data.missingFields.join(", ")}
            </div>
          )}
          {(data.baseline.truncated || data.candidate?.truncated) && (
            <SafetyNote>{m.replay_truncated()}</SafetyNote>
          )}
          <Toggle id="replay-only" text={m.replay_only()} on={only} change={filter} />
          <Toggle id="replay-skips" text={m.replay_skips()} on={skips} change={include} />
          <Timeline data={data} rows={rows} draft={row} only={only} skips={skips} />
        </div>
      )}
    </div>
  );
}

function Toggle({
  id,
  text,
  on,
  change,
}: {
  id: string;
  text: string;
  on: boolean;
  change: (value: boolean) => void;
}) {
  return (
    <Field orientation="horizontal">
      <Switch id={id} checked={on} onCheckedChange={change} />
      <FieldLabel htmlFor={id}>{text}</FieldLabel>
    </Field>
  );
}
function describe(code: string) {
  const action = Object.values(kinds)
    .flat()
    .find((k) => k === code);
  if (action) return actionLabel(action);
  const phase = phases.find((p) => p === code);
  if (phase) return phaseLabel(phase);
  const labels: Record<string, () => string> = {
    geo: m.replay_step_geo,
    lists: m.replay_step_lists,
    hotlink: m.replay_step_hotlink,
    user_agent: m.replay_step_user_agent,
    api_security: m.replay_step_api_security,
    extension: m.replay_step_extension,
    extension_late: m.replay_step_extension_late,
    body_limit: m.replay_step_body_limit,
    ai_crawl: m.replay_step_ai_crawl,
    bulk_redirect: m.replay_step_bulk_redirect,
    bulk: m.replay_step_bulk,
    node_endpoint: m.replay_step_node_endpoint,
    reserved: m.replay_step_reserved,
    https_redirect: m.replay_step_https_redirect,
    pass: m.replay_step_pass,
    invalid_header: m.replay_step_invalid_header,
    unknown_or_invalid_target: m.replay_step_unknown_or_invalid_target,
    unknown_query: m.replay_step_unknown_query,
    value_error: m.replay_step_value_error,
    off: m.replay_step_off,
    detect: m.replay_step_detect,
    fork: m.replay_step_fork,
    true: m.replay_yes,
    false: m.replay_no,
    unknown: m.replay_unknown,
    disabled: m.replay_disabled,
    continue: m.replay_continue,
    not_executed: m.replay_not_run,
    terminated: m.replay_terminated,
    no_response: m.replay_no_response,
    scope_end: m.replay_scope_end,
    rate_limits: m.replay_rate_skip,
    dynamic: m.replay_dynamic,
    branch_limit: m.replay_limit,
    missing: m.replay_missing,
    masked: m.replay_masked,
    truncated: m.replay_truncated,
    empty: m.replay_empty,
    present: m.replay_present,
    crs: m.replay_crs,
    admission: m.replay_admission,
    bans: m.replay_bans,
    maintenance: m.replay_maintenance,
    auth: m.replay_auth,
    protection: m.replay_protection,
  };
  if (code.startsWith("fork_from_")) return m.replay_fork({ branch: code.slice(10) });
  return Object.hasOwn(labels, code) ? (labels[code]?.() ?? code) : code;
}
function Evidence({ step }: { step?: Step }) {
  if (!step) return <span>{m.replay_absent()}</span>;
  return (
    <div className="grid min-w-0 content-start gap-1 break-words">
      <span>
        {step.match === undefined ? null : `${describe(String(step.match))} · `}
        {describe(step.action)} {step.status}
      </span>
      {step.reason && <span className="text-muted-foreground">{describe(step.reason)}</span>}
      {Object.entries(step.fields ?? {}).map(([name, state]) => (
        <div className="break-all text-xs" key={name}>
          <code>{name}</code> · {state === "disabled" ? m.replay_collection_off() : describe(state)}
        </div>
      ))}
      {Array.from(new Set(step.changes)).map((name) => (
        <code key={name} className="break-all text-xs">
          {name}
        </code>
      ))}
    </div>
  );
}
function Timeline({
  data,
  rows,
  draft,
  only,
  skips,
}: {
  data: Result;
  rows: RuleDto[];
  draft?: RuleDto;
  only: boolean;
  skips: boolean;
}) {
  const pairs = traceRows(
    data.baseline.steps,
    data.candidate?.steps ?? [],
    data.differences,
    data.firstDifference,
    only,
    skips,
  );
  const columns = data.candidate ? "grid grid-cols-2 gap-3" : "grid gap-2";
  return (
    <div className="grid min-w-0 gap-2">
      <div className={columns}>
        {[data.baseline, data.candidate].map(
          (result, i) =>
            result && (
              <div key={i ? m.replay_draft() : m.replay_current()} className="grid gap-1">
                <strong>{i ? m.replay_draft() : m.replay_current()}</strong>
                <span>
                  {describe(result.action)} {result.status}
                </span>
              </div>
            ),
        )}
      </div>
      {data.firstDifference && !pairs.some((p) => p.first) && (
        <SafetyNote>
          {m.replay_first()} ·{" "}
          {data.firstDifference === "outcome"
            ? m.replay_outcome()
            : (rows.find((r) => r.id === data.firstDifference)?.name ??
              describe(data.firstDifference))}
        </SafetyNote>
      )}
      {!pairs.length && (
        <EmptyState
          title={only && !data.differences.length ? m.replay_same() : m.replay_no_steps()}
        />
      )}
      <ol className="grid gap-2">
        {pairs.map((pair) => {
          const step = pair.right ?? pair.left;
          if (!step) return null;
          const rule =
            step.scope === "site"
              ? step.ruleId === "draft"
                ? draft
                : rows.find((r) => r.id === step.ruleId)
              : undefined;
          const phase = describe(step.phase);
          return (
            <li
              key={pair.key}
              data-testid={pair.first ? "replay-first" : "replay-step"}
              className={cn(
                "grid min-w-0 gap-2 rounded-md border p-3",
                pair.first && "border-primary/50 bg-wash",
              )}
            >
              {pair.changed && (
                <span className="text-xs font-medium">
                  {pair.first ? m.replay_first() : m.replay_changed()}
                </span>
              )}
              <div className="text-xs text-muted-foreground">
                {phase} · {m.replay_branch({ branch: step.branch })}
                {step.scope === "platform" && ` · ${m.replay_platform()}`}
              </div>
              {rule && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="min-w-0 justify-start"
                  onClick={() =>
                    document.getElementById(`rule-row-${rule.id}`)?.querySelector("input")?.focus()
                  }
                >
                  <span className="truncate">{rule.name || m.rules_new()}</span>
                </Button>
              )}
              <div className={columns}>
                <Evidence step={pair.left} />
                {data.candidate && <Evidence step={pair.right} />}
              </div>
            </li>
          );
        })}
      </ol>
    </div>
  );
}
