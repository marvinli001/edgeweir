import { schema } from "@edgeweir/db";
import { count, desc, sql } from "drizzle-orm";
import {
  createAccessKey,
  listAccessKeys,
  revokeAccessKey,
  updateAccessKey,
} from "../../services/access-keys";
import { serviceAccountMe, toMe } from "../../services/account";
import { listAttention } from "../../services/attention";
import { auditFacets, listAuditLogs } from "../../services/audit";
import { acknowledgeBootstrap, bootstrapStatus, runBootstrap } from "../../services/bootstrap";
import { demoAuditEntry, isDemoEnabled } from "../../services/demo";
import { getHiddenCards, updateHiddenCards } from "../../services/hidden-cards";
import {
  acknowledgeIntegration,
  authorizeIntegration,
  integrationAuthorizationStatus,
} from "../../services/integration-authorization";
import {
  answerConsent,
  getConsentRequest,
  getMcpSettings,
  listConnectedApps,
  revokeConnectedApp,
  setMcpSettings,
} from "../../services/mcp";
import { onlineWindowSeconds } from "../../services/nodes";
import { revisionSummaryColumns, toRevisionDto } from "../../services/revisions";
import {
  createServiceAccount,
  createServiceAccountKey,
  deleteServiceAccount,
  listServiceAccounts,
  revokeServiceAccountKey,
  updateServiceAccount,
  updateServiceAccountKey,
} from "../../services/service-accounts";
import { isInitialized, runSetup } from "../../services/setup";
import { countSites } from "../../services/sites";
import { listUsage, usageChanges } from "../../services/usage";
import { authed, ok, os } from "../base";

