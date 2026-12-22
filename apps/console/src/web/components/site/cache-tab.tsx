import type { Modifier, UniqueIdentifier } from "@dnd-kit/core";
import { arrayMove, SortableContext, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  type CacheRule,
  type CacheSettings,
  cacheRuleInput,
  cacheSettings as cacheSettingsInput,
  extension,
  type FeatureAvailability,
  type Site,
} from "@edgeweir/contract";
import {
  cacheConditionExpression,
  parseExpression,
  type StructuredCacheCondition,
  structuredCacheCondition,
} from "@edgeweir/rule-engine";
import {
  Add01Icon,
  ArrowDown01Icon,
  Delete02Icon,
  DragDropVerticalIcon,
} from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import { Tabs, TabsList, TabsTrigger } from "@/components/arc/tabs/tabs";
import { type Option, OptionSelect } from "@/components/form-select";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/layout/collapsible";
import { Field, FieldLabel } from "@/components/layout/form";
import {
  Panel,
  PanelColumns,
  PanelContent,
  PanelHeader,
  PanelStack,
  PanelTitle,
} from "@/components/layout/panel";
import { SafetyNote } from "@/components/safety-note";
import { CachePurgeCard } from "@/components/site/cache-purge-card";
import { CompressionCard } from "@/components/site/compression-card";
import { CharsetCard, PurgeMethodCard, XCacheCard } from "@/components/site/content-cards";
import { DevelopmentModeCard } from "@/components/site/development-mode-card";
import { ExpressionEditor, expressionFailure, GeoLocks } from "@/components/site/expression-editor";
import { NumberField, SwitchField } from "@/components/site/fields";
import { ImageConvertCard, ImageSavingsCard } from "@/components/site/image-convert-card";
import { MarkdownCard, MarkdownStatsCard } from "@/components/site/markdown-card";
import { nextDraftKey, SaveBar, serializeDrafts, useSaveSite } from "@/components/site/save-site";
import { TieredCacheCard, TierSelectionCard } from "@/components/site/tiered-cache-card";
import { SortableList, useSortableRow } from "@/components/sortable-list";
import { localizeError } from "@/lib/errors";
import { geoNotice, siteGeoLocks } from "@/lib/geoip";
import { m } from "@/lib/i18n";
import { splitList } from "@/lib/lists";
import { orpc } from "@/lib/orpc";
import { cn } from "@/lib/utils";

/** Common cache operations first; the remaining cards save independently inside their groups. */
export function CacheTab({ site }: { site: Site }) {
  const { cacheKey, rangeSlice, keepCacheTag, xCache, purgeMethod } = site.cacheSettings;
  return (
    <div className="flex flex-col gap-4">
      <DevelopmentModeCard site={site} />
      <CachePurgeCard site={site} />
      {/* Keyed by their own data, so saving one card keeps unsaved edits in the others. */}
      {/* Each key starts with the card's name: sibling keys must differ ("true" twice duplicates a card). */}
      <CacheRulesCard key={`rules-${JSON.stringify(site.cacheRules)}`} site={site} />
      <CacheGroup
        name="behavior"
        title={m.site_cache_group_behavior()}
        items={m.site_cache_group_behavior_items()}
      >
        <PanelColumns>
          <PanelStack>
            <CacheKeyCard key={`key-${JSON.stringify({ cacheKey, rangeSlice })}`} site={site} />
          </PanelStack>
          <PanelStack>
            <TieredCacheCard site={site} />
            <TierSelectionCard siteId={site.id} />
          </PanelStack>
        </PanelColumns>
      </CacheGroup>
      <CacheGroup
        name="optimization"
        title={m.site_cache_group_optimization()}
        items={m.site_cache_group_optimization_items()}
      >
        <PanelColumns>
          <PanelStack>
            <CompressionCard site={site} />
            <ImageConvertCard site={site} />
            <ImageSavingsCard siteId={site.id} />
          </PanelStack>
          <PanelStack>
            <MarkdownCard site={site} />
            <MarkdownStatsCard siteId={site.id} />
          </PanelStack>
        </PanelColumns>
      </CacheGroup>
      <CacheGroup
        name="response"
        title={m.site_cache_group_response()}
        items={m.site_cache_group_response_items()}
      >
        <PanelColumns>
          <PanelStack>
            <PurgeMethodCard key={`purge-${JSON.stringify(purgeMethod)}`} site={site} />
            <CacheTagCard key={`cache-tag-${keepCacheTag}`} site={site} />
          </PanelStack>
          <PanelStack>
            <XCacheCard key={`x-cache-${xCache}`} site={site} />
            <CharsetCard
              key={`charset-${JSON.stringify(site.contentSettings.charset)}`}
              site={site}
            />
          </PanelStack>
        </PanelColumns>
      </CacheGroup>
    </div>
  );
}

