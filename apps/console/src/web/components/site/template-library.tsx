import {
  MAX_BATCH_SITES,
  SITE_COPY_PARTS,
  type SiteCopyPart,
  type SiteSnapshot,
  type SnapshotInfo,
  type TemplateDetails,
  type TemplatePreviewRow,
  type TemplateSource,
  type TemplateTarget,
  type TemplateTicket,
  templateLabel,
} from "@edgeweir/contract";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import * as React from "react";
import { Button } from "@/components/arc/button/button";
import { Checkbox } from "@/components/arc/checkbox/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/arc/dialog/dialog";
import { Input } from "@/components/arc/input/input";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { OptionSelect } from "@/components/form-select";
import { Field, FieldError, FieldLabel } from "@/components/layout/form";
import { Spinner } from "@/components/layout/spinner";
import { enterDelay } from "@/components/page";
import { SafetyNote } from "@/components/safety-note";
import { SiteMultiSelect } from "@/components/site-multi-select";
import { EmptyState, QueryView } from "@/components/states";
import { useAction } from "@/hooks/use-action";
import { m, timeAgo } from "@/lib/i18n";
import { client, errorMessage, orpc } from "@/lib/orpc";
import { toast } from "@/lib/toast";
import { randomUuid } from "@/lib/uuid";
import { copyPartLabel } from "./copy-settings-dialog";

const api = client.siteTemplates;
type Sites = ReadonlyMap<string, string>;
type Slot = SnapshotInfo["slots"][number];
type Risk = TemplateTicket["risks"][number];
const risks = {
  clear: m.templates_clear,
  host: m.templates_host,
  hsts: m.templates_hsts,
  access: m.templates_access,
  logs: m.templates_logs,
};
const states = {
  queued: m.templates_queued,
  succeeded: m.templates_succeeded,
  failed: m.templates_failed,
  restored: m.templates_restored,
  conflict: m.templates_conflict,
};
const slotLabel = {
  domain: m.sites_col_domains,
  ipList: m.templates_list,
  originGroup: m.templates_group,
  provider: m.templates_provider,
  certificate: m.templates_cert,
};
const blank: SiteSnapshot = { schemaVersion: 1, parts: {} };
type Step =
  | { kind: "list" }
  | { kind: "edit"; item?: TemplateDetails }
  | { kind: "view"; item: TemplateDetails }
  | { kind: "run"; id: string }
  | {
      kind: "apply";
      source: TemplateSource;
      slots: Slot[];
      retry?: { id: string; target: TemplateTarget };
    };
type Go = (step: Step) => void;
function useWork() {
  const action = useAction();
  const [error, setError] = React.useState("");
  const work = async (task: () => Promise<void>) => {
    setError("");
    try {
      await action.run(task);
    } catch (err) {
      setError(errorMessage(err));
    }
  };
  return {
    work,
    pending: action.pending,
    feedback: error ? <FieldError role="alert">{error}</FieldError> : null,
  };
}

