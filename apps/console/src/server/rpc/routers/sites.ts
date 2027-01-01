import { fail } from "../../lib/errors";
import { getAccessControl, updateAccessControl } from "../../services/access-control";
import { configureLogs, logSettings, logsCsv, queryLogs } from "../../services/access-logs";
import {
  aiCrawlCatalogue,
  aiCrawlOverview,
  getAiCrawlSettings,
  getSiteAiCrawl,
  setAiCrawlSettings,
  updateSiteAiCrawl,
} from "../../services/ai-crawl";
import {
  l4TrafficSeries,
  topNodes,
  topRequests,
  topSites,
  trafficBreakdown,
  trafficSeries,
} from "../../services/analytics";
import {
  apiSecurityResults,
  confirmApiEndpoint,
  getApiSecurity,
  importOpenApi,
  updateApiSecurity,
} from "../../services/api-security";
import {
  authFailures,
  forgetIdentityHeaders,
  getAuthRules,
  signAuthUrl,
  updateAuthRules,
} from "../../services/auth-rules";
import {
  getAutoMitigation,
  restoreAutoMitigation,
  updateAutoMitigation,
} from "../../services/auto-mitigation";
import { getBulkRedirects, saveBulkRedirects } from "../../services/bulk-redirects";
import { createCacheTask, getCacheTask, listCacheTasks } from "../../services/cache-tasks";
import { getHttps, updateHttps } from "../../services/certificates";
import { setCnamePrefix } from "../../services/cname-prefixes";
import { changeDefense, getDefense } from "../../services/defense";
import { demoLogEntry } from "../../services/demo";
import { getDevelopmentMode, setDevelopmentMode } from "../../services/development-mode";
import { getSiteErrorPages, updateSiteErrorPages } from "../../services/error-pages";
import { checkHttps } from "../../services/https-check";
import { getImageConvert, imageSavings, updateImageConvert } from "../../services/image-convert";
import {
  createL4App,
  deleteL4App,
  getL4App,
  l4AppStats,
  listL4Apps,
  setL4AppEnabled,
  updateL4App,
} from "../../services/l4";
import { getSiteMaintenance, updateSiteMaintenance } from "../../services/maintenance";
import { getMarkdown, markdownStats, updateMarkdown } from "../../services/markdown";
import { verifyObs } from "../../services/obs";
import { siteOriginHealth } from "../../services/origin-health";
import { originQuality } from "../../services/origin-quality";
import { batchDeleteSites, batchSetEnabled } from "../../services/site-batch";
import { cloneSite, copySiteSettings, previewSiteCopy } from "../../services/site-copy";
import { cancelDiagnostic, readDiagnostic, startDiagnostic } from "../../services/site-diagnostics";
import { siteLaunch } from "../../services/site-launch";
import {
  batchSiteTags,
  deleteSiteTag,
  listSiteTags,
  renameSiteTag,
  setSiteTags,
} from "../../services/site-tags";
import {
  createSite,
  deleteSite,
  findSite,
  getSite,
  listSites,
  previewStreamPolicies,
  setSiteEnabled,
  setSiteStarred,
  starredSites,
  updateSite,
} from "../../services/sites";
import { statsDimensions } from "../../services/stats-dimensions";
import {
  getSiteTieredCache,
  getTieredCache,
  tierSelection,
  tierStats,
  updateSiteTieredCache,
  updateTieredCache,
} from "../../services/tiered-cache";
import {
  deleteUsageGuard,
  getUsageGuard,
  restoreUsageGuard,
  updateUsageGuard,
} from "../../services/usage-guard";
import { siteFeatures } from "../../services/waf";
import { authed, ok } from "../base";

