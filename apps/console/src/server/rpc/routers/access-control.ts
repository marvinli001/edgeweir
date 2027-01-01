import { ipCheck } from "../../services/access-control";
import { createBan, deleteBan, listBans } from "../../services/bans";
import { createGreylistEntry, deleteGreylistEntry, listGreylist } from "../../services/greylist";
import { getSiteProtection, updateSiteProtection } from "../../services/protection";
import { topLoggedRules } from "../../services/rule-logs";
import { simulateRules } from "../../services/rule-simulation";
import { listDeletedRules, listRuleVersions } from "../../services/rule-versions";
import {
  createIpList,
  deleteIpList,
  getRules,
  listIpLists,
  restoreRuleVersion,
  saveRules,
  updateIpList,
  validateExpression,
} from "../../services/rules";
import { listSecurityEvents, siteSecurityState } from "../../services/security";
import { getSiteWaf, getWafCatalog, topWafRules, updateSiteWaf } from "../../services/waf";
import { authed } from "../base";

/** Rules, IP lists, bans, the greylist, CC protection, WAF and security events. */
export const accessControlRouter = {
  rules: {
    simulate: authed.rules.simulate.handler(({ input, context }) =>
      simulateRules(context.app, input, context.demo),
    ),
    get: authed.rules.get.handler(({ input, context }) => getRules(context.app, input.id)),
    save: authed.rules.save.handler(({ input, context }) =>
      saveRules(context.app, input.id, input.rules, context),
    ),
    versions: authed.rules.versions.handler(({ input, context }) =>
      listRuleVersions(context.app.db, input.id, input.ruleId),
    ),
    deleted: authed.rules.deleted.handler(({ input, context }) =>
      listDeletedRules(context.app.db, input.id),
    ),
    restore: authed.rules.restore.handler(({ input, context }) =>
      restoreRuleVersion(context.app, input.id, input.ruleId, input.version, context.actor),
    ),
    validate: authed.rules.validate.handler(({ input }) =>
      validateExpression(input.expression, input.phase, input.kind),
    ),
    topLogged: authed.rules.topLogged.handler(({ input, context }) =>
      topLoggedRules(context.app.db, input),
    ),
  },
  platformRules: {
    get: authed.platformRules.get.handler(({ context }) => getRules(context.app, null)),
    save: authed.platformRules.save.handler(({ input, context }) =>
      saveRules(context.app, null, input.rules, context),
    ),
    versions: authed.platformRules.versions.handler(({ input, context }) =>
      listRuleVersions(context.app.db, null, input.ruleId),
    ),
    deleted: authed.platformRules.deleted.handler(({ context }) =>
      listDeletedRules(context.app.db, null),
    ),
    restore: authed.platformRules.restore.handler(({ input, context }) =>
      restoreRuleVersion(context.app, null, input.ruleId, input.version, context.actor),
    ),
  },
  ipCheck: {
    check: authed.ipCheck.check.handler(({ input, context }) => ipCheck(context.app.db, input)),
  },
  ipLists: {
    list: authed.ipLists.list.handler(({ context }) => listIpLists(context.app)),
    create: authed.ipLists.create.handler(({ input, context }) =>
      createIpList(context.app, input, context.actor),
    ),
    update: authed.ipLists.update.handler(({ input, context }) =>
      updateIpList(context.app, input.id, input.entries, input.kind, context.actor),
    ),
    delete: authed.ipLists.delete.handler(({ input, context }) =>
      deleteIpList(context.app, input.id, context.actor),
    ),
  },
  bans: {
    list: authed.bans.list.handler(({ input, context }) => listBans(context.app.db, input)),
    create: authed.bans.create.handler(({ input, context }) =>
      createBan(context.app.db, input, { actor: context.actor }),
    ),
    delete: authed.bans.delete.handler(({ input, context }) =>
      deleteBan(context.app.db, input.id, { actor: context.actor }),
    ),
  },
  greylist: {
    list: authed.greylist.list.handler(({ input, context }) => listGreylist(context.app.db, input)),
    create: authed.greylist.create.handler(({ input, context }) =>
      createGreylistEntry(context.app.db, input, { actor: context.actor }),
    ),
    delete: authed.greylist.delete.handler(({ input, context }) =>
      deleteGreylistEntry(context.app.db, input.id, { actor: context.actor }),
    ),
  },
  protection: {
    get: authed.protection.get.handler(({ input, context }) =>
      getSiteProtection(context.app.db, input.id),
    ),
    update: authed.protection.update.handler(({ input, context }) =>
      updateSiteProtection(context.app.db, input, {
        actor: context.actor,
        masterKey: context.app.masterKey,
      }),
    ),
  },
  waf: {
    get: authed.waf.get.handler(({ input, context }) => getSiteWaf(context.app.db, input.id)),
    update: authed.waf.update.handler(({ input, context }) =>
      updateSiteWaf(context.app.db, input, { actor: context.actor }),
    ),
    catalog: authed.waf.catalog.handler(({ input, context }) =>
      getWafCatalog(context.app.db, input.id),
    ),
    topRules: authed.waf.topRules.handler(({ input, context }) =>
      topWafRules(context.app.db, input),
    ),
  },
  security: {
    state: authed.security.state.handler(({ input, context }) =>
      siteSecurityState(context.app.db, input.id, input.hours),
    ),
    events: authed.security.events.handler(({ input, context }) =>
      listSecurityEvents(context.app.db, input),
    ),
  },
};
