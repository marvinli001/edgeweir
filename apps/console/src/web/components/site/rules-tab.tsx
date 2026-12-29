import { JA3_FEATURE, type RuleDto, type Site } from "@edgeweir/contract";
import { useQuery } from "@tanstack/react-query";
import { GeoLocks, Ja3Available } from "@/components/site/expression-editor";
import { RulesEditor } from "@/components/site/rules/editor";
import { ContentLock, LocksContext, type SiteFeatures } from "@/components/site/rules/labels";
import { RulesBodyLimitCard } from "@/components/site/rules-body-limit-card";
import { QueryView } from "@/components/states";
import { platformGeoLocks, siteGeoLocks } from "@/lib/geoip";
import { orpc } from "@/lib/orpc";

/**
 * Rules of a site (siteId) or of the platform. A site's rules can send requests to its origin
 * groups; the rule engine extensions (rules-v2), additions (rules-v3), the WAF actions (waf-v2),
 * the request body fields (rules-body-v1), the crawler fields (challenge-v2) and the managed
 * challenge (challenge-v3) stay locked while
 * the cluster's nodes lack them. With `site`, the tab also sets how much body the rules read.
 */
export function RulesTab({
  siteId,
  originGroups,
  site,
}: {
  siteId?: string;
  originGroups?: string[];
  site?: Site;
}) {
  const query = useQuery(
    siteId
      ? orpc.rules.get.queryOptions({ input: { id: siteId } })
      : orpc.platformRules.get.queryOptions(),
  );
  const features = useQuery({
    ...orpc.sites.features.queryOptions({ input: { id: siteId ?? "" } }),
    enabled: !!siteId,
  });
  const nodes = useQuery({ ...orpc.nodes.list.queryOptions({ input: {} }), enabled: !siteId });
  const editor = (rules: RuleDto[], available?: SiteFeatures) => (
    <ContentLock.Provider value={available?.siteContent.available === false}>
      <LocksContext.Provider
        value={{
          wafV2: available?.wafV2.available === false,
          body: available?.rulesBody.available === false,
          bot: available?.challengeV2.available === false,
          managed: available?.challengeV3.available === false,
          platform: !siteId,
        }}
      >
        <RulesEditor
          key={JSON.stringify(rules)}
          initial={rules}
          siteId={siteId}
          originGroups={siteId ? (originGroups ?? []) : undefined}
          features={available}
          locked={available?.rulesV2.available === false}
          lockedV3={available?.rulesV3.available === false}
        />
      </LocksContext.Provider>
    </ContentLock.Provider>
  );
  return (
    <div className="flex flex-col gap-5">
      <QueryView query={query}>
        {(rules) =>
          siteId ? (
            <QueryView query={features}>
              {(available) => (
                <GeoLocks.Provider value={siteGeoLocks(available)}>
                  <Ja3Available.Provider value={available.ja3.available}>
                    {editor(rules, available)}
                  </Ja3Available.Provider>
                </GeoLocks.Provider>
              )}
            </QueryView>
          ) : (
            <QueryView query={nodes}>
              {(list) => (
                <GeoLocks.Provider value={platformGeoLocks(list)}>
                  <Ja3Available.Provider
                    value={
                      list.some((n) => n.status === "active") &&
                      list.every(
                        (n) => n.status !== "active" || n.supportedFeatures.includes(JA3_FEATURE),
                      )
                    }
                  >
                    {editor(rules)}
                  </Ja3Available.Provider>
                </GeoLocks.Provider>
              )}
            </QueryView>
          )
        }
      </QueryView>
      {site ? <RulesBodyLimitCard site={site} /> : null}
    </div>
  );
}
