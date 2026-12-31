import type {
  DnsBindingInput,
  DnsLine,
  DnsResolutionLine,
  DnsRevision,
  Node,
  NodeGroup,
} from "@edgeweir/contract";
import { DNS_LINES, dnsBindingInput, providerLines } from "@edgeweir/contract";
import {
  Add01Icon,
  ArrowDown01Icon,
  ArrowUp01Icon,
  Cancel01Icon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import { CardTable } from "@/components/clusters/card-table";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { CodeBlock } from "@/components/copy-button";
import { DisabledHint } from "@/components/disabled-hint";
import { DnsHeldBack } from "@/components/dns-protection";
import { DraftForm } from "@/components/draft-form";
import { FormSelect, OptionSelect } from "@/components/form-select";
import { Field, FieldLabel, FieldLegend, FieldSet } from "@/components/layout/form";
import { Panel, PanelContent, PanelHeader, PanelTitle } from "@/components/layout/panel";
import { Spinner } from "@/components/layout/spinner";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/layout/table";
import { SafetyNote } from "@/components/safety-note";
import { NumberField, SwitchField } from "@/components/site/fields";
import { SaveBar } from "@/components/site/save-site";
import { combineQueries, EmptyState, QueryView } from "@/components/states";
import { StatusDot, type StatusTone } from "@/components/status-dot";
import { formatDateTime, m } from "@/lib/i18n";
import { splitList } from "@/lib/lists";
import { client, errorMessage, orpc } from "@/lib/orpc";
import { toast } from "@/lib/toast";
import {
  dnsRevisionReason,
  modeLabel,
  resolutionLineLabel,
  revisionError,
  statusLabel,
} from "./labels";

/** The DNS tab of a cluster: binding, records (or the manual list and zone file), revisions. */
export function ClusterDns({ clusterId }: { clusterId: string }) {
  const binding = useQuery(
    orpc.dns.binding.queryOptions({
      input: { clusterId },
      refetchInterval: 10_000,
      meta: { background: true },
    }),
  );
  const providers = useQuery(orpc.dns.providers.queryOptions());
  const groups = useQuery(orpc.nodeGroups.list.queryOptions({ input: { clusterId } }));
  const nodes = useQuery(orpc.nodes.list.queryOptions({ input: { clusterId } }));
  return (
    <QueryView query={combineQueries(binding, providers, groups, nodes)}>
      {([state, providerList, groupList, nodeList]) => (
        <div className="flex flex-col gap-4" data-testid="cluster-dns">
          {state.blocked ? <DnsHeldBack clusterId={clusterId} blocked={state.blocked} /> : null}
          <BindingEditor
            key={`${state.binding.updatedAt}-${state.binding.mode}`}
            clusterId={clusterId}
            initial={{
              mode: state.binding.mode,
              providerId: state.binding.providerId,
              domain: state.binding.domain,
              ttl: state.binding.ttl,
              lines: state.binding.lines,
              lineAliases: state.binding.lineAliases,
            }}
            providers={providerList.items}
            groups={groupList.filter((g) => g.clusterId === clusterId)}
            nodes={nodeList.filter((n) => n.clusterId === clusterId)}
          />
          {state.binding.mode === "manual" ? (
            <ManualRecords clusterId={clusterId} updatedAt={state.binding.updatedAt} />
          ) : state.binding.mode === "auto" ? (
            <CurrentRecords clusterId={clusterId} state={state} />
          ) : null}
          <Revisions clusterId={clusterId} />
        </div>
      )}
    </QueryView>
  );
}

type BindingState = Awaited<ReturnType<typeof client.dns.binding>>;

function BindingEditor({
  clusterId,
  initial,
  providers,
  groups,
  nodes,
}: {
  clusterId: string;
  initial: DnsBindingInput;
  providers: { id: string; name: string; zone: string; provider: string }[];
  groups: NodeGroup[];
  nodes: Node[];
}) {
  const [draft, setDraft] = React.useState(initial),
    [error, setError] = React.useState<string | null>(null);
  const save = useMutation({
    ...orpc.dns.saveBinding.mutationOptions(),
    meta: { invalidates: [orpc.dns.key()] },
  });
  const account = providers.find((p) => p.id === draft.providerId);
  // Without an account (manual records) every line can be created by hand.
  const supported: readonly DnsResolutionLine[] = account
    ? providerLines(account.provider)
    : DNS_LINES;
  const defaultOnly = supported.length === 1;
  const patchLine = (index: number, change: Partial<DnsLine>) =>
    setDraft({
      ...draft,
      lines: draft.lines.map((line, i) => (i === index ? { ...line, ...change } : line)),
    });
  return (
    <Panel>
      <DraftForm
        dirty={JSON.stringify(draft) !== JSON.stringify(initial)}
        pending={save.isPending}
        error={error}
        className="flex flex-col gap-4"
        onSubmit={async () => {
          setError(null);
          const parsed = dnsBindingInput.safeParse(draft);
          if (!parsed.success) {
            setError(m.error_dns_policy_invalid());
            return;
          }
          try {
            const result = await save.mutateAsync({ clusterId, binding: parsed.data });
            toast.success(result ? m.dns_saved({ revision: result.revision }) : m.common_saved());
          } catch (e) {
            setError(errorMessage(e));
          }
        }}
      >
        <PanelHeader>
          <PanelTitle>{m.dns_binding_title()}</PanelTitle>
        </PanelHeader>
        <PanelContent className="grid gap-5">
          <div className="grid gap-4 @xl/panel:grid-cols-2">
            <FormSelect
              id="dns-binding-mode"
              label={m.dns_mode()}
              value={draft.mode}
              onChange={(mode) => setDraft({ ...draft, mode: mode as DnsBindingInput["mode"] })}
              options={(["off", "manual", "auto"] as const).map((mode) => ({
                value: mode,
                label: modeLabel(mode),
              }))}
            />
            {draft.mode !== "off" ? (
              <FormSelect
                id="dns-binding-account"
                label={m.dns_account()}
                value={draft.providerId ?? "none"}
                options={[
                  ...(draft.mode === "manual"
                    ? [{ value: "none", label: m.dns_account_none() }]
                    : []),
                  ...providers.map((p) => ({ value: p.id, label: p.name })),
                ]}
                onChange={(value) => {
                  const providerId = value === "none" ? null : value;
                  const next = providers.find((p) => p.id === providerId);
                  const lines = next ? providerLines(next.provider) : DNS_LINES;
                  // Lines the new provider lacks fall back to the default line.
                  setDraft({
                    ...draft,
                    providerId,
                    lines: draft.lines.map((line) =>
                      lines.includes(line.resolutionLine)
                        ? line
                        : { ...line, resolutionLine: "default" },
                    ),
                  });
                }}
              />
            ) : null}
            {draft.mode !== "off" ? (
              <>
                <Field>
                  <FieldLabel htmlFor="dns-binding-zone">{m.dns_zone()}</FieldLabel>
                  {/* The account's zone, a value rather than a field: shown in a well. */}
                  <output
                    id="dns-binding-zone"
                    className="flex h-8 min-w-0 items-center truncate rounded-lg px-2.5 font-mono text-sm faint-well"
                  >
                    {account?.zone ?? "—"}
                  </output>
                </Field>
                <Field>
                  <FieldLabel htmlFor="dns-binding-domain">{m.dns_cluster_domain()}</FieldLabel>
                  <Input
                    id="dns-binding-domain"
                    value={draft.domain}
                    placeholder={account ? `cdn.${account.zone}` : undefined}
                    className="font-mono"
                    onChange={(e) =>
                      setDraft({ ...draft, domain: e.target.value.trim().toLowerCase() })
                    }
                  />
                </Field>
                <NumberField
                  id="dns-binding-ttl"
                  label={m.dns_ttl()}
                  value={String(draft.ttl)}
                  min={30}
                  max={3600}
                  onChange={(ttl) => setDraft({ ...draft, ttl: Number(ttl) })}
                />
                <SwitchField
                  id="dns-binding-aliases"
                  label={m.dns_line_aliases()}
                  checked={draft.lineAliases}
                  onCheckedChange={(lineAliases) => setDraft({ ...draft, lineAliases })}
                />
              </>
            ) : null}
          </div>
          {draft.mode !== "off" ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <h3 className="text-sm font-medium">{m.dns_lines()}</h3>
                <DisabledHint
                  reason={
                    groups.every((g) => draft.lines.some((line) => line.nodeGroupId === g.id))
                      ? m.dns_lines_all_used()
                      : draft.lines.length >= 128 && m.dns_lines_limit({ max: 128 })
                  }
                >
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    disabled={
                      groups.every((g) => draft.lines.some((line) => line.nodeGroupId === g.id)) ||
                      draft.lines.length >= 128
                    }
                    onClick={() =>
                      setDraft({
                        ...draft,
                        lines: [
                          ...draft.lines,
                          {
                            name: `line-${draft.lines.length + 1}`,
                            nodeGroupId:
                              groups.find((g) => !draft.lines.some((l) => l.nodeGroupId === g.id))
                                ?.id ?? "",
                            overrides: [],
                            resolutionLine: "default",
                            backupNodeGroupIds: [],
                            minHealthyIps: 1,
                          },
                        ],
                      })
                    }
                    data-testid="dns-line-add"
                  >
                    <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
                    {m.dns_add_line()}
                  </Button>
                </DisabledHint>
              </div>
              {defaultOnly && draft.lines.length ? (
                <SafetyNote data-testid="dns-resolution-default-only">
                  {m.dns_resolution_default_only()}
                </SafetyNote>
              ) : null}
              {draft.lines.map((line, index) => (
                <div
                  key={line.nodeGroupId || index}
                  className="grid gap-4 border-t pt-4 animate-enter"
                  style={{ animationDelay: `${index * 40}ms` }}
                  data-testid="dns-line"
                >
                  <div className="grid gap-3 @xl/panel:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor={`line-name-${index}`}>{m.dns_line_name()}</FieldLabel>
                      <Input
                        id={`line-name-${index}`}
                        value={line.name}
                        onChange={(e) => patchLine(index, { name: e.target.value })}
                      />
                    </Field>
                    <FormSelect
                      id={`line-group-${index}`}
                      label={m.dns_node_group()}
                      value={line.nodeGroupId}
                      options={groups
                        .filter(
                          (g) =>
                            g.id === line.nodeGroupId ||
                            !draft.lines.some((other) => other.nodeGroupId === g.id),
                        )
                        .map((g) => ({ value: g.id, label: g.name }))}
                      onChange={(nodeGroupId) =>
                        patchLine(index, {
                          nodeGroupId,
                          overrides: [],
                          backupNodeGroupIds: line.backupNodeGroupIds.filter(
                            (id) => id !== nodeGroupId,
                          ),
                        })
                      }
                    />
                    <FormSelect
                      id={`line-resolution-${index}`}
                      label={m.dns_resolution_line()}
                      value={line.resolutionLine}
                      options={DNS_LINES.filter(
                        (value) => supported.includes(value) || value === line.resolutionLine,
                      ).map((value) => ({ value, label: resolutionLineLabel(value) }))}
                      onChange={(value) =>
                        patchLine(index, { resolutionLine: value as DnsResolutionLine })
                      }
                      disabled={defaultOnly && line.resolutionLine === "default"}
                      testId="dns-line-resolution"
                    />
                    <NumberField
                      id={`line-min-healthy-${index}`}
                      label={m.dns_min_healthy()}
                      value={String(line.minHealthyIps)}
                      min={1}
                      max={64}
                      step={1}
                      required
                      onChange={(value) => patchLine(index, { minHealthyIps: Number(value) })}
                      testId="dns-line-min-healthy"
                    />
                  </div>
                  <BackupGroups
                    groups={groups.filter((g) => g.id !== line.nodeGroupId)}
                    value={line.backupNodeGroupIds}
                    onChange={(backupNodeGroupIds) => patchLine(index, { backupNodeGroupIds })}
                  />
                  {nodes
                    .filter((n) => n.nodeGroupId === line.nodeGroupId)
                    .map((n) => (
                      <Field key={n.id}>
                        <FieldLabel htmlFor={`line-address-${index}-${n.id}`}>
                          {m.dns_node_address({ name: n.name })}
                        </FieldLabel>
                        {!line.overrides.some((o) => o.nodeId === n.id) && draft.mode === "auto" ? (
                          <span className="text-xs text-muted-foreground">
                            {m.address_preview({
                              v4: n.schedulingLevels.A ?? "—",
                              v6: n.schedulingLevels.AAAA ?? "—",
                              count: n.probePortCount * n.schedulingAddresses.length,
                            })}
                          </span>
                        ) : null}
                        <AddressInput
                          id={`line-address-${index}-${n.id}`}
                          initial={line.overrides.find((o) => o.nodeId === n.id)?.addresses ?? []}
                          onChange={(addresses) =>
                            patchLine(index, {
                              overrides: [
                                ...line.overrides.filter((o) => o.nodeId !== n.id),
                                ...(addresses.length ? [{ nodeId: n.id, addresses }] : []),
                              ],
                            })
                          }
                        />
                      </Field>
                    ))}
                  <Button
                    type="button"
                    size="sm"
                    variant="secondary"
                    className="justify-self-end"
                    onClick={() =>
                      setDraft({ ...draft, lines: draft.lines.filter((_, i) => i !== index) })
                    }
                  >
                    {m.common_remove()}
                  </Button>
                </div>
              ))}
            </>
          ) : null}
        </PanelContent>
        <SaveBar sticky testId="dns-binding-save" />
      </DraftForm>
    </Panel>
  );
}

