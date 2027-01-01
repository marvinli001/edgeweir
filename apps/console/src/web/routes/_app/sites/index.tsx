import {
  MAX_BATCH_SITES,
  type Site,
  type SiteCreateInput,
  siteCreateInput,
} from "@edgeweir/contract";
import { MAX_HOST_HEADER_LENGTH, validHostHeader } from "@edgeweir/rule-engine";
import { Add01Icon, GlobeIcon, Tag01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, useLocation, useNavigate } from "@tanstack/react-router";
import * as React from "react";
import * as z from "zod";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { Checkbox } from "@/components/arc/checkbox/checkbox";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/arc/dialog/dialog";
import { Input } from "@/components/arc/input/input";
import { Switch } from "@/components/arc/switch/switch";
import { Textarea } from "@/components/arc/textarea/textarea";
import { type Columns, DataTable, FilterBar } from "@/components/data-table";
import { FilterSelect, FormSelect, OptionSelect } from "@/components/form-select";
import {
  Field,
  FieldError,
  FieldGroup,
  FieldLabel,
  FieldSeparator,
} from "@/components/layout/form";
import { Spinner } from "@/components/layout/spinner";
import { MoreList } from "@/components/more-list";
import { Page } from "@/components/page";
import { Pager, pageSizeParam } from "@/components/pager";
import { SafetyNote } from "@/components/safety-note";
import { SearchBox } from "@/components/search-box";
import { followSiteDelivery } from "@/components/site/delivery-toast";
import { DomainName } from "@/components/site/domain-name";
import { TemplateLibrary } from "@/components/site/template-library";
import { StarButton, useSiteStars } from "@/components/site-star";
import { SiteStatus, untilLive } from "@/components/site-status";
import { TagBadges, TagFilter, TagManagerDialog, useSiteTags } from "@/components/site-tags";
import { SitesBatchBar } from "@/components/sites-batch-bar";
import { SitesTabs } from "@/components/sites-tabs";
import { EmptyState, NoMatch, QueryView } from "@/components/states";
import { Sparkline } from "@/components/trend-line";
import { useOpenKey } from "@/hooks/use-open-key";
import { useSiteDraft } from "@/hooks/use-site-draft";
import { domainList, fillOrigin, replacesField } from "@/lib/address-input";
import { formatCompact, m, timeAgo } from "@/lib/i18n";
import { client, errorMessage, orpc } from "@/lib/orpc";
import { rowLink } from "@/lib/row-link";
import { domainFormsAvailable, needsDomainForms } from "@/lib/site-domains";
import { siteHref } from "@/lib/site-tabs";
import { randomUuid } from "@/lib/uuid";
import { workspaceLink } from "@/lib/workspace-link";

const PAGE_SIZE = 20;
/** The most sites one traffic breakdown returns (the contract's limit). */
const TREND_LIMIT = 20;

/** Sums neighbouring buckets so a long series draws as `points` points. */
function coarse(series: number[], points: number): number[] {
  const step = Math.max(1, Math.ceil(series.length / points));
  const out: number[] = [];
  for (let i = 0; i < series.length; i += step) {
    out.push(series.slice(i, i + step).reduce((sum, value) => sum + value, 0));
  }
  return out;
}

export const Route = createFileRoute("/_app/sites/")({
  validateSearch: z.object({
    create: z.boolean().optional(),
    q: z.string().optional(),
    cluster: z.string().optional(),
    /** Tag ids: sites with any of them, or with all of them under match "all". */
    tags: z.array(z.string()).optional(),
    match: z.literal("all").optional(),
    page: z.number().int().min(1).optional(),
    pageSize: pageSizeParam,
  }),
  component: SitesPage,
});

