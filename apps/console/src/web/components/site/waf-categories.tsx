import {
  type CategoryPolicy,
  type SiteWaf,
  WAF_CATALOG_VERSION,
  type WafCategory,
  type WafCategoryMode,
  wafCategoryDiff,
} from "@edgeweir/contract";
import { useQuery } from "@tanstack/react-query";
import * as React from "react";
import { Button } from "@/components/arc/button/button";
import { Input } from "@/components/arc/input/input";
import { OptionSelect } from "@/components/form-select";
import {
  Collapsible,
  CollapsibleArrow,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/layout/collapsible";
import { SafetyNote } from "@/components/safety-note";
import { QueryView } from "@/components/states";
import { formatDateMinutes, m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";

const names = {
  sqli: m.waf_cat_sqli,
  xss: m.waf_cat_xss,
  lfi: m.waf_cat_lfi,
  rfi: m.waf_cat_rfi,
  rce: m.waf_cat_rce,
  scanner: m.waf_cat_scanner,
  protocol: m.waf_cat_protocol,
  session: m.waf_cat_session,
  generic: m.waf_cat_generic,
} satisfies Record<WafCategory, () => string>;

export function WafCategories({
  saved,
  draft,
  onChange,
}: {
  saved: SiteWaf;
  draft: Pick<SiteWaf, "mode" | "exclusions" | "categoryPolicy" | "paranoiaLevel">;
  onChange: (policy: CategoryPolicy) => void;
}) {
  const query = useQuery(orpc.waf.catalog.queryOptions({ input: { id: saved.siteId } }));
  const [search, setSearch] = React.useState("");
  const term = search.trim().toLowerCase();
  const overrides = draft.categoryPolicy?.overrides ?? {};
  const labels = {
    inherit: m.waf_cat_inherit({ level: draft.paranoiaLevel }),
    standard: m.waf_cat_standard(),
    strict: m.waf_cat_strict(),
    observe: m.waf_cat_observe(),
  };
  const diff = wafCategoryDiff(saved, draft);
  const counts = {
    added: diff.added.length,
    removed: diff.removed.length,
    downgraded: diff.downgraded.length,
  };
  return (
    <div className="grid min-w-0 gap-2">
      <Collapsible>
        <CollapsibleTrigger
          className="flex w-full items-center justify-between gap-2 text-sm font-medium"
          data-testid="waf-categories"
        >
          {m.waf_categories()} <CollapsibleArrow />
        </CollapsibleTrigger>
        <CollapsibleContent className="grid min-w-0 gap-3 pt-3">
          <QueryView query={query}>
            {({ catalogVersion, availableModes, categories }) => {
              const mismatch =
                catalogVersion !== WAF_CATALOG_VERSION ||
                (draft.categoryPolicy && draft.categoryPolicy.catalogVersion !== catalogVersion);
              const rows = categories.filter(
                ({ category, levels }) =>
                  names[category]().toLowerCase().includes(term) ||
                  levels.flat().some((id) => String(id).includes(term)),
              );
              return (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Input
                      type="search"
                      className="min-w-0 flex-1 basis-48"
                      value={search}
                      aria-label={m.waf_catalog_search()}
                      placeholder={m.waf_catalog_search()}
                      onKeyDown={(event) => {
                        if (event.key === "Enter") event.preventDefault();
                      }}
                      onChange={(event) => setSearch(event.target.value)}
                    />
                    <span className="text-xs text-muted-foreground">{catalogVersion}</span>
                    <Button
                      size="sm"
                      variant="secondary"
                      type="button"
                      disabled={
                        !Object.keys(overrides).length || catalogVersion !== WAF_CATALOG_VERSION
                      }
                      onClick={() => onChange({ catalogVersion, overrides: {} })}
                    >
                      {m.waf_catalog_reset()}
                    </Button>
                  </div>
                  {mismatch ? (
                    <SafetyNote>{m.error_waf_catalog_mismatch()}</SafetyNote>
                  ) : !availableModes.length ? (
                    <SafetyNote>{m.error_waf_category_unavailable()}</SafetyNote>
                  ) : !availableModes.includes("observe") ? (
                    <SafetyNote>{m.waf_cat_no_observe()}</SafetyNote>
                  ) : null}
                  {rows.length ? (
                    <ul className="divide-y divide-border/70 rounded-lg faint-well">
                      {rows.map(({ category, levels, hits24h, lastHit }) => {
                        const ids = levels.flat();
                        const exceptions = draft.exclusions.filter((e) =>
                          e.ruleIds.some((id) => ids.includes(id)),
                        ).length;
                        const value = overrides[category] ?? "inherit";
                        const modes: ("inherit" | WafCategoryMode)[] = [
                          "inherit",
                          ...availableModes,
                        ];
                        if (!modes.includes(value)) modes.push(value);
                        return (
                          <li
                            key={category}
                            className="grid min-w-0 items-center gap-2 px-3 py-2.5 @xl/panel:grid-cols-[1fr_12rem]"
                          >
                            <div className="grid min-w-0 gap-1 text-xs text-muted-foreground">
                              <span className="text-sm font-medium text-foreground">
                                {names[category]()}
                              </span>
                              <span>{m.waf_cat_stats({ count: ids.length, exceptions })}</span>
                              <span>
                                {hits24h !== null && lastHit
                                  ? m.waf_cat_hits({
                                      hits: hits24h,
                                      last: formatDateMinutes(lastHit),
                                    })
                                  : m.waf_cat_unknown()}
                              </span>
                              {term && (
                                <span className="break-words font-mono">
                                  {ids.filter((id) => String(id).includes(term)).join(", ")}
                                </span>
                              )}
                            </div>
                            <OptionSelect
                              label={names[category]()}
                              testId={`waf-cat-${category}`}
                              value={value}
                              disabled={
                                !!mismatch || (!availableModes.length && value === "inherit")
                              }
                              options={modes.map((mode) => ({ value: mode, label: labels[mode] }))}
                              onChange={(mode) => {
                                const next = { ...overrides };
                                if (mode === "inherit") delete next[category];
                                else next[category] = mode;
                                onChange({ catalogVersion, overrides: next });
                              }}
                            />
                          </li>
                        );
                      })}
                    </ul>
                  ) : (
                    <span className="text-sm text-muted-foreground">{m.waf_catalog_empty()}</span>
                  )}
                </>
              );
            }}
          </QueryView>
        </CollapsibleContent>
      </Collapsible>
      {counts.added + counts.removed + counts.downgraded > 0 ||
      saved.categoryPolicy !== draft.categoryPolicy ? (
        <div role="status" className="text-sm tabular-nums" data-testid="waf-category-diff">
          {m.waf_cat_diff(counts)}
        </div>
      ) : null}
    </div>
  );
}