/** Sites, their settings, logs, analytics and cache tasks, and layer-4 applications. */
export const sitesRouter = {
  apiSecurity: {
    get: authed.apiSecurity.get.handler(({ input, context }) =>
      getApiSecurity(context.app.db, input.id),
    ),
    update: authed.apiSecurity.update.handler(({ input, context }) =>
      updateApiSecurity(context.app.db, input, context.actor),
    ),
    importOpenApi: authed.apiSecurity.importOpenApi.handler(async ({ input, context }) => {
      await findSite(context.app.db, input.id);
      return importOpenApi(input.document);
    }),
    results: authed.apiSecurity.results.handler(({ input, context }) =>
      apiSecurityResults(context.app, input.id),
    ),
    confirmEndpoint: authed.apiSecurity.confirmEndpoint.handler(({ input, context }) =>
      confirmApiEndpoint(context.app.db, input, context.actor),
    ),
  },
  bulkRedirects: {
    get: authed.bulkRedirects.get.handler(({ input, context }) =>
      getBulkRedirects(context.app.db, input.id),
    ),
    save: authed.bulkRedirects.save.handler(({ input, context }) =>
      saveBulkRedirects(context.app.db, input, { actor: context.actor }),
    ),
  },
  errorPages: {
    get: authed.errorPages.get.handler(({ input, context }) =>
      getSiteErrorPages(context.app.db, input.id),
    ),
    update: authed.errorPages.update.handler(({ input, context }) =>
      updateSiteErrorPages(context.app.db, input, { actor: context.actor }),
    ),
  },
  maintenance: {
    get: authed.maintenance.get.handler(({ input, context }) =>
      getSiteMaintenance(context.app.db, input.id),
    ),
    update: authed.maintenance.update.handler(({ input, context }) =>
      updateSiteMaintenance(context.app.db, input, { actor: context.actor }),
    ),
  },
  usageGuard: {
    get: authed.usageGuard.get.handler(({ input, context }) =>
      getUsageGuard(context.app.db, input.id),
    ),
    update: authed.usageGuard.update.handler(({ input, context }) =>
      updateUsageGuard(context.app.db, input, { actor: context.actor }),
    ),
    delete: authed.usageGuard.delete.handler(({ input, context }) =>
      deleteUsageGuard(context.app.db, input.id, { actor: context.actor }),
    ),
    restore: authed.usageGuard.restore.handler(({ input, context }) =>
      restoreUsageGuard(context.app.db, input.id, { actor: context.actor }),
    ),
  },
  defense: {
    get: authed.defense.get.handler(({ input, context }) => getDefense(context.app.db, input.id)),
    update: authed.defense.update.handler(({ input, context }) =>
      changeDefense(context.app.db, input, context.actor),
    ),
    pause: authed.defense.pause.handler(({ input, context }) =>
      changeDefense(context.app.db, input, context.actor),
    ),
    revoke: authed.defense.revoke.handler(({ input, context }) =>
      changeDefense(context.app.db, input, context.actor),
    ),
  },
  autoMitigation: {
    get: authed.autoMitigation.get.handler(({ input, context }) =>
      getAutoMitigation(context.app.db, input.id),
    ),
    update: authed.autoMitigation.update.handler(({ input, context }) =>
      updateAutoMitigation(context.app.db, input, { actor: context.actor }),
    ),
    restore: authed.autoMitigation.restore.handler(({ input, context }) =>
      restoreAutoMitigation(context.app.db, input.id, { actor: context.actor }),
    ),
  },
  authRules: {
    get: authed.authRules.get.handler(({ input, context }) =>
      getAuthRules(context.app.db, input.id),
    ),
    update: authed.authRules.update.handler(({ input, context }) =>
      updateAuthRules(context.app.db, context.app.masterKey, input, { actor: context.actor }),
    ),
    forgetIdentityHeaders: authed.authRules.forgetIdentityHeaders.handler(({ input, context }) =>
      forgetIdentityHeaders(context.app.db, input, { actor: context.actor }),
    ),
    signUrl: authed.authRules.signUrl.handler(({ input, context }) =>
      signAuthUrl(context.app.db, context.app.masterKey, input, { actor: context.actor }),
    ),
    failures: authed.authRules.failures.handler(({ input, context }) =>
      authFailures(context.app.db, input),
    ),
  },
  imageConvert: {
    get: authed.imageConvert.get.handler(({ input, context }) =>
      getImageConvert(context.app.db, input.id),
    ),
    update: authed.imageConvert.update.handler(({ input, context }) =>
      updateImageConvert(context.app.db, input, { actor: context.actor }),
    ),
    savings: authed.imageConvert.savings.handler(({ input, context }) =>
      imageSavings(context.app.db, input),
    ),
  },
  developmentMode: {
    get: authed.developmentMode.get.handler(({ input, context }) =>
      getDevelopmentMode(context.app.db, input.id),
    ),
    set: authed.developmentMode.set.handler(({ input, context }) =>
      setDevelopmentMode(context.app.db, input, { actor: context.actor }),
    ),
  },
  markdown: {
    get: authed.markdown.get.handler(({ input, context }) => getMarkdown(context.app.db, input.id)),
    update: authed.markdown.update.handler(({ input, context }) =>
      updateMarkdown(context.app.db, input, { actor: context.actor }),
    ),
    stats: authed.markdown.stats.handler(({ input, context }) =>
      markdownStats(context.app.db, input),
    ),
  },
  aiCrawl: {
    catalogue: authed.aiCrawl.catalogue.handler(() => aiCrawlCatalogue()),
    settings: authed.aiCrawl.settings.handler(({ context }) => getAiCrawlSettings(context.app.db)),
    setSettings: authed.aiCrawl.setSettings.handler(({ input, context }) =>
      setAiCrawlSettings(context.app.db, input, context.actor),
    ),
    get: authed.aiCrawl.get.handler(({ input, context }) =>
      getSiteAiCrawl(context.app.db, input.id),
    ),
    update: authed.aiCrawl.update.handler(({ input, context }) =>
      updateSiteAiCrawl(context.app.db, input, { actor: context.actor }),
    ),
    overview: authed.aiCrawl.overview.handler(({ input, context }) =>
      aiCrawlOverview(context.app.db, input),
    ),
  },
  tieredCache: {
    get: authed.tieredCache.get.handler(({ context }) => getTieredCache(context.app.db)),
    update: authed.tieredCache.update.handler(({ input, context }) =>
      updateTieredCache(context.app.db, input, context.actor),
    ),
    site: {
      get: authed.tieredCache.site.get.handler(({ input, context }) =>
        getSiteTieredCache(context.app.db, input.id),
      ),
      update: authed.tieredCache.site.update.handler(({ input, context }) =>
        updateSiteTieredCache(context.app.db, input, { actor: context.actor }),
      ),
      selection: authed.tieredCache.site.selection.handler(({ input, context }) =>
        tierSelection(context.app.db, input.id),
      ),
      stats: authed.tieredCache.site.stats.handler(({ input, context }) =>
        tierStats(context.app.db, input),
      ),
    },
  },
  accessControl: {
    get: authed.accessControl.get.handler(({ input, context }) =>
      getAccessControl(context.app.db, input.id),
    ),
    update: authed.accessControl.update.handler(({ input, context }) =>
      updateAccessControl(context.app.db, input, { actor: context.actor }),
    ),
  },
  https: {
    get: authed.https.get.handler(({ input, context }) => getHttps(context.app, input.id)),
    update: authed.https.update.handler(({ input, context }) =>
      updateHttps(context.app, input.id, input.settings, context),
    ),
    check: authed.https.check.handler(({ input, context }) =>
      checkHttps(context.app, input.id, input.ca),
    ),
  },
  l4Apps: {
    list: authed.l4Apps.list.handler(({ input, context }) =>
      listL4Apps(context.app.db, input.clusterId),
    ),
    get: authed.l4Apps.get.handler(({ input, context }) => getL4App(context.app.db, input.id)),
    create: authed.l4Apps.create.handler(({ input, context }) =>
      createL4App(context.app, input, context.actor),
    ),
    update: authed.l4Apps.update.handler(({ input, context }) =>
      updateL4App(context.app, input, context.actor),
    ),
    delete: authed.l4Apps.delete.handler(({ input, context }) =>
      deleteL4App(context.app.db, input.id, context.actor),
    ),
    setEnabled: authed.l4Apps.setEnabled.handler(({ input, context }) =>
      setL4AppEnabled(context.app.db, input, context.actor),
    ),
    setCnamePrefix: authed.l4Apps.setCnamePrefix.handler(({ input, context }) =>
      setCnamePrefix(context.app, { app: input.id }, input.prefix, context.actor),
    ),
    stats: authed.l4Apps.stats.handler(({ input, context }) => l4AppStats(context.app.db, input)),
  },
  logs: {
    settings: authed.logs.settings.handler(({ input, context }) =>
      logSettings(context.app, input.siteId),
    ),
    configure: authed.logs.configure.handler(({ input, context }) =>
      configureLogs(context.app, context.actor, input),
    ),
    query: authed.logs.query.handler(async ({ input, context }) => {
      const result = await queryLogs(context.app, input);
      return context.demo ? { ...result, entries: result.entries.map(demoLogEntry) } : result;
    }),
    export: authed.logs.export.handler(async ({ input, context }) => {
      const result = await queryLogs(context.app, input);
      const entries = context.demo ? result.entries.map(demoLogEntry) : result.entries;
      return { csv: logsCsv(entries), truncated: result.truncated };
    }),
  },
  analytics: {
    topRequests: authed.analytics.topRequests.handler(async ({ input, context }) => {
      if (input.siteId) await findSite(context.app.db, input.siteId);
      return topRequests(context.app.db, input);
    }),
    l4Traffic: authed.analytics.l4Traffic.handler(({ input, context }) =>
      l4TrafficSeries(context.app.db, input),
    ),
    traffic: authed.analytics.traffic.handler(async ({ input, context }) => {
      if (input.siteId) await findSite(context.app.db, input.siteId);
      return trafficSeries(context.app.db, input);
    }),
    topSites: authed.analytics.topSites.handler(({ input, context }) =>
      topSites(context.app.db, input),
    ),
    breakdown: authed.analytics.breakdown.handler(async ({ input, context }) => {
      if (input.siteId) await findSite(context.app.db, input.siteId);
      return trafficBreakdown(context.app.db, input);
    }),
    topNodes: authed.analytics.topNodes.handler(({ input, context }) =>
      topNodes(context.app.db, input),
    ),
    dimensions: authed.analytics.dimensions.handler(async ({ input, context }) => {
      if (input.siteId) await findSite(context.app.db, input.siteId);
      const data = await statsDimensions(context.app.db, input);
      return context.demo ? { ...data, ja3: null } : data;
    }),
  },
  sites: {
    list: authed.sites.list.handler(({ input, context }) => listSites(context.app.db, input)),
    get: authed.sites.get.handler(({ input, context }) => getSite(context.app.db, input.id)),
    create: authed.sites.create.handler(({ input, context }) =>
      createSite(context.app.db, input, {
        actor: context.actor,
        masterKey: context.app.masterKey,
      }),
    ),
    update: authed.sites.update.handler(({ input, context }) =>
      updateSite(context.app.db, input, {
        actor: context.actor,
        masterKey: context.app.masterKey,
      }),
    ),
    delete: authed.sites.delete.handler(({ input, context }) =>
      deleteSite(context.app.db, input.id, { actor: context.actor }),
    ),
    purgeAll: authed.sites.purgeAll.handler(({ input, context }) =>
      createCacheTask(
        context.app.db,
        { type: "site", siteIds: [input.id], urls: [] },
        { actor: context.actor },
      ),
    ),
    starred: authed.sites.starred.handler(({ context }) =>
      starredSites(context.app.db, context.user.id),
    ),
    setStarred: authed.sites.setStarred.handler(async ({ input, context }) => {
      await setSiteStarred(context.app.db, {
        userId: context.user.id,
        siteId: input.id,
        starred: input.starred,
      });
      return ok;
    }),
    setEnabled: authed.sites.setEnabled.handler(({ input, context }) =>
      setSiteEnabled(context.app.db, input, { actor: context.actor }),
    ),
    setCnamePrefix: authed.sites.setCnamePrefix.handler(({ input, context }) =>
      setCnamePrefix(context.app, { site: input.id }, input.prefix, context.actor),
    ),
    diagnose: authed.sites.diagnose.handler(({ input, context }) =>
      startDiagnostic(context.app, input, context.actor),
    ),
    diagnostic: authed.sites.diagnostic.handler(({ input, context }) => {
      if (context.demo) fail("DEMO_READ_ONLY", "diagnostics are private");
      return readDiagnostic(context.app, input);
    }),
    cancelDiagnostic: authed.sites.cancelDiagnostic.handler(({ input, context }) =>
      cancelDiagnostic(context.app, input, context.actor),
    ),
    launch: authed.sites.launch.handler(({ input, context }) => siteLaunch(context.app, input.id)),
    originHealth: authed.sites.originHealth.handler(({ input, context }) =>
      siteOriginHealth(context.app.db, input.id),
    ),
    originQuality: authed.sites.originQuality.handler(({ input, context }) =>
      originQuality(context.app.db, input),
    ),
    verifyObs: authed.sites.verifyObs.handler(({ input, context }) =>
      verifyObs(context.app, input),
    ),
    previewStreamPolicies: authed.sites.previewStreamPolicies.handler(({ input, context }) =>
      previewStreamPolicies(context.app.db, input, context.actor),
    ),
    features: authed.sites.features.handler(({ input, context }) =>
      siteFeatures(context.app.db, input.id),
    ),
    setTags: authed.sites.setTags.handler(({ input, context }) =>
      setSiteTags(context.app.db, input, context.actor),
    ),
    batchSetEnabled: authed.sites.batchSetEnabled.handler(({ input, context }) =>
      batchSetEnabled(context.app.db, input, { actor: context.actor }),
    ),
    batchTags: authed.sites.batchTags.handler(({ input, context }) =>
      batchSiteTags(context.app.db, input, context.actor),
    ),
    batchDelete: authed.sites.batchDelete.handler(({ input, context }) =>
      batchDeleteSites(context.app.db, input.ids, { actor: context.actor }),
    ),
    copySettingsPreview: authed.sites.copySettingsPreview.handler(({ input, context }) =>
      previewSiteCopy(context.app.db, input, {
        masterKey: context.app.masterKey,
        actor: context.actor,
      }),
    ),
    copySettings: authed.sites.copySettings.handler(({ input, context }) =>
      copySiteSettings(context.app.db, input, {
        masterKey: context.app.masterKey,
        actor: context.actor,
      }),
    ),
    clone: authed.sites.clone.handler(({ input, context }) =>
      cloneSite(context.app.db, input, { masterKey: context.app.masterKey, actor: context.actor }),
    ),
  },
  siteTags: {
    list: authed.siteTags.list.handler(({ context }) => listSiteTags(context.app.db)),
    rename: authed.siteTags.rename.handler(({ input, context }) =>
      renameSiteTag(context.app.db, input, context.actor),
    ),
    delete: authed.siteTags.delete.handler(({ input, context }) =>
      deleteSiteTag(context.app.db, input.id, context.actor),
    ),
  },
  cacheTasks: {
    list: authed.cacheTasks.list.handler(({ input, context }) =>
      listCacheTasks(context.app.db, input),
    ),
    get: authed.cacheTasks.get.handler(({ input, context }) =>
      getCacheTask(context.app.db, input.id),
    ),
    create: authed.cacheTasks.create.handler(({ input, context }) =>
      createCacheTask(context.app.db, input, { actor: context.actor }),
    ),
  },
};
