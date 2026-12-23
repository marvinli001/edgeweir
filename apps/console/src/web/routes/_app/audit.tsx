import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as React from "react";
import * as z from "zod";
import { AuditTable } from "@/components/audit-table";
import { FilterBar } from "@/components/data-table";
import { FilterSelect } from "@/components/form-select";
import { Page } from "@/components/page";
import { pageSizeParam } from "@/components/pager";
import { auditActionLabel, auditTargetLabel } from "@/lib/audit";
import { m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";

const PAGE_SIZE = 50;
const RANGES = { "1h": 3600, "24h": 86400, "7d": 7 * 86400, "30d": 30 * 86400 } as const;
type Range = keyof typeof RANGES;

export const Route = createFileRoute("/_app/audit")({
  validateSearch: z.object({
    action: z.string().optional(),
    target: z.string().optional(),
    range: z.enum(["1h", "24h", "7d", "30d"]).optional(),
    page: z.number().int().min(1).optional(),
    pageSize: pageSizeParam,
  }),
  component: AuditPage,
});

const rangeLabels: Record<Range, () => string> = {
  "1h": () => m.audit_range_1h(),
  "24h": () => m.audit_range_24h(),
  "7d": () => m.audit_range_7d(),
  "30d": () => m.audit_range_30d(),
};

function AuditPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const page = search.page ?? 1;
  // Resolve the range once per filter change so the query key stays stable while paging.
  const from = React.useMemo(
    () =>
      search.range ? new Date(Date.now() - RANGES[search.range] * 1000).toISOString() : undefined,
    [search.range],
  );
  const facets = useQuery(orpc.auditLogs.facets.queryOptions());
  const setFilter = (patch: Partial<typeof search>) =>
    navigate({ search: (prev) => ({ ...prev, ...patch, page: undefined }), replace: true });

  return (
    <Page title={m.audit_title()}>
      <FilterBar className="grid grid-cols-1 sm:flex">
        <FilterSelect
          value={search.action}
          onChange={(action) => setFilter({ action })}
          allLabel={m.audit_all_actions()}
          options={(facets.data?.actions ?? []).map((a) => ({
            label: auditActionLabel(a),
            value: a,
          }))}
          label={m.audit_col_action()}
          testId="audit-filter-action"
        />
        <FilterSelect
          value={search.target}
          onChange={(target) => setFilter({ target })}
          allLabel={m.audit_all_targets()}
          options={(facets.data?.targetTypes ?? []).map((t) => ({
            label: auditTargetLabel(t),
            value: t,
          }))}
          label={m.audit_col_target()}
          testId="audit-filter-target"
        />
        <FilterSelect
          value={search.range}
          onChange={(range) => setFilter({ range: range as Range | undefined })}
          allLabel={m.audit_range_all()}
          options={(Object.keys(RANGES) as Range[]).map((r) => ({
            label: rangeLabels[r](),
            value: r,
          }))}
          label={m.audit_col_time()}
          testId="audit-filter-range"
        />
      </FilterBar>
      <AuditTable
        page={page}
        pageSize={search.pageSize ?? PAGE_SIZE}
        action={search.action}
        targetType={search.target}
        from={from}
        onPageSizeChange={(pageSize) => setFilter({ pageSize })}
        onPageChange={(next) => navigate({ search: (prev) => ({ ...prev, page: next }) })}
        onClear={
          search.action || search.target || search.range
            ? () => setFilter({ action: undefined, target: undefined, range: undefined })
            : undefined
        }
      />
    </Page>
  );
}