function SitesPage() {
  const search = Route.useSearch();
  const listHref = useLocation({ select: (location) => location.href });
  const returnTo = listHref === "/sites" ? undefined : listHref;
  const createKey = useOpenKey(search.create === true);
  const navigate = Route.useNavigate();
  const page = search.page ?? 1;
  const pageSize = search.pageSize ?? PAGE_SIZE;
  const tagIds = search.tags ?? [];
  const sites = useQuery({
    ...orpc.sites.list.queryOptions({
      input: {
        search: search.q || undefined,
        clusterId: search.cluster,
        ...(tagIds.length ? { tagIds, tagMatch: search.match ?? "any" } : {}),
        page,
        pageSize,
      },
    }),
    placeholderData: keepPreviousData,
    refetchInterval: (query) => untilLive(query.state.data?.items),
    meta: { background: true },
  });
  const clusters = useQuery(orpc.clusters.list.queryOptions());
  const tags = useSiteTags();
  const [manageTags, setManageTags] = React.useState(false);
  const setCreateOpen = (open: boolean) =>
    navigate({ search: (prev) => ({ ...prev, create: open || undefined }), replace: true });
  const filtered = !!search.q || !!search.cluster || tagIds.length > 0;
  // A tag deleted or merged away leaves the filter: its id would filter by nothing visible.
  React.useEffect(() => {
    if (!tags.data || !tagIds.length) return;
    const known = new Set(tags.data.map((tag) => tag.id));
    if (tagIds.every((id) => known.has(id))) return;
    const kept = tagIds.filter((id) => known.has(id));
    void navigate({
      search: (prev) => ({
        ...prev,
        tags: kept.length ? kept : undefined,
        match: kept.length ? prev.match : undefined,
      }),
      replace: true,
    });
  }, [tags.data, tagIds, navigate]);
  const filterTag = React.useCallback(
    (id: string) =>
      navigate({ search: (prev) => ({ ...prev, tags: [id], match: undefined, page: undefined }) }),
    [navigate],
  );
  // Selected sites (id to name) stay selected across pages; another filter starts over.
  const [selected, setSelected] = React.useState<ReadonlyMap<string, string>>(new Map());
  const filterKey = JSON.stringify([search.q, search.cluster, tagIds, search.match]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a new filter clears the selection
  React.useEffect(() => setSelected(new Map()), [filterKey]);
  const pageItems = sites.data?.items ?? [];
  const pageSelected = pageItems.filter((site) => selected.has(site.id)).length;
  const selectRows = React.useCallback(
    (rows: { id: string; name: string }[], checked: boolean) =>
      setSelected((prev) => {
        const next = new Map(prev);
        for (const row of rows) {
          // A batch takes at most MAX_BATCH_SITES sites: further rows stay unselected.
          if (checked && (next.has(row.id) || next.size < MAX_BATCH_SITES))
            next.set(row.id, row.name);
          else if (!checked) next.delete(row.id);
        }
        return next;
      }),
    [],
  );

  // Each site's requests over the last day, for the trend column. The breakdown ranks all sites
  // and returns only the busiest, so it speaks for the rows only when the table lists every site:
  // no filter, the first page and no more sites than one breakdown returns. Otherwise the column
  // is left out rather than showing a site outside the top list as idle.
  const allListed = !filtered && page === 1;
  const trends = useQuery({
    ...orpc.analytics.breakdown.queryOptions({
      input: { by: "site", range: "24h", limit: TREND_LIMIT },
    }),
    enabled: allListed && (sites.data?.total ?? 0) <= TREND_LIMIT,
    placeholderData: keepPreviousData,
    refetchInterval: 60_000,
    meta: { background: true },
  });
  const showTrends =
    allListed &&
    sites.data !== undefined &&
    !sites.isPlaceholderData &&
    sites.data.total <= TREND_LIMIT &&
    (trends.data !== undefined || trends.isPending);
  // Undefined while the breakdown loads; a site missing from a loaded one had no requests.
  const trendById = React.useMemo(
    () =>
      trends.data &&
      new Map(
        trends.data.items.map((item) => [
          item.id,
          { total: item.total, series: coarse(item.series, 48) },
        ]),
      ),
    [trends.data],
  );

  const stars = useSiteStars();
  const { ids: starredIds, pendingId, toggle } = stars;
  const multiCluster = (clusters.data?.length ?? 0) > 1;
  const columns = React.useMemo<Columns<Site>>(
    () => [
      {
        // The star and the name share the first column, which stays put while the table scrolls
        // sideways on narrow screens.
        id: "name",
        stack: "lead",
        header: () => (
          <span className="flex items-center gap-2">
            <Checkbox
              checked={pageItems.length > 0 && pageSelected === pageItems.length}
              indeterminate={pageSelected > 0 && pageSelected < pageItems.length}
              onCheckedChange={(checked) => selectRows(pageItems, checked)}
              aria-label={m.sites_select_page()}
              data-testid="select-page"
            />
            <span className="ps-[1.875rem]">{m.sites_col_name()}</span>
          </span>
        ),
        cell: ({ row }) => (
          <div className="flex items-center gap-2">
            <Checkbox
              checked={selected.has(row.original.id)}
              onCheckedChange={(checked) => selectRows([row.original], checked)}
              aria-label={m.sites_select_site({ name: row.original.name })}
              data-testid="select-site"
            />
            <StarButton
              starred={starredIds.has(row.original.id)}
              pending={pendingId === row.original.id}
              onToggle={() => void toggle(row.original.id)}
              className="-my-1 -ml-1.5 shrink-0"
            />
            {/* Tags follow the name on its line; on phone cards they wrap under it. */}
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <Link
                {...workspaceLink(siteHref(row.original.id, "overview", { returnTo }))}
                className="max-w-56 truncate rounded-sm font-medium underline-offset-4 outline-none focus-ring hover:underline"
                title={m.sites_created({ ago: timeAgo(row.original.createdAt) })}
                data-testid="site-link"
                {...rowLink}
              >
                {row.original.name}
              </Link>
              <TagBadges
                tags={row.original.tags}
                onSelect={(tag) => void filterTag(tag.id)}
                className="max-w-56 flex-nowrap @max-[42rem]/main:flex-wrap"
              />
            </div>
          </div>
        ),
      },
      {
        id: "status",
        stack: "aside",
        header: () => m.sites_col_status(),
        cell: ({ row }) => <SiteStatus site={row.original} />,
      },
      ...(showTrends
        ? ([
            {
              id: "traffic",
              header: () => m.sites_col_traffic(),
              cell: ({ row }) => {
                if (!trendById) return <div className="h-6 w-36" />;
                const trend = trendById.get(row.original.id);
                return (
                  <div className="flex min-w-36 items-center gap-3">
                    {trend ? (
                      <Sparkline
                        data={trend.series}
                        tone="metric"
                        height={24}
                        fill={false}
                        className="w-20 shrink-0"
                      />
                    ) : (
                      <span className="h-6 w-20 shrink-0" />
                    )}
                    <span className="text-xs font-medium whitespace-nowrap tabular-nums">
                      {formatCompact(trend?.total ?? 0)}
                    </span>
                  </div>
                );
              },
            },
          ] satisfies Columns<Site>)
        : []),
      {
        id: "domains",
        header: () => m.sites_col_domains(),
        // The main domain, the others behind "+N".
        cell: ({ row }) => (
          <MoreList
            items={row.original.domains}
            getKey={(d) => d}
            render={(d) => <DomainName domain={d} />}
            className="max-w-64 font-mono text-xs leading-5"
            testId="site-domains-more"
          />
        ),
      },
      {
        id: "origins",
        hideBelow: "lg",
        stack: "hide",
        header: () => m.sites_col_origins(),
        cell: ({ row }) => (
          <MoreList
            items={row.original.origins}
            getKey={(o) => o.id}
            render={(o) => `${o.scheme}://${o.address}:${o.port}`}
            className="max-w-72 font-mono text-xs leading-5 text-muted-foreground"
            testId="site-origins-more"
          />
        ),
      },
      // With one cluster every site is on it: the column says nothing.
      ...(multiCluster
        ? ([
            {
              id: "cluster",
              stack: "hide",
              header: () => m.sites_col_cluster(),
              cell: ({ row }) => (
                <Badge size="sm" tone="neutral">
                  {row.original.clusterName}
                </Badge>
              ),
            },
          ] satisfies Columns<Site>)
        : []),
    ],
    [
      multiCluster,
      starredIds,
      pendingId,
      toggle,
      showTrends,
      trendById,
      selected,
      pageItems,
      pageSelected,
      selectRows,
      returnTo,
      filterTag,
    ],
  );

  return (
    <Page
      title={m.sites_title()}
      actions={
        <Button size="sm" onClick={() => setCreateOpen(true)} data-testid="new-site">
          <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
          {m.nav_new_site()}
        </Button>
      }
    >
      <FilterBar>
        <SitesTabs value="sites" />
        <TemplateLibrary selected={selected} />
        <SearchBox
          value={search.q ?? ""}
          onChange={(q) =>
            navigate({
              search: (prev) => ({ ...prev, q: q || undefined, page: undefined }),
              replace: true,
            })
          }
        />
        {clusters.data && clusters.data.length > 1 ? (
          <FilterSelect
            value={search.cluster}
            onChange={(cluster) =>
              navigate({
                search: (prev) => ({ ...prev, cluster, page: undefined }),
                replace: true,
              })
            }
            allLabel={m.sites_all_clusters()}
            options={clusters.data.map((c) => ({ label: c.name, value: c.id }))}
            label={m.sites_col_cluster()}
            testId="cluster-filter"
            className="w-full sm:w-44"
          />
        ) : null}
        {/* Phones: the tag filter and the tag manager share a row. */}
        <div className="flex w-full items-center gap-2 empty:hidden sm:contents [&>*:first-child]:flex-1 sm:[&>*:first-child]:flex-none">
          {tags.data?.length || tagIds.length ? (
            <TagFilter
              tags={tags.data ?? []}
              selected={tagIds}
              match={search.match ?? "any"}
              onChange={(next) =>
                navigate({
                  search: (prev) => ({
                    ...prev,
                    tags: next.selected.length ? next.selected : undefined,
                    match: next.match === "all" ? "all" : undefined,
                    page: undefined,
                  }),
                  replace: true,
                })
              }
            />
          ) : null}
          {tags.data?.length ? (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => setManageTags(true)}
              data-testid="manage-tags"
            >
              <HugeiconsIcon icon={Tag01Icon} strokeWidth={2} />
              {m.tags_manage()}
            </Button>
          ) : null}
        </div>
      </FilterBar>
      <QueryView
        query={sites}
        isEmpty={(data) => data.total === 0}
        empty={
          filtered ? (
            <NoMatch
              title={m.sites_no_match()}
              onClear={() =>
                navigate({
                  search: (prev) => ({
                    ...prev,
                    q: undefined,
                    cluster: undefined,
                    tags: undefined,
                    match: undefined,
                    page: undefined,
                  }),
                })
              }
            />
          ) : (
            <EmptyState icon={GlobeIcon} title={m.sites_empty_title()}>
              <Button onClick={() => setCreateOpen(true)}>
                <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
                {m.nav_new_site()}
              </Button>
            </EmptyState>
          )
        }
      >
        {({ items, total }) => (
          <DataTable
            data={items}
            columns={columns}
            getRowId={(s) => s.id}
            testId="sites-table"
            pinFirstColumn
            total={total}
            footer={
              <Pager
                page={page}
                pageSize={pageSize}
                onPageSizeChange={(pageSize) =>
                  navigate({ search: (prev) => ({ ...prev, pageSize, page: undefined }) })
                }
                total={total}
                onPageChange={(next) => navigate({ search: (prev) => ({ ...prev, page: next }) })}
              />
            }
          />
        )}
      </QueryView>
      {selected.size ? (
        <SitesBatchBar selected={selected} onClear={() => setSelected(new Map())} />
      ) : null}
      <TagManagerDialog open={manageTags} onOpenChange={setManageTags} />
      <CreateSiteDialog
        key={createKey}
        open={search.create === true}
        onOpenChange={setCreateOpen}
        clusters={clusters.data ?? []}
        initialClusterId={search.cluster}
      />
    </Page>
  );
}