const MAX_BACKUP_GROUPS = 4;

/** `list` with the item at `from` moved to `to`. */
function arrayMove<T>(list: readonly T[], from: number, to: number): T[] {
  const next = [...list];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

/** A line's backup node groups in the order they take over. */
function BackupGroups({
  groups,
  value,
  onChange,
}: {
  groups: NodeGroup[];
  value: string[];
  onChange: (value: string[]) => void;
}) {
  const remaining = groups.filter((g) => !value.includes(g.id));
  const nameOf = (id: string) => groups.find((g) => g.id === id)?.name ?? id;
  return (
    <FieldSet className="gap-2" data-testid="dns-line-backups">
      <FieldLegend variant="label" className="mb-1">
        {m.dns_backup_groups()}
      </FieldLegend>
      {value.length === 0 ? (
        <p className="text-sm text-muted-foreground" data-testid="dns-line-backup-none">
          {m.dns_backup_none()}
        </p>
      ) : (
        <ol className="flex flex-col gap-2">
          {value.map((id, index) => {
            const name = nameOf(id);
            return (
              <li
                key={id}
                className="flex min-h-10 items-center gap-1 rounded-md py-1 pr-1 pl-3 faint-well animate-enter"
                data-testid="dns-line-backup"
                data-group={name}
              >
                <span className="w-5 text-xs text-muted-foreground tabular-nums">{index + 1}</span>
                <span className="min-w-0 flex-1 truncate text-sm">{name}</span>
                <Button
                  className="icon-button"
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={m.dns_backup_up({ name })}
                  disabled={index === 0}
                  onClick={() => onChange(arrayMove(value, index, index - 1))}
                >
                  <HugeiconsIcon icon={ArrowUp01Icon} strokeWidth={2} />
                </Button>
                <Button
                  className="icon-button"
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={m.dns_backup_down({ name })}
                  disabled={index === value.length - 1}
                  onClick={() => onChange(arrayMove(value, index, index + 1))}
                >
                  <HugeiconsIcon icon={ArrowDown01Icon} strokeWidth={2} />
                </Button>
                <Button
                  className="icon-button"
                  type="button"
                  size="sm"
                  variant="ghost"
                  aria-label={m.dns_backup_remove({ name })}
                  onClick={() => onChange(value.filter((other) => other !== id))}
                >
                  <HugeiconsIcon icon={Cancel01Icon} strokeWidth={2} />
                </Button>
              </li>
            );
          })}
        </ol>
      )}
      {remaining.length && value.length < MAX_BACKUP_GROUPS ? (
        <OptionSelect
          value={null}
          options={remaining.map((g) => ({ value: g.id, label: g.name }))}
          onChange={(id) => onChange([...value, id])}
          placeholder={m.dns_backup_group_add()}
          label={m.dns_backup_group_add()}
          size="sm"
          className="self-start"
          testId="dns-line-backup-add"
        />
      ) : null}
    </FieldSet>
  );
}

function AddressInput({
  id,
  initial,
  onChange,
}: {
  id: string;
  initial: string[];
  onChange: (values: string[]) => void;
}) {
  const [raw, setRaw] = React.useState(initial.join(", "));
  return (
    <Input
      id={id}
      placeholder={m.dns_auto_address()}
      value={raw}
      onChange={(e) => {
        setRaw(e.target.value);
        onChange(splitList(e.target.value));
      }}
    />
  );
}

function RecordTable({
  records,
  testId,
}: {
  records: { name: string; type: string; data: string; ttl: number; line?: DnsResolutionLine }[];
  testId: string;
}) {
  if (!records.length)
    return (
      <PanelContent className="pb-(--panel-pad)">
        <EmptyState compact title={m.dns_no_records()} />
      </PanelContent>
    );
  return (
    <CardTable pinFirstColumn>
      <Table data-testid={testId}>
        <TableHeader>
          <TableRow>
            <TableHead className="cell-pinned">{m.dns_record_name()}</TableHead>
            <TableHead>{m.dns_record_type()}</TableHead>
            <TableHead>{m.dns_resolution_line()}</TableHead>
            <TableHead>{m.dns_record_data()}</TableHead>
            <TableHead className="text-right">{m.dns_ttl()}</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {records.map((r) => (
            <TableRow
              key={`${r.name}|${r.type}|${r.line ?? "default"}|${r.data}`}
              data-testid="dns-record"
              data-line={r.line ?? "default"}
            >
              {/* Long names wrap (at least 7rem wide) so the pinned column leaves room to scroll. */}
              <TableCell className="cell-pinned font-mono text-xs whitespace-normal">
                <span className="block min-w-28 break-all">{r.name}</span>
              </TableCell>
              <TableCell>
                <Badge size="sm" tone="neutral" className="font-mono">
                  {r.type}
                </Badge>
              </TableCell>
              <TableCell className="whitespace-nowrap" data-testid="dns-record-line">
                {resolutionLineLabel(r.line ?? "default")}
              </TableCell>
              <TableCell className="font-mono text-xs">{r.data}</TableCell>
              <TableCell className="text-right tabular-nums text-muted-foreground">
                {r.ttl}
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </CardTable>
  );
}

/** A DNS revision's state as a light and a word: a pending one is still on its way. */
function RevisionState({ status, applied }: { status: DnsRevision["status"]; applied?: boolean }) {
  const tone: StatusTone =
    applied || status === "applied"
      ? "good"
      : status === "failed" || status === "blocked"
        ? "bad"
        : status === "pending"
          ? "warn"
          : "idle";
  return (
    <StatusDot tone={tone} pulse={status === "pending" && !applied}>
      {applied ? m.dns_applied() : statusLabel(status)}
    </StatusDot>
  );
}

function CurrentRecords({ clusterId, state }: { clusterId: string; state: BindingState }) {
  const queries = useQueryClient();
  const repair = useMutation(orpc.dns.reconcile.mutationOptions());
  return (
    <Panel className="pb-0">
      <PanelHeader className="flex flex-row flex-wrap items-center gap-3">
        <PanelTitle className="flex-1">{m.dns_current_records()}</PanelTitle>
        {state.revision ? (
          <span data-testid="dns-binding-status">
            <RevisionState status={state.revision.status} applied={state.applied} />
          </span>
        ) : null}
        <Button
          size="sm"
          variant="secondary"
          disabled={repair.isPending}
          data-testid="dns-reconcile"
          onClick={async () => {
            try {
              await repair.mutateAsync({ clusterId });
              toast.success(m.common_saved());
            } catch (e) {
              toast.error(errorMessage(e));
            } finally {
              await queries.invalidateQueries({ queryKey: orpc.dns.key() });
            }
          }}
        >
          {repair.isPending ? <Spinner /> : null}
          {m.dns_reconcile()}
        </Button>
      </PanelHeader>
      {state.blocked ? (
        <PanelContent>
          <SafetyNote>
            {m.address_retained({
              count: state.plannedRecords.filter((r) => r.type !== "CNAME").length,
            })}
          </SafetyNote>
        </PanelContent>
      ) : null}
      {state.revision?.lastError ? (
        <PanelContent>
          <SafetyNote className="text-destructive">
            {revisionError(state.revision.lastError, state.revision.lastErrorParams)}
          </SafetyNote>
        </PanelContent>
      ) : null}
      <RecordTable records={state.records} testId="dns-current-records" />
    </Panel>
  );
}

function ManualRecords({ clusterId, updatedAt }: { clusterId: string; updatedAt: string }) {
  const exported = useQuery(
    orpc.dns.exportBinding.queryOptions({ input: { clusterId }, meta: { key: updatedAt } }),
  );
  return (
    <Panel className="pb-0">
      <PanelHeader className="flex flex-row flex-wrap items-center gap-3">
        <PanelTitle className="flex-1">{m.dns_manual_records()}</PanelTitle>
        {exported.data?.zoneFile ? (
          <Button
            size="sm"
            variant="secondary"
            data-testid="dns-download-zone"
            onClick={() => {
              const url = URL.createObjectURL(
                new Blob([exported.data.zoneFile], { type: "text/dns" }),
              );
              const link = document.createElement("a");
              link.href = url;
              link.download = `${exported.data.origin}.zone`;
              link.click();
              URL.revokeObjectURL(url);
            }}
          >
            {m.dns_download_zone()}
          </Button>
        ) : null}
      </PanelHeader>
      <QueryView query={exported} frame={PanelContent}>
        {({ records, zoneFile }) => (
          <>
            <RecordTable records={records} testId="dns-manual-records" />
            {zoneFile ? (
              <PanelContent className="grid gap-2 border-t border-edge py-(--panel-pad)">
                <h3 className="text-sm font-medium">{m.dns_zone_file()}</h3>
                <CodeBlock value={zoneFile} testId="dns-zone-file" wrap={false} />
              </PanelContent>
            ) : null}
          </>
        )}
      </QueryView>
    </Panel>
  );
}

function Revisions({ clusterId }: { clusterId: string }) {
  const queries = useQueryClient();
  const history = useQuery(
    orpc.dns.bindingRevisions.queryOptions({
      input: { clusterId },
      refetchInterval: 10_000,
      meta: { background: true },
    }),
  );
  return (
    <Panel className="pb-0">
      <PanelHeader>
        <PanelTitle>{m.dns_revisions()}</PanelTitle>
      </PanelHeader>
      <QueryView
        query={history}
        frame={RevisionsFrame}
        empty={
          <RevisionsFrame>
            <EmptyState compact title={m.dns_no_revisions()} />
          </RevisionsFrame>
        }
      >
        {(list) => {
          const newest = Math.max(...list.map((r) => r.revision));
          return (
            <CardTable pinFirstColumn>
              <Table data-testid="dns-revisions">
                <TableHeader>
                  <TableRow>
                    <TableHead className="cell-pinned">{m.dns_version()}</TableHead>
                    <TableHead>{m.dns_status()}</TableHead>
                    <TableHead>{m.dns_reason()}</TableHead>
                    <TableHead className="text-right">{m.dns_records()}</TableHead>
                    <TableHead>{m.dns_time()}</TableHead>
                    <TableHead>
                      <span className="sr-only">{m.common_actions()}</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {list.map((r) => (
                    <TableRow key={r.revision}>
                      <TableCell className="cell-pinned font-mono">{r.revision}</TableCell>
                      <TableCell>
                        <span className="flex items-center gap-2">
                          <RevisionState status={r.status} />
                          {r.lastError ? (
                            <span className="text-xs text-muted-foreground">
                              {revisionError(r.lastError, r.lastErrorParams)}
                            </span>
                          ) : null}
                        </span>
                      </TableCell>
                      <TableCell className="text-sm" data-testid="dns-revision-reason">
                        {dnsRevisionReason(r)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{r.recordCount}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        {formatDateTime(r.createdAt)}
                      </TableCell>
                      <TableCell className="text-right">
                        {/* The newest version is what the cluster already has. */}
                        {r.revision === newest ? null : (
                          <ConfirmDialog
                            title={m.dns_rollback()}
                            note={m.dns_rollback_note({ revision: r.revision })}
                            trigger={
                              <Button size="sm" variant="ghost">
                                {m.dns_rollback()}
                              </Button>
                            }
                            onConfirm={async () => {
                              await client.dns.rollbackBinding({ clusterId, revision: r.revision });
                              await queries.invalidateQueries({ queryKey: orpc.dns.key() });
                            }}
                          />
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardTable>
          );
        }}
      </QueryView>
    </Panel>
  );
}

function RevisionsFrame({ children }: { children?: React.ReactNode }) {
  return <PanelContent className="pb-(--panel-pad)">{children}</PanelContent>;
}