export function TemplateLibrary({ selected }: { selected: Sites }) {
  const [open, setOpen] = React.useState(false);
  const [step, go] = React.useState<Step>({ kind: "list" });
  const { work, pending, feedback } = useWork();
  const list = useQuery({
    ...orpc.siteTemplates.list.queryOptions(),
    staleTime: 0,
    enabled: open && step.kind === "list",
  });
  const history = useQuery({
    ...orpc.siteTemplates.runs.queryOptions(),
    staleTime: 0,
    enabled: open && step.kind === "list",
  });
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <Button
        variant="secondary"
        size="sm"
        data-testid="template-library"
        onClick={() => {
          go({ kind: "list" });
          setOpen(true);
        }}
      >
        {m.templates_title()}
      </Button>
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{m.templates_title()}</DialogTitle>
        </DialogHeader>
        {step.kind !== "list" ? (
          <Button variant="ghost" size="sm" className="w-fit" onClick={() => go({ kind: "list" })}>
            {m.templates_back()}
          </Button>
        ) : null}
        {step.kind === "list" ? (
          <>
            <Button
              className="w-fit"
              data-testid="template-new"
              onClick={() => go({ kind: "edit" })}
            >
              {m.templates_new()}
            </Button>
            <QueryView query={list} empty={<EmptyState title={m.templates_empty()} compact />}>
              {(rows) => (
                <div className="grid gap-2">
                  {rows.map((row, index) => (
                    <Button
                      key={row.id}
                      variant="secondary"
                      className="min-w-0 justify-between animate-enter"
                      style={enterDelay(index)}
                      disabled={pending}
                      onClick={() =>
                        work(async () => go({ kind: "view", item: await api.get({ id: row.id }) }))
                      }
                    >
                      <span className="truncate">{row.name}</span>
                      <span>
                        {row.archived
                          ? m.templates_archived()
                          : m.templates_version({ version: row.version })}
                      </span>
                    </Button>
                  ))}
                </div>
              )}
            </QueryView>
            {pending ? <Spinner /> : null}
            {feedback}
            <QueryView query={history}>
              {(rows) =>
                rows.length ? (
                  <details>
                    <summary className="cursor-pointer text-sm font-medium">
                      {m.templates_runs()}
                    </summary>
                    <div className="mt-2 grid gap-1">
                      {rows.map((row) => (
                        <Button
                          key={row.id}
                          variant="ghost"
                          className="justify-between"
                          onClick={() => go({ kind: "run", id: row.id })}
                        >
                          <span>{timeAgo(row.createdAt)}</span>
                          <span className="font-mono">{row.id.slice(0, 8)}</span>
                        </Button>
                      ))}
                    </div>
                  </details>
                ) : null
              }
            </QueryView>
          </>
        ) : step.kind === "edit" ? (
          <Editor item={step.item} go={go} />
        ) : step.kind === "view" ? (
          <History key={step.item.version} item={step.item} go={go} />
        ) : step.kind === "apply" ? (
          <Apply {...step} selected={selected} go={go} />
        ) : (
          <Run id={step.id} go={go} />
        )}
      </DialogContent>
    </Dialog>
  );
}

