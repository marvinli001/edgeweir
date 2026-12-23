import type { AuditLogEntry } from "@edgeweir/contract";
import { Audit01Icon, InformationCircleIcon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { keepPreviousData, useQuery } from "@tanstack/react-query";
import * as React from "react";
import { Button } from "@/components/arc/button/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/arc/dialog/dialog";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/arc/tooltip/tooltip";
import { type Columns, DataTable } from "@/components/data-table";
import { Pager } from "@/components/pager";
import { EmptyState, NoMatch, QueryView } from "@/components/states";
import { TimeAgo } from "@/components/time-ago";
import { auditActionLabel, auditTargetLabel } from "@/lib/audit";
import { formatDateTime, m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";
import { cn } from "@/lib/utils";

const actorLabels: Record<string, () => string> = {
  user: () => m.audit_actor_user(),
  api_key: () => m.audit_actor_api_key(),
  service_account: () => m.audit_actor_service_account(),
  oauth_client: () => m.audit_actor_oauth_client(),
  node: () => m.audit_actor_node(),
  probe: () => m.audit_actor_probe(),
  system: () => m.audit_actor_system(),
};

const actorLabel = (type: string) => (actorLabels[type] ?? (() => type))();

/** Targets whose name is a machine value (an address, a URL): set in monospace. */
const MACHINE_TARGETS = new Set(["ban", "cache_task"]);

function Field({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1 py-2.5 sm:grid-cols-[8rem_1fr] sm:gap-4">
      <dt className="text-xs font-medium text-muted-foreground sm:pt-0.5">{label}</dt>
      <dd className="flex min-w-0 flex-col gap-0.5 break-all">{children}</dd>
    </div>
  );
}

/** Name, type and id of an entry's actor or target. */
function Party({ name, type, id }: { name: string; type: string; id: string }) {
  return (
    <>
      <span>
        {name || "—"}
        {type ? <span className="text-muted-foreground"> · {type}</span> : null}
      </span>
      {id ? <span className="font-mono text-xs text-muted-foreground">{id}</span> : null}
    </>
  );
}

/** Everything an entry holds: who, from where, what, and its metadata as JSON. */
function AuditDetails({ entry }: { entry: AuditLogEntry }) {
  const metadata = Object.keys(entry.metadata).length
    ? JSON.stringify(entry.metadata, null, 2)
    : "";
  return (
    <Dialog>
      <Tooltip>
        <TooltipTrigger
          render={
            <DialogTrigger
              render={
                <Button
                  className="icon-button"
                  size="sm"
                  variant="ghost"
                  aria-label={m.audit_details()}
                  data-testid="audit-details"
                />
              }
            />
          }
        >
          <HugeiconsIcon icon={InformationCircleIcon} strokeWidth={2} />
        </TooltipTrigger>
        <TooltipContent>{m.audit_details()}</TooltipContent>
      </Tooltip>
      <DialogContent
        className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-2xl"
        data-testid="audit-detail"
      >
        <DialogHeader>
          <DialogTitle className="pr-8">{auditActionLabel(entry.action)}</DialogTitle>
        </DialogHeader>
        <dl className="min-w-0 divide-y">
          <Field label={m.audit_col_time()}>
            <time dateTime={entry.occurredAt} className="tabular-nums">
              {formatDateTime(entry.occurredAt)}
            </time>
          </Field>
          <Field label={m.audit_col_action()}>
            <code className="font-mono text-xs">{entry.action}</code>
          </Field>
          <Field label={m.audit_col_actor()}>
            <Party name={entry.actorName} type={actorLabel(entry.actorType)} id={entry.actorId} />
          </Field>
          <Field label={m.audit_col_target()}>
            <Party
              name={entry.targetName}
              type={entry.targetType ? auditTargetLabel(entry.targetType) : ""}
              id={entry.targetId}
            />
          </Field>
          <Field label={m.audit_field_ip()}>
            <span className="font-mono" data-testid="audit-detail-ip">
              {entry.ip || "—"}
            </span>
          </Field>
          <Field label={m.audit_field_user_agent()}>
            <span data-testid="audit-detail-user-agent">{entry.userAgent || "—"}</span>
          </Field>
          <Field label={m.audit_field_metadata()}>
            {metadata ? (
              <pre
                className="max-h-80 overflow-auto rounded-lg p-3 font-mono text-xs leading-relaxed break-normal whitespace-pre faint-well"
                data-testid="audit-detail-metadata"
              >
                {metadata}
              </pre>
            ) : (
              "—"
            )}
          </Field>
        </dl>
      </DialogContent>
    </Dialog>
  );
}

export function SiteChanges({ siteId }: { siteId: string }) {
  const [page, setPage] = React.useState(1);
  const [pageSize, setPageSize] = React.useState(50);
  return (
    <AuditTable
      siteId={siteId}
      page={page}
      pageSize={pageSize}
      onPageChange={setPage}
      onPageSizeChange={(size) => {
        setPageSize(size);
        setPage(1);
      }}
    />
  );
}

export function AuditTable({
  siteId,
  action,
  targetType,
  from,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  onClear,
}: {
  siteId?: string;
  action?: string;
  targetType?: string;
  from?: string;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  onClear?: () => void;
}) {
  const entries = useQuery({
    ...orpc.auditLogs.list.queryOptions({
      input: {
        action,
        siteId,
        targetType,
        from,
        limit: pageSize,
        offset: (page - 1) * pageSize,
      },
    }),
    placeholderData: keepPreviousData,
  });
  const columns = React.useMemo<Columns<AuditLogEntry>>(
    () => [
      {
        id: "time",
        header: () => m.audit_col_time(),
        cell: ({ row }) => (
          <time
            dateTime={row.original.occurredAt}
            className="text-xs whitespace-nowrap text-muted-foreground tabular-nums"
            title={formatDateTime(row.original.occurredAt)}
          >
            <TimeAgo at={row.original.occurredAt} />
          </time>
        ),
      },
      {
        id: "actor",
        header: () => m.audit_col_actor(),
        cell: ({ row }) => (
          <div className="flex flex-col">
            <span className="font-medium" data-testid="audit-actor">
              {row.original.actorName || "—"}
            </span>
            <span className="text-xs text-muted-foreground">
              {actorLabel(row.original.actorType)}
            </span>
          </div>
        ),
      },
      {
        id: "action",
        header: () => m.audit_col_action(),
        cell: ({ row }) => (
          <div className="flex flex-col">
            <span className="font-medium" data-testid="audit-action-label">
              {auditActionLabel(row.original.action)}
            </span>
            <span className="font-mono text-xs text-muted-foreground" data-testid="audit-action">
              {row.original.action}
            </span>
          </div>
        ),
      },
      {
        id: "target",
        header: () => m.audit_col_target(),
        cell: ({ row }) => (
          <div className="flex max-w-[24rem] min-w-0 flex-col" title={row.original.targetId}>
            <span
              className={cn(
                "truncate",
                MACHINE_TARGETS.has(row.original.targetType) && "font-mono text-[13px]",
              )}
              data-testid="audit-target"
            >
              {row.original.targetName || "—"}
            </span>
            <span className="text-xs text-muted-foreground">
              {row.original.targetType ? auditTargetLabel(row.original.targetType) : null}
            </span>
          </div>
        ),
      },
      {
        id: "details",
        stack: "end",
        header: () => <span className="sr-only">{m.audit_details()}</span>,
        cell: ({ row }) => (
          <div className="flex justify-end">
            <AuditDetails entry={row.original} />
          </div>
        ),
      },
    ],
    [],
  );

  return (
    <QueryView
      query={entries}
      isEmpty={(data) => data.total === 0}
      empty={
        onClear ? (
          <NoMatch title={m.audit_no_match()} onClear={onClear} />
        ) : (
          <EmptyState icon={Audit01Icon} title={m.audit_empty()} />
        )
      }
    >
      {({ items, total }) => (
        <DataTable
          data={items}
          columns={columns}
          getRowId={(e) => String(e.id)}
          testId="audit-table"
          pinFirstColumn
          total={total}
          footer={
            <Pager
              page={page}
              pageSize={pageSize}
              onPageSizeChange={onPageSizeChange}
              total={total}
              onPageChange={onPageChange}
            />
          }
        />
      )}
    </QueryView>
  );
}