/** Setup, the operator's account and keys, service accounts, usage and the audit log. */
export const systemRouter = {
  usage: {
    list: authed.usage.list.handler(({ input, context }) => listUsage(context.app.db, input)),
    changes: authed.usage.changes.handler(({ input, context }) =>
      usageChanges(context.app.db, input),
    ),
  },
  serviceAccounts: {
    list: authed.serviceAccounts.list.handler(({ context }) =>
      listServiceAccounts(context.app.db, context.actor.type === "user" && !context.demo),
    ),
    create: authed.serviceAccounts.create.handler(({ input, context }) =>
      createServiceAccount(context.app.db, input, context.actor),
    ),
    update: authed.serviceAccounts.update.handler(({ input, context }) =>
      updateServiceAccount(context.app.db, input, context.actor),
    ),
    delete: authed.serviceAccounts.delete.handler(({ input, context }) =>
      deleteServiceAccount(context.app.db, input.id, context.actor),
    ),
    createKey: authed.serviceAccounts.createKey.handler(({ input, context }) =>
      createServiceAccountKey(context.app.db, input, context.actor),
    ),
    updateKey: authed.serviceAccounts.updateKey.handler(({ input, context }) =>
      updateServiceAccountKey(context.app.db, input, context.actor),
    ),
    revokeKey: authed.serviceAccounts.revokeKey.handler(({ input, context }) =>
      revokeServiceAccountKey(context.app.db, input, context.actor),
    ),
  },
  system: {
    status: os.system.status.handler(async ({ context }) => ({
      initialized: await isInitialized(context.app.db),
      version: context.app.env.version,
      integrationAuthorization: await integrationAuthorizationStatus(context.app),
      demo: await isDemoEnabled(context.app.db),
      bootstrap: await bootstrapStatus(context.app),
    })),
    setup: os.system.setup.handler(async ({ input, context }) =>
      runSetup(context.app, input, { ip: context.ip, userAgent: context.userAgent }),
    ),
    bootstrap: os.system.bootstrap.handler(({ input, context }) =>
      runBootstrap(context.app, input, { ip: context.ip, userAgent: context.userAgent }),
    ),
    acknowledgeBootstrap: authed.system.acknowledgeBootstrap.handler(({ input, context }) =>
      acknowledgeBootstrap(
        context.app,
        input,
        { ip: context.ip, userAgent: context.userAgent },
        context.headers.get("x-api-key"),
      ),
    ),
    authorizeIntegration: os.system.authorizeIntegration.handler(({ input, context }) =>
      authorizeIntegration(context.app, input, { ip: context.ip, userAgent: context.userAgent }),
    ),
    acknowledgeIntegration: authed.system.acknowledgeIntegration.handler(({ input, context }) =>
      acknowledgeIntegration(
        context.app,
        input,
        { ip: context.ip, userAgent: context.userAgent },
        context.headers.get("x-api-key"),
      ),
    ),
  },
  account: {
    me: authed.account.me.handler(({ context }) =>
      context.serviceAccount
        ? serviceAccountMe(context.serviceAccount)
        : toMe(context.user, context.demo),
    ),
  },
  hiddenCards: {
    get: authed.hiddenCards.get.handler(({ context }) =>
      getHiddenCards(context.app.db, context.user.id),
    ),
    update: authed.hiddenCards.update.handler(({ input, context }) =>
      updateHiddenCards(context.app.db, context.user.id, input),
    ),
  },
  overview: {
    get: authed.overview.get.handler(async ({ context }) => {
      const db = context.app.db;
      const since = sql`now() - make_interval(secs => ${onlineWindowSeconds()})`;
      const online = sql<number>`count(*) filter (where ${schema.node.lastSeenAt} > ${since})`;
      const [[clusters], [nodes], sites, revisions, attention] = await Promise.all([
        db.select({ n: count() }).from(schema.cluster),
        db.select({ n: count(), online: online.mapWith(Number) }).from(schema.node),
        countSites(db),
        db
          .select(revisionSummaryColumns)
          .from(schema.configRevision)
          .orderBy(desc(schema.configRevision.createdAt))
          .limit(10),
        listAttention(context.app),
      ]);
      return {
        clusters: clusters?.n ?? 0,
        nodes: nodes?.n ?? 0,
        onlineNodes: nodes?.online ?? 0,
        sites,
        revisions: revisions.map(toRevisionDto),
        attention,
      };
    }),
  },
  accessKeys: {
    source: authed.accessKeys.source.handler(({ context }) => ({
      currentIp: context.demo ? "" : (context.keyIp ?? ""),
    })),
    list: authed.accessKeys.list.handler(({ context }) =>
      listAccessKeys(context.app, context.user.id, context.actor.type === "user" && !context.demo),
    ),
    create: authed.accessKeys.create.handler(({ input, context }) =>
      createAccessKey(context.app, context.user.id, input, context.actor),
    ),
    update: authed.accessKeys.update.handler(({ input, context }) =>
      updateAccessKey(context.app, context.user.id, input, context.actor),
    ),
    revoke: authed.accessKeys.revoke.handler(({ input, context }) =>
      revokeAccessKey(context.app, context.user.id, input.id, context.actor),
    ),
  },
  mcp: {
    settings: authed.mcp.settings.handler(({ context }) => getMcpSettings(context.app)),
    setSettings: authed.mcp.setSettings.handler(({ input, context }) =>
      setMcpSettings(context.app, input, context.actor),
    ),
    apps: authed.mcp.apps.handler(async ({ context }) => ({
      apps: await listConnectedApps(context.app.db, context.user.id),
    })),
    revokeApp: authed.mcp.revokeApp.handler(async ({ input, context }) => {
      await revokeConnectedApp(context.app.db, context.user.id, input.clientId, context.actor);
      return ok;
    }),
    consentRequest: authed.mcp.consentRequest.handler(({ input, context }) =>
      getConsentRequest(context.app, context, input.oauthQuery),
    ),
    consent: authed.mcp.consent.handler(({ input, context }) =>
      answerConsent(context.app, context, input),
    ),
  },
  auditLogs: {
    list: authed.auditLogs.list.handler(async ({ input, context }) => {
      const page = await listAuditLogs(context.app.db, input);
      return context.demo ? { ...page, items: page.items.map(demoAuditEntry) } : page;
    }),
    facets: authed.auditLogs.facets.handler(({ context }) => auditFacets(context.app.db)),
  },
};