function Editor({ item, go }: { item?: TemplateDetails; go: Go }) {
  const [name, setName] = React.useState(item?.name ?? "");
  const [description, setDescription] = React.useState(item?.description ?? "");
  const [source, setSource] = React.useState<Sites>(new Map());
  const [parts, setParts] = React.useState<SiteCopyPart[]>([]);
  const [snapshot, setSnapshot] = React.useState(item?.versions[0]?.snapshot ?? blank);
  const [captured, setCaptured] = React.useState(false);
  const [excluded, setExcluded] = React.useState<string[]>([]);
  const { work, pending, feedback } = useWork();
  const sourceId = [...source.keys()][0];
  const dirty = !!sourceId && !captured;
  const invalid =
    (!!name && !templateLabel.safeParse(name).success) ||
    (!!description && !templateLabel.safeParse(description).success);
  return (
    <div className="grid min-w-0 gap-4 animate-enter" inert={pending}>
      <Field>
        <FieldLabel htmlFor="tpl-name">{m.templates_name()}</FieldLabel>
        <Input
          id="tpl-name"
          value={name}
          maxLength={100}
          onChange={(e) => setName(e.target.value)}
        />
      </Field>
      <Field>
        <FieldLabel htmlFor="tpl-note">{m.templates_note()}</FieldLabel>
        <Input
          id="tpl-note"
          maxLength={100}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
        />
      </Field>
      <SiteMultiSelect
        id="tpl-source"
        label={m.copy_source()}
        searchLabel={m.copy_source()}
        selected={source}
        onChange={(next) => {
          setSource(new Map([...next].slice(-1)));
          setSnapshot(item?.versions[0]?.snapshot ?? blank);
          setCaptured(false);
          setExcluded([]);
        }}
      />
      {sourceId ? (
        <>
          <fieldset
            className="grid gap-x-4 rounded-lg px-3 py-2 faint-well sm:grid-cols-2"
            aria-label={m.copy_parts()}
          >
            {SITE_COPY_PARTS.map((part) => (
              <FieldLabel key={part} className="flex items-center gap-2 py-1.5">
                <Checkbox
                  disabled={part === "authRules"}
                  checked={parts.includes(part)}
                  onCheckedChange={(checked) => {
                    setParts(
                      SITE_COPY_PARTS.filter((k) => (k === part ? checked : parts.includes(k))),
                    );
                    setCaptured(false);
                    setExcluded([]);
                    setSnapshot(item?.versions[0]?.snapshot ?? blank);
                  }}
                />
                {copyPartLabel(part)}
                {part === "authRules" ? m.templates_credentials() : null}
              </FieldLabel>
            ))}
          </fieldset>
          <Button
            variant="secondary"
            disabled={!parts.length || pending}
            data-testid="template-capture"
            onClick={() =>
              work(async () => {
                const result = await api.exportSnapshot({ siteId: sourceId, parts });
                setExcluded(
                  result.excluded.map(
                    (e) =>
                      copyPartLabel(e.part) +
                      " · " +
                      {
                        credentials: m.templates_credentials,
                        unsafe: m.templates_unsafe,
                        managed: m.templates_managed,
                      }[e.reason](),
                  ),
                );
                setCaptured(!result.excluded.length);
                if (!result.excluded.length) setSnapshot(result.snapshot);
              })
            }
          >
            {pending ? <Spinner /> : null}
            {m.templates_capture()}
          </Button>
          {excluded.length ? (
            <FieldError>
              {excluded.join(" · ")} {m.templates_check_parts()}
            </FieldError>
          ) : null}
        </>
      ) : null}
      <SafetyNote>{m.templates_safe()}</SafetyNote>
      <Parts snapshot={snapshot} />
      {invalid ? <FieldError role="alert">{m.templates_invalid()}</FieldError> : null}
      {feedback}
      <Button
        data-testid="template-save"
        disabled={!name.trim() || invalid || dirty || pending}
        onClick={() =>
          work(async () => {
            const data = { name, description, snapshot };
            const saved = item?.id
              ? await api.update({ ...data, id: item.id, version: item.version })
              : await api.create(data);
            toast.success(m.templates_saved({ version: saved.version }));
            go({ kind: "view", item: saved });
          })
        }
      >
        {pending ? <Spinner /> : null}
        {m.common_save()}
      </Button>
    </div>
  );
}

function Parts({ snapshot, compare }: { snapshot: SiteSnapshot; compare?: SiteSnapshot }) {
  const keys = SITE_COPY_PARTS.filter(
    (p) => p !== "authRules" && (snapshot.parts[p] || compare?.parts[p]),
  );
  if (!keys.length) return <EmptyState compact title={m.templates_blank()} />;
  return (
    <div className="grid min-w-0 gap-1 text-sm">
      {keys.map((part) => {
        if (part === "authRules") return null;
        const after = JSON.stringify(snapshot.parts[part], null, 2);
        const before = JSON.stringify(compare?.parts[part], null, 2);
        return (
          <details key={part} className="min-w-0 rounded-lg px-3 py-2 faint-well">
            <summary className="cursor-pointer">
              {copyPartLabel(part)}{" "}
              {compare ? (before === after ? m.copy_unchanged() : m.copy_changed()) : null}
            </summary>
            {compare && before !== after ? (
              <>
                <strong>{m.templates_before()}</strong>
                <pre className="text-xs whitespace-pre-wrap break-all">{before ?? "—"}</pre>
                <strong>{m.templates_after()}</strong>
              </>
            ) : null}
            <pre className="text-xs whitespace-pre-wrap break-all">{after ?? "—"}</pre>
          </details>
        );
      })}
    </div>
  );
}

