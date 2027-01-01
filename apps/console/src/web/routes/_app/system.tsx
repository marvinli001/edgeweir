import { Add01Icon } from "@hugeicons/core-free-icons";
import { HugeiconsIcon } from "@hugeicons/react";
import { useQuery } from "@tanstack/react-query";
import { createFileRoute } from "@tanstack/react-router";
import * as React from "react";
import * as z from "zod";
import { AcmeDirectoryCard } from "@/components/acme-directory";
import { Badge } from "@/components/arc/badge/badge";
import { Button } from "@/components/arc/button/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/arc/tabs/tabs";
import { CopyButton } from "@/components/copy-button";
import { DemoSettingsCard } from "@/components/demo-settings";
import { ExtensionsPanel } from "@/components/extensions/extensions-panel";
import {
  Panel,
  PanelColumns,
  PanelContent,
  PanelHeader,
  PanelStack,
  PanelTitle,
} from "@/components/layout/panel";
import { ButtonAnchor } from "@/components/link-button";
import { LogRetentionCard } from "@/components/log-retention";
import { LoginAllowListCard } from "@/components/login-allow-list";
import { McpSettingsCard } from "@/components/mcp-settings";
import { NodeChannelCard } from "@/components/node-channel";
import { UrlScopeBadge } from "@/components/node-enrollment";
import { NodeLogRetentionCard } from "@/components/node-log-retention";
import { OriginAllowListCard } from "@/components/origin-allow-list";
import { Page, PageTabs } from "@/components/page";
import { PlatformErrorPagesCard } from "@/components/platform-error-pages";
import { ProbesPanel } from "@/components/probes";
import { ReleaseSourceCard } from "@/components/release-source";
import { ServiceAccountsPanel } from "@/components/service-accounts";
import { QueryView } from "@/components/states";
import { TieredCacheSettingsCard } from "@/components/tiered-cache";
import { UsageSettingsCard } from "@/components/usage-settings";
import { formatDateTime, m } from "@/lib/i18n";
import { orpc } from "@/lib/orpc";

export const Route = createFileRoute("/_app/system")({
  validateSearch: z.object({
    tab: z.enum(["probes", "service-accounts", "extensions"]).optional(),
    addProbe: z.boolean().optional(),
  }),
  component: SystemSettingsPage,
});

type Tab = "general" | "probes" | "service-accounts" | "extensions";

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid min-w-0 grid-cols-[min(23%,5.5rem)_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1 @lg/panel:grid-cols-1">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="flex min-w-0 flex-wrap items-center gap-2 text-sm [overflow-wrap:anywhere]">
        {children}
      </dd>
    </div>
  );
}

