import { JA3_FEATURE, type RuleDto, type Site } from "@edgeweir/contract";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/arc/dialog/dialog";
import { ChallengeScope } from "@/components/challenge-select";
import { InteractiveProviderCard } from "@/components/protection-settings";
import { GeoLocks, Ja3Available } from "@/components/site/expression-editor";
import { RulesEditor } from "@/components/site/rules/editor";
import { ContentLock, LocksContext, type SiteFeatures } from "@/components/site/rules/labels";
import { RulesBodyLimitCard } from "@/components/site/rules-body-limit-card";
import { InteractiveChallengeCard } from "@/components/site/security-tab";
import { QueryView } from "@/components/states";
import { platformGeoLocks, siteGeoLocks } from "@/lib/geoip";
import { m } from "@/lib/i18n";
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
  const [editing, setEditing] = useState(false);
  const protection = useQuery({
    ...orpc.protection.get.queryOptions({ input: { id: siteId ?? "" } }),
    enabled: editing && !!siteId,
  });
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
      <ChallengeScope.Provider value={{ global: !siteId, edit: () => setEditing(true) }}>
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
      </ChallengeScope.Provider>
      <Dialog open={editing} onOpenChange={setEditing}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>
              {siteId ? m.challenge_builtin_site_settings() : m.challenge_builtin_global_settings()}
            </DialogTitle>
          </DialogHeader>
          {siteId ? (
            <QueryView query={protection}>
              {(data) => <InteractiveChallengeCard siteId={siteId} protection={data} />}
            </QueryView>
          ) : (
            <InteractiveProviderCard />
          )}
        </DialogContent>
      </Dialog>
      {site ? <RulesBodyLimitCard site={site} /> : null}
    </div>
  );
}