function History({ item, go }: { item: TemplateDetails; go: Go }) {
  const [compare, setCompare] = React.useState(String(item.version));
  const current = item.versions[0];
  if (!current) return null;
  const ref = { id: item.id, version: item.version };
  const previous = item.versions.find((v) => String(v.version) === compare);
  return (
    <div className="grid min-w-0 gap-3 animate-enter">
      <h3 className="break-words font-medium">
        {item.name} · {m.templates_version({ version: item.version })}
      </h3>
      {item.description ? <span className="break-words text-sm">{item.description}</span> : null}
      <div className="flex flex-wrap gap-2">
        {!item.archived ? (
          <>
            <Button
              size="sm"
              disabled={!Object.keys(current.snapshot.parts).length}
              data-testid="template-apply"
              onClick={() =>
                go({
                  kind: "apply",
                  source: { library: ref, snapshot: current.snapshot },
                  slots: current.slots,
                })
              }
            >
              {m.templates_apply()}
            </Button>
            <Button variant="secondary" size="sm" onClick={() => go({ kind: "edit", item })}>
              {m.common_edit()}
            </Button>
            <ConfirmDialog
              title={m.templates_archive()}
              trigger={
                <Button variant="ghost" size="sm">
                  {m.templates_archive()}
                </Button>
              }
              onConfirm={async () => {
                await api.archive(ref);
                go({ kind: "list" });
              }}
            />
          </>
        ) : null}
        <Button
          variant="secondary"
          size="sm"
          onClick={() =>
            go({
              kind: "edit",
              item: { ...item, id: "", name: "", versions: [previous ?? current] },
            })
          }
        >
          {m.common_copy()}
        </Button>
      </div>
      <h4 className="text-sm font-medium">{m.templates_versions()}</h4>
      <OptionSelect
        label={m.templates_compare()}
        value={compare}
        options={item.versions.map((v) => ({
          label: m.templates_version({ version: v.version }) + " · " + timeAgo(v.createdAt),
          value: String(v.version),
        }))}
        onChange={setCompare}
      />
      <Parts
        snapshot={current.snapshot}
        compare={previous !== current ? previous?.snapshot : undefined}
      />
      {!item.archived && previous && previous !== current ? (
        <ConfirmDialog
          title={m.templates_restore_version()}
          trigger={<Button variant="secondary">{m.templates_restore_version()}</Button>}
          onConfirm={async () =>
            go({ kind: "view", item: await api.restoreVersion({ ...ref, from: previous.version }) })
          }
        />
      ) : null}
    </div>
  );
}

function Mapping({
  siteId,
  name,
  slots,
  bindings,
  set,
}: {
  siteId: string;
  name: string;
  slots: Slot[];
  bindings: TemplateTarget["bindings"];
  set: (next: TemplateTarget["bindings"]) => void;
}) {
  const query = useQuery(orpc.siteTemplates.resources.queryOptions({ input: { id: siteId } }));
  return (
    <fieldset className="grid min-w-0 gap-2 rounded-lg p-3 faint-well">
      <legend className="text-sm break-all">{name}</legend>
      <QueryView query={query}>
        {({ groups, lists, domains }) =>
          slots.map(({ key, kind }) => {
            const label = slotLabel[kind]() + " · " + key;
            return (
              <Field key={key}>
                <FieldLabel>{label}</FieldLabel>
                <OptionSelect
                  label={label}
                  value={bindings.find((b) => b.key === key)?.value ?? null}
                  placeholder={m.templates_slots()}
                  options={
                    kind === "domain"
                      ? domains.map((d) => ({ label: d.name, value: d.id }))
                      : kind === "ipList"
                        ? lists.map((l) => ({ label: l.name, value: l.id }))
                        : kind === "originGroup"
                          ? groups.map((g) => ({ label: g.group, value: g.id }))
                          : [{ label: m.templates_current(), value: "current" }]
                  }
                  onChange={(value) =>
                    set([...bindings.filter((b) => b.key !== key), { key, value }])
                  }
                />
              </Field>
            );
          })
        }
      </QueryView>
    </fieldset>
  );
}