function CacheGroup({
  name,
  title,
  items,
  children,
}: {
  name: string;
  title: string;
  items: string;
  children: React.ReactNode;
}) {
  const [open, setOpen] = React.useState(false);
  const itemsId = React.useId();
  return (
    <Collapsible
      open={open}
      onOpenChange={setOpen}
      className="min-w-0 border-t pt-2"
      onSubmitCapture={() => setOpen(true)}
      onInvalidCapture={(event) => {
        if (open) return;
        event.preventDefault();
        setOpen(true);
        const field = event.target as HTMLInputElement;
        requestAnimationFrame(() => field.reportValidity());
      }}
    >
      <h2>
        <CollapsibleTrigger
          className="focus-ring flex min-h-11 w-full items-center gap-3 rounded-md px-3 py-3 text-left hover:bg-wash"
          aria-label={title}
          aria-describedby={itemsId}
          data-testid={`cache-group-${name}-trigger`}
        >
          <span className="flex min-w-0 flex-1 flex-col gap-1">
            <span className="text-section font-medium">{title}</span>
            <span id={itemsId} className="text-xs font-normal text-muted-foreground">
              {items}
            </span>
          </span>
          <HugeiconsIcon
            icon={ArrowDown01Icon}
            strokeWidth={2}
            className={cn(
              "size-4 shrink-0 transition-transform motion-reduce:transition-none",
              open && "rotate-180",
            )}
          />
        </CollapsibleTrigger>
      </h2>
      {/* Keep the forms and their dirty guards mounted while the group is closed. */}
      <CollapsibleContent keepMounted data-testid={`cache-group-${name}-content`}>
        <div className="mt-4 flex flex-col gap-4">{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

type Action = CacheRule["action"];
/** The builder (path prefixes, exact paths, extensions) or an expression of any shape. */
type ConditionMode = "builder" | "advanced";

interface RuleDraft {
  key: number;
  mode: ConditionMode;
  /** The advanced condition; in builder mode the condition as loaded (the lists win on save). */
  expression: string;
  prefixes: string;
  paths: string;
  extensions: string;
  statusCodes: string;
  /** Size bounds are edited in KB (1024 bytes); empty means unbounded. */
  minSizeKb: string;
  maxSizeKb: string;
  action: Action;
  ttl: string;
  /** Cache-Control max-age for clients in seconds; empty keeps the origin's. */
  browserTtl: string;
  respect: boolean;
  staleWhileRevalidate: string;
  staleIfError: string;
  cacheAuthorized: boolean;
  /** Cache responses with Set-Cookie (site-content-v1). */
  cacheSetCookie: boolean;
}

const bytesToKb = (bytes: number) => (bytes > 0 ? String(bytes / 1024) : "");
const kbToBytes = (kb: string) => {
  const value = Number(kb);
  return kb.trim() && Number.isFinite(value) && value > 0 ? Math.round(value * 1024) : 0;
};
const secondsOrEmpty = (seconds: number) => (seconds > 0 ? String(seconds) : "");
const toSeconds = (value: string) => {
  const n = Number(value);
  return value.trim() && Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
};

/** How many of the conditions behind "more" are set, shown on its toggle. */
const moreCount = (r: RuleDraft) =>
  [
    r.mode === "builder" ? r.paths : "",
    r.statusCodes,
    r.minSizeKb,
    r.maxSizeKb,
    r.staleWhileRevalidate,
    r.staleIfError,
  ].filter((v) => v.trim() !== "").length +
  (r.cacheAuthorized ? 1 : 0) +
  (r.cacheSetCookie ? 1 : 0);

/** The builder's lists of a condition, or null when the builder cannot show it. */
function builderForm(expression: string): StructuredCacheCondition | null {
  try {
    // Stored conditions may be longer than typed ones (lists converted by the server).
    return structuredCacheCondition(parseExpression(expression, "cache", { maxLength: 1 << 20 }));
  } catch {
    return null;
  }
}
/** The builder's lists as typed, normalized like the server does. */
const builderLists = (r: RuleDraft): StructuredCacheCondition => ({
  pathPrefixes: splitList(r.prefixes),
  paths: splitList(r.paths),
  extensions: splitList(r.extensions).map((e) => extension.safeParse(e).data ?? e),
});
const sameLists = (a: StructuredCacheCondition, b: StructuredCacheCondition) =>
  JSON.stringify(a) === JSON.stringify(b);

const toDraft = (r: CacheRule): RuleDraft => {
  const form = builderForm(r.expression);
  return {
    key: nextDraftKey(),
    mode: form ? "builder" : "advanced",
    expression: r.expression,
    prefixes: (form?.pathPrefixes ?? []).join(", "),
    paths: (form?.paths ?? []).join(", "),
    extensions: (form?.extensions ?? []).join(", "),
    statusCodes: r.statusCodes.join(", "),
    minSizeKb: bytesToKb(r.minSizeBytes),
    maxSizeKb: bytesToKb(r.maxSizeBytes),
    action: r.action,
    ttl: String(r.edgeTtlSeconds),
    browserTtl: secondsOrEmpty(r.browserTtlSeconds),
    respect: r.originCacheControl === "respect",
    staleWhileRevalidate: secondsOrEmpty(r.staleWhileRevalidateSeconds),
    staleIfError: secondsOrEmpty(r.staleIfErrorSeconds),
    cacheAuthorized: r.cacheAuthorized,
    cacheSetCookie: r.cacheSetCookie,
  };
};

/**
 * The draft in the other mode. To the builder: the lists of the expression (callers only allow
 * it when it has them). To an expression: the loaded one while the lists still mean it, else the
 * builder's expression of the lists.
 */
function switchMode(r: RuleDraft, mode: ConditionMode): Partial<RuleDraft> {
  if (mode === "builder") {
    const form = builderForm(r.expression) ?? { pathPrefixes: [], paths: [], extensions: [] };
    return {
      mode,
      prefixes: form.pathPrefixes.join(", "),
      paths: form.paths.join(", "),
      extensions: form.extensions.join(", "),
    };
  }
  const lists = builderLists(r);
  const loaded = builderForm(r.expression);
  return {
    mode,
    expression: loaded && sameLists(loaded, lists) ? r.expression : cacheConditionExpression(lists),
  };
}

const newRule = (): RuleDraft => ({
  key: nextDraftKey(),
  mode: "builder",
  expression: "true",
  prefixes: "/",
  paths: "",
  extensions: "",
  statusCodes: "",
  minSizeKb: "",
  maxSizeKb: "",
  action: "cache",
  ttl: "3600",
  browserTtl: "",
  respect: true,
  staleWhileRevalidate: "",
  staleIfError: "",
  cacheAuthorized: false,
  cacheSetCookie: false,
});

/** Extensions of the static assets template: styles, scripts, images, fonts and media. */
const STATIC_EXTENSIONS = [
  "css",
  "js",
  "mjs",
  "map",
  "png",
  "jpg",
  "jpeg",
  "gif",
  "webp",
  "avif",
  "svg",
  "ico",
  "woff",
  "woff2",
  "ttf",
  "otf",
  "eot",
  "mp4",
  "webm",
  "mp3",
  "ogg",
  "wav",
  "pdf",
];

/** Static assets by extension, cached for 30 days whatever the origin says. */
const staticAssetsRule = (): RuleDraft => ({
  ...newRule(),
  prefixes: "",
  extensions: STATIC_EXTENSIONS.join(", "),
  ttl: String(30 * 86400),
  respect: false,
});

/** Rows only move up and down. */
const restrictToVerticalAxis: Modifier = ({ transform }) => ({ ...transform, x: 0 });

function CacheRulesCard({ site }: { site: Site }) {
  const features = useQuery(orpc.sites.features.queryOptions({ input: { id: site.id } }));
  const availability = features.data?.rulesV2;
  const geo = siteGeoLocks(features.data);
  // Expressions beyond the builder and browser TTLs wait until the nodes run rules-v2.
  const locked = availability?.available === false;
  const contentLocked = features.data?.siteContent.available === false;
  const initial = React.useMemo(() => site.cacheRules.map(toDraft), [site.cacheRules]);
  const [rows, setRows] = React.useState(initial);
  const { save, error, pending } = useSaveSite(site.id);
  const dirty = serializeDrafts(rows) !== serializeDrafts(initial);
  const badExpression = rows.some(
    (r) => r.mode === "advanced" && expressionFailure(r.expression, "cache", "cacheRule") !== null,
  );
  const [invalid, setInvalid] = React.useState<string | null>(null);
  const patch = (key: number, change: Partial<RuleDraft>) =>
    setRows(rows.map((r) => (r.key === key ? { ...r, ...change } : r)));
  const position = (id: UniqueIdentifier) => rows.findIndex((r) => r.key === id) + 1;
  const onMove = (active: UniqueIdentifier, over: UniqueIdentifier) => {
    setRows((current) => {
      const from = current.findIndex((r) => r.key === active);
      const to = current.findIndex((r) => r.key === over);
      return from < 0 || to < 0 ? current : arrayMove(current, from, to);
    });
  };

  return (
    <Panel data-testid="cache-rules-card">
      <form
        className="flex flex-col gap-(--panel-pad)"
        onSubmit={(event) => {
          event.preventDefault();
          const cacheRules = rows.map((r, index) => ({
            // Rules match in list order.
            priority: (index + 1) * 10,
            // The server stores the builder's lists as their expression.
            ...(r.mode === "builder"
              ? {
                  pathPrefixes: splitList(r.prefixes),
                  paths: splitList(r.paths),
                  extensions: splitList(r.extensions),
                }
              : { expression: r.expression }),
            statusCodes: splitList(r.statusCodes).map(Number),
            minSizeBytes: kbToBytes(r.minSizeKb),
            maxSizeBytes: kbToBytes(r.maxSizeKb),
            action: r.action,
            edgeTtlSeconds: Number(r.ttl) || 0,
            browserTtlSeconds: toSeconds(r.browserTtl),
            originCacheControl: r.respect ? ("respect" as const) : ("override" as const),
            staleWhileRevalidateSeconds: toSeconds(r.staleWhileRevalidate),
            staleIfErrorSeconds: toSeconds(r.staleIfError),
            cacheAuthorized: r.cacheAuthorized,
            cacheSetCookie: r.cacheSetCookie,
          }));
          const problem = rulesProblem(cacheRules);
          setInvalid(problem);
          if (!problem) void save({ cacheRules });
        }}
      >
        <PanelHeader>
          <PanelTitle>{m.site_rules_title()}</PanelTitle>
        </PanelHeader>
        <PanelContent className="flex flex-col gap-3">
          <RulesV2Note availability={availability} />
          {geo.size && rows.some((r) => r.mode === "advanced") ? (
            <SafetyNote>{geoNotice(geo)}</SafetyNote>
          ) : null}
          {rows.length === 0 ? (
            <p className="text-sm text-muted-foreground">{m.sites_no_cache_rules()}</p>
          ) : null}
          <GeoLocks.Provider value={geo}>
            <SortableList position={position} onMove={onMove} modifiers={[restrictToVerticalAxis]}>
              <SortableContext
                items={rows.map((r) => r.key)}
                strategy={verticalListSortingStrategy}
              >
                {/* Flat rows split by hairlines, edge to edge in the card. */}
                <ol
                  className="-mx-(--panel-pad) flex flex-col border-b"
                  data-testid="cache-rule-list"
                >
                  {rows.map((row, index) => (
                    <SortableRule
                      key={row.key}
                      row={row}
                      index={index}
                      locked={locked}
                      contentLocked={contentLocked}
                      onChange={(change) => patch(row.key, change)}
                      onRemove={() => setRows(rows.filter((r) => r.key !== row.key))}
                    />
                  ))}
                </ol>
              </SortableContext>
            </SortableList>
          </GeoLocks.Provider>
          <div className="flex flex-wrap gap-2">
            <Button
              type="button"
              size="sm"
              variant="secondary"
              onClick={() => setRows([...rows, newRule()])}
              data-testid="cache-rule-add"
            >
              <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
              {m.site_rule_add()}
            </Button>
            <Button
              type="button"
              size="sm"
              variant="ghost"
              onClick={() => setRows([...rows, staticAssetsRule()])}
              data-testid="cache-rule-add-static"
            >
              <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
              {m.site_rule_add_static()}
            </Button>
          </div>
        </PanelContent>
        <SaveBar
          sticky
          dirty={dirty && !badExpression}
          pending={pending}
          error={invalid ?? error}
          testId="cache-save"
        />
      </form>
    </Panel>
  );
}

/** "Rule 2: Check “Path prefix”, item 1" for the first rule the contract refuses, else null. */
function rulesProblem(rules: unknown[]): string | null {
  const checked = cacheRuleInput.array().safeParse(rules);
  const issue = checked.error?.issues[0];
  if (!issue) return null;
  return m.site_rule_invalid({
    index: Number(issue.path[0]) + 1,
    problem: localizeError({ issues: [{ ...issue, path: issue.path.slice(1) }] }),
  });
}

/** One line on why expressions and browser TTLs are locked. */
function RulesV2Note({ availability }: { availability: FeatureAvailability | undefined }) {
  if (!availability || availability.available) return null;
  return (
    <SafetyNote
      className="animate-in fade-in"
      data-testid="cache-rules-v2-unavailable"
      data-reason={availability.reason ?? undefined}
    >
      {m.rules_v2_unavailable()}
    </SafetyNote>
  );
}

function SortableRule({
  row,
  index,
  locked,
  contentLocked,
  onChange,
  onRemove,
}: {
  row: RuleDraft;
  index: number;
  locked: boolean;
  /** The cluster's nodes lack site-content-v1: Set-Cookie caching can only be turned off. */
  contentLocked: boolean;
  onChange: (change: Partial<RuleDraft>) => void;
  onRemove: () => void;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortableRow(row.key);
  const [open, setOpen] = React.useState(() => moreCount(row) > 0);
  const hidden = moreCount(row);
  const bypass = row.action === "bypass";
  const builder = row.mode === "builder";
  // The builder takes an expression only when it has the builder's shape (or is empty).
  const builderAllowed = builder || !row.expression.trim() || builderForm(row.expression) !== null;
  const id = (name: string) => `rule-${name}-${row.key}`;
  const actions: Option<Action>[] = [
    { label: m.site_rule_cache(), value: "cache" },
    { label: m.site_rule_bypass(), value: "bypass" },
  ];

  return (
    <li
      ref={setNodeRef}
      style={{ transform: CSS.Translate.toString(transform), transition }}
      className={cn("relative", isDragging && "z-10")}
      data-testid="cache-rule-row"
    >
      <div className="animate-enter" style={{ animationDelay: `${Math.min(index, 12) * 30}ms` }}>
        <Collapsible
          open={open}
          onOpenChange={setOpen}
          className={cn(
            "flex flex-col gap-3 border-t bg-card px-(--panel-pad) py-4 transition-shadow",
            // Lifted only while it is carried.
            isDragging && "rounded-lg border-transparent shadow-elev-2",
          )}
        >
          <div className="-mt-1 -ml-1 flex min-h-8 items-center gap-1">
            <Button
              ref={setActivatorNodeRef}
              type="button"
              size="sm"
              variant="ghost"
              className="icon-button cursor-grab touch-none text-muted-foreground active:cursor-grabbing"
              aria-label={m.site_rule_drag({ index: index + 1 })}
              data-testid="cache-rule-handle"
              {...attributes}
              {...listeners}
            >
              <HugeiconsIcon icon={DragDropVerticalIcon} strokeWidth={2} />
            </Button>
            <span className="text-xs font-medium text-muted-foreground">
              {m.site_rule_number({ index: index + 1 })}
            </span>
            <CollapsibleTrigger
              render={
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  className="ml-auto text-muted-foreground"
                  data-testid="cache-rule-more"
                />
              }
            >
              {m.site_rule_more()}
              {hidden > 0 ? (
                <Badge size="sm" tone="neutral" className="tabular-nums">
                  {hidden}
                </Badge>
              ) : null}
              <HugeiconsIcon
                icon={ArrowDown01Icon}
                strokeWidth={2}
                className={cn(
                  "transition-transform motion-reduce:transition-none",
                  open && "rotate-180",
                )}
              />
            </CollapsibleTrigger>
            <Button
              className="icon-button"
              type="button"
              size="sm"
              variant="ghost"
              aria-label={m.common_remove()}
              onClick={onRemove}
            >
              <HugeiconsIcon icon={Delete02Icon} strokeWidth={2} />
            </Button>
          </div>
          <Tabs
            value={row.mode}
            onValueChange={(mode) => {
              if (mode !== row.mode) onChange(switchMode(row, mode as ConditionMode));
            }}
          >
            <TabsList aria-label={m.cache_rule_condition_mode()}>
              <TabsTrigger
                value="builder"
                className="h-7 px-2.5 text-xs"
                disabled={!builderAllowed}
                data-testid="cache-rule-builder"
              >
                {m.cache_rule_builder()}
              </TabsTrigger>
              <TabsTrigger
                value="advanced"
                className="h-7 px-2.5 text-xs"
                disabled={locked && builder}
                data-testid="cache-rule-advanced"
              >
                {m.cache_rule_advanced()}
              </TabsTrigger>
            </TabsList>
          </Tabs>
          {builder ? (
            <div className="grid grid-cols-2 gap-3">
              <Field>
                <FieldLabel htmlFor={id("prefix")}>{m.site_form_cache_prefix()}</FieldLabel>
                <Input
                  id={id("prefix")}
                  value={row.prefixes}
                  onChange={(event) => onChange({ prefixes: event.target.value })}
                  placeholder="/static/, /img/"
                  data-testid="cache-rule-prefixes"
                />
              </Field>
              <Field>
                <FieldLabel htmlFor={id("ext")}>{m.site_rule_extensions()}</FieldLabel>
                <Input
                  id={id("ext")}
                  value={row.extensions}
                  onChange={(event) => onChange({ extensions: event.target.value })}
                  placeholder="css, js, png"
                  data-testid="cache-rule-extensions"
                />
              </Field>
            </div>
          ) : (
            <ExpressionEditor
              id={id("expression")}
              label={m.rules_expression()}
              value={row.expression}
              phase="cache"
              kind="cacheRule"
              onChange={(expression) => onChange({ expression })}
              testId="cache-rule-expression"
            />
          )}
          <div className="grid grid-cols-2 gap-3 lg:grid-cols-[1fr_8rem_8rem_auto]">
            <Field>
              <FieldLabel>{m.site_rule_action()}</FieldLabel>
              <OptionSelect
                value={row.action}
                options={actions}
                onChange={(action) => onChange({ action })}
                testId="cache-rule-action"
              />
            </Field>
            <NumberField
              id={id("ttl")}
              label={m.site_form_cache_ttl()}
              value={row.ttl}
              min={0}
              max={31536000}
              disabled={bypass}
              onChange={(ttl) => onChange({ ttl })}
            />
            <NumberField
              id={id("browser-ttl")}
              label={m.cache_rule_browser_ttl()}
              value={row.browserTtl}
              min={0}
              max={31536000}
              placeholder={m.cache_rule_browser_ttl_origin()}
              disabled={bypass || (locked && !row.browserTtl)}
              onChange={(browserTtl) => onChange({ browserTtl })}
              testId="cache-rule-browser-ttl"
            />
            <SwitchField
              className="lg:col-span-1"
              id={id("respect")}
              label={m.site_rule_respect()}
              checked={row.respect}
              disabled={bypass}
              onCheckedChange={(respect) => onChange({ respect })}
            />
          </div>
          <CollapsibleContent className="animate-in fade-in duration-300 motion-reduce:animate-none">
            <div className="grid gap-3 border-t pt-3 sm:grid-cols-2 lg:grid-cols-3">
              {builder ? (
                <Field>
                  <FieldLabel htmlFor={id("paths")}>{m.site_rule_paths()}</FieldLabel>
                  <Input
                    id={id("paths")}
                    value={row.paths}
                    onChange={(event) => onChange({ paths: event.target.value })}
                    placeholder="/index.html, /robots.txt"
                    data-testid="cache-rule-paths"
                  />
                </Field>
              ) : null}
              <Field>
                <FieldLabel htmlFor={id("status")}>{m.site_rule_status_codes()}</FieldLabel>
                <Input
                  id={id("status")}
                  value={row.statusCodes}
                  inputMode="numeric"
                  pattern="[0-9,\s]*"
                  onChange={(event) => onChange({ statusCodes: event.target.value })}
                  placeholder="200, 206, 301"
                  data-testid="cache-rule-status"
                />
              </Field>
              <div className="grid grid-cols-2 gap-3">
                <NumberField
                  id={id("min-size")}
                  label={m.site_rule_min_size()}
                  value={row.minSizeKb}
                  min={0}
                  step="any"
                  placeholder={m.site_rule_no_limit()}
                  onChange={(minSizeKb) => onChange({ minSizeKb })}
                />
                <NumberField
                  id={id("max-size")}
                  label={m.site_rule_max_size()}
                  value={row.maxSizeKb}
                  min={0}
                  step="any"
                  placeholder={m.site_rule_no_limit()}
                  onChange={(maxSizeKb) => onChange({ maxSizeKb })}
                />
              </div>
              <NumberField
                id={id("swr")}
                label={m.site_rule_stale_while_revalidate()}
                value={row.staleWhileRevalidate}
                min={0}
                max={2592000}
                placeholder={m.site_rule_off()}
                disabled={bypass}
                onChange={(staleWhileRevalidate) => onChange({ staleWhileRevalidate })}
              />
              <NumberField
                id={id("sie")}
                label={m.site_rule_stale_if_error()}
                value={row.staleIfError}
                min={0}
                max={2592000}
                placeholder={m.site_rule_off()}
                disabled={bypass}
                onChange={(staleIfError) => onChange({ staleIfError })}
              />
              <SwitchField
                className="sm:col-span-2 lg:col-span-3"
                id={id("authorized")}
                label={m.site_rule_cache_authorized()}
                checked={row.cacheAuthorized}
                disabled={bypass}
                onCheckedChange={(cacheAuthorized) => onChange({ cacheAuthorized })}
                testId="cache-rule-authorized"
              />
              <SwitchField
                className="sm:col-span-2 lg:col-span-3"
                id={id("set-cookie")}
                label={m.site_cache_rule_set_cookie()}
                checked={row.cacheSetCookie}
                disabled={bypass || (contentLocked && !row.cacheSetCookie)}
                onCheckedChange={(cacheSetCookie) => onChange({ cacheSetCookie })}
                testId="cache-rule-set-cookie"
              />
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    </li>
  );
}

type QueryMode = CacheSettings["cacheKey"]["query"];

interface KeyDraft {
  query: QueryMode;
  queryParams: string;
  sortQuery: boolean;
  headers: string;
  cookies: string;
  deviceType: boolean;
  includeHost: boolean;
  rangeSlice: boolean;
}

function CacheKeyCard({ site }: { site: Site }) {
  const { cacheKey, rangeSlice } = site.cacheSettings;
  const features = useQuery(orpc.sites.features.queryOptions({ input: { id: site.id } }));
  const contentLocked = features.data?.siteContent.available === false;
  const initial = React.useMemo<KeyDraft>(
    () => ({
      query: cacheKey.query,
      queryParams: cacheKey.queryParams.join(", "),
      sortQuery: cacheKey.sortQuery,
      headers: cacheKey.headers.join(", "),
      cookies: cacheKey.cookies.join(", "),
      deviceType: cacheKey.deviceType,
      includeHost: cacheKey.includeHost,
      rangeSlice,
    }),
    [cacheKey, rangeSlice],
  );
  const [draft, setDraft] = React.useState(initial);
  const [invalid, setInvalid] = React.useState<string | null>(null);
  const { save, error, pending } = useSaveSite(site.id);
  const dirty = JSON.stringify(draft) !== JSON.stringify(initial);
  const set = (change: Partial<KeyDraft>) => setDraft({ ...draft, ...change });
  const modes: Option<QueryMode>[] = [
    { label: m.site_cache_key_query_all(), value: "all" },
    { label: m.site_cache_key_query_ignore(), value: "ignore" },
    { label: m.site_cache_key_query_include(), value: "include" },
    // Excluding parameters waits for site-content-v1 (a saved exclude mode stays).
    ...(contentLocked && cacheKey.query !== "exclude"
      ? []
      : [{ label: m.site_cache_key_query_exclude(), value: "exclude" as const }]),
  ];
  const listed = draft.query === "include" || draft.query === "exclude";

  return (
    <Panel
      className="animate-enter"
      style={{ animationDelay: "80ms" }}
      data-testid="cache-key-card"
    >
      <form
        className="flex flex-col gap-(--panel-pad)"
        onSubmit={(event) => {
          event.preventDefault();
          // Every cache setting is sent (the update replaces them), Cache-Tag as saved.
          const settings = {
            ...site.cacheSettings,
            cacheKey: {
              query: draft.query,
              queryParams: splitList(draft.queryParams),
              sortQuery: draft.sortQuery,
              headers: splitList(draft.headers),
              cookies: splitList(draft.cookies),
              deviceType: draft.deviceType,
              includeHost: draft.includeHost,
            },
            rangeSlice: draft.rangeSlice,
          };
          const checked = cacheSettingsInput.safeParse(settings);
          setInvalid(checked.success ? null : localizeError(checked.error));
          if (checked.success) void save({ cacheSettings: settings });
        }}
      >
        <PanelHeader>
          <PanelTitle>{m.site_cache_key_title()}</PanelTitle>
        </PanelHeader>
        <PanelContent className="flex flex-col gap-4">
          <div className="grid gap-3 @xl/panel:grid-cols-2 @2xl/panel:grid-cols-[12rem_1fr_auto]">
            <Field>
              <FieldLabel>{m.site_cache_key_query()}</FieldLabel>
              <OptionSelect
                value={draft.query}
                options={modes}
                onChange={(query) => set({ query })}
                testId="cache-key-query"
              />
            </Field>
            <Field data-disabled={!listed || undefined}>
              <FieldLabel htmlFor="cache-key-params">{m.site_cache_key_params()}</FieldLabel>
              <Input
                id="cache-key-params"
                value={draft.queryParams}
                disabled={!listed}
                required={listed}
                onChange={(event) => set({ queryParams: event.target.value })}
                placeholder={draft.query === "exclude" ? "utm_*, fbclid" : "id, page, lang"}
                data-testid="cache-key-params"
              />
            </Field>
            <SwitchField
              id="cache-key-sort"
              label={m.site_cache_key_sort()}
              checked={draft.sortQuery}
              disabled={draft.query === "ignore"}
              onCheckedChange={(sortQuery) => set({ sortQuery })}
              testId="cache-key-sort"
            />
          </div>
          <div className="grid gap-3 @xl/panel:grid-cols-2">
            <Field>
              <FieldLabel htmlFor="cache-key-headers">{m.site_cache_key_headers()}</FieldLabel>
              <Input
                id="cache-key-headers"
                value={draft.headers}
                onChange={(event) => set({ headers: event.target.value })}
                placeholder="Accept-Language, X-Version"
                data-testid="cache-key-headers"
              />
            </Field>
            <Field>
              <FieldLabel htmlFor="cache-key-cookies">{m.site_cache_key_cookies()}</FieldLabel>
              <Input
                id="cache-key-cookies"
                value={draft.cookies}
                onChange={(event) => set({ cookies: event.target.value })}
                placeholder="lang, currency"
                data-testid="cache-key-cookies"
              />
            </Field>
          </div>
          <div className="flex flex-wrap gap-x-8 gap-y-3 pt-1">
            <SwitchField
              id="cache-key-device"
              label={m.site_cache_key_device()}
              checked={draft.deviceType}
              onCheckedChange={(deviceType) => set({ deviceType })}
              testId="cache-key-device"
            />
            <SwitchField
              id="cache-key-host"
              label={m.site_cache_key_host()}
              checked={draft.includeHost}
              onCheckedChange={(includeHost) => set({ includeHost })}
              testId="cache-key-host"
            />
            <SwitchField
              id="cache-range-slice"
              label={m.site_cache_range_slice()}
              checked={draft.rangeSlice}
              onCheckedChange={(rangeSlice) => set({ rangeSlice })}
              testId="cache-range-slice"
            />
          </div>
        </PanelContent>
        <SaveBar dirty={dirty} pending={pending} error={invalid ?? error} testId="cache-key-save" />
      </form>
    </Panel>
  );
}

/**
 * Whether clients get the origin's Cache-Tag response header; nodes index the
 * tags for purges either way. The cache key settings go along unchanged.
 */
function CacheTagCard({ site }: { site: Site }) {
  const { keepCacheTag } = site.cacheSettings;
  const [keep, setKeep] = React.useState(keepCacheTag);
  const { save, error, pending } = useSaveSite(site.id);
  return (
    <Panel
      className="animate-enter"
      style={{ animationDelay: "160ms" }}
      data-testid="cache-tag-card"
    >
      <form
        className="flex flex-col gap-(--panel-pad)"
        onSubmit={(event) => {
          event.preventDefault();
          void save({ cacheSettings: { ...site.cacheSettings, keepCacheTag: keep } });
        }}
      >
        <PanelHeader>
          <PanelTitle>{m.site_cache_tag_title()}</PanelTitle>
        </PanelHeader>
        <PanelContent>
          <SwitchField
            id="cache-keep-cache-tag"
            label={m.site_cache_keep_cache_tag()}
            checked={keep}
            onCheckedChange={setKeep}
            testId="cache-keep-cache-tag"
          />
        </PanelContent>
        <SaveBar
          dirty={keep !== keepCacheTag}
          pending={pending}
          error={error}
          testId="cache-tag-save"
        />
      </form>
    </Panel>
  );
}