const SCHEMES = [
  { label: "HTTP", value: "http" },
  { label: "HTTPS", value: "https" },
] as const;

function CreateSiteDialog({
  open,
  onOpenChange,
  clusters,
  initialClusterId,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => Promise<void>;
  /** Oldest first: a new site goes to the oldest cluster unless another is chosen. */
  clusters: { id: string; name: string }[];
  initialClusterId?: string;
}) {
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const create = useMutation(orpc.sites.create.mutationOptions());
  const { session } = Route.useRouteContext();
  const { draft, change, clear, restored, status } = useSiteDraft(
    session.user.id,
    initialClusterId,
  );
  const {
    name,
    scheme,
    address,
    port,
    domainsText,
    hostHeader,
    cachePrefix,
    cacheTtl,
    cacheEnabled,
    respectOrigin,
    clusterId,
    requestId,
  } = draft;
  const typedDomains = domainList(domainsText);
  const firstDomain = typedDomains[0] ?? "";
  const [navigating, setNavigating] = React.useState(false);
  const [checking, setChecking] = React.useState(false);
  const [missing, setMissing] = React.useState(false);
  const [invalid, setInvalid] = React.useState<string | null>(null);
  const [hostInvalid, setHostInvalid] = React.useState(false);
  const cluster = clusters.some((c) => c.id === clusterId) ? clusterId : clusters[0]?.id;
  const missingCluster = !!clusterId && clusters.length > 0 && clusterId !== cluster;
  const pending = create.isPending || navigating || checking;
  const locked = pending || status === "stale" || !!requestId;
  const finish = async (siteId: string) => {
    clear();
    setNavigating(true);
    try {
      await queryClient.invalidateQueries();
      await onOpenChange(false);
      await navigate(workspaceLink(siteHref(siteId)));
    } finally {
      setNavigating(false);
    }
  };
  const check = async () => {
    if (!requestId) return;
    setChecking(true);
    setInvalid(null);
    setMissing(false);
    try {
      const records = await client.auditLogs.list({ siteCreateRequestId: requestId, limit: 2 });
      const entry = records.items[0];
      if (
        records.total === 1 &&
        entry &&
        entry.actorType === "user" &&
        entry.actorId === session.user.id
      ) {
        await finish(entry.targetId);
      } else if (records.total === 0) {
        setMissing(true);
      } else setInvalid(m.site_draft_unconfirmed());
    } catch (err) {
      setInvalid(errorMessage(err));
    } finally {
      setChecking(false);
    }
  };
  // `.a.com` and `~pattern` need domains-v2 on every active node of the cluster.
  const nodes = useQuery({
    ...orpc.nodes.list.queryOptions({ input: { clusterId: cluster ?? "" } }),
    enabled: open && !!cluster,
  });
  const formsAvailable = domainFormsAvailable(nodes.data ?? []);
  const formsUnavailable = m.site_domain_forms_unavailable();
  /** Puts an origin into the fields (a URL's protocol and port into theirs) and returns it. */
  const fill = (value: string) => {
    const next = fillOrigin(value, { scheme, port }, () => "");
    if (next.address !== address || next.scheme !== scheme || next.port !== port) change(next);
    return next;
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (pending) return;
        if (!next) {
          create.reset();
          setInvalid(null);
          setHostInvalid(false);
        }
        onOpenChange(next);
      }}
    >
      <DialogContent className="max-h-[calc(100svh-2rem)] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{m.site_form_title()}</DialogTitle>
        </DialogHeader>
        <form
          onSubmit={async (event) => {
            event.preventDefault();
            if (locked || missingCluster || !cluster) return;
            // A URL typed without leaving the field fills the fields now, visibly.
            const origin = fill(address);
            const input: SiteCreateInput = {
              name: name.trim() || undefined,
              clusterId: cluster,
              domains: typedDomains,
              origins: [
                {
                  address: origin.address,
                  port: Number(origin.port || (origin.scheme === "https" ? 443 : 80)),
                  scheme: origin.scheme,
                  hostHeader: hostHeader.trim(),
                },
              ],
              cacheRules: cacheEnabled
                ? [
                    {
                      pathPrefixes: [cachePrefix.trim() || "/"],
                      edgeTtlSeconds: Number(cacheTtl.trim() || 3600),
                      originCacheControl: respectOrigin ? "respect" : "override",
                    },
                  ]
                : [],
            };
            const checked = siteCreateInput.safeParse(input);
            setInvalid(checked.success ? null : errorMessage(checked.error));
            if (!checked.success) return;
            // Classified as stored: a leading 。 makes a suffix too.
            if (!formsAvailable && needsDomainForms(checked.data.domains)) {
              setInvalid(formsUnavailable);
              return;
            }
            // Nodes would skip the origin: its Host header is checked as they check it.
            const host = hostHeader.trim();
            const badHost = host !== "" && !validHostHeader(host);
            setHostInvalid(badHost);
            if (badHost) return;
            const id = randomUuid();
            if (!change({ requestId: id, clusterId: cluster, ...origin })) return;
            let result: Awaited<ReturnType<typeof create.mutateAsync>>;
            try {
              result = await create.mutateAsync({ ...input, requestId: id });
            } catch (error) {
              const status = (error as { status?: number })?.status;
              if (status && status >= 400 && status < 500 && status !== 408)
                change({ requestId: undefined });
              return;
            }
            followSiteDelivery(
              queryClient,
              result.site.id,
              m.site_created_toast(),
              result.site.delivery,
            );
            await finish(result.site.id);
          }}
        >
          <FieldGroup>
            {status !== "saved" ? (
              <SafetyNote>
                {status === "stale" ? m.site_draft_stale() : m.site_draft_unavailable()}
              </SafetyNote>
            ) : null}
            {requestId && !create.isPending ? (
              <SafetyNote data-testid="site-draft-status">
                {missing ? m.site_draft_missing() : m.site_draft_unconfirmed()}
              </SafetyNote>
            ) : null}
            {restored && !requestId ? (
              <div className="flex items-center justify-between gap-2">
                <span className="text-sm text-muted-foreground">{m.site_draft_restored()}</span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={locked}
                  onClick={() => {
                    clear();
                    create.reset();
                    setInvalid(null);
                    setHostInvalid(false);
                  }}
                  data-testid="site-draft-clear"
                >
                  {m.site_draft_clear()}
                </Button>
              </div>
            ) : null}
            <fieldset className="flex min-w-0 flex-col gap-5" disabled={locked} inert={locked}>
              <Field>
                <FieldLabel htmlFor="siteName">{m.site_form_name()}</FieldLabel>
                <Input
                  id="siteName"
                  name="siteName"
                  value={name}
                  onChange={(event) => change({ name: event.target.value })}
                  maxLength={100}
                  placeholder={firstDomain || "demo.test"}
                />
              </Field>
              {missingCluster ? <SafetyNote>{m.site_draft_cluster_missing()}</SafetyNote> : null}
              {(clusters.length > 1 || missingCluster) && cluster ? (
                <FormSelect
                  id="site-cluster"
                  label={m.site_form_cluster()}
                  value={missingCluster ? null : cluster}
                  options={clusters.map((c) => ({ value: c.id, label: c.name }))}
                  onChange={(clusterId) => change({ clusterId })}
                  testId="site-cluster"
                />
              ) : null}
              <Field>
                <FieldLabel htmlFor="domains">{m.site_form_domains()}</FieldLabel>
                <Textarea
                  id="domains"
                  name="domains"
                  value={domainsText}
                  required
                  rows={2}
                  placeholder={"demo.test\n*.demo.test\n.demo.test"}
                  onChange={(event) => {
                    change({ domainsText: event.target.value });
                    if (invalid === formsUnavailable) setInvalid(null);
                  }}
                />
                {!formsAvailable &&
                invalid !== formsUnavailable &&
                needsDomainForms(typedDomains) ? (
                  <SafetyNote data-testid="site-domain-forms-unavailable">
                    {formsUnavailable}
                  </SafetyNote>
                ) : null}
              </Field>
              <div className="grid gap-4 sm:grid-cols-[1fr_7rem_8rem]">
                <Field>
                  <FieldLabel htmlFor="origin">{m.site_form_origin()}</FieldLabel>
                  <Input
                    id="origin"
                    name="origin"
                    required
                    placeholder="origin.example.com"
                    value={address}
                    onChange={(event) => change({ address: event.target.value })}
                    onPaste={(event) => {
                      if (!replacesField(event.currentTarget)) return;
                      event.preventDefault();
                      fill(event.clipboardData.getData("text"));
                    }}
                    onBlur={() => fill(address)}
                    data-testid="site-origin-address"
                  />
                </Field>
                <Field>
                  <FieldLabel htmlFor="port">{m.site_form_port()}</FieldLabel>
                  <Input
                    id="port"
                    name="port"
                    type="number"
                    min={1}
                    max={65535}
                    placeholder={scheme === "https" ? "443" : "80"}
                    value={port}
                    onChange={(event) => change({ port: event.target.value })}
                    data-testid="site-origin-port"
                  />
                </Field>
                <Field>
                  <FieldLabel>{m.site_form_scheme()}</FieldLabel>
                  <OptionSelect
                    value={scheme}
                    options={SCHEMES}
                    onChange={(next) => {
                      // A port set to the other protocol's default follows the protocol.
                      change({
                        scheme: next,
                        port: port === (next === "https" ? "80" : "443") ? "" : port,
                      });
                    }}
                    testId="site-origin-scheme"
                  />
                </Field>
              </div>
              <Field data-invalid={hostInvalid || undefined}>
                <FieldLabel htmlFor="hostHeader">{m.site_form_host_header()}</FieldLabel>
                <Input
                  id="hostHeader"
                  name="hostHeader"
                  maxLength={MAX_HOST_HEADER_LENGTH}
                  placeholder={m.site_form_host_header_placeholder()}
                  aria-invalid={hostInvalid || undefined}
                  value={hostHeader}
                  onChange={(event) => {
                    change({ hostHeader: event.target.value });
                    setHostInvalid(false);
                  }}
                  data-testid="site-host-header"
                />
                {hostInvalid ? (
                  <FieldError className="animate-in fade-in" data-testid="site-host-header-invalid">
                    {m.site_form_host_header_invalid()}
                  </FieldError>
                ) : null}
              </Field>
              <FieldSeparator />
              <Field orientation="horizontal">
                <Switch
                  id="cacheEnabled"
                  checked={cacheEnabled}
                  onCheckedChange={(cacheEnabled) => change({ cacheEnabled })}
                />
                <FieldLabel htmlFor="cacheEnabled">{m.site_form_cache_enabled()}</FieldLabel>
              </Field>
              {cacheEnabled ? (
                <>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <Field>
                      <FieldLabel htmlFor="cachePrefix">{m.site_form_cache_prefix()}</FieldLabel>
                      <Input
                        id="cachePrefix"
                        name="cachePrefix"
                        value={cachePrefix}
                        onChange={(event) => change({ cachePrefix: event.target.value })}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor="cacheTtl">{m.site_form_cache_ttl()}</FieldLabel>
                      <Input
                        id="cacheTtl"
                        name="cacheTtl"
                        type="number"
                        min={0}
                        value={cacheTtl}
                        onChange={(event) => change({ cacheTtl: event.target.value })}
                      />
                    </Field>
                  </div>
                  <Field orientation="horizontal">
                    <Switch
                      id="respectOrigin"
                      checked={respectOrigin}
                      onCheckedChange={(respectOrigin) => change({ respectOrigin })}
                    />
                    <FieldLabel htmlFor="respectOrigin">{m.site_form_respect_origin()}</FieldLabel>
                  </Field>
                </>
              ) : null}
            </fieldset>
            {invalid || (!requestId && create.isError) ? (
              <FieldError data-testid="site-form-error">
                {invalid ?? errorMessage(create.error)}
              </FieldError>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                disabled={pending}
                onClick={() => onOpenChange(false)}
              >
                {m.common_cancel()}
              </Button>
              {requestId && !create.isPending ? (
                <>
                  {missing ? (
                    <Button
                      variant="secondary"
                      disabled={pending || status === "stale"}
                      onClick={() => {
                        change({ requestId: undefined });
                        setMissing(false);
                        create.reset();
                      }}
                    >
                      {m.unsaved_keep()}
                    </Button>
                  ) : null}
                  <Button disabled={pending} onClick={check} data-testid="site-draft-check">
                    {checking ? <Spinner /> : null}
                    {m.site_draft_check()}
                  </Button>
                </>
              ) : (
                <Button
                  type="submit"
                  disabled={locked || missingCluster || !cluster}
                  data-testid="create-site-submit"
                >
                  {pending ? <Spinner /> : null}
                  {m.site_form_submit()}
                </Button>
              )}
            </DialogFooter>
          </FieldGroup>
        </form>
      </DialogContent>
    </Dialog>
  );
}
