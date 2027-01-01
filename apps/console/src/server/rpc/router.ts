import { os } from "./base";
import { accessControlRouter } from "./routers/access-control";
import { alertsRouter } from "./routers/alerts";
import { certificatesRouter } from "./routers/certificates";
import { clustersRouter } from "./routers/clusters";
import { dnsRouter } from "./routers/dns";
import { extensionsRouter } from "./routers/extensions";
import { settingsRouter } from "./routers/settings";
import { siteTemplatesRouter } from "./routers/site-templates";
import { sitesRouter } from "./routers/sites";
import { systemRouter } from "./routers/system";

export type { RequestContext } from "./base";

/** Every procedure, by domain (routers/); the OpenAPI document lists them in this order. */
export const router = os.router({
  usage: systemRouter.usage,
  serviceAccounts: systemRouter.serviceAccounts,
  rules: accessControlRouter.rules,
  bulkRedirects: sitesRouter.bulkRedirects,
  siteTags: sitesRouter.siteTags,
  siteTemplates: siteTemplatesRouter,
  platformRules: accessControlRouter.platformRules,
  ipLists: accessControlRouter.ipLists,
  ipCheck: accessControlRouter.ipCheck,
  bans: accessControlRouter.bans,
  greylist: accessControlRouter.greylist,
  protection: accessControlRouter.protection,
  waf: accessControlRouter.waf,
  errorPages: sitesRouter.errorPages,
  extensions: extensionsRouter.extensions,
  extensionKeys: extensionsRouter.extensionKeys,
  maintenance: sitesRouter.maintenance,
  usageGuard: sitesRouter.usageGuard,
  defense: sitesRouter.defense,
  autoMitigation: sitesRouter.autoMitigation,
  authRules: sitesRouter.authRules,
  apiSecurity: sitesRouter.apiSecurity,
  imageConvert: sitesRouter.imageConvert,
  developmentMode: sitesRouter.developmentMode,
  markdown: sitesRouter.markdown,
  aiCrawl: sitesRouter.aiCrawl,
  tieredCache: sitesRouter.tieredCache,
  accessControl: sitesRouter.accessControl,
  security: accessControlRouter.security,
  certificates: certificatesRouter.certificates,
  certificateBatches: certificatesRouter.certificateBatches,
  probes: clustersRouter.probes,
  sshInstalls: clustersRouter.sshInstalls,
  probeSources: clustersRouter.probeSources,
  scheduling: clustersRouter.scheduling,
  l4Apps: sitesRouter.l4Apps,
  https: sitesRouter.https,
  dnsCredentials: certificatesRouter.dnsCredentials,
  acmeAccounts: certificatesRouter.acmeAccounts,
  originClientCa: certificatesRouter.originClientCa,
  originCa: certificatesRouter.originCa,
  originCertificates: certificatesRouter.originCertificates,
  system: systemRouter.system,
  account: systemRouter.account,
  hiddenCards: systemRouter.hiddenCards,
  overview: systemRouter.overview,
  accessKeys: systemRouter.accessKeys,
  alerts: alertsRouter.alerts,
  dns: dnsRouter.dns,
  upgrades: clustersRouter.upgrades,
  logs: sitesRouter.logs,
  analytics: sitesRouter.analytics,
  clusters: clustersRouter.clusters,
  nodeGroups: clustersRouter.nodeGroups,
  regions: clustersRouter.regions,
  nodes: clustersRouter.nodes,
  sites: sitesRouter.sites,
  cacheTasks: sitesRouter.cacheTasks,
  settings: settingsRouter.settings,
  mcp: systemRouter.mcp,
  auditLogs: systemRouter.auditLogs,
});