/** System settings: general settings, monitoring (probes), service accounts and node extensions. */
function SystemSettingsPage() {
  const search = Route.useSearch();
  const navigate = Route.useNavigate();
  const tab: Tab = search.tab ?? "general";
  const [createAccount, setCreateAccount] = React.useState(false);
  const [installExtension, setInstallExtension] = React.useState(false);
  const setAddProbe = (open: boolean) =>
    navigate({ search: (prev) => ({ ...prev, addProbe: open || undefined }), replace: true });
  return (
    <Page
      title={m.system_title()}
      actions={
        tab === "probes" ? (
          <Button size="sm" onClick={() => setAddProbe(true)} data-testid="add-probe">
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
            {m.probes_add()}
          </Button>
        ) : tab === "service-accounts" ? (
          <Button
            size="sm"
            onClick={() => setCreateAccount(true)}
            data-testid="service-account-new"
          >
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
            {m.service_accounts_create()}
          </Button>
        ) : tab === "extensions" ? (
          <Button
            size="sm"
            onClick={() => setInstallExtension(true)}
            data-testid="extension-install"
          >
            <HugeiconsIcon icon={Add01Icon} strokeWidth={2} />
            {m.extensions_install()}
          </Button>
        ) : null
      }
    >
      <Tabs
        value={tab}
        onValueChange={(value) =>
          navigate({
            search: {
              tab:
                value === "probes" || value === "service-accounts" || value === "extensions"
                  ? value
                  : undefined,
            },
            replace: true,
          })
        }
      >
        {/* The page's tab bar, in the header band. */}
        <PageTabs>
          <TabsList
            variant="line"
            className="w-full max-w-full justify-start overflow-x-auto overflow-y-hidden [scrollbar-width:none]"
          >
            <TabsTrigger value="general" className="flex-none" data-testid="system-tab-general">
              {m.system_tab_general()}
            </TabsTrigger>
            <TabsTrigger value="probes" className="flex-none" data-testid="system-tab-probes">
              {m.system_tab_probes()}
            </TabsTrigger>
            <TabsTrigger
              value="service-accounts"
              className="flex-none"
              data-testid="system-tab-service-accounts"
            >
              {m.nav_service_accounts()}
            </TabsTrigger>
            <TabsTrigger
              value="extensions"
              className="flex-none"
              data-testid="system-tab-extensions"
            >
              {m.system_tab_extensions()}
            </TabsTrigger>
          </TabsList>
        </PageTabs>
        <TabsContent value="general" className="flex flex-col gap-4 animate-enter">
          <PanelColumns>
            <PanelStack>
              <SystemInfo />
              <NodeChannelCard />
              <ReleaseSourceCard />
              <UsageSettingsCard />
              <LogRetentionCard />
              <NodeLogRetentionCard />
              <DemoSettingsCard />
            </PanelStack>
            <PanelStack>
              <OriginAllowListCard />
              <TieredCacheSettingsCard />
              <AcmeDirectoryCard />
              <LoginAllowListCard />
              <McpSettingsCard />
            </PanelStack>
          </PanelColumns>
          <PlatformErrorPagesCard />
        </TabsContent>
        <TabsContent value="probes" className=" animate-enter">
          <ProbesPanel addOpen={search.addProbe === true} onAddOpenChange={setAddProbe} />
        </TabsContent>
        <TabsContent value="service-accounts" className=" animate-enter">
          <ServiceAccountsPanel createOpen={createAccount} onCreateOpenChange={setCreateAccount} />
        </TabsContent>
        <TabsContent value="extensions" className=" animate-enter">
          <ExtensionsPanel
            installOpen={installExtension}
            onInstallOpenChange={setInstallExtension}
          />
        </TabsContent>
      </Tabs>
    </Page>
  );
}

function SystemInfo() {
  const settings = useQuery(orpc.settings.get.queryOptions());
  return (
    <Panel className="animate-enter">
      <PanelHeader>
        <PanelTitle>{m.system_info()}</PanelTitle>
      </PanelHeader>
      <PanelContent>
        <QueryView query={settings}>
          {(system) => (
            <dl className="grid gap-x-5 gap-y-3 @lg/panel:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
              <Row label={m.system_version()}>
                <span className="font-mono text-[13px]">{system.version}</span>
              </Row>
              <Row label={m.system_console_url()}>
                <span className="font-mono text-[13px]">{system.consoleUrl}</span>
                <UrlScopeBadge url={system.consoleUrl} testId="console-url-scope" />
              </Row>
              <Row label={m.system_analytics()}>
                <Badge size="sm" tone="neutral" className="font-mono">
                  {system.analyticsMode}
                </Badge>
              </Row>
              <Row label={m.system_setup_token()}>
                <span className="tabular-nums" data-testid="setup-token-state">
                  {system.setupCompletedAt
                    ? m.system_setup_token_used({
                        time: formatDateTime(system.setupCompletedAt),
                      })
                    : m.system_setup_token_pending()}
                </span>
              </Row>
              <Row label={m.system_openapi()}>
                <ButtonAnchor
                  variant="secondary"
                  size="sm"
                  className="max-w-full"
                  href="/api/v1/openapi.json"
                >
                  <span className="font-mono text-[13px] whitespace-normal">
                    /api/v1/openapi.json
                  </span>
                </ButtonAnchor>
              </Row>
              <Row label={m.system_ca_fingerprint()}>
                <code
                  className="min-w-0 max-w-full flex-1 rounded-md px-2.5 py-1.5 font-mono text-xs leading-relaxed break-all faint-well"
                  data-testid="ca-fingerprint"
                >
                  {system.nodeCaSha256}
                </code>
                <CopyButton value={system.nodeCaSha256} iconOnly />
              </Row>
            </dl>
          )}
        </QueryView>
      </PanelContent>
    </Panel>
  );
}