function Apply({
  source,
  slots,
  selected,
  retry,
  go,
}: Extract<Step, { kind: "apply" }> & { selected: Sites; go: Go }) {
  const [sites, setSites] = React.useState<Sites>(
    retry ? new Map([[retry.target.siteId, retry.target.siteId]]) : selected,
  );
  const [bindings, setBindings] = React.useState<Record<string, TemplateTarget["bindings"]>>(
    retry ? { [retry.target.siteId]: retry.target.bindings } : {},
  );
  const [preview, setPreview] = React.useState<TemplatePreviewRow[]>([]);
  const [confirmed, setConfirmed] = React.useState<Risk[]>([]);
  const [requestId, setId] = React.useState(randomUuid);
  const { work, pending, feedback } = useWork();
  const targets = [...sites.keys()].map((siteId) => ({ siteId, bindings: bindings[siteId] ?? [] }));
  const required = [...new Set(preview.flatMap((p) => p.ticket?.risks ?? []))];
  const blocked = preview.some((row) => !row.ticket);
  const cache = useQueryClient();
  return (
    <div className="grid min-w-0 gap-3 animate-enter" inert={pending}>
      {!preview.length ? (
        <>
          {retry ? (
            <span className="break-all">{retry.target.siteId}</span>
          ) : (
            <SiteMultiSelect
              id="tpl-targets"
              label={m.copy_targets()}
              searchLabel={m.copy_targets()}
              selected={sites}
              onChange={(next) => {
                if (next.size <= MAX_BATCH_SITES) setSites(next);
              }}
            />
          )}
          {slots.length
            ? [...sites].map(([siteId, name]) => (
                <Mapping
                  key={siteId}
                  siteId={siteId}
                  name={name}
                  slots={slots}
                  bindings={bindings[siteId] ?? []}
                  set={(v) => setBindings((old) => ({ ...old, [siteId]: v }))}
                />
              ))
            : null}
          <Button
            data-testid="template-preview"
            disabled={!targets.length || pending}
            onClick={() =>
              work(async () => {
                const rows = await api.preview({ ...source, targets });
                setPreview(rows);
                setConfirmed([]);
                setId(randomUuid());
              })
            }
          >
            {pending ? <Spinner /> : null}
            {m.copy_preview()}
          </Button>
        </>
      ) : (
        <>
          {preview.map((row) => (
            <div key={row.siteId} className="min-w-0 rounded-lg p-3 text-sm faint-well">
              <strong className="break-all">{sites.get(row.siteId)}</strong>
              {row.ticket?.risks.length && preview.length > 1 ? (
                <SafetyNote>{row.ticket.risks.map((r) => risks[r]()).join(" · ")}</SafetyNote>
              ) : null}
              {row.error ? (
                <FieldError>{errorMessage({ code: row.error })}</FieldError>
              ) : !row.changes.length ? (
                <span> {m.copy_unchanged()}</span>
              ) : null}
              {row.changes.map((c) => (
                <details key={c.part}>
                  <summary className="cursor-pointer py-1">
                    {copyPartLabel(c.part)} · {m.templates_diff(c)}
                  </summary>
                  <strong>{m.templates_before()}</strong>
                  <pre className="text-xs whitespace-pre-wrap break-all">{c.before}</pre>
                  <strong>{m.templates_after()}</strong>
                  <pre className="text-xs whitespace-pre-wrap break-all">{c.after}</pre>
                </details>
              ))}
            </div>
          ))}
          {blocked ? (
            <FieldError>{m.templates_check()}</FieldError>
          ) : (
            required.map((r) => (
              <FieldLabel key={r} className="flex items-center gap-2">
                <Checkbox
                  checked={confirmed.includes(r)}
                  onCheckedChange={(yes) =>
                    setConfirmed(yes ? [...confirmed, r] : confirmed.filter((k) => k !== r))
                  }
                />
                {risks[r]()}
              </FieldLabel>
            ))
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button variant="secondary" disabled={pending} onClick={() => setPreview([])}>
              {m.templates_back()}
            </Button>
            <Button
              data-testid="template-submit"
              disabled={pending || blocked || required.some((r) => !confirmed.includes(r))}
              onClick={() =>
                work(async () => {
                  const approved = targets.flatMap((t, i) => {
                    const ticket = preview[i]?.ticket;
                    return ticket ? [{ ...t, ticket, confirm: ticket.risks }] : [];
                  });
                  const result =
                    retry && approved[0]
                      ? await api.retry({ id: retry.id, target: approved[0] })
                      : await api.start({ ...source, requestId, targets: approved });
                  go({ kind: "run", id: result.id });
                  if (!retry && result.items.some((i) => i.status === "queued")) {
                    await api.resume({ id: result.id });
                    await cache.invalidateQueries({ queryKey: orpc.siteTemplates.run.key() });
                  }
                  await cache.invalidateQueries({ queryKey: orpc.sites.key() });
                })
              }
            >
              {pending ? <Spinner /> : null}
              {retry ? m.common_retry() : m.templates_apply()}
            </Button>
          </div>
        </>
      )}
      {feedback}
    </div>
  );
}

function Run({ id, go }: { id: string; go: Go }) {
  const query = useQuery({
    ...orpc.siteTemplates.run.queryOptions({ input: { id } }),
    staleTime: 0,
    refetchInterval: (q) => (q.state.data?.items.some((i) => i.status === "queued") ? 2000 : false),
    meta: { background: true },
  });
  const cache = useQueryClient();
  const { work, pending, feedback } = useWork();
  const refresh = async () => {
    await cache.invalidateQueries({ queryKey: orpc.sites.key() });
    await query.refetch();
  };
  return (
    <QueryView query={query}>
      {(run) => {
        const queued = run.items.filter((i) => i.status === "queued").length;
        return (
          <div className="grid min-w-0 gap-2 text-sm animate-enter">
            <strong role="status">
              {m.templates_progress({ done: run.items.length - queued, total: run.items.length })}
            </strong>
            {queued ? (
              <Button
                disabled={pending}
                onClick={() =>
                  work(async () => {
                    await api.resume({ id });
                    await refresh();
                  })
                }
              >
                {pending ? <Spinner /> : null}
                {m.templates_resume()}
              </Button>
            ) : null}
            {run.items.map(
              ({ target, name, status, revision, restoredRevision, error, conflicts, changed }) => (
                <div key={target.siteId} className="grid min-w-0 gap-2 rounded-lg p-3 faint-well">
                  <span className="font-medium break-all">{name || target.siteId}</span>
                  <span>
                    {states[status]()}{" "}
                    {(restoredRevision ?? revision)
                      ? m.templates_revision({ revision: restoredRevision ?? revision ?? 0 })
                      : null}
                  </span>
                  {error ? <FieldError>{errorMessage({ code: error })}</FieldError> : null}
                  {changed.length ? <span>{changed.map(copyPartLabel).join(" · ")}</span> : null}
                  {conflicts.map((c) => (
                    <details key={c.part}>
                      <summary className="cursor-pointer">{copyPartLabel(c.part)}</summary>
                      <strong>{m.templates_before()}</strong>
                      <pre className="text-xs whitespace-pre-wrap break-all">{c.before}</pre>
                      <strong>{m.templates_after()}</strong>
                      <pre className="text-xs whitespace-pre-wrap break-all">{c.after}</pre>
                      <strong>{m.templates_latest()}</strong>
                      <pre className="text-xs whitespace-pre-wrap break-all">{c.current}</pre>
                    </details>
                  ))}
                  {status === "failed" ? (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() =>
                        go({
                          kind: "apply",
                          source: run.source,
                          slots: run.slots,
                          retry: { id, target },
                        })
                      }
                    >
                      {m.common_retry()}
                    </Button>
                  ) : null}
                  {(status === "succeeded" || status === "conflict") && changed.length ? (
                    <ConfirmDialog
                      title={m.templates_restore()}
                      trigger={
                        <Button variant="secondary" size="sm">
                          {m.templates_restore()}
                        </Button>
                      }
                      onConfirm={async () => {
                        await api.restore({ id, siteId: target.siteId, confirm: true });
                        await refresh();
                      }}
                    />
                  ) : null}
                </div>
              ),
            )}
            {feedback}
          </div>
        );
      }}
    </QueryView>
  );
}
